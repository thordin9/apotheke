// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// Locations and categories, the whole repository (plan §5 S2.2d, D424):
// `modules/Taxonomy/TaxonomyRepository.php`, 441 lines — reads `all()` `:47-51` with `allRead()`
// `:59-70`, `locationsById()` `:73-80`, `locationPath()` `:84-87`, `get()` `:90-96`, `find()` `:99-104`,
// `defaultId()` `:106-111`, `noneCount()` `:114-117`; writes `create()` `:127-139`, `createUnder()`
// `:148-196`, `insertName()` `:203-224`, `createdRow()` `:229-234`, `rename()` `:236-245`,
// `setDefault()` `:248-260`, `delete()` `:263-304`, `setParent()` `:307-397`, `subtreeIds()` `:400-418`
// and `validName()` `:420-428`.
//
// The read half landed with the settings pages (S2.1d-e-c, D374). This slice adds the write half and
// the four reads the Manage pages need, and it is the same module rather than a second one — S5c's
// importer replaces its private `taxonomyFind`/`create` (`import-export/imports.ts:300`, `:668`) with
// these functions, which is why they are named after v3's methods rather than after their callers.
//
// Six things about v3's writes are load-bearing rather than stylistic:
//
//   * `allRead()` orders by `x.sort_key, x.id` — the natural key, not the id — and the location tree is
//     built from that order, so the `<select>` on the items page is `Box 1, Living room, …` and not
//     `id 1, 2, …`. A read ordered by id passes on a freshly seeded install and breaks the first time
//     an entry is renamed, which is why the capture inserts a nested row (D374).
//   * `setDefault()`'s clear-then-set is ONE unit of work. `idx_locations_one_default` and
//     `idx_categories_one_default` are partial unique indexes on `is_default = 1`, so a batch that set
//     before it cleared would violate them; the batch's statement order is the contract.
//   * a name collision is decided on `name_key = fold(name)` (`:101`), never on the raw name: `Drill`
//     and `drill` are the same entry. `create()` answers the STORED spelling with `created: false`
//     (`:131-133`), and `rename()` refuses a key another row holds (`:240-241`).
//   * `createUnder()` checks the parent's depth INSIDE the unit that inserts the child (`:167-179`), so
//     a parent that gained a generation in between cannot land a child past `MAX_DEPTH`; and the add
//     rolls back with the check, which is why `testTheTreeAndMoves` asserts `find('location','Too
//     deep') === null`.
//   * `delete()` moves the entry's items and its sub-locations up one level and queues one activity row
//     per moved item in the same unit (`:279-283`), so a failed move takes its history with it.
//   * `setParent()` refuses a cycle and a too-deep tree, and an unchanged parent answers `false` rather
//     than writing (`:315-317`).
//
// v4 expresses v3's `$uow->write(…, expect: 1, fail: …)` as a `guard()` on the complaint that would
// make it change nothing (D311, and `db/guard.ts`'s rule that the polarity is written at the call site):
// a batch cannot read its own statement counts on every backend. A refused guard arrives as
// `GuardFailed` and the whole batch is rolled back, which is what the refusal factories were for; the
// sentence is chosen by re-reading the state afterwards, as `catalog/saved-filters.ts:create()` does.
// A read that fails throws — v4 has no `WriteFailed` wrapper, because `Sql.all()` has no false return.
//
// `kind` is a closed union rather than a string: `Kind::get()` throws `InvalidArgumentException` on
// anything else, and a type does that at compile time.

import type { ActivityLogger, ActivityRow } from "../activity/logger";
import { UserError } from "../auth/users";
import { GuardFailed, guard, runUnit } from "../db/guard";
import { fold, natKey } from "../db/natural-key";
import { claimByKey, type Ref, requireRef } from "../db/ref";
import { type Sql, type Statement, statement } from "../db/sql";
import { cleanLine } from "../platform/text";
import { orderTree, type TaxonomyRow, type TreeRow } from "./tree";

