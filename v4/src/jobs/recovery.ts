// Citations (D168/D172): every `modules/` and `tests/Modules` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// `RestoreConfirmRecovery` (plan §5 Phase 5 S4, D240/D242): v3's
// `modules/Backup/Jobs/RestoreConfirmRecovery.php` — 78 lines — ported.
//
// **What recovery does that the job does not: it never runs a restore.** It rewrites the *job row* to
// agree with the *manifest*, which v3 treats as the record of truth, and it runs before a claim and
// before a job view is answered. That is what makes an alarm's at-least-once delivery safe: a run is
// finished when `complete()` says so, and a run that died without saying so is repaired from what the
// upload itself says happened.
//
// Five branches, in v3's order (`:34-:69`): `done`/`queued` untouched; `failed` with any error other
// than `EXPIRED_ERROR` untouched; the manifest read as the payload's owner — 409 (upload locked) →
// `resumeExpired`, 404 → `closeExpired(NOT_FOUND)`; then by status: `restored` →
// `replaceWithOutcome(resultOf(kept result))` without restoring, `failed`/`interrupted` →
// `replaceWithOutcome(result.error ?? 'The restore failed.')`, `ready` → `requeueExpiredLease`,
// anything else (`uploading`, `applying`) → `resumeExpired`.

import { UserError } from "../auth/users";
import { NOT_FOUND, type RestoreUploads } from "../backup/restores";
import { EXPIRED_ERROR, type Job, type JobQueue, ONE_ACTIVE_TYPE } from "./queue";
import { resultOf } from "./restore-confirm";

/** `Core\Jobs\JobRecovery`: reconciliation of rows whose run died. */
export interface JobRecovery {
	recover(job: Job): Promise<Job>;
	sweep(queue: JobQueue): Promise<void>;
}

export class RestoreConfirmRecovery implements JobRecovery {
	constructor(
		private readonly queue: JobQueue,
		private readonly uploads: RestoreUploads,
	) {}

	async recover(job: Job): Promise<Job> {
		if (job.type !== ONE_ACTIVE_TYPE || job.status === "done" || job.status === "queued") {
			return job;
		}
		if (job.status === "failed" && job.error !== EXPIRED_ERROR) {
			return job;
		}
		const upload = job.payload.upload;
		const owner = job.payload.owner;
		if (typeof upload !== "string" || typeof owner !== "string") {
			return job;
		}
		let manifest: Awaited<ReturnType<RestoreUploads["get"]>>;
		try {
			manifest = await this.uploads.asOwner(owner).get(upload);
		} catch (error) {
			if (error instanceof UserError) {
				if (error.status === 409) {
					return await this.queue.resumeExpired(job);
				}
				if (error.status === 404) {
					return (await this.queue.closeExpired(job, NOT_FOUND)) ?? (await this.queue.find(job.id)) ?? job;
				}
			}
			return job;
		}
		const status = manifest.status;
		if (status === "restored") {
			const kept = typeof manifest.result === "object" && manifest.result !== null ? manifest.result : {};
			return await this.queue.replaceWithOutcome(job, null, resultOf(kept));
		}
		if (status === "failed" || status === "interrupted") {
			const kept =
				typeof manifest.result === "object" && manifest.result !== null ? manifest.result.error : null;
			const error = typeof kept === "string" && kept !== "" ? kept : "The restore failed.";
			return await this.queue.replaceWithOutcome(job, error, null);
		}
		if (status === "ready") {
			return (await this.queue.requeueExpiredLease(job)) ?? (await this.queue.find(job.id)) ?? job;
		}
		return await this.queue.resumeExpired(job);
	}

	async sweep(queue: JobQueue): Promise<void> {
		for (const job of await queue.needsReconcile(ONE_ACTIVE_TYPE)) {
			await this.recover(job);
		}
	}
}
