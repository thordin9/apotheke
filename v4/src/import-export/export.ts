// Citations (D168/D172): every `modules/` and `app/Config` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// `CsvExport` (plan §5 Phase 5 S5a, D248/D249): `modules/ImportExport/CsvExport.php`, 146 lines and
// four methods, of which three are carried here — `lines()` `:65-84`, `batches()` `:91-129` and
// `tags()` `:137-146`. `HEADER` `:29` and the `ITEMS` query's order `:31-33` are v3's verbatim, because
// the file must be a file v3 would have written: a client that re-imports it, or a diff against a v3
// backup, compares bytes.
//
// **D249, the one substitution, named before the work rather than after it.** v3 steps one unbuffered
// statement on SQLite and reads each batch's tags (five hundred items and their tags in hand); on
// PostgreSQL it opens a read-only `REPEATABLE READ` cursor. v4's `Sql` returns a statement whole
// (`src/db/sql.ts:29-45`), so the mechanism cannot be carried — the *property* can, and is: keyset
// pages of `BATCH` items in v3's own order, one tag query per page, and the first page read **before**
// the `Response` exists, so a failing read is still v3's 500 rather than a truncated 200. That second
// half is `ExportMemoryTest`'s subject (`:22`); its 24 MB `memory_limit` is a PHP server knob v4 does
// not have and is named as not carried rather than imitated.
//
// The cursor is the four-column tuple v3's `ORDER BY` sorts on, with the two `CASE … IS NULL` flags
// carried as integers. `COALESCE(l.sort_key, '')` rather than `l.sort_key` changes nothing: rows with
// no location already sort last on the flag alone, so inside that group every key is the same empty
// string. A row-value comparison (`(a, b, c) > (?, ?, ?)`) is what SQLite, D1 and rqlite all support,
// and `test/import-export/export.spec.ts` proves the pages are the whole file on the DO's engine.
//
// The PostgreSQL bounds (`PG_STATEMENT_TIMEOUT`:49, `PG_IDLE_TIMEOUT`:51), the cursor name (`:35`) and
// the `SET LOCAL`s have no v4 subject: nothing here holds a snapshot open past a page. And `pg()`,
// `pgResult()` and `pgConnection()` are not in this class at all — v4 is SQLite-only (§10).

import type { Sql, Statement } from "../db/sql";
import { line, protect } from "./cells";

/** `CsvExport::BATCH`: items per page, and per tag query. */
export const BATCH = 500;

/** `CsvExport::HEADER` (`:29`), in v3's order. */
export const HEADER: readonly string[] = [
	"id",
	"name",
	"location",
	"category",
	"quantity",
	"notes",
	"image",
	"created_at",
	"updated_at",
	"tags",
	"value",
	"currency",
	"purchase_date",
	"serial",
	"min_qty",
	"lent_to",
	"lent_at",
	"lent_due",
	"expires_on",
	"barcode",
];

/** v3's two `CASE` expressions, named once because the page query sorts and filters on them. */
const L_NULL = "CASE WHEN l.id IS NULL THEN 1 ELSE 0 END";
const C_NULL = "CASE WHEN c.id IS NULL THEN 1 ELSE 0 END";
const L_KEY = "COALESCE(l.sort_key, '')";
const C_KEY = "COALESCE(c.sort_key, '')";

/** `CsvExport::ITEMS` (`:31-33`): the same columns and the same order, plus the four sort keys. */
const ITEMS = `SELECT i.id, i.name, COALESCE(l.name, '') AS location, COALESCE(c.name, '') AS category,
		i.quantity, i.notes, i.image, i.created_at, i.updated_at, i.value_cents, i.purchase_date, i.serial,
		i.min_qty, i.lent_to, i.lent_at, i.lent_due, i.expires_on, i.barcode,
		${L_NULL} AS l_null, ${L_KEY} AS l_key, ${C_NULL} AS c_null, ${C_KEY} AS c_key, i.sort_key AS i_key
	FROM items i LEFT JOIN locations l ON l.id = i.location_id LEFT JOIN categories c ON c.id = i.category_id`;

/** The order v3 sorts on: location (none last), category (none last), item, id. */
const ORDER = "l_null, l_key, c_null, c_key, i_key, i.id";

/** The keyset cursor: the last row of the page just read, as the six sort values. */
export type Cursor = readonly [number, string, number, string, string, number];

const cursorOf = (row: Record<string, unknown>): Cursor => [
	Number(row.l_null),
	String(row.l_key ?? ""),
	Number(row.c_null),
	String(row.c_key ?? ""),
	String(row.i_key ?? ""),
	Number(row.id),
];