/** `Kind::KINDS` `:15`, in v3's order — `location` first, which is the order the card prints. */
export const KINDS = ["location", "category"] as const;

export type Kind = (typeof KINDS)[number];

/** `Kind::CONFIG` (`modules/Taxonomy/Kind.php:17-24`), the fields this module and its views read. */
export interface KindConfig {
	readonly table: "locations" | "categories";
	readonly col: "location_id" | "category_id";
	readonly param: "loc" | "cat";
	readonly one: "location" | "category";
	readonly many: "locations" | "categories";
	readonly One: "Location" | "Category";
	readonly Many: "Locations" | "Categories";
	readonly none: "No location" | "No category";
	readonly path: "/locations" | "/categories";
	readonly icon: "pin" | "tag";
	readonly example: string;
}

export const kindConfig = (kind: Kind): KindConfig =>
	kind === "location"
		? {
				table: "locations",
				col: "location_id",
				param: "loc",
				one: "location",
				many: "locations",
				One: "Location",
				Many: "Locations",
				none: "No location",
				path: "/locations",
				icon: "pin",
				example: "box 1024",
			}
		: {
				table: "categories",
				col: "category_id",
				param: "cat",
				one: "category",
				many: "categories",
				One: "Category",
				Many: "Categories",
				none: "No category",
				path: "/categories",
				icon: "tag",
				example: "Tools",
			};

/** `Kind::fromSegment()` `:33-40`: `"locations"` → location, `"categories"` → category, else null. */
export const fromSegment = (segment: string): Kind | null =>
	segment === "locations" ? "location" : segment === "categories" ? "category" : null;

/** `LocationTree::MAX_DEPTH` `:16`: levels below a top-level location. */
export const MAX_DEPTH = 6;

/** `allRead()` `:59-70`: every entry with its item count, locations in tree order by the shape. */
export const all = async (sql: Sql, kind: Kind): Promise<TreeRow[]> => {
	const { table, col } = kindConfig(kind);
	const isLoc = kind === "location";
	const rows = await sql.all(
		statement(
			`SELECT x.id, x.name, x.is_default, ${isLoc ? "x.parent_id" : "NULL"} AS parent_id, COUNT(i.id) AS n
			FROM ${table} x LEFT JOIN items i ON i.${col} = x.id
			GROUP BY x.id, x.name, x.is_default, x.sort_key${isLoc ? ", x.parent_id" : ""}
			ORDER BY x.sort_key, x.id`,
		),
	);
	const shaped: TaxonomyRow[] = rows.map((row) => ({
		id: Number(row.id),
		name: String(row.name),
		is_default: Number(row.is_default),
		n: Number(row.n),
		parent_id: row.parent_id === null || row.parent_id === undefined ? null : Number(row.parent_id),
	}));
	return orderTree(shaped);
};

/** `locationsById()` `:73-80`: every location keyed by id, in tree order. */
export const locationsById = async (sql: Sql): Promise<Map<number, TreeRow>> => {
	const out = new Map<number, TreeRow>();
	for (const row of await all(sql, "location")) {
		out.set(row.id, row);
	}
	return out;
};

/** `locationPath()` `:84-87`: `Garage › Shelf 2`, `''` when the location does not exist. */
export const locationPath = async (sql: Sql, id: number | null): Promise<string> =>
	id === null ? "" : ((await locationsById(sql)).get(id)?.path ?? "");

/** `get()` `:90-96`: one entry with its item count, or `null` when the id is not one. */
export const get = async (sql: Sql, kind: Kind, id: number): Promise<TaxonomyRow | null> => {
	const { table, col } = kindConfig(kind);
	const rows = await sql.all(
		statement(
			`SELECT x.id, x.name, x.is_default, (SELECT COUNT(*) FROM items WHERE ${col} = x.id) AS n
			FROM ${table} x WHERE x.id = ?`,
			[id],
		),
	);
	const row = rows[0];
	return row === undefined
		? null
		: {
				id: Number(row.id),
				name: String(row.name),
				is_default: Number(row.is_default),
				n: Number(row.n),
				parent_id: null,
			};
};

