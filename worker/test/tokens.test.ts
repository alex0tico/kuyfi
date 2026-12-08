import {readFileSync} from 'node:fs';
import OAuthProvider from '@cloudflare/workers-oauth-provider';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {resolveExternalToken, withoutAuthorization} from '../src/auth.js';
import {createToken, hashToken, listTokens, MAX_TOKENS_PER_USER, resolveToken, revokeToken, TOKEN_PREFIX, TOKEN_TTL_SECONDS} from '../src/core/tokens.js';
import {handleTokens, sessionCookie, type TokensPageDeps} from '../src/tokens_page.js';
import {FUZZ_PER_HOUR, listFunctions, setContext, type ToolContext} from '../src/tools.js';
import {consumeQuota, kvQuota} from '../src/core/storage.js';
import {asKv, FakeKv} from './fake_kv.js';

vi.mock('cloudflare:workers', () => ({WorkerEntrypoint: class {}, env: {}}));

const NOW = new Date('2026-12-15T12:00:00Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

let logged: string[] = [];
beforeEach(() => {
	logged = [];
	for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
		vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args.map(a => (a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a) ?? String(a))).join(' ')));
	}
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('token storage', () => {
	it('stores only the SHA-256 of the token, for 30 days', async () => {
		const kv = new FakeKv();
		const {token, info} = await createToken(asKv(kv), 'alice', 'ci', NOW);
		expect(token).toMatch(new RegExp(`^${TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`));
		expect(info.id).toBe(await hashToken(token));
		expect(info.expiresAt).toBe(later(TOKEN_TTL_SECONDS).toISOString());
		const everything = [...kv.store].flat().join(' ');
		expect(everything).not.toContain(token);
		expect(everything).not.toContain(token.slice(TOKEN_PREFIX.length));
		expect([...kv.ttl.values()]).toEqual([TOKEN_TTL_SECONDS, TOKEN_TTL_SECONDS]);
	});

	it('valid, expired, revoked, malformed and absent', async () => {
		const kv = new FakeKv();
		const {token, info} = await createToken(asKv(kv), 'alice', 'ci', NOW);
		expect(await resolveToken(asKv(kv), token, NOW)).toEqual({login: 'alice'});
		expect(await resolveToken(asKv(kv), token, later(TOKEN_TTL_SECONDS + 1))).toBeNull();
		for (const bad of ['', 'Bearer x', token.slice(0, -1), `${token}a`, token.toUpperCase(), `${TOKEN_PREFIX}${'!'.repeat(43)}`]) {
			expect(await resolveToken(asKv(kv), bad, NOW)).toBeNull();
		}

		expect(await resolveToken(asKv(kv), `${TOKEN_PREFIX}${'a'.repeat(43)}`, NOW)).toBeNull();
		expect(await revokeToken(asKv(kv), 'mallory', info.id)).toBe(false);
		expect(await resolveToken(asKv(kv), token, NOW)).toEqual({login: 'alice'});
		expect(await revokeToken(asKv(kv), 'alice', info.id)).toBe(true);
		expect(await resolveToken(asKv(kv), token, NOW)).toBeNull();
		expect(kv.store.size).toBe(0);
	});

	it('lists only the caller\'s own, without expired ones', async () => {
		const kv = new FakeKv();
		await createToken(asKv(kv), 'alice', 'one', NOW);
		await createToken(asKv(kv), 'alice-2', 'other', NOW);
		expect((await listTokens(asKv(kv), 'alice', NOW)).map(t => t.name)).toEqual(['one']);
		expect(await listTokens(asKv(kv), 'alice', later(TOKEN_TTL_SECONDS + 1))).toEqual([]);
	});
});

