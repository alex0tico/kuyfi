import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/client';
import {InMemoryTransport, McpServer} from '@modelcontextprotocol/server';
import {rpc as SorobanRpc, StrKey} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {newJobId, type JobSpec} from '../src/core/jobs.js';
import {contractNotFound, ScanError, scanWasmBytes} from '../src/core/scanner.js';
import {fuzzContractInput} from '../src/schemas.js';
import {ENQUEUE_ATTEMPTS, executeFuzzJob, fuzzContract, getReport, setContext, type ToolContext} from '../src/tools.js';
import {asKv, FakeKv} from './fake_kv.js';
import {MemoryJobRunner} from './memory_jobs.js';

// Valid checksum from constant bytes; it points at nothing real.
const FAKE_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const wasm = new Uint8Array(readFileSync(new URL('./fixtures/broken_access_control.wasm', import.meta.url)));
const fixtureScan = async (id: string) => scanWasmBytes(id, wasm);

const json = (r: {content: Array<{type: string; text?: string}>}) => JSON.parse(r.content[0]!.text!);
const text = (r: {content: Array<{type: string; text?: string}>}) => r.content[0]!.text!;
const fuzzQuota = (kv: FakeKv) => [...kv.store.entries()].filter(([k]) => k.startsWith('rl:fuzz:')).map(([, v]) => v);

/** Every simulation is answered with a storage error (an inconclusive finding). */
const mockSimulate = () =>
	vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async () => ({_parsed: true, id: '1', latestLedger: 1, error: 'HostError: Error(Storage, MissingValue)', events: []})) as never);

/** Tool context + in-memory job runner whose jobs run the real executeFuzzJob against the same KV. */
function setup(scan: (id: string) => Promise<ReturnType<typeof scanWasmBytes>> = fixtureScan) {
	const kv = new FakeKv();
	const runner = new MemoryJobRunner((spec, isCancelled) => executeFuzzJob({kv: asKv(kv), scan}, spec, isCancelled));
	const ctx = (login = 'alice'): ToolContext => ({kv: asKv(kv), login, scan, jobs: runner});
	return {kv, runner, ctx};
}

afterEach(() => vi.restoreAllMocks());

