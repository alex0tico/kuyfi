import {JobMachine, type JobExecutor, type JobRecord, type JobRunner, type JobSpec, type JobStorage} from '../src/core/jobs.js';

/** One Durable Object's storage: a key/value map plus a single pending alarm. */
export class MemoryJobStorage implements JobStorage {
	data = new Map<string, unknown>();
	alarmAt: number | undefined;
	async get(key: string) {
		// Clone, like a real storage read: callers never share the stored object.
		const v = this.data.get(key);
		return v === undefined ? undefined : structuredClone(v);
	}
	async put(key: string, value: unknown) {
		this.data.set(key, structuredClone(value));
	}
	async setAlarm(at: number) {
		this.alarmAt = at;
	}
	async deleteAll() {
		this.data.clear();
		this.alarmAt = undefined;
	}
}

/**
 * JobRunner with the Durable Object semantics the tools rely on: one storage
 * per job_id (idFromName), alarms fired by `runDueAlarms()` against a manual
 * clock, and optional failures of the first `start` calls (the "first request
 * to a new object failed" case).
 */
export class MemoryJobRunner implements JobRunner {
	objects = new Map<string, MemoryJobStorage>();
	clock = 0;
	startCalls = 0;
	failFirstStarts = 0;

	constructor(private readonly execute: JobExecutor) {}

	storage(jobId: string): MemoryJobStorage {
		let s = this.objects.get(jobId);
		if (!s) this.objects.set(jobId, (s = new MemoryJobStorage()));
		return s;
	}

	machine(jobId: string): JobMachine {
		return new JobMachine(this.storage(jobId), this.execute, () => this.clock);
	}

	async start(spec: JobSpec): Promise<JobRecord> {
		this.startCalls++;
		if (this.failFirstStarts > 0) {
			this.failFirstStarts--;
			throw new Error('Network connection lost.');
		}

		return this.machine(spec.jobId).start(spec);
	}

	async status(jobId: string): Promise<JobRecord | undefined> {
		return this.objects.has(jobId) ? this.machine(jobId).status() : undefined;
	}

	async cancel(jobId: string): Promise<JobRecord | undefined> {
		return this.objects.has(jobId) ? this.machine(jobId).cancel() : undefined;
	}

	/** Advances the clock as needed and fires alarms until none is due within `horizonMs`. */
	async runDueAlarms(horizonMs = 60_000): Promise<void> {
		const until = this.clock + horizonMs;
		for (;;) {
			const due = [...this.objects.entries()].filter(([, s]) => s.alarmAt !== undefined && s.alarmAt <= until).sort((a, b) => a[1].alarmAt! - b[1].alarmAt!);
			if (due.length === 0) return;
			const [jobId, s] = due[0]!;
			this.clock = Math.max(this.clock, s.alarmAt!);
			s.alarmAt = undefined;
			await this.machine(jobId).alarm();
		}
	}
}
