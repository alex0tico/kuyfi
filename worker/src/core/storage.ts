import type {ContextConfig} from './context_config.js';
import {ToolError} from './guards.js';

const REPORT_TTL_SECONDS = 24 * 60 * 60;
const CONTEXT_TTL_SECONDS = 24 * 60 * 60;
const CONTEXT_ID = /^ctx-\d{8}T\d{6}Z-[0-9a-f]{12}$/;

/** A campaign context saved by set_context: the validated config plus an optional fixed seed. */
export interface SavedContext {
	contextId: string;
	context: ContextConfig;
	/** Present only when set_context was given a seed; fuzz_contract's own seed wins. */
	seed?: number;
}

interface StoredContext {
	owner: string;
	createdAt: string;
	saved: SavedContext;
}

/** Contexts live in KV for 24 h and, like reports, can only be read by the GitHub login that created them. */
export async function saveContext(kv: KVNamespace, owner: string, saved: SavedContext): Promise<void> {
	const value: StoredContext = {owner, createdAt: new Date().toISOString(), saved};
	await kv.put(`ctx:${saved.contextId}`, JSON.stringify(value), {expirationTtl: CONTEXT_TTL_SECONDS});
}

export async function loadContext(kv: KVNamespace, owner: string, contextId: string): Promise<SavedContext> {
	if (!CONTEXT_ID.test(contextId)) throw new ToolError('Invalid context_id: expected the context_id returned by set_context (ctx-...).');
	const raw = await kv.get(`ctx:${contextId}`);
	const stored = raw ? (JSON.parse(raw) as StoredContext) : null;
	// Same answer for "missing", "expired" and "someone else's": do not reveal which.
	if (!stored || stored.owner !== owner) {
		throw new ToolError('Context not found. Contexts expire after 24 hours and are only visible to the user who created them.');
	}

	return stored.saved;
}

export function newContextId(now: Date = new Date()): string {
	const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
	return `ctx-${stamp}-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

interface StoredReport<T> {
	owner: string;
	createdAt: string;
	report: T;
}

/** Reports live in KV for 24 h and can only be read by the GitHub login that created them. */
export async function saveReport<T extends {reportId: string}>(
	kv: KVNamespace,
	owner: string,
	report: T,
): Promise<void> {
	const value: StoredReport<T> = {owner, createdAt: new Date().toISOString(), report};
	await kv.put(`report:${report.reportId}`, JSON.stringify(value), {
		expirationTtl: REPORT_TTL_SECONDS,
	});
}

export async function deleteReport(kv: KVNamespace, reportId: string): Promise<void> {
	await kv.delete(`report:${reportId}`);
}

export async function loadReport(
	kv: KVNamespace,
	owner: string,
	reportId: string,
): Promise<unknown> {
	if (!/^kyf-\d{8}T\d{6}Z-[0-9a-f]{8,32}$/.test(reportId)) {
		throw new ToolError('Invalid report_id: expected the report_id returned by scan_contract or fuzz_contract (kyf-...).');
	}

	const raw = await kv.get(`report:${reportId}`);
	const stored = raw ? (JSON.parse(raw) as StoredReport<unknown>) : null;
	// Same answer for "missing", "expired" and "someone else's": do not reveal which.
	if (!stored || stored.owner !== owner) {
		throw new ToolError('Report not found. Reports expire after 24 hours and are only visible to the user who created them.');
	}

	return stored.report;
}

export type QuotaBucket = 'fuzz' | 'scan' | 'context';

/** Where the counts live. `take` adds one only if the hour is still under the limit. */
export interface QuotaCounter {
	/** The new count, or null when the limit was already reached. */
	take(owner: string, bucket: QuotaBucket, hour: string, limit: number): Promise<number | null>;
}

/** The stored count of one user and bucket. */
export interface QuotaState {
	hour: string;
	used: number;
}

/**
 * The counting rule. It is atomic only if nothing else runs between the read
 * and the write, which a Durable Object's storage guarantees and KV does not.
 */
export async function countOne(
	read: () => Promise<QuotaState | undefined>,
	write: (state: QuotaState) => Promise<unknown>,
	hour: string,
	limit: number,
): Promise<number | null> {
	const state = await read();
	const used = state?.hour === hour ? state.used : 0;
	if (used >= limit) return null;
	await write({hour, used: used + 1});
	return used + 1;
}

/**
 * Counter on KV, for runs without Durable Objects (tests, the runtime check).
 * KV has no atomic increment: parallel calls all pass. The server does not use it.
 */
export function kvQuota(kv: KVNamespace): QuotaCounter {
	return {
		take: (owner, bucket, hour, limit) => {
			const key = `rl:${bucket}:${owner}:${hour}`;
			return countOne(
				async () => ({hour, used: Number((await kv.get(key)) ?? '0')}),
				state => kv.put(key, String(state.used), {expirationTtl: 2 * 60 * 60}),
				hour,
				limit,
			);
		},
	};
}

/** Per-user limit per UTC clock hour. */
export async function consumeQuota(
	counter: QuotaCounter,
	owner: string,
	bucket: QuotaBucket,
	limit: number,
	now: Date = new Date(),
): Promise<{used: number; limit: number}> {
	const used = await counter.take(owner, bucket, now.toISOString().slice(0, 13), limit);
	if (used === null) {
		const minutes = 60 - now.getUTCMinutes();
		throw new ToolError(
			`Rate limit reached: ${limit} ${bucket} calls per hour per user. Try again in about ${minutes} minute(s).`,
		);
	}

	return {used, limit};
}

export function newReportId(now: Date = new Date()): string {
	const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
	return `kyf-${stamp}-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}