describe('fuzz_contract async=true', () => {
	it('returns a queued job_id at once; the job later stores the same kind of report', async () => {
		const sim = mockSimulate();
		const {kv, runner, ctx} = setup();
		const r = await fuzzContract(ctx(), {contract_id: FAKE_ID, max_vectors: 5, seed: 3, async: true});
		expect(r.isError).toBeUndefined();
		const body = json(r);
		expect(body).toMatchObject({status: 'queued', fuzz_calls_this_hour: '1/20'});
		expect(body.job_id).toMatch(/^job-\d{8}T\d{6}Z-[0-9a-f]{12}$/);
		expect(body.report_id).toBeUndefined();
		expect(sim).not.toHaveBeenCalled();

		await runner.runDueAlarms();
		const job = (await runner.status(body.job_id))!;
		expect(job).toMatchObject({status: 'done', attempts: 1, spec: {owner: 'alice', contractId: FAKE_ID, maxVectors: 5, seed: 3}});
		const report = json(await getReport(ctx(), {report_id: job.reportId!}));
		expect(report).toMatchObject({kind: 'fuzz', jobId: body.job_id, seed: {value: 3, generated: false}});
		expect(report.execution.vectorsExecuted).toBe(5);
		expect(fuzzQuota(kv)).toEqual(['1']);
	});

	it('the same seed gives the same findings sync and async', async () => {
		mockSimulate();
		const {runner, ctx} = setup();
		const direct = json(await fuzzContract(ctx(), {contract_id: FAKE_ID, max_vectors: 10, seed: 11}));
		const queued = json(await fuzzContract(ctx(), {contract_id: FAKE_ID, max_vectors: 10, seed: 11, async: true}));
		await runner.runDueAlarms();
		const viaJob = json(await getReport(ctx(), {report_id: (await runner.status(queued.job_id))!.reportId!}));
		expect(viaJob.findings).toEqual(direct.findings);
		expect(viaJob.provenance).toEqual(direct.provenance);
	});

	it('keeps the gate settings in the job, and the job reports the same gate as a direct run', async () => {
		mockSimulate();
		const {runner, ctx} = setup();
		const settings = {fail_on: 'low', include_hypotheses: true, include_inconclusive: true};
		const args = {contract_id: FAKE_ID, max_vectors: 10, seed: 11, ...settings};
		const direct = json(await fuzzContract(ctx(), args));
		const queued = json(await fuzzContract(ctx(), {...args, async: true}));
		expect((await runner.status(queued.job_id))!.spec.gate).toEqual({failOn: 'low', includeHypotheses: true, includeInconclusive: true});
		await runner.runDueAlarms();
		const viaJob = json(await getReport(ctx(), {report_id: (await runner.status(queued.job_id))!.reportId!}));
		expect(viaJob.gate).toMatchObject({decision: 'FAIL', failOn: 'low'});
		expect(viaJob.gate).toEqual(direct.gate);
	});

	it('stores the default gate settings, and refuses an unknown fail_on without queueing', async () => {
		mockSimulate();
		const {kv, runner, ctx} = setup();
		const refused = await fuzzContract(ctx(), {contract_id: FAKE_ID, fail_on: 'severe', async: true});
		expect(refused.isError).toBe(true);
		expect(runner.objects.size).toBe(0);
		expect(fuzzQuota(kv)).toEqual([]);

		const body = json(await fuzzContract(ctx(), {contract_id: FAKE_ID, max_vectors: 3, async: true}));
		expect((await runner.status(body.job_id))!.spec.gate).toEqual({failOn: 'medium', includeHypotheses: false, includeInconclusive: false});
	});

	it('a job queued without gate settings runs with the defaults', async () => {
		mockSimulate();
		const kv = new FakeKv();
		const outcome = await executeFuzzJob({kv: asKv(kv), scan: fixtureScan}, {jobId: newJobId(), owner: 'alice', contractId: FAKE_ID, maxVectors: 3});
		const report = json(await getReport({kv: asKv(kv), login: 'alice'}, {report_id: (outcome as {reportId: string}).reportId}));
		expect(report.gate).toMatchObject({failOn: 'medium', includeHypotheses: false, includeInconclusive: false});
	});

	it('fixes the context and seed at enqueue time, so the job does not depend on the context still existing', async () => {
		mockSimulate();
		const {kv, runner, ctx} = setup();
		const contextId = json(await setContext(ctx(), {context: {version: 1, knownValues: {value: {type: 'i128', value: '7'}}}, seed: 42})).context_id;
		const body = json(await fuzzContract(ctx(), {contract_id: FAKE_ID, max_vectors: 5, context_id: contextId, async: true}));
		expect(body.context_id).toBe(contextId);
		kv.store.delete(`ctx:${contextId}`); // the context expires before the job runs
		await runner.runDueAlarms();
		const job = (await runner.status(body.job_id))!;
		expect(job.status).toBe('done');
		const report = json(await getReport(ctx(), {report_id: job.reportId!}));
		expect(report).toMatchObject({contextId, seed: {value: 42, generated: false}, context: {keysUsed: ['knownValues.value']}});
	});

	it('uses the fuzz quota once, when queued, even if the job needs retries', async () => {
		mockSimulate();
		let scans = 0;
		const {kv, runner, ctx} = setup(async id => {
			if (++scans === 1) throw new ScanError('RPC_UNAVAILABLE', 'timeout');
			return fixtureScan(id);
		});
		const body = json(await fuzzContract(ctx(), {contract_id: FAKE_ID, max_vectors: 3, async: true}));
		expect(fuzzQuota(kv)).toEqual(['1']);
		await runner.runDueAlarms();
		expect(await runner.status(body.job_id)).toMatchObject({status: 'done', attempts: 2});
		expect(fuzzQuota(kv)).toEqual(['1']);
	});

	it('is refused once the hourly limit is reached, like a direct run', async () => {
		mockSimulate();
		const {runner, ctx} = setup();
		for (let i = 0; i < 20; i++) expect((await fuzzContract(ctx(), {contract_id: FAKE_ID, max_vectors: 1, async: true})).isError).toBeUndefined();
		const blocked = await fuzzContract(ctx(), {contract_id: FAKE_ID, max_vectors: 1, async: true});
		expect(blocked.isError).toBe(true);
		expect(text(blocked)).toMatch(/Rate limit reached: 20 fuzz calls per hour/);
		expect(runner.objects.size).toBe(20);
	});

	it('retries a failed first enqueue (bounded) and still queues the job exactly once', async () => {
		mockSimulate();
		const {runner, ctx} = setup();
		runner.failFirstStarts = 1;
		const r = await fuzzContract(ctx(), {contract_id: FAKE_ID, max_vectors: 3, async: true});
		expect(r.isError).toBeUndefined();
		expect(runner.startCalls).toBe(2);
		await runner.runDueAlarms();
		expect((await runner.status(json(r).job_id))!.status).toBe('done');
		expect(runner.objects.size).toBe(1);
	});

	it(`gives a clear error when the job service fails ${ENQUEUE_ATTEMPTS} times in a row`, async () => {
		const sim = mockSimulate();
		const {runner, ctx} = setup();
		runner.failFirstStarts = ENQUEUE_ATTEMPTS;
		const r = await fuzzContract(ctx(), {contract_id: FAKE_ID, max_vectors: 3, async: true});
		expect(r.isError).toBe(true);
		expect(text(r)).toBe(
			`Could not queue the job: the job service did not answer after ${ENQUEUE_ATTEMPTS} attempts. Nothing was run, but this call counted toward your hourly fuzz limit. Try again in a moment.`,
		);
		expect(runner.startCalls).toBe(ENQUEUE_ATTEMPTS);
		expect(runner.objects.size).toBe(0);
		expect(sim).not.toHaveBeenCalled();
	});

	it('without a job runner, async is refused before using the quota; sync still works', async () => {
		mockSimulate();
		const kv = new FakeKv();
		const ctx: ToolContext = {kv: asKv(kv), login: 'alice', scan: fixtureScan};
		const r = await fuzzContract(ctx, {contract_id: FAKE_ID, async: true});
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/Asynchronous runs are not available/);
		expect(fuzzQuota(kv)).toEqual([]);
		expect((await fuzzContract(ctx, {contract_id: FAKE_ID, max_vectors: 1})).isError).toBeUndefined();
	});
});

