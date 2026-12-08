import {rpc as SorobanRpc, StrKey} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {rejectionMessage, scanContract, ScanError} from '../src/core/scanner.js';
import {executeFuzzJob, fuzzContract, getStatus, listFunctions, type ToolContext} from '../src/tools.js';
import {asKv, FakeKv} from './fake_kv.js';
import {MemoryJobRunner} from './memory_jobs.js';

// Valid checksum from constant bytes; it points at nothing real.
const FAKE_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
/** What the scanner throws, and what a tool answers: only the first quotes the id. */
const SCANNER_TEXT = `Contract not found on Testnet: ${FAKE_ID}`;
const NOT_FOUND_TEXT = 'Contract not found on Testnet: check that contract_id is deployed there.';
/** What the Stellar SDK rejects with for a contract id that has no instance (seen against the real Testnet RPC). */
const SDK_404 = {code: 404, message: 'Could not obtain contract hash from server'};

const text = (r: {content: Array<{type: string; text?: string}>}) => r.content[0]!.text!;

/** A server whose wasm lookup rejects (or resolves) with exactly the given value. */
const serverRejecting = (value: unknown) =>
	({getContractWasmByContractId: async () => Promise.reject(value)}) as unknown as SorobanRpc.Server;

/** Same, for the tools: they build their own Server, so the prototype method is replaced. */
const sdkRejects = (value: unknown) =>
	vi.spyOn(SorobanRpc.Server.prototype, 'getContractWasmByContractId').mockImplementation(async () => Promise.reject(value));

async function scanError(value: unknown): Promise<ScanError> {
	const error = await scanContract(FAKE_ID, serverRejecting(value)).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(ScanError);
	return error as ScanError;
}

afterEach(() => vi.restoreAllMocks());

describe('scanContract with non-Error SDK rejections', () => {
	it('the SDK 404 object is "contract not found", with the contract id in the text', async () => {
		const e = await scanError(SDK_404);
		expect(e.code).toBe('CONTRACT_NOT_FOUND');
		expect(e.message).toBe(SCANNER_TEXT);
	});

	it('code 404 alone, or the "could not obtain contract hash" message alone, is also not found', async () => {
		expect((await scanError({code: 404})).code).toBe('CONTRACT_NOT_FOUND');
		expect((await scanError({message: 'Could not obtain contract hash from server'})).code).toBe('CONTRACT_NOT_FOUND');
	});

	it('another object uses its message', async () => {
		const e = await scanError({code: -32600, message: 'invalid request'});
		expect(e).toMatchObject({code: 'UNKNOWN', message: 'invalid request'});
	});

	it('an object without a message is shown as JSON (at most 200 characters), never "[object Object]"', async () => {
		expect(await scanError({code: 500})).toMatchObject({code: 'UNKNOWN', message: '{"code":500}'});
		const long = await scanError({code: 500, detail: 'x'.repeat(500)});
		expect(long.message.length).toBe(200);
		expect(long.message.startsWith('{"code":500,"detail":"xxx')).toBe(true);

		const circular: Record<string, unknown> = {code: 500};
		circular['self'] = circular;
		expect(await scanError({message: ''})).toMatchObject({code: 'UNKNOWN', message: '{"message":""}'});
		// Nothing readable at all (circular, or an empty object): a generic text.
		for (const value of [circular, {}]) {
			const e = await scanError(value);
			expect(e.message).not.toContain('[object Object]');
			expect(e.message).toBe('Soroban RPC query failed.');
		}
	});

	it('Errors keep their existing classification, and an empty wasm is not found with the same text', async () => {
		expect((await scanError(new Error('fetch failed'))).code).toBe('RPC_UNAVAILABLE');
		expect(await scanError(new Error('HTTP 404'))).toMatchObject({code: 'CONTRACT_NOT_FOUND', message: SCANNER_TEXT});
		const empty = {getContractWasmByContractId: async () => Buffer.alloc(0)} as unknown as SorobanRpc.Server;
		await expect(scanContract(FAKE_ID, empty)).rejects.toMatchObject({code: 'CONTRACT_NOT_FOUND', message: SCANNER_TEXT});
	});

	it('rejectionMessage never returns "[object Object]" for any kind of value', () => {
		for (const value of [{}, {code: 1}, {message: {nested: true}}, [], null, undefined, 42, 'plain', new Error('e')]) {
			expect(rejectionMessage(value)).not.toContain('[object Object]');
		}
	});
});

describe('tools on the real scanner path (no injected scan)', () => {
	const ctx = (kv = new FakeKv()): ToolContext => ({kv: asKv(kv), login: 'alice'});

	it('list_functions: the SDK 404 object gives "Contract not found on Testnet", without the contract_id', async () => {
		sdkRejects(SDK_404);
		const r = await listFunctions(ctx(), {contract_id: FAKE_ID});
		expect(r.isError).toBe(true);
		expect(text(r)).toBe(NOT_FOUND_TEXT);
	});

	it('fuzz_contract (sync): same text, and nothing is simulated', async () => {
		sdkRejects(SDK_404);
		const sim = vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction');
		const r = await fuzzContract(ctx(), {contract_id: FAKE_ID, max_vectors: 3});
		expect(r.isError).toBe(true);
		expect(text(r)).toBe(NOT_FOUND_TEXT);
		expect(sim).not.toHaveBeenCalled();
	});

	it('an object without a message reaches the user as JSON, never "[object Object]"', async () => {
		sdkRejects({code: 500});
		const r = await listFunctions(ctx(), {contract_id: FAKE_ID});
		expect(text(r)).toBe('Scan failed: {"code":500}');
	});

	it('fuzz_contract async: a contract that does not exist fails on attempt 1, without retries', async () => {
		const lookup = sdkRejects(SDK_404);
		const kv = new FakeKv();
		const runner = new MemoryJobRunner(spec => executeFuzzJob({kv: asKv(kv)}, spec));
		const jobCtx: ToolContext = {...ctx(kv), jobs: runner};
		const jobId = JSON.parse(text(await fuzzContract(jobCtx, {contract_id: FAKE_ID, max_vectors: 3, async: true}))).job_id;
		await runner.runDueAlarms(10 * 60_000);
		const status = JSON.parse(text(await getStatus(jobCtx, {job_id: jobId})));
		expect(status).toMatchObject({status: 'failed', attempts: 1, error: NOT_FOUND_TEXT});
		expect(lookup).toHaveBeenCalledTimes(1);
	});
});