/** `find()` `:99-104`: the entry with this name, ignoring case and accents. */
export const find = async (
	sql: Sql,
	kind: Kind,
	name: string,
): Promise<{ id: number; name: string; is_default: number } | null> => {
	const rows = await sql.all(
		statement(`SELECT id, name, is_default FROM ${kindConfig(kind).table} WHERE name_key = ?`, [
			fold(cleanLine(name, 120)),
		]),
	);
	const row = rows[0];
	return row === undefined
		? null
		: { id: Number(row.id), name: String(row.name), is_default: Number(row.is_default) };
};

/** `defaultId()` `:106-111`: the one row with `is_default = 1`, or `null` when none is. */
export const defaultId = async (sql: Sql, kind: Kind): Promise<number | null> => {
	const { table } = kindConfig(kind);
	const rows = await sql.all(statement(`SELECT id FROM ${table} WHERE is_default = 1 LIMIT 1`));
	const row = rows[0];
	return row === undefined ? null : Number(row.id);
};

/** `noneCount()` `:114-117`: items with no location (or no category). */
export const noneCount = async (sql: Sql, kind: Kind): Promise<number> => {
	const rows = await sql.all(
		statement(`SELECT COUNT(*) AS n FROM items WHERE ${kindConfig(kind).col} IS NULL`),
	);
	return Number(rows[0]?.n ?? 0);
};

/** `validName()` `:420-428`: the cleaned name, or the refusal its caller answers as a 422. */
const checkedName = (kind: Kind, rawName: string): string => {
	const name = cleanLine(rawName, 120);
	if (name === "") {
		throw new UserError(`${kindConfig(kind).One} name cannot be empty.`, 422);
	}
	return name;
};

/** `create()` `:127-139`: the entry, created, or the stored one with the same key. */
export const create = async (
	sql: Sql,
	kind: Kind,
	rawName: string,
	now: string,
): Promise<{ id: number; name: string; created: boolean }> => {
	const name = checkedName(kind, rawName);
	const existing = await find(sql, kind, name);
	if (existing !== null) {
		return { id: existing.id, name: existing.name, created: false };
	}
	return createdRow(sql, kind, name, await insertName(sql, kindConfig(kind).table, name, now));
};

/**
 * `insertName()` `:203-224`: a top-level add, `false` when another row already holds the key.
 *
 * v3 spells this `INSERT … ON CONFLICT (name_key) DO NOTHING` with `expect 1`; the guard is the same
 * decision one statement earlier — the unit is one transaction on every v4 backend, so nothing can
 * insert that key between the guard and the insert.
 */
const insertName = async (sql: Sql, table: string, name: string, now: string): Promise<boolean> => {
	const key = fold(name);
	try {
		await runUnit(sql, [
			guard(`EXISTS (SELECT 1 FROM ${table} WHERE name_key = ?)`, [key]),
			statement(`INSERT INTO ${table} (name, name_key, sort_key, created_at) VALUES (?,?,?,?)`, [
				name,
				key,
				natKey(name),
				now,
			]),
		]);
		return true;
	} catch (error) {
		if (error instanceof GuardFailed) {
			return false;
		}
		throw error;
	}
};

/**
 * `create()`'s steps for a caller that must put them in its OWN batch: the entry's INSERT, the ref
 * claim, and the guard. The item save's inline new location/category is that caller — v3 runs
 * `atomically(fn () => $tax->create(…); $repo->save(…))`, one transaction in which the item's column
 * points at an entry whose id does not exist yet (`ItemController::save()` `:216-227`).
 *
 * The claim is BY KEY, not by `last_insert_rowid()`, and that is what makes this the same decision
 * `create()` takes: `ON CONFLICT (name_key) DO NOTHING` leaves either the new row or the one that
 * already held the key, and the key answers both (`:131-133`).
 *
 * The name is checked HERE, before the caller's batch is sent, so an empty name is a 422 with nothing
 * written — v3 throws inside the unit, and its rollback is the same end state.
 */
