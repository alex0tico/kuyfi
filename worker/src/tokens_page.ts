/**
 * /tokens: create, list and revoke personal access tokens, signed in with
 * GitHub. No Workers imports, so it runs in tests; the GitHub redirect is
 * passed in. A token only ever appears in the response that created it.
 */
import {containsSecretKey} from './core/guards.js';
import {createToken, listTokens, MAX_TOKEN_NAME, MAX_TOKENS_PER_USER, revokeToken, type ListedToken} from './core/tokens.js';

const COOKIE = '__Host-KUYFI_TOKENS';
const SESSION_SECONDS = 30 * 60;

export interface TokensPageDeps {
	kv: KVNamespace;
	/** Signs the session cookie. */
	cookieKey: string;
	/** Sends the browser to GitHub; it comes back through /callback. */
	startLogin: (request: Request) => Promise<Response>;
}

async function sign(key: string, text: string): Promise<string> {
	const imported = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
	const signature = await crypto.subtle.sign('HMAC', imported, new TextEncoder().encode(text));
	return [...new Uint8Array(signature)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function equal(a: string, b: string): boolean {
	let different = a.length ^ b.length;
	for (let i = 0; i < a.length; i++) different |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
	return different === 0;
}

/** The Set-Cookie of a signed-in browser. It holds the login only, no GitHub credential. */
export async function sessionCookie(login: string, cookieKey: string, now: Date = new Date()): Promise<string> {
	const payload = btoa(JSON.stringify({login, exp: Math.floor(now.getTime() / 1000) + SESSION_SECONDS}));
	return `${COOKIE}=${payload}.${await sign(cookieKey, `tokens-session:${payload}`)}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=${SESSION_SECONDS}`;
}

async function readSession(request: Request, cookieKey: string, now: Date): Promise<{login: string; csrf: string} | null> {
	const cookie = (request.headers.get('cookie') ?? '').split(';').map(c => c.trim()).find(c => c.startsWith(`${COOKIE}=`));
	const [payload, signature] = cookie?.slice(COOKIE.length + 1).split('.') ?? [];
	if (!payload || !signature || !equal(signature, await sign(cookieKey, `tokens-session:${payload}`))) return null;
	const {login, exp} = JSON.parse(atob(payload)) as {login: string; exp: number};
	return exp * 1000 > now.getTime() ? {login, csrf: await sign(cookieKey, `tokens-csrf:${payload}`)} : null;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

function page(login: string, csrf: string, tokens: ListedToken[], extra: {created?: string; error?: string} = {}, status = 200): Response {
	const hidden = `<input type="hidden" name="csrf" value="${csrf}">`;
	const rows = tokens
		.map(
			t => `<tr><td>${escapeHtml(t.name)}</td><td>${t.createdAt.slice(0, 10)}</td><td>${t.expiresAt.slice(0, 10)}</td>
<td><form method="post" action="/tokens/revoke">${hidden}<input type="hidden" name="id" value="${t.id}"><button>Revoke</button></form></td></tr>`,
		)
		.join('');
	const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Kuyfi · Personal access tokens</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:42rem;margin:2rem auto;padding:0 1rem}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ccc;padding:.4rem;text-align:left}code{display:block;overflow-wrap:anywhere;padding:.6rem;border:1px solid #888}</style></head><body>
<h1>Personal access tokens</h1>
<p>Signed in as <strong>${escapeHtml(login)}</strong>. A token lets an MCP client that cannot do the GitHub login use Kuyfi as you, with your quota. Send it as <code>Authorization: Bearer YOUR_TOKEN</code></p>
${extra.error ? `<p role="alert"><strong>${escapeHtml(extra.error)}</strong></p>` : ''}
${extra.created ? `<h2>Your new token</h2><p>Copy it now. It is not stored and will not be shown again.</p><code>${extra.created}</code>` : ''}
<h2>Create a token</h2>
<form method="post" action="/tokens/create">${hidden}<label>Name <input name="name" maxlength="${MAX_TOKEN_NAME}" required></label> <button>Create</button></form>
<p>It expires in 30 days. At most ${MAX_TOKENS_PER_USER} at a time.</p>
<h2>Active tokens</h2>
${tokens.length === 0 ? '<p>None.</p>' : `<table><tr><th>Name</th><th>Created</th><th>Expires</th><th></th></tr>${rows}</table>`}
<p>A revoked token can keep working for up to about a minute.</p>
</body></html>`;
	return new Response(body, {
		status,
		headers: {
			'content-type': 'text/html; charset=utf-8',
			'cache-control': 'no-store',
			'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
			'referrer-policy': 'no-referrer',
			'x-content-type-options': 'nosniff',
			'x-frame-options': 'DENY',
		},
	});
}

const plain = (text: string, status: number) => new Response(text, {status, headers: {'cache-control': 'no-store'}});

export async function handleTokens(request: Request, deps: TokensPageDeps, now: Date = new Date()): Promise<Response> {
	const url = new URL(request.url);
	const session = await readSession(request, deps.cookieKey, now);

	if (request.method === 'GET' && url.pathname === '/tokens') {
		if (!session) return deps.startLogin(request);
		return page(session.login, session.csrf, await listTokens(deps.kv, session.login, now));
	}

	const action = url.pathname === '/tokens/create' ? 'create' : url.pathname === '/tokens/revoke' ? 'revoke' : null;
	if (request.method !== 'POST' || !action) return plain('Not found', 404);
	if (!session) return plain('Sign in again at /tokens.', 401);

	const origin = request.headers.get('origin');
	const form = await request.formData().catch(() => null);
	const field = (name: string) => {
		const value = form?.get(name);
		return typeof value === 'string' ? value : '';
	};

	if ((origin && origin !== url.origin) || !equal(field('csrf'), session.csrf)) return plain('The form expired or came from another site. Reload /tokens.', 403);

	const {login, csrf} = session;
	const tokens = await listTokens(deps.kv, login, now);
	if (action === 'revoke') {
		const revoked = await revokeToken(deps.kv, login, field('id'));
		// The list may still hold it for a moment (KV): drop it here.
		return page(login, csrf, revoked ? tokens.filter(t => t.id !== field('id')) : tokens, revoked ? {} : {error: 'There is no such token.'}, revoked ? 200 : 404);
	}

	const name = field('name').replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
	if (name.length === 0 || name.length > MAX_TOKEN_NAME || containsSecretKey(name)) {
		return page(login, csrf, tokens, {error: `The name must have 1 to ${MAX_TOKEN_NAME} characters and must not be a secret key.`}, 400);
	}

	if (tokens.length >= MAX_TOKENS_PER_USER) {
		return page(login, csrf, tokens, {error: `You already have ${MAX_TOKENS_PER_USER} active tokens. Revoke one first.`}, 400);
	}

	const {token, info} = await createToken(deps.kv, login, name, now);
	return page(login, csrf, [...tokens.filter(t => t.id !== info.id), info], {created: token});
}
