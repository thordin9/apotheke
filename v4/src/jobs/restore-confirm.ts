// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The restore.confirm job (plan §5 Phase 5 S4, D228/D240): v3's
// `modules/Backup/Jobs/RestoreConfirmJob.php` — 91 lines — ported.
//
// One attempt: the upload's manifest is the record of whether the restore ran, and a second attempt
// would only read that record (`ONCE = 1`). v3 confirms inside the request only when the staged
// executor has a connection (`asynchronous()` is `$staged !== null && $staged->connection() === null`);
// `Sql` has no `connection()` at all (`src/db/sql.ts:5-7`), so on every backend v4 ships this job *is*
// the confirm path and the controller answers 202 (D228).
//
// **`asynchronous()` has no argument here, and that is the port.** v3's question — "can this database
// run an interactive transaction?" — is answered once, by the interface: there is no `connection()`,
// so the answer is always yes. The function is kept (and asserted) because the route's branch is v3's
// shape and because a future synchronous executor would have to change this line rather than discover
// the assumption.

import { UserError } from "../auth/users";
import type { Manifest, RestoreUploads } from "../backup/restores";
import type { ZipSource } from "../backup/zip-read";
import { type Job, JobFailed, JobInterrupted } from "./queue";
import type { JobContext } from "./runner";

/** `RestoreConfirmJob::TYPE`: the same string as `JobQueue::ONE_ACTIVE_TYPE`, by construction. */
export const TYPE = "restore.confirm";

/** `RestoreConfirmJob::ONCE`: one attempt. A lost lease does not start another restore. */
export const ONCE = 1;

/** `RestoreConfirmJob::resultOf()`: the five keys, from a live answer or a manifest's kept result. */
export const resultOf = (out: Record<string, unknown>): Record<string, unknown> => ({
	restored: true,
	tables:
		typeof out.tables === "object" && out.tables !== null && !Array.isArray(out.tables) ? out.tables : {},
	photos: Number.isInteger(out.photos) ? out.photos : 0,
	warnings: Array.isArray(out.warnings) ? out.warnings : [],
	token_cleared: out.token_cleared === true,
});

/** `RestoreConfirmJob::asynchronous()`: always, on this database interface (see the header). */
export const asynchronous = (): boolean => true;

/** `RestoreConfirmJob::payload()`: the triple the dedupe key and the worker both need. */
export const payload = (upload: string, owner: string, settings: boolean): Record<string, unknown> => ({
	upload,
	owner,
	settings,
});

/** What the handler needs: the store, and the restore itself (S3d's `restore()`, wired by the caller). */
export interface ConfirmDependencies {
	readonly uploads: RestoreUploads;
	/** `Restorer::restore()`: the archive, its settings decision, the run marker and the activity account. */
	readonly restore: (
		zip: ZipSource,
		manifest: Manifest,
		options: { readonly settings: boolean; readonly upload: string; readonly by: string | null },
	) => Promise<Record<string, unknown>>;
}

/**
 * `RestoreConfirmJob::run()`: validate the triple, checkpoint `{done:0,total:1}` before any work, and
 * let the upload's own `confirm()` protocol decide whether the restore happens at all. A `UserError`
 * from the store becomes `JobFailed` with its message — the client sees that sentence, not a 500.
 */
export const run = async (
	job: Job,
	context: JobContext,
	deps: ConfirmDependencies,
): Promise<Record<string, unknown>> => {
	const upload = job.payload.upload;
	const owner = job.payload.owner;
	const settings = job.payload.settings;
	if (typeof upload !== "string" || typeof owner !== "string" || typeof settings !== "boolean") {
		throw new JobFailed("Restore not found.");
	}
	if (context.stopRequested()) {
		await context.checkpoint({ done: 0, total: 1 });
		throw new JobInterrupted(`restore ${upload}: stopped`);
	}
	await context.checkpoint({ done: 0, total: 1 });
	let out: Record<string, unknown>;
	try {
		// `asOwner()`: a worker has no session and no cookie, so the payload carries the owner key the
		// request took its decision with. `settings` travels for the same reason: the permission was
		// decided at request time, and there is no current user here to ask (`N-443`).
		out = await deps.uploads.asOwner(owner).confirm(
			upload,
			(zip, manifest) => deps.restore(zip, manifest, { settings, upload, by: job.actor }),
			async () => {
				// The heartbeat, inside the restore: one checkpoint renews the lease for every step
				// the restore takes between two of them.
				await context.checkpoint({ done: 0, total: 1 });
			},
		);
	} catch (error) {
		if (error instanceof UserError) {
			throw new JobFailed(error.message);
		}
		throw error;
	}
	await context.checkpoint({ done: 1, total: 1 });
	return resultOf(out);
};

/** The handler object `JobRunner` takes. */
export const handler = (deps: ConfirmDependencies) => ({
	run: (job: Job, context: JobContext): Promise<Record<string, unknown>> => run(job, context, deps),
});