export const createSteps = (kind: Kind, rawName: string, now: string, ref: Ref): Statement[] => {
	const name = checkedName(kind, rawName);
	const { table } = kindConfig(kind);
	const key = fold(name);
	return [
		statement(
			`INSERT INTO ${table} (name, name_key, sort_key, created_at) VALUES (?,?,?,?) ON CONFLICT (name_key) DO NOTHING`,
			[name, key, natKey(name), now],
		),
		claimByKey(ref, table, key),
		requireRef(ref),
	];
};

/** `createdRow()` `:229-234`: the stored row for a name, or a 500 — an add that was not refused and
 * yet has no row is a bug, not a user's mistake. */
const createdRow = async (
	sql: Sql,
	kind: Kind,
	name: string,
	created: boolean,
): Promise<{ id: number; name: string; created: boolean }> => {
	const row = await find(sql, kind, name);
	if (row === null) {
		throw new UserError(`${kindConfig(kind).One} could not be created.`, 500);
	}
	return { id: row.id, name: row.name, created };
};

/** `:167-172`: the parent's own depth — the number of rows in the chain that ends at `$parent`. */
const PARENT_DEPTH = (column: string): string =>
	`(SELECT COUNT(*) FROM (WITH RECURSIVE chain(id, parent_id, n) AS (` +
	` SELECT id, parent_id, 0 FROM locations WHERE id = ?` +
	` UNION ALL SELECT l.id, l.parent_id, chain.n + 1 FROM locations l` +
	` JOIN chain ON chain.parent_id = l.id WHERE chain.n < 50` +
	`) SELECT 1 FROM chain) AS ${column})`;

const depthError = (): UserError =>
	new UserError(`Locations can be nested at most ${MAX_DEPTH} levels deep.`, 422);

const parentMissing = (): UserError => new UserError("That parent location no longer exists.", 422);

/**
 * `createUnder()` `:148-196`: add an entry, and for a location put it under `$parent` in the same unit.
 *
 * The three refusals are v3's: a parent that is gone, a parent already at `MAX_DEPTH`, and a name that
 * another row holds (the last one answers the STORED entry with `created: false`, not an error).
 */
export const createUnder = async (
	sql: Sql,
	kind: Kind,
	rawName: string,
	parent: number | null,
	now: string,
): Promise<{ id: number; name: string; created: boolean }> => {
	const name = checkedName(kind, rawName);
	const existing = await find(sql, kind, name);
	if (existing !== null) {
		return { id: existing.id, name: existing.name, created: false };
	}
	const { table } = kindConfig(kind);
	if (kind !== "location" || parent === null) {
		return createdRow(sql, kind, name, await insertName(sql, table, name, now));
	}
	const key = fold(name);
	try {
		await runUnit(sql, [
			guard("NOT EXISTS (SELECT 1 FROM locations WHERE id = ?)", [parent]),
			guard(`${PARENT_DEPTH("d")} > ?`, [parent, MAX_DEPTH]),
			guard("EXISTS (SELECT 1 FROM locations WHERE name_key = ?)", [key]),
			statement(
				"INSERT INTO locations (name, name_key, sort_key, created_at, parent_id) VALUES (?,?,?,?,?)",
				[name, key, natKey(name), now, parent],
			),
		]);
	} catch (error) {
		if (!(error instanceof GuardFailed)) {
			throw error;
		}
		// Which guard refused, read back after the rollback (`saved-filters.ts:refusalAfterGuard`).
		const rows = await sql.all(
			statement(`SELECT ${PARENT_DEPTH("d")} AS depth FROM locations WHERE id = ?`, [parent, parent]),
		);
		if (rows.length === 0) {
			throw parentMissing();
		}
		if (Number(rows[0]?.depth ?? 0) > MAX_DEPTH) {
			throw depthError();
		}
		return createdRow(sql, kind, name, false);
	}
	return createdRow(sql, kind, name, true);
};

