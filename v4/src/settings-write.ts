// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The settings table's write half (plan §5 Phase 2 S2.1, D267) — a port of
// `modules/Settings/SettingsRepository.php`'s `replace()` `:81` and `rewrite()` `:97`, and the fresh
// `rows(true)` read `:48` they share. It is sequenced here because S6b.2's ops lease is a guarded
// rewrite of one `settings` row (`modules/Backup/OpsBackups.php:119`), and v4 has only ever read the
// table (`src/settings.ts`, `src/db/settings-schema.ts`) or written it in one-off statements
// (`src/db/seed.ts:118`, `src/auth/roles.ts:266`).
//
// What is *not* ported, named rather than dropped:
//
//   * `inTransaction()` `:68` — it reports `transDepth`, and v4's `Sql` has no transaction to be
//     inside of: a write unit is one `batch()` (§10.2, D228). Nothing could call it.
//   * the `ReadCache` `:30`/`:64` — v4 reads settings once per request without a cache
//     (`src/settings.ts:117`), so `rows()` here always reads the table and there is no `fresh` flag
//     to pass: fresh is the only mode, and the case that pins it says so.
//   * `accountRoles()` `:122` and `userCount()` `:144` — the role list is `src/auth/roles.ts` and the
//     account count is a query in `src/settings.ts:134`; neither belongs to a settings *write*.
//
// The decisions that are v3's, kept:
//
//   * **an empty map writes nothing at all** (`:83` returns before any unit of work), so `replace()`
//     with no entries sends no statement — not even an empty batch.
//   * **read fresh, guard, then write** (`:100-107`): the plan is given the rows as they are now, the
//     guard runs before any write, and each planned name is `DELETE`d and then `INSERT`ed — delete
//     first, per key, because that is what makes a stale row with a different value impossible to
//     keep (`:105-106`).
//   * **a refusal is not a failure**: a `UserError` or a `LeaseDenied` leaves the unit unchanged, and
//     v4's `GuardFailed` does too — see the delta below. Anything else is v3's one sentence
//     (`WriteFailed`, `:112`), because a driver's own text never reaches a page.

import { UserError } from "./auth/users";
import { GuardFailed, runUnit } from "./db/guard";
import { type Sql, type Statement, statement } from "./db/sql";
import { LeaseDenied } from "./platform/lease";

/** v3's `WriteFailed` message: the only text a failed settings write may surface. */
export const SAVE_FAILED = "Could not save the settings.";

/** The raw rows: `name` => JSON value, exactly as the table stores them (`:46`). */
export type Rows = Readonly<Record<string, string>>;

/** `rewrite()`'s `$plan`: the rows as they are now, the rows to write (`:93`). */
export type Plan = (rows: Rows) => Rows;

/** What a guard may contribute to the unit: statements executed before its writes. */
type GuardResult = Statement | readonly Statement[] | undefined;

/**
 * `rewrite()`'s `$guard` (`:79`), with v4's one difference: PHP's guard is a closure given the open
 * `UnitOfWork` and may throw; v4's unit is a batch that has not been sent yet, so a guard that must
 * be atomic with the write returns the statement that enforces it (`src/db/guard.ts`) and is executed
 * first inside the same batch. A guard that throws a `UserError` or a `LeaseDenied` before the batch
 * behaves exactly as v3's: nothing is written and the refusal is the caller's to answer.
 */
export type Guard = () => GuardResult | Promise<GuardResult>;

/** `select(..., true)`'s rule (`:168-181`): a failed read is `null`, and `rows()` answers `[]`. */
const empty = (): Rows => ({});

/**
 * The raw rows (`:48`). v3's `fresh = true` path: a missing table (mid-migration) and a failed
 * connection are both an empty map, never an error — `settings_seed()` runs against a half-built
 * database, and so may a reader.
 */
