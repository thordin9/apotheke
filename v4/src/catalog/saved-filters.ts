// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// Saved filters (plan §5 S2.2c): `modules/Catalog/SavedFilters.php`, 133 lines — `all()` `:42-46` with
// its `allRead()` `:53-57`, `get()` `:60-65`, `create()` `:68-86`, `rename()` `:88-95`, `delete()`
// `:97-103`, `storedName()` `:106-109`, `name()` `:111-123` and `row()` `:129-132`.
//
// Three things here are load-bearing rather than stylistic:
//
//   * `all()` orders by `sort_key, id` (`:55`) — the natural key, not the name and not the id. The page
//     prints the list in that order and the chips on the list page do too, so an id order passes on a
//     freshly seeded install and breaks the first time a filter is renamed.
//   * the duplicate check compares `name_key = fold(name)` (`:117`), not the raw name: `Drill` and
//     `drill` collide. The 409 carries the name AS STORED (`:119`), which is why `storedName()` exists
//     for the early check and `name()` reads its own row for the late one.
//   * `create()` is one unit of work whose two refusals are asserted twice (`:77-82`): the early reads
//     answer the common case, and the guard statements inside the batch are what hold under
//     contention. v4's guard is `db/guard.ts`'s `uow_guard` insert (the same trick v3 plays), and a
//     refusal arrives as `GuardFailed` — so the two sentences are chosen by re-reading the state after
//     the rollback rather than by catching a per-statement exception.
//
// `rename()` deliberately has no unit of work (`:94`): one UPDATE, and `Writes::check()` around it. The
// `$except` argument to `name()` is what lets a filter keep its own name (`:118`); `delete()` has no
// such exemption, and does not need one.
//
// The id a create answers with is read back by `name_key` after the batch rather than taken from
// `StatementResult.lastRowId`: v4's own rule is that an outcome is read back, never decided from a
// per-statement count (D26), and the unique index makes the read unambiguous.

import { UserError } from "../auth/users";
import { GuardFailed, guard, runUnit } from "../db/guard";
import { fold, natKey } from "../db/natural-key";
import { type Sql, statement } from "../db/sql";
import { cleanLine } from "../platform/text";

/** One stored filter, as `Saved` `:23` types it. */
export interface SavedFilter {
	readonly id: number;
	readonly name: string;
	readonly query: string;
}

/** The sentence `:74` answers when the query is empty. */
export const NOTHING_TO_SAVE = "Choose a search, filter or sort first – there is nothing to save.";

/** `saved_filters_max`'s refusal (`:76`): it names the limit it was given. */
export const fullMessage = (max: number): string =>
	`You can keep up to ${max} saved filters. Delete one first.`;

/** `:114`: a name that is only whitespace is not a name. */
export const NO_NAME = "Give the filter a name.";

/** `:119`: the 409, carrying the name as stored. */
export const duplicateMessage = (stored: string): string =>
	`A saved filter called “${stored}” already exists.`;

/** `:91`, `:100`: both writes answer the same 404. */
export const NOT_FOUND = "Saved filter not found.";

const row = (r: Record<string, unknown>): SavedFilter => ({
	id: Number(r.id),
	name: String(r.name),
	query: String(r.query),
});

/** `all()` `:42-46`: every saved filter, in `sort_key` order. */
export const all = async (sql: Sql): Promise<SavedFilter[]> => {
	const rows = await sql.all(statement("SELECT id, name, query FROM saved_filters ORDER BY sort_key, id"));
	return rows.map(row);
};

/** `get()` `:60-65`: one saved filter, or `null`. */
export const get = async (sql: Sql, id: number): Promise<SavedFilter | null> => {
	const rows = await sql.all(statement("SELECT id, name, query FROM saved_filters WHERE id = ?", [id]));
	const first = rows[0];
	return first === undefined ? null : row(first);
};

/** `storedName()` `:106-109`: the name as stored under `name`'s key, else `name` itself. */
const storedName = async (sql: Sql, name: string): Promise<string> => {
	const rows = await sql.all(statement("SELECT name FROM saved_filters WHERE name_key = ?", [fold(name)]));
	const stored = rows[0]?.name;
	return stored === undefined ? name : String(stored);
};