/** One page of items: v3's `batches()`, as a `LIMIT` and a cursor rather than a stepped statement. */
const page = async (sql: Sql, after: Cursor | null, batch: number): Promise<Record<string, unknown>[]> => {
	const statement: Statement =
		after === null
			? { sql: `${ITEMS} ORDER BY ${ORDER} LIMIT ?`, params: [batch] }
			: {
					sql: `${ITEMS} WHERE (${L_NULL}, ${L_KEY}, ${C_NULL}, ${C_KEY}, i.sort_key, i.id) > (?, ?, ?, ?, ?, ?) ORDER BY ${ORDER} LIMIT ?`,
					params: [...after, batch],
				};
	return sql.all(statement);
};

/** `CsvExport::tags()` (`:137-146`): tag names by item, in tag sort-key order then id. */
const tags = async (sql: Sql, ids: readonly number[]): Promise<Map<number, string[]>> => {
	const map = new Map<number, string[]>();
	if (ids.length === 0) return map;
	// v3 inlines the ids (`implode(',', $ids)`, `:140`) and so does this, for the reason the first
	// attempt here found the hard way: workerd's SQLite refuses a statement with a few hundred bound
	// parameters ("too many SQL variables at offset 297" with 500 of them), and the values are
	// integers read back from the same database a line earlier, never text a client sent.
	const rows = await sql.all({
		sql: `SELECT it.item_id, t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id IN (${ids.map((id) => Math.trunc(id)).join(",")}) ORDER BY t.sort_key, t.id`,
	});
	for (const row of rows) {
		const id = Number(row.item_id);
		const name = String(row.name);
		const list = map.get(id);
		if (list === undefined) map.set(id, [name]);
		else list.push(name);
	}
	return map;
};

/**
 * `is_scalar($v) ? (string)$v : ''` — the `$s` closure `lines()` builds. A `null` column and an object
 * both come out empty; an integer or a string comes out as itself.
 */
const text = (value: unknown): string =>
	typeof value === "string" ? value : typeof value === "number" ? String(value) : "";

/** `number_format((int)$v / 100, 2, '.', '')`, in integer arithmetic so no float rounding enters. */
const money = (cents: unknown): string => {
	const value = Number(cents);
	const units = Math.trunc(value / 100);
	const rest = Math.abs(value % 100);
	return `${units}.${String(rest).padStart(2, "0")}`;
};

/** One item's twenty cells, in `HEADER`'s order — `lines()`'s array literal, expression for expression. */
const cellsOf = (row: Record<string, unknown>, tagMap: Map<number, string[]>, currency: string): string[] => {
	const id = Number(row.id);
	const value = row.value_cents;
	const minQty = row.min_qty;
	return [
		text(row.id),
		text(row.name),
		text(row.location),
		text(row.category),
		text(row.quantity),
		text(row.notes),
		text(row.image),
		text(row.created_at),
		text(row.updated_at),
		(tagMap.get(id) ?? []).join(", "),
		value === null || value === undefined ? "" : money(value),
		value === null || value === undefined ? "" : currency,
		text(row.purchase_date),
		text(row.serial),
		minQty === null || minQty === undefined ? "" : String(Math.trunc(Number(minQty))),
		text(row.lent_to),
		text(row.lent_at),
		text(row.lent_due),
		text(row.expires_on),
		text(row.barcode),
	];
};

/** The bytes of the BOM: v3 writes `"\xEF\xBB\xBF"` before the header line. */
export const BOM = "\uFEFF";

export interface ExportOptions {
	/** The `currency` setting, already resolved by the caller. */
	readonly currency: string;
	/** `CsvExport::BATCH`, overridable so a case can prove the paging with a few rows. */
	readonly batch?: number;
}

/**
 * `CsvExport::lines()`: the file as a generator of chunks, one per page. The first page's read happens
 * before the first `yield`, so a caller that takes one item has already learned whether the items read
 * works — which is what makes a 500 possible before the first byte.
 */
export async function* lines(sql: Sql, options: ExportOptions): AsyncGenerator<string> {
	const batch = options.batch ?? BATCH;
	let rows = await page(sql, null, batch);
	yield `${BOM}${line(HEADER)}`;
	for (;;) {
		const tagMap = await tags(
			sql,
			rows.map((row) => Number(row.id)),
		);
		for (const row of rows) {
			yield line(cellsOf(row, tagMap, options.currency).map((cell) => protect(cell)));
		}
		if (rows.length < batch) return;
		const last = rows[rows.length - 1];
		rows = await page(sql, cursorOf(last ?? {}), batch);
	}
}
