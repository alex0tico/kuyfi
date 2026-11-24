import {Client} from '@modelcontextprotocol/client';
import {InMemoryTransport, McpServer} from '@modelcontextprotocol/server';
import {Keypair} from '@stellar/stellar-sdk';
import {describe, expect, it} from 'vitest';
import {loadContext} from '../src/core/storage.js';
import {setContextInput} from '../src/schemas.js';
import {MAX_CONTEXT_ENTRIES, setContext, type ToolContext} from '../src/tools.js';
import {asKv, FakeKv} from './fake_kv.js';

// Throwaway Testnet-shaped addresses from constant bytes; they point at nothing real.
const ADMIN = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
const valid = {version: 1, roles: {admin: ADMIN}, knownValues: {amount: {type: 'i128', value: '1000'}}};

const makeCtx = (kv: FakeKv, login: string | null = 'alice'): ToolContext => ({kv: asKv(kv), login: login ?? undefined});
const text = (r: {content: Array<{type: string; text?: string}>}) => r.content[0]!.text!;
const quotaKeys = (kv: FakeKv) => [...kv.store.keys()].filter(k => k.startsWith('rl:context:'));

describe('set_context', () => {
	it('saves a valid context for 24 h and returns its id and config keys', async () => {
		const kv = new FakeKv();
		const r = await setContext(makeCtx(kv), {context: valid});
		expect(r.isError).toBeUndefined();
		const body = JSON.parse(text(r));
		expect(body.context_id).toMatch(/^ctx-\d{8}T\d{6}Z-[0-9a-f]{12}$/);
		expect(body).toMatchObject({expires_in: '24h', keys: ['roles.admin', 'knownValues.amount'], seed: null});
		expect(body.note).toMatch(/each run generates one/);
		expect(kv.ttl.get(`ctx:${body.context_id}`)).toBe(24 * 60 * 60);
		const saved = await loadContext(asKv(kv), 'alice', body.context_id);
		expect(saved.context.roles).toEqual({admin: ADMIN});
		expect(saved.seed).toBeUndefined();
	});

	it('fixes the seed when one is given', async () => {
		const kv = new FakeKv();
		const body = JSON.parse(text(await setContext(makeCtx(kv), {context: valid, seed: 42})));
		expect(body.seed).toBe(42);
		expect((await loadContext(asKv(kv), 'alice', body.context_id)).seed).toBe(42);
	});

	it('rejects an invalid context listing every problem, and saves nothing', async () => {
		const kv = new FakeKv();
		const r = await setContext(makeCtx(kv), {
			context: {version: 1, extra: true, roles: {admin: 'not-an-address'}, knownValues: {n: {type: 'u32', value: 'abc'}}},
		});
		expect(r.isError).toBe(true);
		expect(text(r)).toContain('unknown top-level key "extra"');
		expect(text(r)).toContain('roles.admin is not a valid Stellar address');
		expect(text(r)).toContain('knownValues.n.value must be an integer');
		expect(kv.store.size).toBe(0);

		expect((await setContext(makeCtx(kv), {context: {...valid, version: 2}})).isError).toBe(true);
		expect((await setContext(makeCtx(kv), {context: null})).isError).toBe(true);
	});

	it('rejects a seed outside 0..2^32-1 or not an integer', async () => {
		for (const seed of [-1, 1.5, 2 ** 32, Number.NaN]) {
			const r = await setContext(makeCtx(new FakeKv()), {context: valid, seed});
			expect(r.isError).toBe(true);
			expect(text(r)).toBe('seed must be an integer from 0 to 4294967295.');
		}
	});

	it(`caps a context at ${MAX_CONTEXT_ENTRIES} entries`, async () => {
		const knownValues = Object.fromEntries(Array.from({length: MAX_CONTEXT_ENTRIES + 1}, (_, i) => [`v${i}`, {type: 'u32', value: i}]));
		const r = await setContext(makeCtx(new FakeKv()), {context: {version: 1, knownValues}});
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/at most 50 roles and known values/);
	});

	it('requires a signed-in user', async () => {
		const r = await setContext(makeCtx(new FakeKv(), null), {context: valid});
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/Authentication required/);
	});

	it('limits saves to 30 per hour per user; invalid calls do not use the quota', async () => {
		const kv = new FakeKv();
		await setContext(makeCtx(kv), {context: {version: 2}});
		expect(quotaKeys(kv)).toEqual([]);
		for (let i = 0; i < 30; i++) expect((await setContext(makeCtx(kv), {context: valid})).isError).toBeUndefined();
		const blocked = await setContext(makeCtx(kv), {context: valid});
		expect(blocked.isError).toBe(true);
		expect(text(blocked)).toMatch(/Rate limit reached: 30 context calls per hour/);
		expect((await setContext(makeCtx(kv, 'bob'), {context: valid})).isError).toBeUndefined();
	});
});

describe('set_context over MCP (real input schema)', () => {
	const connect = async (kv: FakeKv) => {
		const server = new McpServer({name: 'test', version: '0'});
		server.registerTool('set_context', {description: 'ctx', inputSchema: setContextInput}, args => setContext(makeCtx(kv), args));
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		const client = new Client({name: 'client', version: '0'});
		await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
		return client;
	};

	it('accepts the CLI context block as is', async () => {
		const client = await connect(new FakeKv());
		const r = await client.callTool({name: 'set_context', arguments: {context: valid, seed: 7}});
		expect(r.isError).toBeFalsy();
		expect(JSON.parse(text(r as never))).toMatchObject({seed: 7, keys: ['roles.admin', 'knownValues.amount']});
	});

	it('refuses a misspelled key instead of silently dropping it', async () => {
		const kv = new FakeKv();
		const client = await connect(kv);
		const typo = {version: 1, roles: {admin: ADMIN}, knownValue: {amount: {type: 'i128', value: '1'}}};
		const r = await client.callTool({name: 'set_context', arguments: {context: typo}});
		expect(r.isError).toBe(true);
		expect(text(r as never)).toMatch(/knownValue/);
		expect([...kv.store.keys()].some(k => k.startsWith('ctx:'))).toBe(false);
	});
});
