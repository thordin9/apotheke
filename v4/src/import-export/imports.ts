// `modules/ImportExport/Imports.php`, 975 lines / 37 methods, read at `5d65939e^` (plan §5 Phase 5
// S5b, D248/D255). **This is the simulation quarter only.** v3's `preview()` `:775-806` calls the same
// `row()` `:617-722` the real run does, with `$sim` set: a dry run that writes nothing because every
// write sits behind `$sim === null`, and stand-in ids for what a real run would create count *down*
// from -1. So the slice below is the read side plus `row()`'s `$sim` branch; **S5c is the two
// `$sim === null` branches** (`row()`'s save and loan), `run()` `:368`, `commitRows()` `:462`,
// `errorLine()` `:532`, `hostedLine()` `:549`, `summary()` `:585`, `commit()` `:904`,
// `commitHosted()` `:932`, `rowErrors()` `:948`, `summaryText()` `:954`, `ImportCommitJob` and the
// `/import` page. None of those is stubbed here: a stub that answers would make the next reader think
// the write side exists.
//
// What is carried, method for method:
//
//   upload()    :145-172  the five refusals in v3's order, then `parse()`, then the row, then the file
//   sweep()     :180-198  deletes the stored files of `uploaded` imports older than STALE_SECONDS
//   autoMap()   :201-221  folded header names against `fields()`' aliases, first match per field
//   get()       :224-241  the row, its JSON columns decoded, `result` null when absent
//   recent()    :244-254  the latest uploads, an admin's or this account's
//   rows()      :262-271  the stored CSV parsed, or 410 "upload it again"
//   setMapping():280-286  saves a mapping and its options (the commit route's first half, S5c)
//   mapping()   :295-321  a posted form's columns checked, without saving
//   columns()   :812-822  field => column index
//   blank()     :825-828  an empty Run, v3's key order
//   knownTags() :831-839  every tag there is, folded
//   unique()    :845-852  `array_unique()` per made-list
//   find()      :723-728  a location or category by name: the dry run's first, then the database's
//   create()    :736-754  **the `$sim` branch only** — a stand-in id below 0
//   location()  :330-357  a path split on › / > /, the last segment looked up, created when allowed
//   checkLend() :757-765  what `Loans::lend()` refuses, without lending
//   same()      :875-895  would saving this change anything
//   row()       :617-722  **the `$sim` branch only** — v3's order of validations, unchanged
//   preview()   :775-806  the dry run over every row
//
// Three v3 branches have **no v4 subject** and are named rather than dropped (D257):
//
//   * `hold()` :859-873 — `SELECT … FOR UPDATE` (Postgres) or a self-`UPDATE` (SQLite) that takes the
//     row's lock before the first read. Its unit of work is a *run*; v4's is a batch and the stage's
//     claim is the serialiser (D234), and `hold()` belongs to `commit()`, which is S5c's.
//   * `hosted()` :78 — `Writes::onD1()`. v4 is SQLite-only and has no run-wide transaction, so there
//     is no second branch to pick between.
//   * `ItemRepository::get()`'s `ReadCache::remember()` (`:70-74`) and the `Writes::batches`
//     two-statement read (`:83-89`) — a Worker turn issues the two queries `read()` needs and caches
//     nothing.
//
// Two deltas that are v4's shape rather than v3's, both named where they happen: the item and taxonomy
// reads live **in this module** (`itemRow()`, `taxonomyFind()`) because there is no catalog module in
// v4 yet — P2 will move them, and the four columns each selects are v3's own; and `tags()` (~`Text::
// tags()`, `modules/Core/Libraries/Text.php:51-67`) lives here rather than in `platform/text.ts`
// because it throws `UserError`, which lives in `auth/users.ts` — and that file imports
// `platform/text.ts` for `cleanLine()`, so the other way round would be a cycle.

import { UserError } from "../auth/users";
import {
	barcode,
	expiryDate,
	limit,
	minQty,
	money,
	NAME_MAX,
	NOTES_MAX,
	phpInt,
	purchaseDate,
} from "../catalog/item-input";
import { type Row, type Sql, statement } from "../db/sql";
import type { Blobs } from "../platform/blobs";
import { todayIn, tomorrowIn } from "../platform/calendar";
import { cleanLine, fold } from "../platform/text";
import { type ParsedCsv, parse } from "./cells";

