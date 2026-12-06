// Citations (D168/D172): every `modules/` and `tests/Modules` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// The trigger (plan §5 Phase 5 S4, D240): the job row lives in the `jobs` table, and the Installation
// DO's alarm is only what makes something look at it. v3 ran `php spark jobs:work` in a container and
// kept a lease because several workers polled the same table; a v4 installation has one alarm, one
// object and `blockConcurrencyWhile`, so the lease is a crash detector rather than mutual exclusion —
// and the row is still read back by `accepted()` on the request path, which is why the row did not move
// into DO storage (D12 keeps the DO off that path).
//
// **An alarm is at-least-once delivery, not a completion guarantee.** The object can die between the
// enqueue and the alarm, or between the alarm and `complete()`; `RestoreConfirmRecovery` is what makes
// that safe, and it is safe only because the manifest — not the job row — is the record of truth
// (`recovery.ts`). So the runner sweeps before it claims, and the alarm asks for another alarm only
// while something is still due.

import { env } from "cloudflare:workers";
import { actorNamed } from "../auth/permission";
import { restore } from "../backup/restore-apply";
import { settingsFor } from "../backup/restore-settings";
import { effectiveChunk, RestoreUploads } from "../backup/restores";
import { KNOWN_VERSIONS } from "../db/migrations";
import { type Sql, statement } from "../db/sql";
import { type Blobs, INSTALLATION_ID, R2Blobs } from "../platform/blobs";
import { type AppConfig, loadConfig } from "../platform/config";
import { IMPORT_COMMIT_TYPE, handler as importCommitHandler } from "./import-commit";
import { JobQueue } from "./queue";
import { RestoreConfirmRecovery } from "./recovery";
import { type ConfirmDependencies, handler as confirmHandler } from "./restore-confirm";
import { type Handler, JobRunner } from "./runner";

/** What the wiring needs: a database, the bucket, and the installation's configuration. */
export interface Wiring {
	readonly sql: Sql;
	readonly blobs: Blobs;
	readonly config: AppConfig;
}

/** The store a worker uses: `RestoreUploads` over the same prefix the routes write. */
export const uploadsFor = (wiring: Wiring): RestoreUploads => {
	const requestMax = wiring.config.uploads.maxMb * 1_048_576;
	return new RestoreUploads(wiring.blobs, {
		chunkBytes: effectiveChunk(wiring.config.uploads.restoreChunkKb * 1024, requestMax),
		maxBytes: wiring.config.uploads.restoreMaxMb * 1_048_576,
		maxOpen: wiring.config.uploads.restoreMaxUploads,
		// Never asked: every call here goes through `asOwner()` with the payload's key (`recovery.ts`,
		// `restore-confirm.ts`). A worker has no session and must not acquire one.
		owner: async () => "",
	});
};

/** `Restorer::columns()`, from the live schema, with v3's guard on the interpolation. */
export const columnsOf =
	(sql: Sql) =>
	async (table: string): Promise<readonly string[]> => {
		if (!/^[a-z_]+$/.test(table)) {
			return [];
		}
		return (await sql.all(statement(`PRAGMA table_info(${table})`))).map((row) => String(row.name));
	};

/**
 * The handlers an alarm runs: v3's `Services::jobHandlers()` (`app/Config/Services.php:1482-1484`),
 * which maps the same two types. The import job takes the wiring, not a built `Imports`: it reads the
 * timezone and `import_create_missing` when it runs, as `Services::imports()` is built when the
 * container first asks for it.
 */
export const handlersFor = (deps: ConfirmDependencies, wiring: Wiring): Record<string, Handler> => ({
	"restore.confirm": confirmHandler(deps),
	[IMPORT_COMMIT_TYPE]: importCommitHandler(wiring),
});

/** A queue on a wiring's database, with the wall clock. */
export const queueFor = (sql: Sql): JobQueue => new JobQueue(sql);

/** One runner over a wiring, with recovery wired in — what `Installation::alarm()` and its tests use. */
export const runnerFor = (wiring: Wiring, owner: string, deps: ConfirmDependencies): JobRunner => {
	const queue = queueFor(wiring.sql);
	const recovery = new RestoreConfirmRecovery(queue, deps.uploads);
	return new JobRunner(queue, handlersFor(deps, wiring), owner, { recovery });
};

/** The next alarm this installation needs, or null when nothing is left to run. */
export const nextAlarm = async (sql: Sql, now: number): Promise<number | null> => {
	const rows = await sql.all(statement("SELECT MIN(run_after) AS due FROM jobs WHERE status = 'queued'"));
	const due = rows[0]?.due;
	if (due === null || due === undefined) {
		return null;
	}
	const at = Date.parse(`${String(due).replace(" ", "T")}Z`);
	return Number.isNaN(at) ? now + 1_000 : Math.max(at, now + 1_000);
};

/**
 * Ask the installation's DO to look at the queue. Awaited by the request that enqueued, so the alarm
 * is set by the time the 202 is answered; an object that cannot be reached is not an error here — the
 * row is already committed and the next enqueue, view or alarm finds it.
 */
export const wake = async (delayMs = 0): Promise<void> => {
	const stub = env.INSTALLATION.get(env.INSTALLATION.idFromName(INSTALLATION_ID)) as unknown as {
		wake?: (ms: number) => Promise<void>;
	};
	await stub.wake?.(delayMs);
};

/** This deployment's bucket and configuration (`R2Blobs` under `INSTALLATION_ID`, as the routes build it). */
export const defaultWiring = (sql: Sql): Wiring => ({
	sql,
	blobs: new R2Blobs(env.BLOBS, INSTALLATION_ID),
	config: loadConfig(env),
});

/** The confirm job's dependencies, wired the way both the alarm and the request path wire them. */
export const confirmDeps = (wiring: Wiring): ConfirmDependencies => ({
	uploads: uploadsFor(wiring),
	restore: async (zip, manifest, options) => {
		// `Restorer::restore($zip, $settings, $run = the upload's id, …, $by = the job's actor)`: the
		// archive's digest is the `fingerprint` `confirm()` wrote before it applied (N-1594), which is
		// the same value v3 read with `hash_file('sha256', $zipPath)` at `:456`.
		const out = await restore(
			zip,
			{
				sql: wiring.sql,
				known: KNOWN_VERSIONS,
				columns: columnsOf(wiring.sql),
				media: { data: wiring.blobs, originals: null },
				// S3f-a: a worker has no session, but the job row names the account that asked
				// (`restores-api.ts` enqueues `actorName(ctx)`), so the requester's authority is
				// resolved here — when the job runs, against the role the account has now — rather
				// than snapshotted at enqueue. v3's self-host had this authority by confirming inside
				// the request; an unknown account, or one no longer an admin, is v3's silent branch
				// and the sign-in section's keys stay (`settings/service.ts:342`).
				settings: settingsFor(wiring.sql, () => actorNamed(wiring.sql, options.by)),
			},
			{
				settings: options.settings,
				run: options.upload,
				sha256: manifest.fingerprint ?? manifest.sha256 ?? "",
				by: options.by,
			},
		);
		return { ...out };
	},
});
