import {resolveToken} from './core/tokens.js';

/** OAuthProvider hook for a bearer token it did not issue: a personal access token. */
export async function resolveExternalToken({token, env}: {token: string; request: Request; env: unknown}): Promise<{props: {login: string}} | null> {
	const owner = await resolveToken((env as {OAUTH_KV: KVNamespace}).OAUTH_KV, token);
	return owner ? {props: owner} : null;
}

/**
 * The request as the MCP server sees it. The caller is already identified, so
 * the credential is dropped: nothing downstream can log or echo it.
 */
export function withoutAuthorization(request: Request): Request {
	const headers = new Headers(request.headers);
	headers.delete('authorization');
	return new Request(request, {headers});
}
