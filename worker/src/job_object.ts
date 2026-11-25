import { DurableObject } from "cloudflare:workers";

/**
 * ROLLBACK BUILD ONLY. Production applied migration v1 (new_sqlite_classes:
 * ["FuzzJob"]) with the async-jobs release, and Cloudflare cannot roll back
 * across a Durable Object class change: any later deploy must still export
 * this class. This build restores the pre-jobs tools and keeps FuzzJob as an
 * unused shell. fuzz_contract has no async here and get_status does not exist,
 * so nothing creates new jobs.
 */
export class FuzzJob extends DurableObject<Env> {
	/**
	 * A job queued by the newer release may still have an alarm pending. It is
	 * not run here: its record is deleted and no alarm is set again, so it ends
	 * instead of failing and being retried by the runtime.
	 */
	async alarm(): Promise<void> {
		await this.ctx.storage.deleteAll();
	}
}
