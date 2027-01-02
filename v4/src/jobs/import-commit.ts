// Citations (D168/D172): every `modules/` and `app/Config` path below is read at `5d65939e^`, the last
// commit before the PHP app was retired.
//
// The import job (plan §5 Phase 5 S5c-2, D508): v3's
// `modules/ImportExport/Jobs/ImportCommitJob.php` — 31 lines — ported. It is one handler and no
// policy: the request that queues it has already decided the mapping, the options and whether the
// file may go in at all (`apiImportCommit`); the job re-reads the import and runs
// `Imports::commitRows()` per line with the marker (D497).
//
// **v3's `$context` is passed through, not synthesised.** `commitRows()`'s checkpoint is also its
// lease renewal, and its stop request is what lets a worker hand a half-run back to `queued` — the
// state `ImportJobTest::testAJobStoppedHalfWayResumesToTheSameState` asserts. A handler that ran
// without a context would import the whole file in one turn, which is what the HTML page already does
// (`Imports::commit()` calls `commitRows($imp, null)`), and not what this route is for.
//
// **The worker has no session, and v3's service had none either**: `Services::imports()` answers a
// null actor under `PHP_SAPI === 'cli'`, and `admin` is `CurrentUser::admits()`, false with no
// account. So the instance this handler builds has `actor: null, admin: false, guest: false` — the
// same three values `importsFor()` gives a signed-out request; `mine()` is never asked, because the
// request that queued the job asked it.
//
// The `import_id` cast is `(int)($job->payload['import_id'] ?? 0)`: the payload is written by this
// application and never by a client, so the cast only has to survive a hand-edited row.

import type { Sql } from "../db/sql";
import { Imports, importSettings } from "../import-export/imports";
import type { Blobs } from "../platform/blobs";
import { type Clock, systemClock } from "../platform/clock";
import type { AppConfig } from "../platform/config";
import { type Job, JobFailed } from "./queue";
import type { Handler, JobContext } from "./runner";

/** `ImportCommitJob::TYPE`. */
export const IMPORT_COMMIT_TYPE = "import.commit";

/** The three things the alarm's wiring carries (`trigger.ts`'s `Wiring`, structurally). */
export interface ImportCommitDeps {
	readonly sql: Sql;
	readonly blobs: Blobs;
	readonly config: AppConfig;
	/** The worker's clock: v3's CLI reads the wall clock (`new Clock()` in `Services::imports()`),
	 * and a test pins it the way `gen-*` pins the request path. */
	readonly clock?: Clock;
}

/** `(int)$v`: a leading integer, and 0 for anything else. */
const castInt = (v: unknown): number => {
	const text = typeof v === "number" ? String(v) : typeof v === "string" ? v : "";
	const m = /^[+-]?[0-9]+/.exec(text.trim());
	return m === null ? 0 : Number(m[0]);
};

/** `Services::imports()` under the CLI: the same class, no account. */
export const importsForJob = async (deps: ImportCommitDeps): Promise<Imports> => {
	const { createMissing, zone } = await importSettings(deps.sql);
	return new Imports({
		fileLimit: deps.config.limits?.import_file_bytes?.hard,
		sql: deps.sql,
		blobs: deps.blobs,
		now: (deps.clock ?? systemClock).now(),
		zone,
		createMissing,
		actor: null,
		admin: false,
		guest: false,
	});
};

/** `ImportCommitJob`: `Imports::commitRows()` for the import in its payload. */
export const handler = (deps: ImportCommitDeps): Handler => ({
	async run(job: Job, context: JobContext): Promise<Record<string, unknown>> {
		const imports = await importsForJob(deps);
		const imp = await imports.get(castInt(job.payload.import_id));
		if (imp === null) {
			throw new JobFailed("Import not found.");
		}
		return { ...(await imports.commitRows(imp, context)) };
	},
});