/** `Imports::MAX_BYTES`: the largest CSV an upload may carry. */
export const MAX_BYTES = 5 * 1024 * 1024;

/** `Imports::STALE_SECONDS`: an upload not imported for this long loses its stored file (N-374). */
export const STALE_SECONDS = 86_400;

/** `Imports::PREVIEW_ROWS`. */
export const PREVIEW_ROWS = 50;

/** `Imports::GUEST_UPLOAD` (L-1500), word for word. */
export const GUEST_UPLOAD = "Imports need a signed-in account. Sign in to import a CSV file.";

/** One `imports` row as `get()` returns it. */
export interface ImportRecord {
	readonly id: number;
	readonly file_name: string;
	readonly status: string;
	readonly total_rows: number;
	readonly mapping: readonly string[];
	readonly options: { readonly create: boolean; readonly skip_errors: boolean };
	readonly result: Record<string, unknown> | null;
	readonly created_at: string;
	readonly finished_at: string | null;
	readonly actor: string | null;
}

/** What a run would have created, in v3's three buckets. */
export interface Made {
	readonly location: string[];
	readonly category: string[];
	readonly tag: string[];
}

/** One row of a run: `state` is `new`, `update`, `same` or `error`. */
export interface RunRow {
	line: number;
	state: string;
	name: string;
	error: string;
}

/** `preview()`'s answer — v3's `blank()` plus what the loop fills. */
export interface Run {
	rows: RunRow[];
	created: number;
	updated: number;
	unchanged: number;
	errors: number;
	skipped: number;
	made: Made;
	committed: boolean;
	done_before: boolean;
}

/** A dry run's ledger: stand-in taxonomy ids (below 0) and the items a later row with its id saw. */
interface Sim {
	location: Record<string, number>;
	category: Record<string, number>;
	items: Map<number, Row>;
	next: number;
}

/** What a client sent as the multipart `file` field, or null when there was none. */
export interface UploadFile {
	/** `UploadedFile::getError()`. */
	readonly error: number;
	readonly size: number;
	readonly name: string;
	readonly bytes: Uint8Array;
}

export interface ImportsOptions {
	readonly sql: Sql;
	readonly blobs: Blobs;
	/** The app clock's instant (`APOTHEKE_CLOCK` or the wall clock). */
	readonly now: Date;
	/** The `timezone` setting: what "today" and "tomorrow" are measured in. */
	readonly zone: string;
	/** The `import_create_missing` setting (`db/settings-schema.ts:90`, default true). */
	readonly createMissing: boolean;
	/** `current_actor()`: the account name, or null for a guest or the command line. */
	readonly actor: string | null;
	/** `CurrentUser::isAdmin()`. */
	readonly admin: boolean;
	/** `CurrentUser::resolve()['anon']` — guest browsing, not the anonymous admin. */
	readonly guest: boolean;
}

/** `json_decode((string)$v, true)`, `null` for anything unreadable — v3's helper in `get()`. */
const decode = (stored: unknown): unknown => {
	if (typeof stored !== "string" || stored === "") {
		return null;
	}
	try {
		return JSON.parse(stored);
	} catch {
		return null;
	}
};

/** `(int)$v`. */
const int = (value: unknown): number => {
	const n = Number(value);
	return Number.isFinite(n) ? Math.trunc(n) : 0;
};

/** `is_string($v) && $v !== ''` for the two JSON columns, which `get()` reads as arrays. */
const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.map((v) => String(v)) : []);

/** `!empty($v)` in PHP: false for null, false, 0, "0", "" and []. */
const filled = (value: unknown): boolean => {
	if (
		value === null ||
		value === undefined ||
		value === false ||
		value === 0 ||
		value === "" ||
		value === "0"
	) {
		return false;
	}
	if (Array.isArray(value)) {
		return value.length > 0;
	}
	return true;
};

/** `is_scalar($v) ? (string)$v : ''` — the normaliser `same()` compares with. */
const scalar = (value: unknown): string => {
	if (value === null || value === undefined || typeof value === "object") {
		return "";
	}
	if (typeof value === "boolean") {
		return value ? "1" : "";
	}
	return String(value);
};

