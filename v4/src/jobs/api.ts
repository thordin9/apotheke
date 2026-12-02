// Citations (D168/D172): every `modules/`, `app/Config` and `tests/` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `GET /api/v1/jobs/{id}` (plan §5 Phase 5 S6a, D241): v3's
// `modules/Auth/Controllers/Api/JobsController.php:20-32` — 24 lines, one method — ported.
//
// **Four causes collapse into one 404, on purpose.** A row that is not there, a type with no entry in
// `Services::jobPermissions()` (so a job type v3 never shows), an actor whose role lacks that entry's
// permission, and an actor who is neither the job's starter nor an admin all answer v3's
// `404 not_found` "Job not found." — the answer must not give a job's existence away. A guest is
// excluded from "mine" explicitly (`!$me['guest']`), so being the starter is not enough without a
// session; and v3's `admits()` (`CurrentUser.php:68-75`) is "not `anon`, and role `admin`", which
// keeps the anonymous admin of a sign-in-off install able to read any job while refusing the
// guest-browsing visitor.
//
// **A view is never served from a raw row.** v3 answers
// `Services::jobRecovery()->recover($job)->view()` — the row is reconciled against the manifest it
// names before it is shown, exactly as `accepted()` does for the 202 that minted its `Location`
// (`src/backup/restores-api.ts`). So a `running` row whose run died is repaired on this read, and the
// six fields are `Job::view()`'s: `id, type, status, progress, result, error`.
//
// Two deltas, named rather than hidden:
//
//   * `jobPermissions()` maps two types — `import.commit` → `import` and `restore.confirm` →
//     `restore` — and v4 has no import job yet (S5 owns CSV), so the first entry is the mapping v3
//     has, kept so a job type that arrives later is decided by the table rather than by a default.
//     A type in the table but with no row can still never be shown, because a row has to exist.
//   * recovery is constructed with the restore upload store, because `RestoreConfirmRecovery` is the
//     only recovery v4 has, as it is the only one v3 has (`Services::jobRecovery()`); for any other
//     type `recover()` returns the row untouched (recovery.ts's first branch).

import { allows } from "../auth/permission";
import { restoreStore } from "../backup/restores-api";
import type { Ctx } from "../http/filters";
import { json, problem } from "../http/problem";
import { type Job, JobQueue, view as jobView } from "./queue";
import { RestoreConfirmRecovery } from "./recovery";

/**
 * `Services::jobPermissions()` (`app/Config/Services.php:1492-1498`): the permission a user needs to
 * read a job of each type. A type not listed here is never shown.
 */
export const JOB_PERMISSIONS: Readonly<Record<string, string>> = {
	"import.commit": "import",
	"restore.confirm": "restore",
};

/** `CurrentUser::admits()`: an admin, but never nobody and never the guest-browsing visitor. */
export const admits = (actor: Ctx["actor"]): boolean =>
	actor !== null && !actor.anon && actor.role === "admin";

/** `JobsController::show()`: the job's view, for its starter or an admin holding its type's permission. */
export const apiJobShow = async (ctx: Ctx): Promise<Response> => {
	const job = await new JobQueue(ctx.session.sql).find(
		Number.parseInt(ctx.path.replace(/^\/api\/v1\/jobs\//, ""), 10),
	);
	const me = ctx.actor;
	const need = job === null ? null : (JOB_PERMISSIONS[job.type] ?? null);
	const mine = job !== null && me !== null && !me.guest && job.actor !== null && job.actor === me.username;
	if (job === null || need === null || !allows(me, need) || !(mine || admits(me))) {
		return problem(ctx.path, ctx.config.https, 404, "not_found", "Job not found.");
	}
	const queue = new JobQueue(ctx.session.sql);
	const shown: Job = await new RestoreConfirmRecovery(queue, restoreStore(ctx)).recover(job);
	return json(jobView(shown), 200, ctx.config.https);
};
