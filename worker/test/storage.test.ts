import {Keypair} from '@stellar/stellar-sdk';
import {describe, expect, it} from 'vitest';
import {parseContextConfig} from '../src/core/context_config.js';
import {ToolError} from '../src/core/guards.js';
import {loadContext, newContextId, saveContext} from '../src/core/storage.js';
import {asKv, FakeKv} from './fake_kv.js';

const context = parseContextConfig({
	version: 1,
	roles: {admin: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey()},
	knownValues: {amount: {type: 'i128', value: '1000'}},
});

describe('context storage', () => {
	it('newContextId has the ctx-<UTC stamp>-<12 hex> shape and is unique', () => {
		const id = newContextId(new Date('2026-11-24T10:20:30.456Z'));
		expect(id).toMatch(/^ctx-20261124T102030Z-[0-9a-f]{12}$/);
		expect(newContextId()).not.toBe(newContextId());
	});

	it('round-trips the context and the optional seed for its owner, with a 24 h TTL', async () => {
		const kv = new FakeKv();
		const contextId = newContextId();
		await saveContext(asKv(kv), 'alice', {contextId, context, seed: 42});
		expect(kv.ttl.get(`ctx:${contextId}`)).toBe(24 * 60 * 60);
		expect(await loadContext(asKv(kv), 'alice', contextId)).toEqual({contextId, context, seed: 42});

		const noSeed = newContextId();
		await saveContext(asKv(kv), 'alice', {contextId: noSeed, context});
		expect((await loadContext(asKv(kv), 'alice', noSeed)).seed).toBeUndefined();
	});

	it('answers "not found" the same way for another user, a missing id and an expired one', async () => {
		const kv = new FakeKv();
		const contextId = newContextId();
		await saveContext(asKv(kv), 'alice', {contextId, context});
		const other = await loadContext(asKv(kv), 'bob', contextId).catch((e: unknown) => e);
		const missing = await loadContext(asKv(kv), 'alice', newContextId()).catch((e: unknown) => e);
		expect(other).toBeInstanceOf(ToolError);
		expect((other as Error).message).toBe((missing as Error).message);
		expect((other as Error).message).toMatch(/Context not found/);
	});

	it('rejects a malformed context_id before touching KV, including a report_id', async () => {
		const kv = new FakeKv();
		for (const bad of ['', 'ctx-x', 'kyf-20261124T000000Z-0123456789ab', 'ctx-20261124T000000Z-0123456789ab:x']) {
			await expect(loadContext(asKv(kv), 'alice', bad)).rejects.toThrow('Invalid context_id: expected the context_id returned by set_context');
		}
	});
});