/**
 * `Text::tags()` (`modules/Core/Libraries/Text.php:51-67`): split on commas, semicolons and newlines,
 * clean each part to 40 characters, drop a leading `#` and the empties, and keep the first spelling of
 * a name that folds to one already seen. More than 20 distinct names is a refusal, not a truncation.
 */
export const tags = (input: string): string[] => {
	const out = new Map<string, string>();
	for (const part of input.split(/[,;\n]+/u)) {
		const p = cleanLine(part, 40).replace(/^#+/u, "");
		if (p === "") {
			continue;
		}
		const key = fold(p);
		if (!out.has(key)) {
			out.set(key, p);
		}
	}
	if (out.size > 20) {
		throw new UserError("An item can have at most 20 tags.", 422);
	}
	return [...out.values()];
};

/** `Text::tags()` for an array (v3 accepts `string|array`); the import only ever passes a string. */
export const tagsOf = (input: string | readonly unknown[]): string[] =>
	Array.isArray(input)
		? tags((input as readonly unknown[]).map((v) => scalar(v)).join(","))
		: tags(String(input));

/** The four target fields' aliases, ordered: `key => [label, aliases]`, exactly `Imports::fields()`. */
const FIELDS: ReadonlyArray<readonly [string, string, readonly string[]]> = [
	["id", "ID (update that item)", ["id", "item id"]],
	["name", "Name", ["name", "item", "title", "όνομα", "ονομα"]],
	["location", "Location", ["location", "place", "where", "location path", "θεση", "τοποθεσια"]],
	["category", "Category", ["category", "type", "κατηγορια"]],
	["quantity", "Quantity", ["quantity", "qty", "count", "amount", "ποσοτητα"]],
	["notes", "Notes", ["notes", "note", "description", "comment", "σημειωσεις"]],
	["tags", "Tags", ["tags", "tag", "labels"]],
	["value", "Value", ["value", "price", "cost", "τιμη"]],
	["purchase_date", "Purchase date", ["purchase_date", "purchase date", "purchased", "bought"]],
	["serial", "Serial number", ["serial", "serial number", "sn"]],
	["barcode", "Barcode", ["barcode", "ean", "upc", "gtin"]],
	["min_qty", "Low-stock level", ["min_qty", "min qty", "minimum", "low stock"]],
	["expires_on", "Expires on", ["expires_on", "expires", "expiry", "best before", "warranty until"]],
	["lent_to", "Lent to", ["lent_to", "lent to", "borrower"]],
	["lent_due", "Due back", ["lent_due", "due", "due back"]],
];

/** The five `*_MAX` `ItemInput` carries, re-exported nowhere: the import uses the two it refuses on. */
export { NAME_MAX, NOTES_MAX };

/** `Imports::fields()`: `key => [label, aliases]` as ordered data. */
export const fields = (): ReadonlyArray<readonly [string, string, readonly string[]]> => FIELDS;

/** `Imports::key($id)`: the stored file's key, v3's own (`DATA_DIR/tmp/import-<id>.csv`). */
export const key = (id: number): string => `tmp/import-${id}.csv`;

/** The two columns `row()` reads from an item, plus the ones `same()` compares. `ItemRepository::COLS`
 * minus the columns only the item page shows (`image`, `favourite`, `created_at`, `updated_at`, the
 * joined names). */
const ITEM_COLS =
	"i.id, i.name, i.location_id, i.category_id, i.quantity, i.min_qty, i.expires_on, i.notes, i.value_cents, i.lent_to, i.lent_at, i.lent_due, i.purchase_date, i.serial, i.barcode";

/** `ItemRepository::get()` for the import: the row `row()` reads, or null for an unknown id. */
const itemRow = async (sql: Sql, id: number): Promise<Row | null> => {
	const rows = await sql.all(statement(`SELECT ${ITEM_COLS} FROM items i WHERE i.id = ?`, [id]));
	const row = rows[0];
	if (row === undefined) {
		return null;
	}
	const tagsRow = await sql.all(
		statement(
			"SELECT t.id, t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ? ORDER BY t.sort_key, t.id",
			[id],
		),
	);
	return {
		...row,
		id: int(row.id),
		location_id: row.location_id === null ? null : int(row.location_id),
		category_id: row.category_id === null ? null : int(row.category_id),
		quantity: int(row.quantity),
		notes: String(row.notes ?? ""),
		value_cents: row.value_cents === null ? null : int(row.value_cents),
		serial: String(row.serial ?? ""),
		barcode: String(row.barcode ?? ""),
		min_qty: row.min_qty === null ? null : int(row.min_qty),
		tags: tagsRow.map((t) => ({ id: int(t.id), name: String(t.name) })),
	};
};

/** `TaxonomyRepository::find($kind, $name)`: same name, ignoring case and accents. */
const taxonomyFind = async (
	sql: Sql,
	kind: "location" | "category",
	name: string,
): Promise<{ id: number } | null> => {
	const table = kind === "location" ? "locations" : "categories";
	const rows = await sql.all(
		statement(`SELECT id FROM ${table} WHERE name_key = ?`, [fold(cleanLine(name, 120))]),
	);
	const row = rows[0];
	return row === undefined ? null : { id: int(row.id) };
};

/** The store: one `imports` table, one object per upload, and the dry run over them. */
export class Imports {
	constructor(private readonly options: ImportsOptions) {}

	private get sql(): Sql {
		return this.options.sql;
	}

	/** `Imports::guest()`: L-1500's refusal, decided before a byte is read. */
	guest(): boolean {
		return this.options.guest;
	}

	/** `Imports::mine()` (M-1360): the account that uploaded it, or an admin. A guest's upload is an
	 * admin's only. */
	mine(imp: ImportRecord): boolean {
		const me = this.options.actor;
		return (me !== null && imp.actor === me) || this.options.admin;
	}

	/** `Imports::actor()`. */
	actor(): string | null {
		return this.options.actor;
	}

	/**
	 * `Imports::upload()`: store an upload and register it. The five refusals are v3's and in its
	 * order — a guest before anything, no file / a failed transfer, the size cap, a NUL in the first
	 * 4,096 bytes, then the parse — and the row is inserted **before** the file is written (:164 then
	 * :168), which is the only reason `rows()` has a 410 to answer (D256).
	 */
	async upload(file: UploadFile | null): Promise<number> {
		if (this.guest()) {
			throw new UserError(GUEST_UPLOAD, 403);
		}
		if (file === null || file.error !== 0) {
			throw new UserError("Choose a CSV file to import.", 422);
		}
		if (file.size > MAX_BYTES) {
			throw new UserError("That file is larger than 5 MB.", 422);
		}
		if (file.bytes.subarray(0, 4096).includes(0)) {
			throw new UserError("That does not look like a CSV file.", 422);
		}
		// `CsvCells::parse()` before anything is written: a file that is not a CSV leaves no row.
		const parsed: ParsedCsv = parse(file.bytes);
		const name = cleanLine(file.name, 120) || "import.csv";
		await this.sql.batch([
			statement(
				`INSERT INTO imports (file_name, status, total_rows, mapping, options, created_at, actor)
				 VALUES (?,?,?,?,?,?,?)`,
				[
					name,
					"uploaded",
					parsed.rows.length,
					JSON.stringify(autoMap(parsed.header)),
					JSON.stringify({ create: this.options.createMissing, skip_errors: false }),
					this.stamp(),
					this.options.actor,
				],
			),
		]);
		// `insertID()` is a readback on v4's `Sql` (D26): the newest row, which is this one.
		const rows = await this.sql.all(statement("SELECT id FROM imports ORDER BY id DESC LIMIT 1"));
		const id = int(rows[0]?.id ?? 0);
		await this.options.blobs.put(key(id), file.bytes, { contentType: "text/csv; charset=utf-8" });
		return id;
	}

	/** `Imports::sweep()` (N-374): the stored files of uploads still waiting after a day. The rows stay. */
	async sweep(): Promise<number[]> {
		const cutoff = this.stamp(new Date(this.options.now.getTime() - STALE_SECONDS * 1000));
		const rows = await this.sql.all(
			statement("SELECT id FROM imports WHERE status = 'uploaded' AND created_at < ? ORDER BY id", [cutoff]),
		);
		const swept: number[] = [];
		for (const row of rows) {
			const id = int(row.id);
			if ((await this.options.blobs.head(key(id))) !== null) {
				await this.options.blobs.delete(key(id));
				swept.push(id);
			}
		}
		return swept;
	}

	/** `Imports::get()`: the row with its three JSON columns decoded. */
	async get(id: number): Promise<ImportRecord | null> {
		const rows = await this.sql.all(statement("SELECT * FROM imports WHERE id = ?", [id]));
		const r = rows[0];
		if (r === undefined) {
			return null;
		}
		const options = decode(r.options);
		const opt = (options !== null && typeof options === "object" ? options : {}) as Record<string, unknown>;
		const result = r.result === null || r.result === undefined ? null : decode(r.result);
		return {
			id: int(r.id),
			file_name: String(r.file_name),
			status: String(r.status),
			total_rows: int(r.total_rows),
			mapping: stringList(decode(r.mapping)),
			options: { create: filled(opt.create), skip_errors: filled(opt.skip_errors) },
			result: result !== null && typeof result === "object" ? (result as Record<string, unknown>) : null,
			created_at: String(r.created_at),
			finished_at: r.finished_at === null ? null : String(r.finished_at),
			actor: r.actor === null ? null : String(r.actor),
		};
	}

	/** `Imports::recent()`: the latest uploads, newest first — an admin's, or this account's (N-1441). */
	async recent(n = 10): Promise<Row[]> {
		const cols =
			"SELECT id, file_name, status, total_rows, created_at, finished_at, actor, result FROM imports";
		if (this.options.admin) {
			return this.sql.all(statement(`${cols} ORDER BY id DESC LIMIT ${int(n)}`));
		}
		const me = this.options.actor;
		return me === null
			? []
			: this.sql.all(statement(`${cols} WHERE actor = ? ORDER BY id DESC LIMIT ${int(n)}`, [me]));
	}

	/** `Imports::rows()`: the stored CSV, or 410 "upload it again" when the object is gone. */
	async rows(imp: ImportRecord): Promise<ParsedCsv> {
		const csv = await this.options.blobs.get(key(imp.id));
		if (csv === null) {
			throw new UserError("The uploaded file is gone – upload it again.", 410);
		}
		return parse(new Uint8Array(csv));
	}

	/** `Imports::setMapping()`: save the mapping and options chosen in the form. */
	async setMapping(
		id: number,
		header: readonly string[],
		post: MappingPost,
	): Promise<[string[], ImportOptions]> {
		const [map, opt] = mapping(header, post);
		await this.sql.batch([
			statement("UPDATE imports SET mapping = ?, options = ? WHERE id = ?", [
				JSON.stringify(map),
				JSON.stringify(opt),
				id,
			]),
		]);
		return [map, opt];
	}

	/** `Imports::location()`: a location by name or path, created when allowed. */
	private async location(v: string, create: boolean, made: string[], sim: Sim): Promise<number | null> {
		const parts = v
			.split(/\s*(?:›|>|\/)\s*/u)
			.map((p) => cleanLine(p, 120))
			.filter((p) => p !== "");
		if (parts.length === 0) {
			return null;
		}
		const last = parts[parts.length - 1] as string;
		const ex = await this.find("location", last, sim);
		if (ex !== null) {
			return ex.id;
		}
		if (!create) {
			throw new UserError(`Unknown location “${last}”.`, 422);
		}
		let parent: number | null = null;
		for (const p of parts) {
			const r = await this.create("location", p, sim);
			if (r.created) {
				made.push(r.name);
			}
			parent = r.id;
		}
		return parent;
	}

	/**
	 * `Imports::preview()`: what `run()` would answer for a dry run, every validation error included,
	 * found without writing anything — so with no transaction, savepoint or lock (D1). A done import
	 * previews nothing (`done_before`), as a run does.
	 */
	async preview(imp: ImportRecord): Promise<Run> {
		const out = blank();
		const status = await this.sql.all(statement("SELECT status FROM imports WHERE id = ?", [imp.id]));
		if (String(status[0]?.status ?? "") === "done") {
			out.done_before = true;
			return out;
		}
		const { rows } = await this.rows(imp);
		const col = columns(imp.mapping);
		const create = imp.options.create;
		const knownTags = await this.knownTags();
		const tomorrow = tomorrowIn(this.options.zone, this.options.now);
		const sim: Sim = { location: {}, category: {}, items: new Map(), next: 0 };
		for (const [n, r] of rows.entries()) {
			const held = { name: "" };
			try {
				const state = await this.row(r, col, create, tomorrow, knownTags, out, held, sim);
				out.rows.push({ line: n + 2, state, name: held.name, error: "" });
			} catch (error) {
				if (!(error instanceof UserError)) {
					throw error;
				}
				out.errors++;
				out.rows.push({ line: n + 2, state: "error", name: held.name, error: error.message });
			}
		}
		out.made = unique(out.made);
		return out;
	}

	/**
	 * `Imports::row()`'s `$sim` branch: read one CSV row, find or (when allowed) create its location,
	 * category and tags, and say what saving it would do — `new`, `update` or `same`. `$sim` null is
	 * S5c's (the save and the loan); the dry run never takes it, and nothing here pretends to.
	 */
	private async row(
		r: readonly string[],
		col: Readonly<Record<string, number>>,
		create: boolean,
		tomorrow: string,
		knownTags: Record<string, boolean>,
		out: Run,
		name: { name: string },
		sim: Sim,
	): Promise<string> {
		const get = (k: string): string => {
			const index = col[k];
			return index === undefined ? "" : String(r[index] ?? "").trim();
		};
		const id = get("id");
		let existing: Row | null = null;
		if (id !== "") {
			if (!/^[0-9]+$/.test(id)) {
				throw new UserError("ID must be a number.", 422);
			}
			existing = sim.items.get(Number(id)) ?? (await itemRow(this.sql, Number(id)));
		}
		const cleaned = cleanLine(get("name"), Number.MAX_SAFE_INTEGER);
		name.name = cleaned;
		if (cleaned === "") {
			throw new UserError("Name is empty.", 422);
		}
		limit("Name", cleaned, NAME_MAX);
		limit("Notes", get("notes"), NOTES_MAX);
		const qtyRaw = get("quantity");
		const qty =
			qtyRaw === "" ? (existing !== null ? int(existing.quantity) : 1) : phpInt(qtyRaw, 0, 1_000_000);
		if (qty === false) {
			throw new UserError(`Quantity “${qtyRaw}” is not a whole number from 0 to 1,000,000.`, 422);
		}
		const csvTags = col.tags === undefined ? [] : tags(get("tags"));
		/** `$keep`: the column's value when there is one, else the existing item's, else the empty parse. */
		const existingText = (k: string): string => (existing === null ? "" : String(existing[k] ?? ""));
		const existingTagNames =
			existing !== null && Array.isArray(existing.tags)
				? (existing.tags as { name: string }[]).map((t) => t.name)
				: [];
		const existingOr = (k: string): unknown => (existing === null ? null : existing[k]);
		const inFields = {
			name: cleaned,
			quantity: qty,
			notes: col.notes === undefined ? existingText("notes") : [...get("notes")].slice(0, NOTES_MAX).join(""),
			value_cents:
				col.value === undefined ? (existingOr("value_cents") as number | null) : money(get("value")),
			purchase_date:
				col.purchase_date === undefined
					? (existingOr("purchase_date") as string | null)
					: purchaseDate(get("purchase_date"), tomorrow),
			expires_on:
				col.expires_on === undefined
					? (existingOr("expires_on") as string | null)
					: expiryDate(get("expires_on")),
			serial: col.serial === undefined ? existingText("serial") : cleanLine(get("serial"), 100),
			barcode: col.barcode === undefined ? existingText("barcode") : barcode(get("barcode")),
			min_qty: col.min_qty === undefined ? (existingOr("min_qty") as number | null) : minQty(get("min_qty")),
			tags: col.tags === undefined ? existingTagNames : csvTags,
			location_id: null as number | null,
			category_id: null as number | null,
		};
		for (const t of csvTags) {
			// An item's own tags exist already.
			if (knownTags[fold(t)] === true) {
				continue;
			}
			if (!create) {
				throw new UserError(`Unknown tag “${t}”.`, 422);
			}
			knownTags[fold(t)] = true;
			out.made.tag.push(t);
		}
		inFields.location_id =
			col.location === undefined
				? existing !== null && existing.location_id !== null
					? int(existing.location_id)
					: null
				: await this.location(get("location"), create, out.made.location, sim);
		const c = cleanLine(get("category"), 120);
		if (col.category === undefined) {
			inFields.category_id =
				existing !== null && existing.category_id !== null ? int(existing.category_id) : null;
		} else if (c === "") {
			inFields.category_id = null;
		} else {
			const ex = await this.find("category", c, sim);
			if (ex !== null) {
				inFields.category_id = ex.id;
			} else if (create) {
				const made = await this.create("category", c, sim);
				inFields.category_id = made.id;
				out.made.category.push(made.name);
			} else {
				throw new UserError(`Unknown category “${c}”.`, 422);
			}
		}
		const lentTo = cleanLine(get("lent_to"), 100);
		const due = col.lent_due === undefined ? null : expiryDate(get("lent_due"));
		const lend = lentTo !== "" && lentTo !== String(existing?.lent_to ?? "");
		if (existing !== null && !lend && same(existing, inFields)) {
			// Nothing to change: no save, no history entry, updated_at kept.
			out.unchanged++;
			return "same";
		}
		if (lend) {
			checkLend(lentTo, due, todayIn(this.options.zone, this.options.now));
		}
		if (existing !== null) {
			// A later row with this id sees the saved item.
			const merged: Row = {
				tags: inFields.tags.map((t) => ({ name: t })),
				lent_to: lend ? lentTo : (existing.lent_to ?? null),
				barcode: barcode(inFields.barcode),
			};
			for (const [k, v] of Object.entries(inFields)) {
				if (!(k in merged)) {
					merged[k] = v;
				}
			}
			for (const [k, v] of Object.entries(existing)) {
				if (!(k in merged)) {
					merged[k] = v;
				}
			}
			sim.items.set(int(existing.id), merged);
		}
		if (existing !== null) {
			out.updated++;
			return "update";
		}
		out.created++;
		return "new";
	}

	/** `Imports::find()`: the dry run's stand-in first, then the database's. */
	private async find(kind: "location" | "category", name: string, sim: Sim): Promise<{ id: number } | null> {
		const made = sim[kind][fold(cleanLine(name, 120))];
		return made === undefined ? taxonomyFind(this.sql, kind, name) : { id: made };
	}

	/** `Imports::create()`'s `$sim` branch: a stand-in id below 0 for what a real run would create. */
	private async create(
		kind: "location" | "category",
		name: string,
		sim: Sim,
	): Promise<{ id: number; name: string; created: boolean }> {
		const ex = await this.find(kind, name, sim);
		if (ex !== null) {
			return { id: ex.id, name, created: false };
		}
		const cleaned = cleanLine(name, 120);
		sim.next -= 1;
		const id = sim.next;
		sim[kind][fold(cleaned)] = id;
		return { id, name: cleaned, created: true };
	}

	/** `Imports::knownTags()`: every tag there is, folded. */
	private async knownTags(): Promise<Record<string, boolean>> {
		const known: Record<string, boolean> = {};
		for (const row of await this.sql.all(statement("SELECT name FROM tags"))) {
			known[fold(String(row.name))] = true;
		}
		return known;
	}

	/** `gmdate('Y-m-d H:i:s', …)` at an instant: the stored form (§4 rule 9). */
	private stamp(at: Date = this.options.now): string {
		return at.toISOString().slice(0, 19).replace("T", " ");
	}
}

/** The form/query fields `mapping()` reads. */
export interface MappingPost {
	readonly col?: unknown;
	readonly create?: unknown;
	readonly skip_errors?: unknown;
}

/** What `mapping()` answers: the map and the two options. */
export interface ImportOptions {
	readonly create: boolean;
	readonly skip_errors: boolean;
}

/**
 * `Imports::mapping()`: the mapping and options of a form's fields, checked (setMapping() without
 * saving them). v3's legacy string handling is kept: a `col` that is a *string* indexes its own
 * characters, so `"name"` yields `n`, `a`, `m`, `e` — one character, never a field.
 */
export const mapping = (header: readonly string[], post: MappingPost): [string[], ImportOptions] => {
	const known = new Map(FIELDS.map(([key, label]) => [key, label] as const));
	const cols = post.col ?? null;
	const map: string[] = [];
	const seen: Record<string, boolean> = {};
	for (let i = 0; i < header.length; i++) {
		let raw: unknown;
		if (typeof cols === "string") {
			raw = cols[i] ?? "";
		} else if (Array.isArray(cols) || (cols !== null && typeof cols === "object")) {
			raw = (cols as Record<string | number, unknown>)[i] ?? "";
		} else {
			raw = "";
		}
		let k =
			raw === null || raw === undefined || typeof raw === "object" || typeof raw === "boolean"
				? "Array"
				: String(raw);
		if (k !== "" && !known.has(k)) {
			k = "";
		}
		if (k !== "" && seen[k] === true) {
			throw new UserError(`“${known.get(k) ?? k}” is chosen for two columns.`, 422);
		}
		if (k !== "") {
			seen[k] = true;
		}
		map.push(k);
	}
	if (seen.name !== true) {
		throw new UserError("Choose which column holds the item name.", 422);
	}
	return [map, { create: filled(post.create), skip_errors: filled(post.skip_errors) }];
};

/** `Imports::columns()`: field => column index. */
export const columns = (map: readonly string[]): Record<string, number> => {
	const col: Record<string, number> = {};
	for (const [i, k] of map.entries()) {
		if (typeof k === "string" && k !== "") {
			col[k] = i;
		}
	}
	return col;
};

/** `Imports::blank()`: an empty Run, v3's key order. */
export const blank = (): Run => ({
	rows: [],
	created: 0,
	updated: 0,
	unchanged: 0,
	errors: 0,
	skipped: 0,
	made: { location: [], category: [], tag: [] },
	committed: false,
	done_before: false,
});

/** `Imports::unique()`: `array_unique()` per made-list, first spelling kept. */
export const unique = (made: Made): Made => ({
	location: [...new Set(made.location)],
	category: [...new Set(made.category)],
	tag: [...new Set(made.tag)],
});

/** `Imports::autoMap()`: column index => field key (`""` = ignore), guessed from the header names. */
export const autoMap = (header: readonly string[]): string[] => {
	const map: string[] = [];
	const used: Record<string, boolean> = {};
	for (const h of header) {
		let k = "";
		const f = fold(h.trim());
		for (const [key, , aliases] of FIELDS) {
			if (used[key] !== true && aliases.includes(f)) {
				k = key;
				break;
			}
		}
		if (k !== "") {
			used[k] = true;
		}
		map.push(k);
	}
	return map;
};

/**
 * `preg_replace('/[^\P{Cc}\s]/u', '', $to)`: every control character that is not whitespace, as a
 * code-point test (PCRE's `Cc` is `\x00-\x1F`, `\x7F-\x9F`; its `\s` covers `\t\n\v\f\r`).
 */
const withoutControls = (text: string): string => {
	let out = "";
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		const printable = !(code <= 0x08 || (code >= 0x0e && code <= 0x1f) || (code >= 0x7f && code <= 0x9f));
		if (printable) {
			out += ch;
		}
	}
	return out;
};