/** `name()` `:111-123`: the cleaned name, or the refusal its caller turns into a status. */
const checkedName = async (sql: Sql, rawName: string, except: number | null = null): Promise<string> => {
	const name = cleanLine(rawName, 60);
	if (name === "") {
		throw new UserError(NO_NAME, 422);
	}
	const rows = await sql.all(
		statement("SELECT id, name FROM saved_filters WHERE name_key = ?", [fold(name)]),
	);
	const existing = rows[0];
	if (existing !== undefined && Number(existing.id) !== except) {
		throw new UserError(duplicateMessage(String(existing.name)), 409);
	}
	return name;
};

/** Which of `:76`/`:119` a refused batch was refused by, read back after the rollback. */
const refusalAfterGuard = async (sql: Sql, name: string, max: number): Promise<UserError> => {
	const counted = await sql.all(statement("SELECT COUNT(*) AS n FROM saved_filters"));
	if (Number(counted[0]?.n ?? 0) >= max) {
		return new UserError(fullMessage(max), 422);
	}
	return new UserError(duplicateMessage(await storedName(sql, name)), 409);
};

/**
 * `create()` `:68-86`: save a list query under a name, answering the new id.
 *
 * `max` is `saved_filters_max`, read by the caller from the settings service (`Services.php:701`),
 * and `now` is the request's clock in the app's stored form.
 */
export const create = async (
	sql: Sql,
	input: { readonly name: string; readonly query: string; readonly max: number; readonly now: string },
): Promise<number> => {
	const name = await checkedName(sql, input.name);
	if (input.query === "") {
		throw new UserError(NOTHING_TO_SAVE, 422);
	}
	const counted = await sql.all(statement("SELECT COUNT(*) AS n FROM saved_filters"));
	if (Number(counted[0]?.n ?? 0) >= input.max) {
		throw new UserError(fullMessage(input.max), 422);
	}
	try {
		await runUnit(sql, [
			// `:80`: `(SELECT COUNT(*) FROM saved_filters) < ?`, written as the complaint that refuses.
			guard("(SELECT COUNT(*) FROM saved_filters) >= ?", [input.max]),
			// `:81`: `NOT EXISTS (SELECT 1 FROM saved_filters WHERE name_key = ?)`.
			guard("EXISTS (SELECT 1 FROM saved_filters WHERE name_key = ?)", [fold(name)]),
			statement(
				"INSERT INTO saved_filters (name, name_key, query, sort_key, created_at) VALUES (?,?,?,?,?)",
				[name, fold(name), input.query, natKey(name), input.now],
			),
		]);
	} catch (error) {
		if (error instanceof GuardFailed) {
			throw await refusalAfterGuard(sql, name, input.max);
		}
		throw error;
	}
	const rows = await sql.all(statement("SELECT id FROM saved_filters WHERE name_key = ?", [fold(name)]));
	const id = rows[0]?.id;
	if (id === undefined) {
		// The row is not there after an unrefused unit: v3 would have answered the insert's id, and a
		// silent 0 would be a redirect to a filter nobody can open.
		throw new Error("saved_filters: the insert was not refused and yet no row carries its key");
	}
	return Number(id);
};

/** `rename()` `:88-95`: one UPDATE; the 404 comes before the name is even looked at. */
export const rename = async (sql: Sql, id: number, rawName: string): Promise<void> => {
	if ((await get(sql, id)) === null) {
		throw new UserError(NOT_FOUND, 404);
	}
	const name = await checkedName(sql, rawName, id);
	await sql.batch([
		statement("UPDATE saved_filters SET name = ?, name_key = ?, sort_key = ? WHERE id = ?", [
			name,
			fold(name),
			natKey(name),
			id,
		]),
	]);
};

/** `delete()` `:97-103`. */
export const remove = async (sql: Sql, id: number): Promise<void> => {
	if ((await get(sql, id)) === null) {
		throw new UserError(NOT_FOUND, 404);
	}
	await sql.batch([statement("DELETE FROM saved_filters WHERE id = ?", [id])]);
};