describe('cancelling a job while it runs', () => {
	const reportKeys = (kv: FakeKv) => [...kv.store.keys()].filter(k => k.startsWith('report:'));
	const queue = async (ctx: ToolContext) => json(await fuzzContract(ctx, {contract_id: FAKE_ID, max_vectors: 3, async: true})).job_id as string;

	it('during the simulations: they finish, but no report is saved and the job stays cancelled', async () => {
		const sim = mockSimulate();
		let jobId = '';
		const {kv, runner, ctx} = setup(async id => {
			await runner.machine(jobId).cancel();
			return fixtureScan(id);
		});
		jobId = await queue(ctx());
		const put = vi.spyOn(kv, 'put');
		await runner.runDueAlarms();

		expect(sim).toHaveBeenCalledTimes(3);
		expect(put).not.toHaveBeenCalled();
		expect(reportKeys(kv)).toEqual([]);
		const job = (await runner.status(jobId))!;
		expect(job).toMatchObject({status: 'cancelled', attempts: 1});
		expect(job.reportId).toBeUndefined();
	});

	it('while the report is being written: the report is deleted again', async () => {
		mockSimulate();
		const {kv, runner, ctx} = setup();
		const jobId = await queue(ctx());
		const put = kv.put.bind(kv);
		let written = 0;
		vi.spyOn(kv, 'put').mockImplementation(async (key, value, options) => {
			await put(key, value, options);
			if (key.startsWith('report:')) {
				written++;
				await runner.machine(jobId).cancel();
			}
		});
		await runner.runDueAlarms();

		expect(written).toBe(1);
		expect(reportKeys(kv)).toEqual([]);
		expect(await runner.status(jobId)).toMatchObject({status: 'cancelled'});
	});
});

describe('executeFuzzJob error classes', () => {
	const spec: JobSpec = {jobId: newJobId(), owner: 'alice', contractId: FAKE_ID, maxVectors: 3};
	const run = (error: Error) => executeFuzzJob({kv: asKv(new FakeKv()), scan: async () => Promise.reject(error)}, spec);

	it('contract not found and an unreadable spec are permanent', async () => {
		expect(await run(contractNotFound(FAKE_ID))).toEqual({ok: false, retryable: false, message: 'Contract not found on Testnet: check that contract_id is deployed there.'});
		expect(await run(new ScanError('XDR_ALIGN_FAILURE', 'x'))).toMatchObject({ok: false, retryable: false});
	});

	it('an unavailable RPC and unknown errors are transient, with no internal detail', async () => {
		expect(await run(new ScanError('RPC_UNAVAILABLE', 'x'))).toEqual({ok: false, retryable: true, message: 'The Testnet RPC is unavailable right now. Try again shortly.'});
		expect(await run(new Error('secret internal detail'))).toEqual({ok: false, retryable: true, message: 'Unexpected error while running the job.'});
	});
});

describe('fuzz_contract async over MCP (real input schema)', () => {
	it('accepts async=true and returns the job_id', async () => {
		const {runner, ctx} = setup();
		const server = new McpServer({name: 'test', version: '0'});
		server.registerTool('fuzz_contract', {description: 'fuzz', inputSchema: fuzzContractInput}, args => fuzzContract(ctx(), args));
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		const client = new Client({name: 'client', version: '0'});
		await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
		const r = await client.callTool({name: 'fuzz_contract', arguments: {contract_id: FAKE_ID, max_vectors: 2, async: true}});
		expect(r.isError).toBeFalsy();
		const body = json(r as never);
		expect(body.status).toBe('queued');
		expect(runner.objects.has(body.job_id)).toBe(true);
	});
});
