// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The taxonomy reads and the one write the settings pages need (plan §5 Phase 2 S2.1d-e-c, D374):
// `TaxonomyRepository::all()` `:47-51` with its `allRead()` `:59-70`, `get()` `:90-96`,
// `defaultId()` `:106-111` and `setDefault()` `:248-260`, all at
// `modules/Taxonomy/TaxonomyRepository.php`.
//
// Ported is the surface a reader reads, and nothing else: the Manage pages' `createUnder`, `rename`,
// `delete` and the rest of the repository are that module's slice (P2's catalogue work), and a
// statement nothing calls is a statement nothing proves. `find()` is not here either — the CSV import
// has its own `taxonomyFind()` in `import-export/imports.ts`, unchanged.
//
// Two things about v3's SQL are load-bearing rather than stylistic:
//
//   * `allRead()` orders by `x.sort_key, x.id` — the natural key, not the id — and the location tree is
//     built from that order, so the `<select>` on the items page is `Box 1, Living room, …` and not
//     `id 1, 2, …`. A read ordered by id passes on a freshly seeded install and breaks the first time
//     an entry is renamed, which is why the capture inserts a nested row (D374).
//   * `setDefault()`'s clear-then-set is ONE unit of work. `idx_locations_one_default` and
//     `idx_categories_one_default` are partial unique indexes on `is_default = 1`, so a batch that set
//     before it cleared would violate them; the batch's statement order is the contract.
//
// `kind` is a closed union rather than a string: `Kind::get()` throws `InvalidArgumentException` on
// anything else, and a type does that at compile time.

import { type Sql, statement } from "../db/sql";
import { orderTree, type TaxonomyRow, type TreeRow } from "./tree";

/** `Kind::KINDS` `:15`, in v3's order — `location` first, which is the order the card prints. */
export const KINDS = ["location", "category"] as const;

export type Kind = (typeof KINDS)[number];

/** `Kind::CONFIG`'s fields this module reads (`modules/Taxonomy/Kind.php:17-24`). */
export interface KindConfig {
	readonly table: "locations" | "categories";
	readonly col: "location_id" | "category_id";
	readonly One: string;
	readonly Many: string;
}

export const kindConfig = (kind: Kind): KindConfig =>
	kind === "location"
		? { table: "locations", col: "location_id", One: "Location", Many: "Locations" }
		: { table: "categories", col: "category_id", One: "Category", Many: "Categories" };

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

/** `defaultId()` `:106-111`: the one row with `is_default = 1`, or `null` when none is. */
export const defaultId = async (sql: Sql, kind: Kind): Promise<number | null> => {
	const { table } = kindConfig(kind);
	const rows = await sql.all(statement(`SELECT id FROM ${table} WHERE is_default = 1 LIMIT 1`));
	const row = rows[0];
	return row === undefined ? null : Number(row.id);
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
