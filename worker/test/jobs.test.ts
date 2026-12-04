import {describe, expect, it} from 'vitest';
import {isJobId, JOB_TTL_MS, MAX_JOB_ATTEMPTS, newJobId, RETRY_DELAYS_MS, type AttemptOutcome, type JobSpec} from '../src/core/jobs.js';
import {MemoryJobRunner} from './memory_jobs.js';

const spec = (over: Partial<JobSpec> = {}): JobSpec => ({
	jobId: newJobId(new Date(0)),
	owner: 'alice',
	contractId: 'C-test',
	maxVectors: 5,
	...over,
});

/** An executor that returns the queued outcomes in order and counts its calls. */
function scripted(...outcomes: Array<AttemptOutcome | Error>) {
	const calls: JobSpec[] = [];
	const execute = async (s: JobSpec): Promise<AttemptOutcome> => {
		calls.push(s);
		const next = outcomes.shift() ?? {ok: true, reportId: 'kyf-default'};
		if (next instanceof Error) throw next;
		return next;
	};

	return {calls, execute};
}

describe('job ids', () => {
	it('have the job-<UTC stamp>-<12 hex> shape, distinct from report and context ids', () => {
		expect(newJobId(new Date('2026-11-24T10:20:30.456Z'))).toMatch(/^job-20261124T102030Z-[0-9a-f]{12}$/);
		expect(isJobId(newJobId())).toBe(true);
		for (const bad of ['', 'job-x', 'kyf-20261124T000000Z-0123456789ab', 'ctx-20261124T000000Z-0123456789ab']) expect(isJobId(bad)).toBe(false);
	});
});

