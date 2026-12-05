// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// Item tags (plan §5 S2.2d, D424): `modules/Taxonomy/TagRepository.php`, 134 lines — `forItem()`
// `:39-42` with `forItemQuery()` `:49-52` and `forItemRows()` `:58-61`, `inUse()` `:64-67` with
// `inUseRead()` `:76-81`, and `set()` `:93-124`.
//
// `set()` is the one write here, and three parts of it are the contract:
//
//   * a missing tag is created, not looked up first — `INSERT … ON CONFLICT (name_key) DO NOTHING`
//     (`:101-105`), so the first spelling anyone stored is the one that is kept and the batch needs no
//     last-insert id; `item_tags` then binds the tag BY KEY (`:110`), which is why it can run before the
//     id is known;
//   * the item's own links are cleared first (`:107`) and re-inserted from the name list, so a tag the
//     caller dropped is unlinked even when the name table still holds it;
//   * `DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM item_tags)` (`:115`) drops every tag no
//     item carries any more — v3's "unused tags are dropped", which `TaxonomyTest::testTags` asserts by
//     counting the table down to one.
//
// The order of the statements IS the contract: a batch cannot read its own writes, so the drop has to
// come after every link, in the same unit. `set()` joins a caller's unit when it is given one (the item
// form's save and S5c's commit both do), and opens its own otherwise.
//
// `forItemQuery()`/`forItemRows()` are the pair v3 gave its batched reader (`Writes::rowsMany()`); v4
// has no batch read (§10.1), so `forItem()` is one statement and the pair has no subject. The list and
// search paths keep their own inline reads this slice, and replacing them is not part of it — a
// changed chip order would be a page difference, not a refactor.

import { GuardFailed, runUnit } from "../db/guard";
import { fold, natKey } from "../db/natural-key";
import { REF_ID, type Ref } from "../db/ref";
import { type Sql, type Statement, statement } from "../db/sql";

/** One tag with its item count, as `inUse()` answers it. */
export interface TagCount {
	readonly id: number;
	readonly name: string;
	readonly n: number;
}

/** `inUseRead()` `:78-80`: the tags at least one item carries, naturally sorted. */
const IN_USE =
	"SELECT t.id, t.name, COUNT(it.item_id) AS n FROM tags t JOIN item_tags it ON it.tag_id = t.id" +
	" GROUP BY t.id, t.name, t.sort_key ORDER BY t.sort_key, t.id";

/** `forItem()` `:39-42`: an item's tags, naturally sorted. */
export const forItem = async (sql: Sql, itemId: number): Promise<Array<{ id: number; name: string }>> => {
	const rows = await sql.all(
		statement(
			"SELECT t.id, t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ?" +
				" ORDER BY t.sort_key, t.id",
			[itemId],
		),
	);
	return rows.map((row) => ({ id: Number(row.id), name: String(row.name) }));
};

/** `inUse()` `:64-67`: the tags in use, with their item counts. */
export const inUse = async (sql: Sql): Promise<TagCount[]> => {
	const rows = await sql.all(statement(IN_USE));
	return rows.map((row) => ({ id: Number(row.id), name: String(row.name), n: Number(row.n) }));
};

/**
 * `set()` `:93-124`: replace an item's tags with `names` (already clean, `Text::tags()`'s output).
 *
 * `unit` is a caller's unit of work, when there is one: the statements are appended to it in v3's
 * order and the caller flushes them. Otherwise they are flushed here, as one unit keyed the way v3
 * keys it (`:122-123`).
 *
 * `itemId` may be a `Ref` instead of a number: a save that CREATES the item cannot know its id before
 * the batch runs, and v3 passes `$ref` for exactly that case (`ItemRepository::saveRef()` `:167`).
 * The two statements that name the item then read the id back from `uow_refs` (`db/ref.ts`).
 */
export const set = async (
	sql: Sql,
	itemId: number | Ref,
	names: readonly string[],
	now: string,
	unit?: Statement[],
): Promise<void> => {
	const steps: Statement[] = [];
	const keys = new Map<string, string>();
	for (const name of names) {
		const key = fold(name);
		keys.set(key, name);
		steps.push(
			statement(
				"INSERT INTO tags (name, name_key, sort_key, created_at) VALUES (?,?,?,?) ON CONFLICT (name_key) DO NOTHING",
				[name, key, natKey(name), now],
			),
		);
	}
	const ofItem = typeof itemId === "number" ? "?" : REF_ID;
	const item = typeof itemId === "number" ? [itemId] : [itemId.ulid];
	steps.push(statement(`DELETE FROM item_tags WHERE item_id = ${ofItem}`, item));
	for (const key of keys.keys()) {
		steps.push(
			statement(`INSERT INTO item_tags (item_id, tag_id) SELECT ${ofItem}, id FROM tags WHERE name_key = ?`, [
				...item,
				key,
			]),
		);
	}
	steps.push(statement("DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM item_tags)"));
	if (unit !== undefined) {
		unit.push(...steps);
		return;
	}
	try {
		await runUnit(sql, steps);
	} catch (error) {
		if (error instanceof GuardFailed) {
			throw new Error("tag set: the unit was refused by a guard it does not write");
		}
		throw error;
	}
};