/** `rename()` `:236-245`: one UPDATE; a name another row holds is a 409 carrying the STORED spelling. */
export const rename = async (sql: Sql, kind: Kind, id: number, rawName: string): Promise<void> => {
	const name = checkedName(kind, rawName);
	const existing = await find(sql, kind, name);
	if (existing !== null && existing.id !== id) {
		throw new UserError(`A ${kindConfig(kind).one} called \u201c${existing.name}\u201d already exists.`, 409);
	}
	await sql.batch([
		statement(`UPDATE ${kindConfig(kind).table} SET name = ?, name_key = ?, sort_key = ? WHERE id = ?`, [
			name,
			fold(name),
			natKey(name),
			id,
		]),
	]);
};

/**
 * `setDefault()` `:248-260`: make `id` the only default, or clear the default on `id` and leave every
 * other row alone. One batch, in v3's order — see the header for why the order is load-bearing.
 */
export const setDefault = async (sql: Sql, kind: Kind, id: number, on: boolean): Promise<void> => {
	const { table } = kindConfig(kind);
	await sql.batch(
		on
			? [
					statement(`UPDATE ${table} SET is_default = 0 WHERE is_default = 1`),
					statement(`UPDATE ${table} SET is_default = 1 WHERE id = ?`, [id]),
				]
			: [statement(`UPDATE ${table} SET is_default = 0 WHERE id = ?`, [id])],
	);
};

/**
 * `delete()` `:263-304`: remove an entry, moving its items to `$moveTo` (or leaving them unassigned)
 * and its sub-locations up one level; one activity row per moved item, in the same unit. Returns the
 * number of items that were on the entry.
 */
export const removeEntry = async (
	sql: Sql,
	kind: Kind,
	id: number,
	moveTo: number | null,
	history: ActivityLogger,
): Promise<number> => {
	const { table, col } = kindConfig(kind);
	const row = await get(sql, kind, id);
	if (row === null) {
		return 0;
	}
	const from = row.name;
	const to = moveTo !== null ? ((await get(sql, kind, moveTo))?.name ?? "") : "";
	const items = await sql.all(statement(`SELECT id, name FROM items WHERE ${col} = ?`, [id]));
	const parentRows =
		kind === "location" ? await sql.all(statement("SELECT parent_id FROM locations WHERE id = ?", [id])) : [];
	const parentId =
		parentRows[0]?.parent_id === null || parentRows[0]?.parent_id === undefined
			? null
			: Number(parentRows[0]?.parent_id);

	const unit: Statement[] = [];
	for (const item of items) {
		const activity: ActivityRow =
			kind === "location"
				? {
						itemId: Number(item.id),
						itemName: String(item.name),
						action: "moved",
						details: { from, to, reason: "location deleted" },
					}
				: {
						itemId: Number(item.id),
						itemName: String(item.name),
						action: "edited",
						details: { changes: { category: [from, to] }, reason: "category deleted" },
					};
		history.queue(unit, activity);
	}
	unit.push(
		statement(
			`UPDATE items SET ${col} = ?, updated_at = ? WHERE ${col} = ?` +
				` AND EXISTS (SELECT 1 FROM ${table} WHERE id = ?)`,
			[moveTo, history.now, id, id],
		),
	);
	if (kind === "location") {
		unit.push(statement("UPDATE locations SET parent_id = ? WHERE parent_id = ?", [parentId, id]));
	}
	// `expect 1` on the delete: the row the unit read is still there, or the whole unit refused.
	unit.unshift(guard(`NOT EXISTS (SELECT 1 FROM ${table} WHERE id = ?)`, [id]));
	unit.push(statement(`DELETE FROM ${table} WHERE id = ?`, [id]));
	await runUnit(sql, unit);
	return items.length;
};

