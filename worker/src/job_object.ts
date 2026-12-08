import { DurableObject } from "cloudflare:workers";
import { JobMachine, type JobRecord, type JobRunner, type JobSpec } from "./core/jobs";
import { countOne, type QuotaCounter, type QuotaState } from "./core/storage";
import { executeFuzzJob, parseSubrequestBudget } from "./tools";

/**
 * One asynchronous fuzz job (SQLite-backed Durable Object, addressed by
 * idFromName(job_id)). A thin shell: storage and alarm are handed to
 * JobMachine, which holds every rule. The run happens in alarm(), so it has
 * its own invocation and subrequest budget, apart from the MCP request.
 *
 * Instances named "quota:..." never hold a job: they count one user's calls.
 * They share this class so that no new Durable Object migration is needed.
 */
export class FuzzJob extends DurableObject<Env> {
	private machine(): JobMachine {
		const storage = this.ctx.storage;
		const budget = parseSubrequestBudget((this.env as { SUBREQUEST_BUDGET?: string }).SUBREQUEST_BUDGET);
		return new JobMachine(
			{
				get: (key) => storage.get(key),
				put: (key, value) => storage.put(key, value),
				setAlarm: (at) => storage.setAlarm(at),
				deleteAll: () => storage.deleteAll(),
			},
			(spec, isCancelled) => executeFuzzJob({ kv: this.env.OAUTH_KV, ...(budget === undefined ? {} : { subrequestBudget: budget }) }, spec, isCancelled),
		);
	}

	start(spec: JobSpec): Promise<JobRecord> {
		return this.machine().start(spec);
	}

	status(): Promise<JobRecord | undefined> {
		return this.machine().status();
	}

	cancel(): Promise<JobRecord | undefined> {
		return this.machine().cancel();
	}

	/**
	 * Adds one call to this hour's count. No other request is delivered between
	 * the storage read and write, so parallel calls cannot overtake the limit.
	 */
	take(hour: string, limit: number): Promise<number | null> {
		const storage = this.ctx.storage;
		return countOne(
			() => storage.get<QuotaState>("quota"),
			(state) => storage.put("quota", state),
			hour,
			limit,
		);
	}

	async alarm(): Promise<void> {
		// JobMachine never throws out of an attempt: retries are its own, bounded ones,
		// not the runtime's automatic alarm retries.
		await this.machine().alarm();
	}
}

/** Production JobRunner: one Durable Object per job_id. */
export function durableJobRunner(namespace: DurableObjectNamespace<FuzzJob>): JobRunner {
	const stub = (jobId: string) => namespace.get(namespace.idFromName(jobId));
	return {
		start: async (spec) => (await stub(spec.jobId).start(spec)) as JobRecord,
		status: async (jobId) => (await stub(jobId).status()) as JobRecord | undefined,
		cancel: async (jobId) => (await stub(jobId).cancel()) as JobRecord | undefined,
	};
}

/** Production QuotaCounter: one Durable Object per user and bucket. */
export function durableQuota(namespace: DurableObjectNamespace<FuzzJob>): QuotaCounter {
	return {
		take: (owner, bucket, hour, limit) => namespace.get(namespace.idFromName(`quota:${bucket}:${owner}`)).take(hour, limit),
	};
}
