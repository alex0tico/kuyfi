import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/client';
import {InMemoryTransport, McpServer} from '@modelcontextprotocol/server';
import {rpc as SorobanRpc, StrKey} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {JOB_TTL_MS, MAX_JOB_ATTEMPTS, newJobId} from '../src/core/jobs.js';
import {contractNotFound, ScanError, scanWasmBytes} from '../src/core/scanner.js';
import {getStatusInput} from '../src/schemas.js';
import {executeFuzzJob, fuzzContract, getReport, getStatus, type ToolContext} from '../src/tools.js';
import {asKv, FakeKv} from './fake_kv.js';
import {MemoryJobRunner} from './memory_jobs.js';

// Valid checksum from constant bytes; it points at nothing real.
const FAKE_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const wasm = new Uint8Array(readFileSync(new URL('./fixtures/broken_access_control.wasm', import.meta.url)));
const fixtureScan = async (id: string) => scanWasmBytes(id, wasm);

const json = (r: {content: Array<{type: string; text?: string}>}) => JSON.parse(r.content[0]!.text!);
const text = (r: {content: Array<{type: string; text?: string}>}) => r.content[0]!.text!;
const NOT_FOUND = 'Job not found. Jobs are kept for 24 hours after they finish and are only visible to the user who created them.';

afterEach(() => vi.restoreAllMocks());

function setup(scan: (id: string) => Promise<ReturnType<typeof scanWasmBytes>> = fixtureScan) {
	vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async () => ({_parsed: true, id: '1', latestLedger: 1, error: 'HostError: Error(Storage, MissingValue)', events: []})) as never);
	const kv = new FakeKv();
	const runner = new MemoryJobRunner(spec => executeFuzzJob({kv: asKv(kv), scan}, spec));
	const ctx = (login: string | null = 'alice'): ToolContext => ({kv: asKv(kv), login: login ?? undefined, scan, jobs: runner});
	const queue = async (login = 'alice') => json(await fuzzContract(ctx(login), {contract_id: FAKE_ID, max_vectors: 4, seed: 9, async: true})).job_id as string;
	const status = async (jobId: string, login = 'alice') => getStatus(ctx(login), {job_id: jobId});
	return {kv, runner, ctx, queue, status};
}

