import {readFileSync} from 'node:fs';
import {StrKey} from '@stellar/stellar-sdk';
import {describe, expect, it} from 'vitest';
import {contractNotFound} from '../src/core/scanner.js';
import {consumeQuota, countOne, kvQuota, type QuotaCounter, type QuotaState} from '../src/core/storage.js';
import {FUZZ_PER_HOUR, fuzzContract, listFunctions, type ToolContext} from '../src/tools.js';
import {asKv, FakeKv} from './fake_kv.js';

const ID = StrKey.encodeContract(Buffer.alloc(32, 1));
const NOW = new Date('2026-12-15T12:30:00Z');

/** Behaves like a Durable Object instance: one call at a time per user and bucket. */
function serialQuota(): QuotaCounter {
	const stored = new Map<string, QuotaState>();
	const queue = new Map<string, Promise<unknown>>();
	return {
		take(owner, bucket, hour, limit) {
			const key = `${bucket}:${owner}`;
			const next = (queue.get(key) ?? Promise.resolve()).then(() =>
				countOne(
					async () => stored.get(key),
					async state => void stored.set(key, state),
					hour,
					limit,
				),
			);
			queue.set(key, next);
			return next;
		},
	};
}

const ctxFor = (login: string, quota?: QuotaCounter, kv = new FakeKv()): ToolContext => ({
	kv: asKv(kv),
	login,
	...(quota ? {quota} : {}),
	scan: () => Promise.reject(contractNotFound(ID)),
});

const burst = async (ctx: ToolContext, n: number) => {
	const results = await Promise.all(Array.from({length: n}, () => fuzzContract(ctx, {contract_id: ID, max_vectors: 1})));
	return results.filter(r => !(r.content[0] as {text: string}).text.startsWith('Rate limit')).length;
};

describe('30 simultaneous fuzz_contract calls, limit 20', () => {
	it('exactly 20 pass with an atomic counter, and none after them', async () => {
		const ctx = ctxFor('alice', serialQuota());
		expect(await burst(ctx, 30)).toBe(FUZZ_PER_HOUR);
		expect(await burst(ctx, 5)).toBe(0);
	});

	it('each user and bucket has its own count', async () => {
		const quota = serialQuota();
		expect(await burst(ctxFor('alice', quota), 30)).toBe(FUZZ_PER_HOUR);
		expect(await burst(ctxFor('bob', quota), 3)).toBe(3);
		const scanned = await listFunctions(ctxFor('alice', quota), {contract_id: ID});
		expect((scanned.content[0] as {text: string}).text).toContain('Contract not found');
	});

	it('on KV alone all 30 pass: why the server does not use it', async () => {
		expect(await burst(ctxFor('alice'), 30)).toBe(30);
	});

	it('the server passes the Durable Object counter, in the class that already exists', () => {
		const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
		expect(read('../src/index.ts')).toContain('quota: durableQuota(env.FUZZ_JOBS)');
		expect(read('../wrangler.jsonc')).toContain('"migrations": [{ "tag": "v1", "new_sqlite_classes": ["FuzzJob"] }]');
	});
});

describe('the hourly window', () => {
	it('starts again on the next UTC hour, and says how long to wait', async () => {
		const counter = kvQuota(asKv(new FakeKv()));
		await consumeQuota(counter, 'alice', 'fuzz', 1, NOW);
		await expect(consumeQuota(counter, 'alice', 'fuzz', 1, NOW)).rejects.toThrow('about 30 minute(s)');
		expect(await consumeQuota(counter, 'alice', 'fuzz', 1, new Date('2026-12-15T13:00:00Z'))).toEqual({used: 1, limit: 1});
		const atomic = serialQuota();
		await consumeQuota(atomic, 'alice', 'fuzz', 1, NOW);
		expect((await consumeQuota(atomic, 'alice', 'fuzz', 1, new Date('2026-12-15T13:00:00Z'))).used).toBe(1);
	});
});