/** `subtreeIds()` `:400-418`: the id and every location below it, in tree order. */
export const subtreeIds = async (sql: Sql, id: number): Promise<number[]> => {
	const rows = await sql.all(statement("SELECT id, parent_id FROM locations WHERE parent_id IS NOT NULL"));
	const byParent = new Map<number, number[]>();
	for (const row of rows) {
		const parent = Number(row.parent_id);
		const list = byParent.get(parent);
		if (list === undefined) {
			byParent.set(parent, [Number(row.id)]);
		} else {
			list.push(Number(row.id));
		}
	}
	const out = [id];
	const seen = new Set<number>([id]);
	for (let at = 0; at < out.length; at += 1) {
		for (const child of byParent.get(out[at] as number) ?? []) {
			if (!seen.has(child)) {
				seen.add(child);
				out.push(child);
			}
		}
	}
	return out;
};

/** `:335-349`: this node and everything below it — the cycle guard asks whether `$parent` is in it. */
const SUBTREE_OF =
	"WITH RECURSIVE sub(id, n) AS (" +
	"  SELECT ? AS id, 0" +
	"  UNION ALL SELECT l.id, sub.n + 1 FROM locations l JOIN sub ON l.parent_id = sub.id WHERE sub.n < 50" +
	") SELECT 1 FROM sub WHERE id = ?";

/**
 * `setParent()` `:307-397`: put location `$id` inside `$parent` (`null` = top level). True when it
 * changed; the refusals are a missing entry, a missing parent, a cycle and a tree past `MAX_DEPTH`.
 */
export const setParent = async (sql: Sql, id: number, parent: number | null): Promise<boolean> => {
	const rows = await sql.all(statement("SELECT id, parent_id FROM locations WHERE id = ?", [id]));
	const row = rows[0];
	if (row === undefined) {
		throw new UserError("Location not found.", 404);
	}
	const current = row.parent_id === null || row.parent_id === undefined ? null : Number(row.parent_id);
	if (current === parent) {
		return false;
	}
	if (parent === null) {
		await runUnit(sql, [
			guard("NOT EXISTS (SELECT 1 FROM locations WHERE id = ? AND parent_id IS NOT NULL)", [id]),
			statement("UPDATE locations SET parent_id = NULL WHERE id = ? AND parent_id IS NOT NULL", [id]),
		]);
		return true;
	}
	const cycle = new UserError("A location cannot be put inside itself or one of its own sub-locations.", 422);
	try {
		await runUnit(sql, [
			guard("NOT EXISTS (SELECT 1 FROM locations WHERE id = ?)", [parent]),
			// `:336-349`: the parent is not this node or one of its descendants — the complaint is that
			// it is (`NOT EXISTS (…)` asserted is `EXISTS (…)` refused).
			guard(`EXISTS (${SUBTREE_OF})`, [id, parent]),
			// `:351-375`: parent depth + 1 + the moved subtree's height <= MAX_DEPTH.
			guard(
				`(${PARENT_DEPTH("d")} + 1 + COALESCE((SELECT MAX(n) FROM (` +
					`WITH RECURSIVE sub(id, n) AS (SELECT id, 0 FROM locations WHERE id = ?` +
					` UNION ALL SELECT l.id, sub.n + 1 FROM locations l JOIN sub ON l.parent_id = sub.id WHERE sub.n < 50)` +
					` SELECT n FROM sub) AS h), 0)) > ?`,
				[parent, id, MAX_DEPTH],
			),
			statement("UPDATE locations SET parent_id = ? WHERE id = ?", [parent, id]),
		]);
	} catch (error) {
		if (!(error instanceof GuardFailed)) {
			throw error;
		}
		// Which guard refused, read back after the rollback — v3's own order of checks.
		const parentRows = await sql.all(statement("SELECT id FROM locations WHERE id = ?", [parent]));
		if (parentRows.length === 0) {
			throw parentMissing();
		}
		if ((await subtreeIds(sql, id)).includes(parent)) {
			throw cycle;
		}
		throw depthError();
	}
	return true;
};
