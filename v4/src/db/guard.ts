// The unit-of-work guard (plan §5 Phase 5 S3c): `uow_guard`, the one table a batch writes to when it
// has to *abort*. SQLite has no statement that raises an error on a condition, so a rule that must
// fail a unit is expressed as an insert that cannot succeed — `ok` is `INTEGER NOT NULL`, and the
// insert selects `NULL` only when the condition it guards is broken. The engine then raises a NOT
// NULL failure, and because `Sql.batch()` is one transaction on every backend (D1's `batch`, the
// Installation object's `transactionSync`, rqlite's `?transaction`), the whole unit rolls back.
//
// v3 wrote the same guard (`RestoreStage::held()`, `RestoreFence::guard()`) and read the failure as
// `WriteFailed` with `BatchExecutor::GUARD_FAILED`. v4 has no such exemption; the failure arrives as
// the driver's own error, so this module is where it is recognised and turned into one type:
//
//   * the fingerprint is the engine's message, `NOT NULL constraint failed: uow_guard.ok`, which is
//     identical on the three backends (`D1_ERROR: …` on D1, plain on the DO and on rqlite). Measured
//     here on the Installation object's driver, which is the one this suite runs (§10.1):
//     `NOT NULL constraint failed: uow_guard.ok: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_NOTNULL)`.
//     Nothing else writes `uow_guard`, and it has one column, so the message cannot be mistaken for
//     another failure.
//   * the whole unit is rolled back, so a caller may treat `GuardFailed` as "nothing was written" —
//     which is not true of an arbitrary driver error.
//
// `guard()` takes the *complaint* as its SQL: `WHERE <complaint>` is what must find nothing for the
// unit to proceed. Writing the polarity at every call site is deliberate — v3's two guards are one
// `NOT EXISTS` and one count mismatch, and a helper with a boolean would hide which.

import type { Sql, Statement } from "./sql";

/** The one table a guard writes to; `0031 unit_of_work` creates it. */
export const GUARD_TABLE = "uow_guard";

/** A unit that a guard refused. Nothing was written: the batch is one transaction on every backend. */
export class GuardFailed extends Error {
	constructor(readonly engineMessage: string) {
		super(
			`the unit of work was refused by its guard (${GUARD_TABLE}); nothing was written: ${engineMessage}`,
		);
		this.name = "GuardFailed";
	}
}

/** True when `error` is the engine's NOT NULL failure on the guard's one column. */
export const isGuardFailure = (error: unknown): boolean =>
	error instanceof Error && /NOT NULL constraint failed: uow_guard\.ok/i.test(error.message);

/**
 * One guard statement: the unit aborts when `complaint` matches anything.
 *
 *   guard("NOT EXISTS (SELECT 1 FROM restore_marker WHERE run = ? AND sha256 = ?)", [LOCK, token])
 *   guard("(SELECT COUNT(*) FROM apotheke_stage_items) <> ?", [rows])
 */
export const guard = (complaint: string, params: readonly unknown[] = []): Statement => ({
	sql: `INSERT INTO ${GUARD_TABLE} (ok) SELECT NULL WHERE ${complaint}`,
	params,
});

/**
 * Run `statements` as one unit, translating a guard's failure into `GuardFailed`. Any other error is
 * the caller's to deal with and is rethrown untouched.
 */
export const runUnit = async (sql: Sql, statements: readonly Statement[]): Promise<void> => {
	try {
		await sql.batch(statements);
	} catch (error) {
		if (isGuardFailure(error)) {
			throw new GuardFailed((error as Error).message);
		}
		throw error;
	}
};