describe('get_status', () => {
	it('follows a job from queued to done, and the report_id it returns opens with get_report', async () => {
		const {runner, ctx, queue, status} = setup();
		const jobId = await queue();

		const queued = json(await status(jobId));
		expect(queued).toMatchObject({job_id: jobId, status: 'queued', contract_id: FAKE_ID, max_vectors: 4, seed: 9, attempts: 0, max_attempts: MAX_JOB_ATTEMPTS});
		expect(queued.next).toMatch(/Waiting to start/);
		expect(queued.report_id).toBeUndefined();

		await runner.runDueAlarms();
		const done = json(await status(jobId));
		expect(done).toMatchObject({status: 'done', attempts: 1});
		expect(done.report_id).toMatch(/^kyf-/);
		expect(done.next).toMatch(/get_report/);
		expect(JSON.stringify(done)).not.toContain('alice');

		const report = json(await getReport(ctx(), {report_id: done.report_id}));
		expect(report).toMatchObject({kind: 'fuzz', jobId, seed: {value: 9, generated: false}});
	});

	it('shows a pending retry with the reason, then done', async () => {
		let scans = 0;
		const {runner, queue, status} = setup(async id => {
			if (++scans === 1) throw new ScanError('RPC_UNAVAILABLE', 'timeout');
			return fixtureScan(id);
		});
		const jobId = await queue();
		await runner.runDueAlarms(0);
		const retrying = json(await status(jobId));
		expect(retrying).toMatchObject({status: 'queued', attempts: 1, last_error: 'The Testnet RPC is unavailable right now. Try again shortly.'});
		expect(retrying.next).toBe(`Attempt 1 failed; attempt 2 of ${MAX_JOB_ATTEMPTS} is scheduled. Check again in a few seconds.`);

		await runner.runDueAlarms();
		expect(json(await status(jobId))).toMatchObject({status: 'done', attempts: 2});
	});

	it('reports failed with a clear reason: at once for a permanent error, after the last attempt for a transient one', async () => {
		const missing = setup(async () => Promise.reject(contractNotFound(FAKE_ID)));
		const a = await missing.queue();
		await missing.runner.runDueAlarms();
		const failedNow = json(await missing.status(a));
		expect(failedNow).toMatchObject({status: 'failed', attempts: 1, error: 'Contract not found on Testnet: check that contract_id is deployed there.'});
		expect(failedNow.report_id).toBeUndefined();
		expect(failedNow.next).toMatch(/Nothing more will run/);

		const down = setup(async () => Promise.reject(new ScanError('RPC_UNAVAILABLE', 'x')));
		const b = await down.queue();
		await down.runner.runDueAlarms();
		expect(json(await down.status(b))).toMatchObject({
			status: 'failed',
			attempts: MAX_JOB_ATTEMPTS,
			error: `Job failed after ${MAX_JOB_ATTEMPTS} attempt(s): The Testnet RPC is unavailable right now. Try again shortly.`,
		});
	});

	it('another user gets the same "not found" as for a job that does not exist', async () => {
		const {runner, queue, status} = setup();
		const jobId = await queue('alice');
		await runner.runDueAlarms();
		const asBob = await status(jobId, 'bob');
		expect(asBob.isError).toBe(true);
		expect(text(asBob)).toBe(NOT_FOUND);
		const missing = await status(newJobId());
		expect(text(missing)).toBe(NOT_FOUND);
		expect((await status(jobId, 'alice')).isError).toBeUndefined();
	});

	it('a finished job is not found once its 24 h are over', async () => {
		const {runner, queue, status} = setup();
		const jobId = await queue();
		await runner.runDueAlarms();
		expect(json(await status(jobId)).status).toBe('done');
		await runner.runDueAlarms(JOB_TTL_MS);
		expect(text(await status(jobId))).toBe(NOT_FOUND);
	});

	it('rejects a malformed job_id before addressing any job, and requires a signed-in user', async () => {
		const {runner, ctx, status} = setup();
		for (const bad of ['', 'job-x', 'kyf-20261124T000000Z-0123456789ab', 'ctx-20261124T000000Z-0123456789ab']) {
			const r = await status(bad);
			expect(r.isError).toBe(true);
			expect(text(r)).toBe('Invalid job_id: expected the job_id returned by fuzz_contract with async=true.');
		}

		expect(runner.objects.size).toBe(0);
		expect(text(await getStatus(ctx(null), {job_id: newJobId()}))).toMatch(/Authentication required/);
	});

	it('without a job runner it says async runs are not available', async () => {
		const r = await getStatus({kv: asKv(new FakeKv()), login: 'alice'}, {job_id: newJobId()});
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/Asynchronous runs are not available/);
	});
});

describe('get_status over MCP (real input schema)', () => {
	const connect = async (ctx: ToolContext) => {
		const server = new McpServer({name: 'test', version: '0'});
		server.registerTool('get_status', {description: 'status', inputSchema: getStatusInput}, args => getStatus(ctx, args));
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		const client = new Client({name: 'client', version: '0'});
		await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
		return client;
	};

	it('returns the status, and refuses unknown keys', async () => {
		const {runner, ctx, queue} = setup();
		const jobId = await queue();
		await runner.runDueAlarms();
		const client = await connect(ctx());
		const r = await client.callTool({name: 'get_status', arguments: {job_id: jobId}});
		expect(json(r as never)).toMatchObject({job_id: jobId, status: 'done'});
		const typo = await client.callTool({name: 'get_status', arguments: {jobId}});
		expect(typo.isError).toBe(true);
	});
});
