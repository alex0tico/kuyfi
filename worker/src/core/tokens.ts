/**
 * Personal access tokens, for MCP clients that cannot do the GitHub login.
 *
 * Only the SHA-256 of a token is stored: the token is shown once, when it is
 * created, and cannot be recovered. A token acts as the GitHub user who made it.
 *
 * Revocation deletes the entry, but KV is eventually consistent and caches
 * reads: a revoked token can keep working for up to about a minute.
 */
export const TOKEN_PREFIX = 'kuyfi_pat_';
export const TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
export const MAX_TOKENS_PER_USER = 5;
export const MAX_TOKEN_NAME = 40;

/** 32 random bytes in base64url. */
const TOKEN_FORMAT = new RegExp(`^${TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`);

export interface TokenInfo {
	name: string;
	createdAt: string;
	expiresAt: string;
}

/** What is listed: `id` is the stored hash, which cannot be used to sign in. */
export type ListedToken = TokenInfo & {id: string};

type StoredToken = TokenInfo & {login: string};

const byHash = (hash: string) => `pat:${hash}`;
const byOwner = (login: string, hash = '') => `patidx:${login}:${hash}`;

export async function hashToken(token: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
	return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function newToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return TOKEN_PREFIX + btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export async function listTokens(kv: KVNamespace, login: string, now: Date = new Date()): Promise<ListedToken[]> {
	const {keys} = await kv.list({prefix: byOwner(login)});
	const found = await Promise.all(
		keys.map(async ({name: key}) => {
			const raw = await kv.get(key);
			return raw ? {id: key.slice(byOwner(login).length), ...(JSON.parse(raw) as TokenInfo)} : null;
		}),
	);
	return found.filter((t): t is ListedToken => t !== null && Date.parse(t.expiresAt) > now.getTime()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Returns the token itself, the only time it exists outside the caller. */
export async function createToken(kv: KVNamespace, login: string, name: string, now: Date = new Date()): Promise<{token: string; info: ListedToken}> {
	const token = newToken();
	const hash = await hashToken(token);
	const info: TokenInfo = {name, createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + TOKEN_TTL_SECONDS * 1000).toISOString()};
	const stored: StoredToken = {...info, login};
	await kv.put(byHash(hash), JSON.stringify(stored), {expirationTtl: TOKEN_TTL_SECONDS});
	await kv.put(byOwner(login, hash), JSON.stringify(info), {expirationTtl: TOKEN_TTL_SECONDS});
	return {token, info: {id: hash, ...info}};
}

/** Only the owner can revoke; anything else does nothing. */
export async function revokeToken(kv: KVNamespace, login: string, id: string): Promise<boolean> {
	if (!/^[0-9a-f]{64}$/.test(id) || (await kv.get(byOwner(login, id))) === null) return false;
	await kv.delete(byHash(id));
	await kv.delete(byOwner(login, id));
	return true;
}

/** The owner of a valid token, or null for a malformed, unknown, expired or revoked one. */
export async function resolveToken(kv: KVNamespace, token: string, now: Date = new Date()): Promise<{login: string} | null> {
	if (!TOKEN_FORMAT.test(token)) return null;
	const raw = await kv.get(byHash(await hashToken(token)));
	if (!raw) return null;
	const stored = JSON.parse(raw) as StoredToken;
	return Date.parse(stored.expiresAt) > now.getTime() ? {login: stored.login} : null;
}
