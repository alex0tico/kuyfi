import type {ContextConfig} from './context_config.js';
import type {GateSettings} from './gate.js';

/**
 * Asynchronous fuzz jobs. One job = one Durable Object (addressed by
 * idFromName(job_id)) whose storage holds a single JobRecord and whose alarm
 * runs the work. This module is the whole state machine; the Durable Object
 * only wires its storage and alarm to it, so the rules are testable in Node.
 *
 *   queued --alarm--> running --ok--> done
 *                        |--transient error, attempts left--> queued (retry alarm)
 *                        |--permanent error or no attempts left--> failed
 *   queued/running --cancel--> cancelled
 *
 * Cancelling does not stop an attempt already running: when it ends, its
 * outcome is dropped and the record stays cancelled.
 *
 * done/failed/cancelled records are deleted 24 h after they finish, like reports.
 */

export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/** Execution attempts per job (the first one included). */
export const MAX_JOB_ATTEMPTS = 3;
/** Wait before attempt 2 and before attempt 3. */
export const RETRY_DELAYS_MS = [5_000, 30_000] as const;
export const JOB_TTL_MS = 24 * 60 * 60 * 1000;

const JOB_ID = /^job-\d{8}T\d{6}Z-[0-9a-f]{12}$/;

export function isJobId(value: string): boolean {
	return JOB_ID.test(value);
}

export function newJobId(now: Date = new Date()): string {
	const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
	return `job-${stamp}-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/** Everything the job needs to run, fixed when it is queued (a context may expire before it runs). */
export interface JobSpec {
	jobId: string;
	owner: string;
	contractId: string;
	maxVectors: number;
	seed?: number;
	context?: ContextConfig;
	contextId?: string;
	/** What gate was asked to count, defaults already applied. Absent in jobs queued before it existed. */
	gate?: GateSettings;
}

export interface JobRecord {
	spec: JobSpec;
	status: JobStatus;
	/** Execution attempts started so far. */
	attempts: number;
	createdAt: string;
	updatedAt: string;
	/** Set when done. */
	reportId?: string;
	/** Set when failed: the final, user-facing reason. */
	error?: string;
	/** Reason the last attempt failed while a retry is still pending. */
	lastError?: string;
	/** When a finished record is deleted. */
	expiresAt?: string;
}

/** Result of one execution attempt. Permanent failures (retryable: false) are not retried. */
export type AttemptOutcome = {ok: true; reportId: string} | {ok: false; retryable: boolean; message: string};

/** Runs one attempt. `isCancelled` reads the stored record, so the attempt can avoid keeping results nobody will get. */
export type JobExecutor = (spec: JobSpec, isCancelled: () => Promise<boolean>) => Promise<AttemptOutcome>;

/** The slice of Durable Object storage the machine uses. */
export interface JobStorage {
	get(key: string): Promise<unknown>;
	put(key: string, value: unknown): Promise<void>;
	setAlarm(scheduledTime: number): Promise<void>;
	deleteAll(): Promise<void>;
}

/** How tools reach jobs: Durable Objects in production, in memory in tests. */
export interface JobRunner {
	/** Idempotent: starting an existing job returns it unchanged and never runs it twice. */
	start(spec: JobSpec): Promise<JobRecord>;
	status(jobId: string): Promise<JobRecord | undefined>;
	/** JobMachine.cancel() for one job; undefined if there is no such job. It does not check the owner: callers must. */
	cancel(jobId: string): Promise<JobRecord | undefined>;
}

const KEY = 'job';

const isFinished = (status: JobStatus) => status === 'done' || status === 'failed' || status === 'cancelled';

export class JobMachine {
	constructor(
		private readonly storage: JobStorage,
		private readonly execute: JobExecutor,
		private readonly now: () => number = () => Date.now(),
	) {}

	private iso(): string {
		return new Date(this.now()).toISOString();
	}

	async status(): Promise<JobRecord | undefined> {
		return (await this.storage.get(KEY)) as JobRecord | undefined;
	}

	async start(spec: JobSpec): Promise<JobRecord> {
		const existing = await this.status();
		if (existing) return existing;
		const at = this.iso();
		const record: JobRecord = {spec, status: 'queued', attempts: 0, createdAt: at, updatedAt: at};
		await this.storage.put(KEY, record);
		await this.storage.setAlarm(this.now());
		return record;
	}

	/**
	 * Cancels a job that has not finished; its pending alarm becomes the cleanup
	 * alarm. A finished job (done, failed or already cancelled) is returned unchanged.
	 */
	async cancel(): Promise<JobRecord | undefined> {
		const record = await this.status();
		if (!record || isFinished(record.status)) return record;
		record.status = 'cancelled';
		delete record.lastError;
		await this.finish(record);
		return record;
	}

	async alarm(): Promise<void> {
		const record = await this.status();
		if (!record) return;
		if (isFinished(record.status)) {
			// Cleanup alarm: the finished record has outlived its 24 h.
			if (record.expiresAt && this.now() >= Date.parse(record.expiresAt)) await this.storage.deleteAll();
			return;
		}

		if (record.status === 'running') {
			// The previous attempt never recorded an outcome: the runtime stopped it
			// (eviction, crash) and re-ran the alarm. It counts as a failed attempt.
			const message = 'The previous attempt stopped before finishing.';
			if (record.attempts >= MAX_JOB_ATTEMPTS) return this.finishFailed(record, `Job failed after ${record.attempts} attempt(s): ${message}`);
			record.lastError = message;
		}

		record.status = 'running';
		record.attempts++;
		record.updatedAt = this.iso();
		await this.storage.put(KEY, record);

		let outcome: AttemptOutcome;
		try {
			outcome = await this.execute(record.spec, async () => (await this.status())?.status === 'cancelled');
		} catch {
			outcome = {ok: false, retryable: true, message: 'Unexpected error while running the job.'};
		}

		// cancel() may have run while the attempt did: the copy in `record` is stale.
		const current = await this.status();
		if (!current || current.status === 'cancelled') return;

		if (outcome.ok) {
			record.status = 'done';
			record.reportId = outcome.reportId;
			delete record.lastError;
			return this.finish(record);
		}

		if (!outcome.retryable) return this.finishFailed(record, outcome.message);
		if (record.attempts >= MAX_JOB_ATTEMPTS) {
			return this.finishFailed(record, `Job failed after ${record.attempts} attempt(s): ${outcome.message}`);
		}

		record.status = 'queued';
		record.lastError = outcome.message;
		record.updatedAt = this.iso();
		await this.storage.put(KEY, record);
		await this.storage.setAlarm(this.now() + RETRY_DELAYS_MS[record.attempts - 1]!);
	}

	private async finishFailed(record: JobRecord, error: string): Promise<void> {
		record.status = 'failed';
		record.error = error;
		delete record.lastError;
		return this.finish(record);
	}

	private async finish(record: JobRecord): Promise<void> {
		record.updatedAt = this.iso();
		record.expiresAt = new Date(this.now() + JOB_TTL_MS).toISOString();
		await this.storage.put(KEY, record);
		await this.storage.setAlarm(Date.parse(record.expiresAt));
	}
}
