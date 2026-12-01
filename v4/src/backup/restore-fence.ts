// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `RestoreFence` (plan §5 Phase 5 S3c) — `modules/Backup/RestoreFence.php`, the catalog owner of a
// remote restore. The token is one `restore_marker` row (`run = 'fence'`), not the staged restore's
// lock row and not the object lease: a restore that has updated that row still owns it until its
// transaction commits, so a takeover cannot commit first, and a restore whose token is gone writes
// nothing at all.
//
// Every method is a statement list on a batch-only database, which is the only kind v4 has:
//
//   * `claim()` is **one** batch (v3: one transaction): the row is replaced, or not, as one unit. What
//     v3's `SQLITE_CLAIM_WAIT_MS` did — waiting up to 60 s for an open fence transaction instead of
//     dying on the connection's 5 s busy timeout — has no v4 subject: a claim here is one unit on a
//     backend that serialises it (D1's single writer, the Installation object's `transactionSync`,
//     rqlite's `?transaction`), so there is no second connection to wait for and no timeout to raise.
//   * `rejectUnless()` answers **statements**, not a check that throws: it has to run inside the
//     caller's unit to hold the row for that unit's duration, and in a plan-then-flush interface a
//     check is something you append, not something you call. `guard()` is the check alone, which is
//     what `RestoreStage::swap()` already takes as `?string $fence`.
// A caller that appends a fence check runs its unit through `runUnit()` (`src/db/guard.ts`), so the
// engine's refusal arrives as `GuardFailed` rather than as a driver error: v3's `run()` did the same
// translation on its side, and `RestoreStage::swap()` is the caller that has to.
//
//   * `assert(UnitOfWork)` has no v4 subject: there is no unit-of-work object (D31), and `guard()` is
//     what the swap and a settings write would both append. Named here rather than ported as a
//     wrapper that only calls `guard()`.
//
// `stamp()` is v3's: `Y-m-d H:i:s` and six hex digits, in UTC. It is not load-bearing here — v3
// needed the renewal to change the row so `affectedRows()` could count it, and v4's guard reads the
// row instead — but a reader comparing two `restore_marker` tables should see the same shape v3 wrote.

import { guard, runUnit } from "../db/guard";
import { type Sql, type Statement, statement } from "../db/sql";

/** The run of the fence row (v3's `RestoreFence::RUN`; a run id is 32 hex digits, never this). */
export const RUN = "fence";

/** v3's `stamp()`: whole seconds and six hex digits, so two renewals in one second still differ. */
const stamp = (): string => {
	const raw = crypto.getRandomValues(new Uint8Array(3));
	const hex = [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `${new Date().toISOString().slice(0, 19).replace("T", " ")}.${hex}`;
};

/** The committed takeover: replace the fence row in one batch. */
const claim = async (sql: Sql, token: string): Promise<void> => {
	await runUnit(sql, [
		statement("DELETE FROM restore_marker WHERE run = ?", [RUN]),
		statement("INSERT INTO restore_marker (run, sha256, applied_at) VALUES (?, ?, ?)", [RUN, token, stamp()]),
	]);
};

/**
 * Fail the caller's unit unless `token` still owns the fence: the renewal and the check, to append to
 * the unit that must not commit after a takeover.
 */
const rejectUnless = (token: string): readonly Statement[] => [
	statement("UPDATE restore_marker SET applied_at = ? WHERE run = ? AND sha256 = ?", [stamp(), RUN, token]),
	guard("NOT EXISTS (SELECT 1 FROM restore_marker WHERE run = 'fence' AND sha256 = ?)", [token]),
];

/** Give the fence up — only this token's own row. */
const release = async (sql: Sql, token: string): Promise<void> => {
	await runUnit(sql, [statement("DELETE FROM restore_marker WHERE run = ? AND sha256 = ?", [RUN, token])]);
};

/** The fence as one statement a unit appends: it fails unless `token` still owns it. */
const guardFor = (token: string): Statement =>
	guard("NOT EXISTS (SELECT 1 FROM restore_marker WHERE run = 'fence' AND sha256 = ?)", [token]);

export const RestoreFence = { RUN, claim, rejectUnless, release, guard: guardFor } as const;