/** `Imports::checkLend()`: what `Loans::lend()` refuses for an import's row, without lending. */
export const checkLend = (to: string, due: string | null, today: string): void => {
	const visible = cleanLine(withoutControls(to), 100);
	if (visible === "") {
		throw new UserError("Enter who you lent it to.", 422);
	}
	if (due !== null && due < today) {
		throw new UserError("The due date cannot be before the lent date.", 422);
	}
};

/** `Imports::same()`: would saving `in` change nothing on `existing`? */
export const same = (existing: Row, incoming: Record<string, unknown>): boolean => {
	for (const k of [
		"name",
		"quantity",
		"notes",
		"value_cents",
		"purchase_date",
		"expires_on",
		"serial",
		"min_qty",
		"location_id",
		"category_id",
	]) {
		if (scalar(existing[k] ?? null) !== scalar(incoming[k] ?? null)) {
			return false;
		}
	}
	if (scalar(existing.barcode ?? null) !== barcode(scalar(incoming.barcode))) {
		return false;
	}
	const foldSorted = (list: readonly unknown[]): string[] =>
		list.map((v) => fold(scalar(v))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const have = Array.isArray(existing.tags)
		? (existing.tags as { name: string }[]).map((t) => String(t.name))
		: [];
	const mine = Array.isArray(incoming.tags) ? (incoming.tags as string[]) : [];
	return JSON.stringify(foldSorted(have)) === JSON.stringify(foldSorted(mine));
};