describe('JobMachine', () => {
	it('queued -> running -> done, recording the report id; runs exactly once', async () => {
		const {calls, execute} = scripted({ok: true, reportId: 'kyf-1'});
		const jobs = new MemoryJobRunner(execute);
		const s = spec();
		const queued = await jobs.start(s);
		expect(queued).toMatchObject({status: 'queued', attempts: 0});
		expect(calls).toHaveLength(0);

		await jobs.runDueAlarms();
		const done = (await jobs.status(s.jobId))!;
		expect(done).toMatchObject({status: 'done', attempts: 1, reportId: 'kyf-1'});
		expect(done.error).toBeUndefined();
		expect(calls).toEqual([s]);
	});

	it('start is idempotent: a repeated start (e.g. a retried enqueue) never runs the job twice', async () => {
		const {calls, execute} = scripted({ok: true, reportId: 'kyf-1'});
		const jobs = new MemoryJobRunner(execute);
		const s = spec();
		await jobs.start(s);
		await jobs.runDueAlarms();
		const again = await jobs.start(s);
		await jobs.runDueAlarms();
		expect(again.status).toBe('done');
		expect(calls).toHaveLength(1);
	});

	it('a transient failure on the first attempt is retried after a delay and can still succeed', async () => {
		const {calls, execute} = scripted({ok: false, retryable: true, message: 'The Testnet RPC is unavailable right now.'}, {ok: true, reportId: 'kyf-2'});
		const jobs = new MemoryJobRunner(execute);
		const s = spec();
		await jobs.start(s);

		await jobs.runDueAlarms(0); // only the first attempt is due now
		const waiting = (await jobs.status(s.jobId))!;
		expect(waiting).toMatchObject({status: 'queued', attempts: 1, lastError: 'The Testnet RPC is unavailable right now.'});
		expect(jobs.storage(s.jobId).alarmAt).toBe(jobs.clock + RETRY_DELAYS_MS[0]);

		await jobs.runDueAlarms();
		expect(await jobs.status(s.jobId)).toMatchObject({status: 'done', attempts: 2, reportId: 'kyf-2'});
		expect((await jobs.status(s.jobId))!.lastError).toBeUndefined();
		expect(calls).toHaveLength(2);
	});

	it(`stops after ${MAX_JOB_ATTEMPTS} attempts with a clear failed message`, async () => {
		const down = {ok: false as const, retryable: true, message: 'The Testnet RPC is unavailable right now.'};
		const {calls, execute} = scripted(down, down, down, {ok: true, reportId: 'never'});
		const jobs = new MemoryJobRunner(execute);
		const s = spec();
		await jobs.start(s);
		await jobs.runDueAlarms();
		const failed = (await jobs.status(s.jobId))!;
		expect(failed.status).toBe('failed');
		expect(failed.error).toBe(`Job failed after ${MAX_JOB_ATTEMPTS} attempt(s): The Testnet RPC is unavailable right now.`);
		expect(failed.reportId).toBeUndefined();
		expect(calls).toHaveLength(MAX_JOB_ATTEMPTS);
	});

	it('a permanent failure (e.g. contract not found) fails at once, without retries', async () => {
		const {calls, execute} = scripted({ok: false, retryable: false, message: 'Contract not found on Testnet.'});
		const jobs = new MemoryJobRunner(execute);
		const s = spec();
		await jobs.start(s);
		await jobs.runDueAlarms();
		expect(await jobs.status(s.jobId)).toMatchObject({status: 'failed', attempts: 1, error: 'Contract not found on Testnet.'});
		expect(calls).toHaveLength(1);
	});

	it('an exception thrown by the executor is a transient failure with a generic message', async () => {
		const {execute} = scripted(new Error('secret internal detail'), {ok: true, reportId: 'kyf-3'});
		const jobs = new MemoryJobRunner(execute);
		const s = spec();
		await jobs.start(s);
		await jobs.runDueAlarms(0);
		const waiting = (await jobs.status(s.jobId))!;
		expect(waiting.lastError).toBe('Unexpected error while running the job.');
		expect(JSON.stringify(waiting)).not.toContain('secret internal detail');
		await jobs.runDueAlarms();
		expect((await jobs.status(s.jobId))!.status).toBe('done');
	});

	it('an attempt that died mid-run (record left "running") counts as failed and is retried', async () => {
		const {calls, execute} = scripted({ok: true, reportId: 'kyf-4'});
		const jobs = new MemoryJobRunner(execute);
		const s = spec();
		await jobs.start(s);
		// Simulate an eviction during attempt 1: the record says running, the runtime re-fires the alarm.
		const storage = jobs.storage(s.jobId);
		await storage.put('job', {...(await jobs.status(s.jobId))!, status: 'running', attempts: 1});
		await jobs.runDueAlarms();
		expect(await jobs.status(s.jobId)).toMatchObject({status: 'done', attempts: 2, reportId: 'kyf-4'});
		expect(calls).toHaveLength(1);

		const dead = new MemoryJobRunner(scripted().execute);
		const t = spec();
		await dead.start(t);
		await dead.storage(t.jobId).put('job', {...(await dead.status(t.jobId))!, status: 'running', attempts: MAX_JOB_ATTEMPTS});
		await dead.runDueAlarms();
		expect(await dead.status(t.jobId)).toMatchObject({
			status: 'failed',
			error: `Job failed after ${MAX_JOB_ATTEMPTS} attempt(s): The previous attempt stopped before finishing.`,
		});
	});

	it('a finished job is deleted 24 h after it ends', async () => {
		const jobs = new MemoryJobRunner(scripted({ok: true, reportId: 'kyf-5'}).execute);
		const s = spec();
		await jobs.start(s);
		await jobs.runDueAlarms();
		const done = (await jobs.status(s.jobId))!;
		expect(Date.parse(done.expiresAt!) - jobs.clock).toBe(JOB_TTL_MS);
		expect(jobs.storage(s.jobId).alarmAt).toBe(Date.parse(done.expiresAt!));

		await jobs.runDueAlarms(JOB_TTL_MS - 1);
		expect(await jobs.status(s.jobId)).toBeDefined();
		await jobs.runDueAlarms(JOB_TTL_MS);
		expect(await jobs.status(s.jobId)).toBeUndefined();
	});

	it('cancelling a queued job (also one waiting for a retry) marks it cancelled and schedules its cleanup', async () => {
		const {calls, execute} = scripted({ok: false, retryable: true, message: 'RPC down'});
		const jobs = new MemoryJobRunner(execute);
		const fresh = spec();
		await jobs.start(fresh);
		const cancelled = await jobs.machine(fresh.jobId).cancel();
		expect(cancelled).toMatchObject({status: 'cancelled', attempts: 0});
		expect(await jobs.status(fresh.jobId)).toEqual(cancelled);
		expect(Date.parse(cancelled!.expiresAt!) - jobs.clock).toBe(JOB_TTL_MS);
		expect(jobs.storage(fresh.jobId).alarmAt).toBe(Date.parse(cancelled!.expiresAt!));
		expect(calls).toHaveLength(0);

		const retrying = spec();
		await jobs.start(retrying);
		await jobs.runDueAlarms(0);
		expect(await jobs.status(retrying.jobId)).toMatchObject({status: 'queued', attempts: 1, lastError: 'RPC down'});
		const stopped = await jobs.machine(retrying.jobId).cancel();
		expect(stopped).toMatchObject({status: 'cancelled', attempts: 1});
		expect(stopped!.lastError).toBeUndefined();
		await jobs.runDueAlarms(RETRY_DELAYS_MS[0]);
		expect(await jobs.status(retrying.jobId)).toEqual(stopped);
		expect(calls).toHaveLength(1);
	});

	it('cancelling a finished job (done, failed or cancelled) does not change it', async () => {
		const jobs = new MemoryJobRunner(scripted({ok: true, reportId: 'kyf-6'}, {ok: false, retryable: false, message: 'nope'}).execute);
		const done = spec();
		await jobs.start(done);
		await jobs.runDueAlarms(0);
		const failed = spec();
		await jobs.start(failed);
		await jobs.runDueAlarms(0);
		const cancelled = spec();
		await jobs.start(cancelled);
		await jobs.machine(cancelled.jobId).cancel();

		for (const [s, status] of [[done, 'done'], [failed, 'failed'], [cancelled, 'cancelled']] as const) {
			const before = structuredClone((await jobs.status(s.jobId))!);
			const alarmAt = jobs.storage(s.jobId).alarmAt;
			expect(before.status).toBe(status);
			jobs.clock += 1000;
			expect(await jobs.machine(s.jobId).cancel()).toEqual(before);
			expect(await jobs.status(s.jobId)).toEqual(before);
			expect(jobs.storage(s.jobId).alarmAt).toBe(alarmAt);
		}
	});

	it('an alarm after cancel never runs the job; it only deletes the record once the 24 h are over', async () => {
		const {calls, execute} = scripted();
		const jobs = new MemoryJobRunner(execute);
		const s = spec();
		await jobs.start(s);
		const cancelled = await jobs.machine(s.jobId).cancel();

		await jobs.machine(s.jobId).alarm(); // e.g. the start alarm was already being delivered
		expect(await jobs.status(s.jobId)).toEqual(cancelled);
		await jobs.runDueAlarms(JOB_TTL_MS - 1);
		expect(await jobs.status(s.jobId)).toEqual(cancelled);
		await jobs.runDueAlarms(JOB_TTL_MS);
		expect(await jobs.status(s.jobId)).toBeUndefined();
		expect(calls).toHaveLength(0);
	});

	it('cancelling a job that does not exist returns undefined and stores nothing', async () => {
		const jobs = new MemoryJobRunner(scripted().execute);
		const id = spec().jobId;
		expect(await jobs.machine(id).cancel()).toBeUndefined();
		expect(await jobs.status(id)).toBeUndefined();
	});

	const transient = {ok: false as const, retryable: true, message: 'RPC down'};
	it.each([
		['succeeds', {ok: true as const, reportId: 'kyf-late'}],
		['fails permanently', {ok: false as const, retryable: false, message: 'nope'}],
		['fails transiently (no retry)', transient],
		['throws (no retry)', new Error('boom')],
	])('a job cancelled while it runs stays cancelled when the attempt then %s', async (_name, outcome) => {
		let calls = 0;
		const seen: boolean[] = [];
		let during: unknown;
		const jobs: MemoryJobRunner = new MemoryJobRunner(async (s, isCancelled) => {
			calls++;
			seen.push(await isCancelled());
			during = await jobs.machine(s.jobId).cancel();
			seen.push(await isCancelled());
			if (outcome instanceof Error) throw outcome;
			return outcome;
		});
		const s = spec();
		await jobs.start(s);
		await jobs.runDueAlarms(0);

		expect(seen).toEqual([false, true]);
		const record = (await jobs.status(s.jobId))!;
		expect(record).toEqual(during);
		expect(record).toMatchObject({status: 'cancelled', attempts: 1});
		expect(jobs.storage(s.jobId).alarmAt).toBe(Date.parse(record.expiresAt!));

		await jobs.runDueAlarms();
		expect(calls).toBe(1);
		await jobs.runDueAlarms(JOB_TTL_MS);
		expect(await jobs.status(s.jobId)).toBeUndefined();
	});

	it('a job cancelled during its last attempt is not turned into failed', async () => {
		let calls = 0;
		const jobs: MemoryJobRunner = new MemoryJobRunner(async s => {
			if (++calls === MAX_JOB_ATTEMPTS) await jobs.machine(s.jobId).cancel();
			return transient;
		});
		const s = spec();
		await jobs.start(s);
		await jobs.runDueAlarms();
		const record = (await jobs.status(s.jobId))!;
		expect(record).toMatchObject({status: 'cancelled', attempts: MAX_JOB_ATTEMPTS});
		expect(record.error).toBeUndefined();
	});

	it('JobRunner.cancel cancels one job only, and creates nothing for an unknown id', async () => {
		const {calls, execute} = scripted();
		const jobs = new MemoryJobRunner(execute);
		const a = spec();
		const b = spec();
		await jobs.start(a);
		await jobs.start(b);
		expect(await jobs.cancel(a.jobId)).toMatchObject({status: 'cancelled'});
		expect(await jobs.cancel(spec().jobId)).toBeUndefined();
		expect(jobs.objects.size).toBe(2);
		await jobs.runDueAlarms();
		expect((await jobs.status(a.jobId))!.status).toBe('cancelled');
		expect((await jobs.status(b.jobId))!.status).toBe('done');
		expect(calls).toEqual([b]);
	});
});