describe('/mcp with a bearer token, through the OAuth provider', () => {
	const seen: Array<{authorization: string | null; login: unknown; body: string}> = [];
	const provider = new OAuthProvider({
		apiRoute: '/mcp',
		// The same wrapper index.ts uses.
		apiHandler: {
			async fetch(request: Request, _env: unknown, ctx: ExecutionContext) {
				const inner = withoutAuthorization(request);
				seen.push({authorization: inner.headers.get('authorization'), login: (ctx as unknown as {props: {login: string}}).props.login, body: await inner.text()});
				return new Response('ok');
			},
		},
		authorizeEndpoint: '/authorize',
		tokenEndpoint: '/token',
		defaultHandler: {fetch: async () => new Response('default')},
		resolveExternalToken,
	});

	async function call(kv: FakeKv, authorization?: string) {
		const request = new Request('https://kuyfi.test/mcp', {method: 'POST', body: '{"id":1}', headers: authorization ? {authorization} : {}});
		const response = await provider.fetch(request, {OAUTH_KV: asKv(kv)} as never, {waitUntil() {}, passThroughOnException() {}} as never);
		return {status: response.status, text: await response.text(), headers: JSON.stringify([...response.headers])};
	}

	beforeEach(() => {
		seen.length = 0;
		vi.useFakeTimers({toFake: ['Date']});
		vi.setSystemTime(NOW);
	});

	it('a valid token reaches the server as its owner, without the Authorization header', async () => {
		const kv = new FakeKv();
		const {token} = await createToken(asKv(kv), 'alice', 'ci', NOW);
		expect((await call(kv, `Bearer ${token}`)).status).toBe(200);
		expect(seen).toEqual([{authorization: null, login: 'alice', body: '{"id":1}'}]);
		expect(logged.join('\n')).not.toContain(token);
	});

	it.each(['expired', 'revoked', 'malformed', 'unknown', 'absent', 'three-part'])('%s: 401, and the token is neither echoed nor logged', async kind => {
		const kv = new FakeKv();
		const {token, info} = await createToken(asKv(kv), 'alice', 'ci', NOW);
		let sent: string | undefined = token;
		if (kind === 'expired') vi.setSystemTime(later(TOKEN_TTL_SECONDS + 1));
		if (kind === 'revoked') await revokeToken(asKv(kv), 'alice', info.id);
		if (kind === 'malformed') sent = `${token}%%`;
		if (kind === 'unknown') sent = `${TOKEN_PREFIX}${'b'.repeat(43)}`;
		if (kind === 'three-part') sent = `alice:grant:${token}`;
		if (kind === 'absent') sent = undefined;

		const result = await call(kv, sent === undefined ? undefined : `Bearer ${sent}`);
		expect(result.status).toBe(401);
		expect(seen).toEqual([]);
		for (const text of [result.text, result.headers, logged.join('\n')]) {
			expect(text).not.toContain(token);
			if (sent) expect(text).not.toContain(sent);
		}
	});

	it('a token spends the same quota as its owner signed in with GitHub, and reports carry no token', async () => {
		const kv = new FakeKv();
		const {token} = await createToken(asKv(kv), 'alice', 'ci', NOW);
		const owner = await resolveToken(asKv(kv), token, NOW);
		for (let i = 0; i < FUZZ_PER_HOUR; i++) await consumeQuota(kvQuota(asKv(kv)), 'alice', 'fuzz', FUZZ_PER_HOUR, NOW);
		await expect(consumeQuota(kvQuota(asKv(kv)), owner!.login, 'fuzz', FUZZ_PER_HOUR, NOW)).rejects.toThrow(/Rate limit/);

		// What the tools store and answer never includes the credential.
		const ctx: ToolContext = {kv: asKv(kv), login: owner!.login};
		const saved = await setContext(ctx, {context: {version: 1}});
		const failed = await listFunctions(ctx, {contract_id: 'nope'});
		expect(JSON.stringify([saved, failed, [...kv.store]])).not.toContain(token);
	});

	it('index.ts passes the resolver and strips the header', () => {
		const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
		expect(index).toContain('mcpHandler(withoutAuthorization(request)');
		expect(index).toMatch(/^\tresolveExternalToken,$/m);
	});
});

