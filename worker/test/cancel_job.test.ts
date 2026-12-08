import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/client';
import {InMemoryTransport, McpServer} from '@modelcontextprotocol/server';
import {rpc as SorobanRpc, StrKey} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {newJobId} from '../src/core/jobs.js';
import {scanWasmBytes} from '../src/core/scanner.js';
import {cancelJobInput} from '../src/schemas.js';
import {cancelJob, executeFuzzJob, fuzzContract, getStatus, type ToolContext} from '../src/tools.js';
import {asKv, FakeKv} from './fake_kv.js';
import {MemoryJobRunner} from './memory_jobs.js';

// Valid checksum from constant bytes; it points at nothing real.
const FAKE_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const wasm = new Uint8Array(readFileSync(new URL('./fixtures/broken_access_control.wasm', import.meta.url)));
const scan = async (id: string) => scanWasmBytes(id, wasm);

const json = (r: {content: Array<{type: string; text?: string}>}) => JSON.parse(r.content[0]!.text!);
const text = (r: {content: Array<{type: string; text?: string}>}) => r.content[0]!.text!;
const fuzzQuota = (kv: FakeKv) => [...kv.store.entries()].filter(([k]) => k.startsWith('rl:fuzz:')).map(([, v]) => v);

/** One queued job of alice's, with the simulations mocked. */
async function setup() {
	const sim = vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async () => ({_parsed: true, id: '1', latestLedger: 1, error: 'HostError: Error(Storage, MissingValue)', events: []})) as never);
	const kv = new FakeKv();
	const runner = new MemoryJobRunner((spec, isCancelled) => executeFuzzJob({kv: asKv(kv), scan}, spec, isCancelled));
	const ctx = (login = 'alice'): ToolContext => ({kv: asKv(kv), login, scan, jobs: runner});
	const jobId = json(await fuzzContract(ctx(), {contract_id: FAKE_ID, max_vectors: 3, async: true})).job_id as string;
	return {sim, kv, runner, ctx, jobId};
}

afterEach(() => vi.restoreAllMocks());

describe('cancel_job', () => {
	it('cancels a queued job: get_status shows cancelled, it never runs and the quota stays used', async () => {
		const {sim, kv, runner, ctx, jobId} = await setup();
		const r = await cancelJob(ctx(), {job_id: jobId});
		expect(r.isError).toBeUndefined();
		expect(json(r)).toMatchObject({job_id: jobId, status: 'cancelled', next: 'Cancelled. Nothing more will run for this job.'});
		expect(text(r)).not.toContain('alice');

		await runner.runDueAlarms();
		expect(json(await getStatus(ctx(), {job_id: jobId}))).toEqual(json(r));
		expect(sim).not.toHaveBeenCalled();
		expect(fuzzQuota(kv)).toEqual(['1']);
	});

	it("answers the same for someone else's job as for a missing one, and leaves that job alone", async () => {
		const {runner, ctx, jobId} = await setup();
		const cancel = vi.spyOn(runner, 'cancel');
		const foreign = await cancelJob(ctx('mallory'), {job_id: jobId});
		const missing = await cancelJob(ctx('mallory'), {job_id: newJobId()});
		expect(foreign.isError).toBe(true);
		expect(foreign).toEqual(missing);
		expect(foreign).toEqual(await getStatus(ctx('mallory'), {job_id: jobId}));
		expect(text(foreign)).toMatch(/^Job not found\./);
		expect(cancel).not.toHaveBeenCalled();
		expect(runner.objects.size).toBe(1);

		await runner.runDueAlarms();
		expect((await runner.status(jobId))!.status).toBe('done');
	});

	it('rejects an invalid job_id before addressing any job', async () => {
		const {runner, ctx} = await setup();
		const status = vi.spyOn(runner, 'status');
		const cancel = vi.spyOn(runner, 'cancel');
		for (const bad of ['', 'job-x', 'kyf-20261124T000000Z-0123456789ab']) {
			const r = await cancelJob(ctx(), {job_id: bad});
			expect(r.isError).toBe(true);
			expect(text(r)).toBe('Invalid job_id: expected the job_id returned by fuzz_contract with async=true.');
		}

		expect(status).not.toHaveBeenCalled();
		expect(cancel).not.toHaveBeenCalled();
	});

	it('reports a job that does not exist as not found, without creating it', async () => {
		const {runner, ctx} = await setup();
		const r = await cancelJob(ctx(), {job_id: newJobId()});
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/^Job not found\./);
		expect(runner.objects.size).toBe(1);
	});

	it.each(['done', 'failed', 'cancelled'] as const)('does not change a job that is already %s', async finished => {
		const {runner, ctx, jobId} = await setup();
		if (finished === 'done') await runner.runDueAlarms(0);
		else if (finished === 'cancelled') await runner.cancel(jobId);
		else await runner.storage(jobId).put('job', {...(await runner.status(jobId))!, status: 'failed', error: 'nope'});

		const before = (await runner.status(jobId))!;
		expect(before.status).toBe(finished);
		const shown = json(await getStatus(ctx(), {job_id: jobId}));
		runner.clock += 1000;
		const r = await cancelJob(ctx(), {job_id: jobId});
		expect(r.isError).toBeUndefined();
		expect(json(r)).toEqual(shown);
		expect(await runner.status(jobId)).toEqual(before);
	});

	it('requires a signed-in user', async () => {
		const {runner, ctx, jobId} = await setup();
		const r = await cancelJob({...ctx(), login: undefined}, {job_id: jobId});
		expect(r.isError).toBe(true);
		expect(text(r)).toMatch(/Authentication required/);
		expect((await runner.status(jobId))!.status).toBe('queued');
	});

	it('works over MCP with its real input schema, which rejects unknown keys', async () => {
		const {runner, ctx, jobId} = await setup();
		const server = new McpServer({name: 'test', version: '0'});
		server.registerTool('cancel_job', {description: 'cancel', inputSchema: cancelJobInput}, args => cancelJob(ctx(), args));
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		const client = new Client({name: 'client', version: '0'});
		await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

		const extra = await client.callTool({name: 'cancel_job', arguments: {job_id: jobId, owner: 'alice'}}).catch(() => ({isError: true}));
		expect(extra.isError).toBe(true);
		expect((await runner.status(jobId))!.status).toBe('queued');

		const r = await client.callTool({name: 'cancel_job', arguments: {job_id: jobId}});
		expect(r.isError).toBeFalsy();
		expect(json(r as never).status).toBe('cancelled');
	});
});