export const rows = async (sql: Sql): Promise<Rows> => {
	let read: readonly Record<string, unknown>[];
	try {
		read = await sql.all({ sql: "SELECT name, value FROM settings" });
	} catch {
		return empty();
	}
	const out: Record<string, string> = {};
	for (const row of read) {
		const name = row.name;
		if (typeof name !== "string") continue;
		// v3 casts both columns to string (`:58`); a NULL value is `""`, as PHP's cast gives.
		out[name] = row.value === null || row.value === undefined ? "" : String(row.value);
	}
	return out;
};

/** One guard result as statements, in the order the guard returned them. */
const guarded = (result: GuardResult): readonly Statement[] => {
	if (result === undefined) return [];
	return Array.isArray(result) ? (result as readonly Statement[]) : [result as Statement];
};

/**
 * Replace these rows in one unit of work (`:81`). An empty map is not a unit at all (`:83`).
 *
 * `now` is the caller's clock in the stored form (`sql.ts`'s `utcNow()`); v3 takes it the same way.
 */
export const replace = async (sql: Sql, encoded: Rows, now: string, guard?: Guard): Promise<void> => {
	if (Object.keys(encoded).length === 0) return;
	await rewrite(sql, () => encoded, now, guard);
};

/**
 * Read the rows, then replace the ones the plan returns, in one unit of work (`:97`).
 *
 * The statements are collected and sent as one `batch()`: a statement failing mid-way leaves every
 * row as it was, because `Sql.batch()` is one transaction on every backend (§10.2). The post-condition
 * is a readback — `changes` is `null` on the Installation object (D26), so no statement result decides
 * whether the write happened.
 */
export const rewrite = async (sql: Sql, plan: Plan, now: string, guard?: Guard): Promise<void> => {
	try {
		// The guard runs before any write (`:101-103`), and a guard that throws never reaches the batch.
		const before = guard === undefined ? [] : guarded(await guard());
		const statements: Statement[] = [...before];
		for (const [name, value] of Object.entries(plan(await rows(sql)))) {
			// Delete then insert, per key (`:105-106`): `INSERT OR REPLACE` would keep a row's old
			// `updated_at`, and v3's delete is the only thing that makes a stale value impossible.
			statements.push(statement("DELETE FROM settings WHERE name = ?", [name]));
			statements.push(
				statement("INSERT INTO settings (name, value, updated_at) VALUES (?, ?, ?)", [name, value, now]),
			);
		}
		// A plan that writes nothing and a guard that adds nothing is not a unit: v3's `run()` would
		// commit an empty transaction, which v4 has no way to spell and nothing to gain from.
		if (statements.length === 0) return;
		// `runUnit` is the batch plus the one translation v4 needs: a guard statement refused by the
		// engine (a NOT NULL failure on `uow_guard`) leaves here as `GuardFailed`.
		await runUnit(sql, statements);
	} catch (error) {
		// v3 rethrows these unchanged (`:109-110`): a refusal keeps its status and its sentence.
		//
		// Delta, named (D248's rule, corrected by D268): v3's guard is a closure that may throw, and the
		// one that does is the restore fence — `RestoreFence::assert()` `:107-111` raises `LeaseDenied`.
		// v4's fence is a statement instead (`RestoreFence::guard()` `:114-120`, the same `uow_guard`
		// insert `src/db/guard.ts` builds), so its refusal arrives from the engine as `GuardFailed`.
		// That is v4's spelling of v3's `:110` rethrow, not a widening: spreading it to the 500 sentence
		// here would turn a fenced write into "Could not save the settings." with the status of a
		// failure. (The ops lease is *not* an example of this: `OpsBackups::claim()` `:115-127` and
		// `settle()` `:130-141` call `units->run('settings', …)` themselves and never come through
		// here — see `src/backup/ops.ts`.)
		if (error instanceof UserError || error instanceof LeaseDenied || error instanceof GuardFailed)
			throw error;
		throw new Error(SAVE_FAILED, { cause: error });
	}
};