describe('no source file logs a request, its headers or a token', () => {
	it('the platform does not store requests either', () => {
		expect(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')).toMatch(/"invocation_logs": false/);
	});

	it('console calls only name an error or quote a fixed text', () => {
		for (const file of ['index.ts', 'auth.ts', 'tokens_page.ts', 'core/tokens.ts', 'tools.ts']) {
			const calls = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').match(/console\.\w+\(.*\)/g) ?? [];
			for (const line of calls) expect(line).not.toMatch(/request|header|token|authorization|props|args/i);
		}
	});
});

describe('/tokens page', () => {
	const KEY = 'test-cookie-key';
	const deps = (kv: FakeKv): TokensPageDeps => ({kv: asKv(kv), cookieKey: KEY, startLogin: async () => new Response(null, {status: 302, headers: {location: 'https://github.test/login'}})});
	const cookieOf = async (login: string, at = NOW) => (await sessionCookie(login, KEY, at)).split(';')[0]!;
	const get = async (kv: FakeKv, cookie?: string) => handleTokens(new Request('https://kuyfi.test/tokens', cookie ? {headers: {cookie}} : {}), deps(kv), NOW);
	const csrfOf = (html: string) => /name="csrf" value="([0-9a-f]+)"/.exec(html)![1]!;
	const post = async (kv: FakeKv, path: string, cookie: string | undefined, fields: Record<string, string>, origin = 'https://kuyfi.test') =>
		handleTokens(
			new Request(`https://kuyfi.test${path}`, {method: 'POST', headers: {origin, ...(cookie ? {cookie} : {}), 'content-type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams(fields).toString()}),
			deps(kv),
			NOW,
		);
	const tokenIn = (html: string) => new RegExp(`${TOKEN_PREFIX}[A-Za-z0-9_-]{43}`).exec(html)?.[0];

	it('needs the GitHub login: no session, a forged one and an expired one are sent to it', async () => {
		const kv = new FakeKv();
		const good = await cookieOf('alice');
		const forged = good.replace(/\.[0-9a-f]+$/, `.${'0'.repeat(64)}`);
		const expired = await cookieOf('alice', later(-3600));
		const otherKey = (await sessionCookie('alice', 'another-key', NOW)).split(';')[0]!;
		for (const cookie of [undefined, forged, expired, otherKey]) expect((await get(kv, cookie)).status).toBe(302);
		expect((await get(kv, good)).status).toBe(200);
		expect((await post(kv, '/tokens/create', undefined, {name: 'x'})).status).toBe(401);
		expect(await sessionCookie('alice', KEY, NOW)).toMatch(/HttpOnly; Secure; Path=\/; SameSite=Lax/);
	});

	it('shows a new token once, then only name and dates', async () => {
		const kv = new FakeKv();
		const cookie = await cookieOf('alice');
		const csrf = csrfOf(await (await get(kv, cookie)).text());
		const response = await post(kv, '/tokens/create', cookie, {csrf, name: 'laptop <b>'});
		expect(response.headers.get('cache-control')).toBe('no-store');
		const created = await response.text();
		const token = tokenIn(created)!;
		expect(await resolveToken(asKv(kv), token, NOW)).toEqual({login: 'alice'});
		expect(created).toContain('laptop &#60;b&#62;');

		const listed = await (await get(kv, cookie)).text();
		expect(listed).toContain('2026-12-15');
		expect(listed).toContain('2027-01-14');
		expect(tokenIn(listed)).toBeUndefined();
		expect(logged.join('\n')).not.toContain(token);
		expect(await (await get(kv, await cookieOf('bob'))).text()).not.toContain('laptop');
	});

	it('revokes only with the right owner', async () => {
		const kv = new FakeKv();
		const {token, info} = await createToken(asKv(kv), 'alice', 'ci', NOW);
		const bob = await cookieOf('bob');
		const refused = await post(kv, '/tokens/revoke', bob, {csrf: csrfOf(await (await get(kv, bob)).text()), id: info.id});
		expect(refused.status).toBe(404);
		expect(await resolveToken(asKv(kv), token, NOW)).not.toBeNull();

		const alice = await cookieOf('alice');
		const done = await post(kv, '/tokens/revoke', alice, {csrf: csrfOf(await (await get(kv, alice)).text()), id: info.id});
		expect(done.status).toBe(200);
		expect(await done.text()).toContain('<p>None.</p>');
		expect(await resolveToken(asKv(kv), token, NOW)).toBeNull();
	});

	it('refuses a form without the CSRF token or from another site', async () => {
		const kv = new FakeKv();
		const cookie = await cookieOf('alice');
		const csrf = csrfOf(await (await get(kv, cookie)).text());
		expect((await post(kv, '/tokens/create', cookie, {name: 'x'})).status).toBe(403);
		expect((await post(kv, '/tokens/create', cookie, {csrf, name: 'x'}, 'https://evil.test')).status).toBe(403);
		expect(kv.store.size).toBe(0);
	});

	it('limits the name and the number of tokens, without repeating what was sent', async () => {
		const kv = new FakeKv();
		const cookie = await cookieOf('alice');
		const csrf = csrfOf(await (await get(kv, cookie)).text());
		const long = 'z'.repeat(41);
		const refused = await post(kv, '/tokens/create', cookie, {csrf, name: long});
		expect(refused.status).toBe(400);
		expect(await refused.text()).not.toContain(long);
		for (let i = 0; i < MAX_TOKENS_PER_USER; i++) expect((await post(kv, '/tokens/create', cookie, {csrf, name: `t${i}`})).status).toBe(200);
		expect((await post(kv, '/tokens/create', cookie, {csrf, name: 'more'})).status).toBe(400);
	});
});
