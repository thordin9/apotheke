// `modules/ImportExport/Imports.php`, 975 lines / 37 methods, read at `5d65939e^` (plan §5 Phase 5).
// S5b (D248/D255) carried the read side and `row()`'s `$sim` branch — v3's `preview()` `:775-806` calls
// the same `row()` `:617-722` the real run does, with `$sim` set: a dry run that writes nothing because
// every write sits behind `$sim === null`, and stand-in ids for what a real run would create count
// *down* from -1. **S5c-1 (D496) added the write half**: `row()`'s `$sim === null` branches (the save
// and the loan), `commitRows()` `:462`, `errorLine()` `:532`, `summary()` `:585`, `commit()` `:904`,
// `rowErrors()` `:948`, `summaryText()` `:954`, and the `/import` pages (`import-page.ts`). **S5c-2**
// (D508) added what the job needs: `commitRows()`'s optional `JobContext` — the chunked checkpoint and
// the stop request (`:512-516`), and the three `JobFailed`s the job path answers with (`:468`, `:478`,
// `:522`) instead of the page's `UserError`s, which `commitHosted()` `:932-946` converts back.
// `run()` `:368` is the all-or-nothing body v4 does not have: see the divergence below.
//
// **D497's divergence, in one place.** v3 has TWO commit bodies — `run()` `:368-442`, one transaction
// with a `SAVEPOINT imp_row` per line on its own database, and `commitRows()` `:462-529`, one
// transaction per line with the `import_rows` marker, on the hosted one. v4 has one, the marker's, on
// every backend (`sql.batch()` is the unit of work and there is no `begin()` to nest a savepoint in,
// `db/sql.ts:5-7`), so `run()`/`commitHosted()` have no v4 subject and `ImportsTest`'s all-or-nothing
// case stays scheduled as a NAMED NON-FLIP. The cost, where a reader meets it: on a self-hosted
// install a commit that fails on line 5 leaves lines 1-4 imported and a new commit resumes, where v3
// rolled back and imported nothing. `commit()` below is v3's hosted body (`commitHosted()`), and the
// per-line shape is pinned by `test/import-export/import-engine.spec.ts`.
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

import { ActivityLogger } from "../activity/logger";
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
import { saveItem } from "../catalog/item-save";
import { GuardFailed, guard, runUnit } from "../db/guard";
import { dropRefs, type Ref } from "../db/ref";
import { decodeSetting } from "../db/settings-schema";
import type { Statement } from "../db/sql";
import { type Row, type Sql, statement } from "../db/sql";
import { JobFailed, JobInterrupted } from "../jobs/queue";
import type { Blobs } from "../platform/blobs";
import { todayIn, tomorrowIn } from "../platform/calendar";
import { CONFIG_DEFAULTS } from "../platform/config";
import { cleanLine, fold } from "../platform/text";
import { setParent, create as taxonomyCreate, get as taxonomyGet } from "../taxonomy/repo";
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

/** What a real row leaves for the caller's one batch (`$later`): the item and its loan. */
interface Later {
	item: {
		readonly existing: Row | null;
		readonly input: Record<string, unknown>;
		readonly lend: boolean;
		readonly lentTo: string;
		readonly due: string | null;
	} | null;
}

/** `commitRows()`'s answer — v3's `summary()` `:585-600`. */
export interface Summary {
	created: number;
	updated: number;
	unchanged: number;
	skipped: number;
	made: Made;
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
	readonly fileLimit?: number | undefined;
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
	"i.id, i.name, i.location_id, l.name AS location, i.category_id, c.name AS category, i.quantity, i.min_qty, i.expires_on, i.notes, i.value_cents, i.lent_to, i.lent_at, i.lent_due, i.purchase_date, i.serial, i.barcode";

/** `ItemRepository::FROM` `:64`: the two names the change log prints (`saveItem()`'s compare and its
 * `moved` entry read them, so a row without them records a spurious `category` change). */
const ITEM_FROM =
	"FROM items i LEFT JOIN locations l ON l.id = i.location_id LEFT JOIN categories c ON c.id = i.category_id";

/** `ItemRepository::get()` for the import: the row `row()` reads, or null for an unknown id. */
const itemRow = async (sql: Sql, id: number): Promise<Row | null> => {
	const rows = await sql.all(statement(`SELECT ${ITEM_COLS} ${ITEM_FROM} WHERE i.id = ?`, [id]));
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
		this.checkPlan(Math.max(file.size, file.bytes.byteLength));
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
		this.checkPlan(csv.byteLength);
		return parse(new Uint8Array(csv));
	}
	private checkPlan(bytes: number): void {
		const hard = this.options.fileLimit;
		if (hard !== undefined && bytes > hard)
			throw new UserError(`Your plan allows at most ${hard} bytes per import.`, 422);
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
	private async location(
		v: string,
		create: boolean,
		made: string[],
		sim: Sim | null,
	): Promise<number | null> {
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
				// `:347-349`: a dry run only notes the parent, a real run writes it.
				if (parent !== null && sim === null) {
					await setParent(this.sql, r.id, parent);
				}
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
				const state = await this.row(r, col, create, tomorrow, knownTags, out, held, sim, null);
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
	 * `Imports::row()` `:617-722`, whole: read one CSV row, find or (when allowed) create its
	 * location, category and tags, and say what saving it would do — `new`, `update` or `same`.
	 *
	 * `sim` non-null is the dry run (`preview()`, and the probe pass `commitRows()` does before it
	 * writes): stand-in ids below 0, the saved item kept in the ledger, nothing written.
	 *
	 * `sim` null is the real pass: `location()`/`create()` write the entry now (each its own unit,
	 * which a retry finds again — `hostedLine()` `:549-578`), and the item's save and its loan are
	 * LEFT in `later` for the caller's one batch. That is v3's `$defer` and `$later` closure, and it
	 * is why the item, its tags, its history, its loan and the line's marker are one unit.
	 */
	private async row(
		r: readonly string[],
		col: Readonly<Record<string, number>>,
		create: boolean,
		tomorrow: string,
		knownTags: Record<string, boolean>,
		out: Run,
		name: { name: string },
		sim: Sim | null,
		later: Later | null,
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
			existing = sim?.items.get(Number(id)) ?? (await itemRow(this.sql, Number(id)));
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
		if (sim !== null) {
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
		} else if (later !== null) {
			// `$sim === null && $defer`: the save and the loan are the caller's unit, not ours.
			later.item = { existing, input: inFields, lend, lentTo, due };
		}
		if (existing !== null) {
			out.updated++;
			return "update";
		}
		out.created++;
		return "new";
	}

	/** `Imports::find()`: the dry run's stand-in first, then the database's. */
	private async find(
		kind: "location" | "category",
		name: string,
		sim: Sim | null,
	): Promise<{ id: number } | null> {
		const made = sim === null ? undefined : sim[kind][fold(cleanLine(name, 120))];
		return made === undefined ? taxonomyFind(this.sql, kind, name) : { id: made };
	}

	/** `Imports::create()`'s `$sim` branch: a stand-in id below 0 for what a real run would create. */
	private async create(
		kind: "location" | "category",
		name: string,
		sim: Sim | null,
	): Promise<{ id: number; name: string; created: boolean }> {
		const ex = await this.find(kind, name, sim);
		if (ex !== null) {
			return { id: ex.id, name, created: false };
		}
		// `$sim === null`: the real write, `TaxonomyRepository::create()` `:127-139` — the entry and
		// the stored row with that key if another row already holds it.
		if (sim === null) {
			return taxonomyCreate(this.sql, kind, name, this.stamp());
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

	/**
	 * `Imports::commit()` `:904-922`: the real import, after a preview. Null: another submit imported it
	 * first (`done_before`).
	 *
	 * v3 has two bodies — a run-wide transaction on its own database, `commitRows()` line by line on
	 * the hosted one — and v4 has ONE, the per-line one, on every backend (D497): `sql.batch()` is the
	 * unit of work and there is no `begin()` to nest a savepoint in (`db/sql.ts:5-7`). The dry run
	 * still comes first, exactly as `commitHosted()` `:932-946` does it, so a file with errors and no
	 * `skip_errors` imports nothing and answers v3's sentence.
	 *
	 * **The divergence, where a reader meets it (D497):** on a self-hosted install a commit that fails
	 * on line 5 leaves lines 1-4 imported — each with its marker — and a new commit resumes where it
	 * stopped, where v3 rolled the whole run back. v3's own hosted driver had the same behaviour, and
	 * the compensating-delete alternative cannot restore an updated row's previous values.
	 */
	async commit(imp: ImportRecord): Promise<Summary | null> {
		if (imp.status === "done") {
			throw new UserError("This file was imported already.", 409);
		}
		const pre = await this.preview(imp);
		if (pre.done_before) {
			return null;
		}
		if (pre.errors > 0 && !imp.options.skip_errors) {
			throw rowErrors(pre.errors);
		}
		try {
			return await this.commitRows(imp);
		} catch (error) {
			// `commitHosted()` `:943-945`: a row that failed only now (it changed meanwhile) is the
			// page's 422 — what is in stays, and a new commit resumes.
			if (error instanceof JobFailed) {
				throw new UserError(error.message, 422);
			}
			throw error;
		}
	}

	/**
	 * `Imports::commitRows()` `:462-529`: one line at a time, each its own unit with its
	 * `import_rows` marker, so a run that stopped resumes at the first unmarked line and no line is
	 * imported twice.
	 *
	 * v3 has a second loop for the hosted database (`hostedLine()` `:549-578`) and a per-line
	 * transaction here; v4 has the hosted shape on every backend (D497), so this is the only loop and
	 * `hostedLine()` has no separate body to port. The marker is claimed by a GUARD, not by
	 * `affectedRows()`: `changes` is `null` on the DO driver (D26), and the guard is the same decision
	 * — the unit aborts when another run's marker is already there (`db/guard.ts`).
	 */
	async commitRows(imp: ImportRecord, progress?: ImportProgress, chunk = 50): Promise<Summary> {
		const id = imp.id;
		const status = (
			await this.sql.all(statement("SELECT status, result FROM imports WHERE id = ?", [id]))
		)[0];
		if (status === undefined) {
			// `:468`: the JOB path's answer; the page never gets here (its own `commit()` reads the row
			// first) and `commitHosted()` turns it back into a 422.
			throw new JobFailed("Import not found.");
		}
		if (String(status.status) === "done") {
			// An earlier attempt (or the page) imported it: its recorded result, with the markers'
			// counts filling anything the row does not carry (`:464-470`).
			const done = decode(status.result);
			return {
				...(await this.summary(id)),
				...(done !== null && typeof done === "object" ? (done as Partial<Summary>) : {}),
			};
		}
		let rows: readonly (readonly string[])[];
		try {
			({ rows } = await this.rows(imp));
		} catch (error) {
			// `:476-479`: a stored file that is gone is the JOB's final failure, not a retry.
			if (error instanceof UserError) {
				throw new JobFailed(error.message);
			}
			throw error;
		}
		const col = columns(imp.mapping);
		const create = imp.options.create;
		const knownTags = await this.knownTags();
		const tomorrow = tomorrowIn(this.options.zone, this.options.now);
		const total = rows.length;
		await progress?.checkpoint({ done: 0, total });
		for (const [n, r] of rows.entries()) {
			await this.line(id, n + 2, r, col, create, tomorrow, knownTags);
			// `:512-516`: every `chunk` rows a checkpoint, then the worker's stop request — the row
			// goes back to `queued` with what it has imported marked, and the next attempt resumes.
			if (progress !== undefined && (n + 1) % chunk === 0 && n + 1 < total) {
				await progress.checkpoint({ done: n + 1, total });
				if (progress.stopRequested()) {
					throw new JobInterrupted(`import ${id}: stopped at row ${n + 1}`);
				}
			}
		}
		await progress?.checkpoint({ done: total, total });
		const sum = await this.summary(id);
		if (sum.skipped > 0 && !imp.options.skip_errors) {
			throw new JobFailed("Some rows have errors. Fix the file, or commit again with skip_errors.");
		}
		await this.sql.batch([
			statement(
				"UPDATE imports SET status = 'done', finished_at = ?, result = ? WHERE id = ? AND status <> 'done'",
				[this.stamp(), JSON.stringify(sum), id],
			),
		]);
		await this.options.blobs.delete(key(id));
		return sum;
	}

	/**
	 * One line of `commitRows()` (`hostedLine()` `:549-578`, and `commitRows()`'s own loop): a dry run
	 * of the row first, writing nothing, so the line's error is v3's sentence and nothing is created
	 * for a row that would fail; then the real pass — locations and categories created now, the item
	 * and its loan left for one batch — and that batch is the marker's claim, the item's save, its
	 * tags, its history, its loan and the marker, all or nothing.
	 */
	private async line(
		id: number,
		line: number,
		r: readonly string[],
		col: Readonly<Record<string, number>>,
		create: boolean,
		tomorrow: string,
		knownTags: Record<string, boolean>,
	): Promise<void> {
		const held = await this.sql.all(
			statement("SELECT 1 FROM import_rows WHERE import_id = ? AND line = ? AND state <> 'error'", [
				id,
				line,
			]),
		);
		if (held.length > 0) {
			return;
		}
		const tags = { ...knownTags };
		try {
			// 1. the probe: what `row()` would answer for this line, writing nothing (`:552-560`).
			const probe = blank();
			const name = { name: "" };
			const sim: Sim = { location: {}, category: {}, items: new Map(), next: 0 };
			await this.row(r, col, create, tomorrow, knownTags, probe, name, sim, null);
			// The probe's "made" tags are put back: what the line MAKES is the real pass's answer, and
			// the marker records it (`hostedLine()` `:558`, `$knownTags = $tags`).
			for (const k of Object.keys(knownTags)) {
				delete knownTags[k];
			}
			Object.assign(knownTags, tags);
			// 2. for real: the locations and categories created above stay; the item and its loan are
			//    left for the batch.
			const out = blank();
			const later: Later = { item: null };
			const state = await this.row(r, col, create, tomorrow, knownTags, out, name, null, later);
			const made = JSON.stringify(unique(out.made));
			const steps: Statement[] = [
				// The marker first, and only when no run has it: 0 rows for v3's `affectedRows() !== 1`
				// is this guard, and the unit is rolled back either way (`db/guard.ts`).
				guard("EXISTS (SELECT 1 FROM import_rows WHERE import_id = ? AND line = ? AND state <> 'error')", [
					id,
					line,
				]),
				statement(
					`INSERT INTO import_rows (import_id, line, state, made) VALUES (?, ?, ?, ?)
					 ON CONFLICT (import_id, line) DO UPDATE SET state = excluded.state, made = excluded.made, error = ''
					 WHERE import_rows.state = 'error'`,
					[id, line, state, made],
				),
			];
			const refs: Ref[] = later.item === null ? [] : await this.itemSteps(steps, later.item);
			if (refs.length > 0) {
				steps.push(dropRefs(refs));
			}
			try {
				await runUnit(this.sql, steps);
			} catch (error) {
				if (error instanceof GuardFailed) {
					// Another run imported this line between the read and the batch: it keeps its
					// marker and this run writes nothing (`:565-568`).
					return;
				}
				throw error;
			}
		} catch (error) {
			// The row's tags were rolled back with it; a line another run imported keeps that run's
			// marker (`errorLine()`'s `WHERE import_rows.state = 'error'` `:533-536`).
			for (const k of Object.keys(knownTags)) {
				delete knownTags[k];
			}
			Object.assign(knownTags, tags);
			if (!(error instanceof UserError)) {
				throw error;
			}
			await this.errorLine(id, line, error.message);
		}
	}

	/**
	 * `ItemRepository::saveRef()` + `Loans::lendIn()`, as steps of the line's batch: the item (its own
	 * INSERT or UPDATE, tags, history) and, when the row lends, the loan and its `lent` entry.
	 *
	 * **Lending is not a v4 module yet** (the `/lent` page and `POST item/{id}/(lend|return)` are a later
	 * slice), so the two statements the import needs are carried here, in `lendSteps()` below, rather
	 * than pretending a repository exists. They are `Loans::lendIn()` `:77-82` → `queueLend()` `:102-106`
	 * verbatim; when the Lending slice lands they move there and this call keeps its shape.
	 *
	 * v3 puts `$later($uow)` after the marker and both in one unit; v4 appends the same steps to the
	 * same batch, and the refs they claim are dropped at its end. The item's id is not known while a
	 * create's batch is being built, and the import never needs it — the loan points at the ref.
	 */
	private async itemSteps(into: Statement[], item: NonNullable<Later["item"]>): Promise<Ref[]> {
		const refs: Ref[] = [];
		const saved = await saveItem({
			sql: this.sql,
			existing: item.existing as never,
			input: item.input as never,
			removeImage: false,
			now: this.stamp(),
			history: new ActivityLogger(() => this.options.actor, this.stamp()),
			// The change log's `created` row names the location and category it went into
			// (`ItemRepository::saveRef()` `:172-180`), read before the batch as `:186-189` does.
			names: await this.namesOf(item),
			into: { steps: into, refs },
		});
		if (item.lend) {
			this.lendSteps(
				into,
				saved.ref ?? saved.id,
				String(item.input.name ?? ""),
				item.existing === null ? null : (item.existing.lent_to as string | null),
				item.lentTo,
				item.due,
			);
		}
		return refs;
	}

	/**
	 * `Loans::queueLend()` `:102-106`, as steps: `lendIn()` `:77-82` is `checked()` (`:84-100`) and
	 * then this. `checked()` has already run in the probe pass (`checkLend()`), which is where a row's
	 * refusal belongs; the lent date is `Calendar::today()`, because an import never posts one.
	 *
	 * An item created earlier in the same batch has no id yet, so both statements read it back from
	 * the ref — which is why the caller's `dropRefs()` must be the batch's LAST statement.
	 *
	 * **A divergence, named:** v3 writes with `expect 1` and fails the unit when the item is not
	 * there. v4's `changes` is `null` on the DO driver (D26), so the expectation has no subject;
	 * the item either exists in this batch or the batch fails on its own guard.
	 */
	private lendSteps(
		into: Statement[],
		item: number | Ref,
		name: string,
		before: string | null,
		to: string,
		due: string | null,
	): void {
		const now = this.stamp();
		const at = todayIn(this.options.zone, this.options.now);
		const id = typeof item === "number" ? "?" : "(SELECT id FROM uow_refs WHERE ulid = ?)";
		const owner = typeof item === "number" ? item : item.ulid;
		into.push(
			statement(`UPDATE items SET lent_to = ?, lent_at = ?, lent_due = ?, updated_at = ? WHERE id = ${id}`, [
				to,
				at,
				due,
				now,
				owner,
			]),
		);
		const details: Record<string, unknown> = { to, at };
		if (due !== null) {
			details.due = due;
		}
		if (before !== null) {
			details.before = before;
		}
		into.push(
			statement(
				`INSERT INTO activity (item_id, item_name, action, details, created_at, actor) VALUES (${id},?,?,?,?,?)`,
				[owner, name, "lent", JSON.stringify(details), now, this.options.actor],
			),
		);
	}

	/** The location and category names the history row prints, read before the batch. */
	private async namesOf(item: NonNullable<Later["item"]>): Promise<{ location: string; category: string }> {
		const id = item.input as { location_id?: number | null; category_id?: number | null };
		const name = async (kind: "location" | "category", value: number | null | undefined): Promise<string> =>
			value === null || value === undefined ? "" : ((await taxonomyGet(this.sql, kind, value))?.name ?? "");
		return {
			location: await name("location", id.location_id),
			category: await name("category", id.category_id),
		};
	}

	/** `Imports::errorLine()` `:532-536`: a line's error, keeping another run's marker. */
	private async errorLine(id: number, line: number, error: string): Promise<void> {
		await this.sql.batch([
			statement(
				`INSERT INTO import_rows (import_id, line, state, error) VALUES (?, ?, 'error', ?)
				 ON CONFLICT (import_id, line) DO UPDATE SET error = excluded.error WHERE import_rows.state = 'error'`,
				[id, line, error],
			),
		]);
	}

	/** `Imports::summary()` `:585-600`: what the markers say the run did. */
	private async summary(id: number): Promise<Summary> {
		const n: Record<string, number> = { new: 0, update: 0, same: 0, error: 0 };
		const made: Made = { location: [], category: [], tag: [] };
		for (const m of await this.sql.all(
			statement("SELECT state, made FROM import_rows WHERE import_id = ? ORDER BY line", [id]),
		)) {
			const state = String(m.state);
			n[state] = (n[state] ?? 0) + 1;
			const one = decode(m.made);
			if (one !== null && typeof one === "object") {
				for (const k of ["location", "category", "tag"] as const) {
					const list = (one as Record<string, unknown>)[k];
					if (Array.isArray(list)) {
						for (const v of list) {
							made[k].push(String(v));
						}
					}
				}
			}
		}
		return {
			created: n.new ?? 0,
			updated: n.update ?? 0,
			unchanged: n.same ?? 0,
			skipped: n.error ?? 0,
			made: unique(made),
		};
	}

	/** `gmdate('Y-m-d H:i:s', …)` at an instant: the stored form (§4 rule 9). */
	private stamp(at: Date = this.options.now): string {
		return at.toISOString().slice(0, 19).replace("T", " ");
	}
}

/** `Imports::rowErrors()` `:948-951`, word for word: the sentence a commit with errors answers. */
export const rowErrors = (n: number): UserError =>
	new UserError(
		`${n} ${n === 1 ? "row has" : "rows have"} errors. Fix the file, or tick “Skip rows with errors”.`,
		422,
	);

/** `Imports::summaryText()` `:954-974`: the one sentence a finished import is announced with. */
export const summaryText = (summary: Readonly<Record<string, unknown>>): string => {
	const num = (value: unknown): number =>
		typeof value === "number" ? value : typeof value === "string" ? Number.parseInt(value, 10) || 0 : 0;
	const parts: string[] = [];
	parts.push(`${num(summary.created ?? 0)} added`);
	parts.push(`${num(summary.updated ?? 0)} updated`);
	if (num(summary.unchanged ?? 0) !== 0) {
		parts.push(`${num(summary.unchanged ?? 0)} unchanged`);
	}
	if (num(summary.skipped ?? 0) !== 0) {
		parts.push(`${num(summary.skipped ?? 0)} skipped`);
	}
	const made = (summary.made ?? {}) as Record<string, unknown>;
	const count = (list: unknown): number => (Array.isArray(list) ? list.length : 0);
	const counts: ReadonlyArray<readonly [string, number]> = [
		["location", count(made.location)],
		["category", count(made.category)],
		["tag", count(made.tag)],
	];
	for (const [k, n] of counts) {
		if (n === 0) {
			continue;
		}
		parts.push(
			`${n} new ${k === "category" ? (n === 1 ? "category" : "categories") : `${k}${n === 1 ? "" : "s"}`}`,
		);
	}
	return parts.join(" · ");
};

/** The form/query fields `mapping()` reads. */
export interface MappingPost {
	readonly col?: unknown;
	readonly create?: unknown;
	readonly skip_errors?: unknown;
}

/** What `commitRows()` may do with a running job (`Core\Jobs\JobContext`, `:511-517`): save a
 * checkpoint — which renews the lease — and ask whether the worker was told to stop. */
export interface ImportProgress {
	checkpoint(state: Record<string, unknown>): Promise<void>;
	stopRequested(): boolean;
}

/** What `mapping()` answers: the map and the two options. */
export interface ImportOptions {
	readonly create: boolean;
	readonly skip_errors: boolean;
}

/**
 * The two settings an `Imports` instance is built from, in one read: `Services::imports()` asks the
 * container for `calendar()` (whose timezone is the setting) and for `import_create_missing`'s value
 * when it is first constructed. The route (`api.ts`) and the job (`jobs/import-commit.ts`) both use
 * this, so the two cannot drift.
 */
export const importSettings = async (sql: Sql): Promise<{ createMissing: boolean; zone: string }> => {
	const rows = await sql.all(
		statement("SELECT name, value FROM settings WHERE name IN ('import_create_missing', 'timezone')"),
	);
	let createMissing = true;
	let zone: string = CONFIG_DEFAULTS.timezone;
	for (const row of rows) {
		const value = decodeSetting(typeof row.value === "string" ? row.value : null);
		if (row.name === "import_create_missing") {
			createMissing = value === true;
		}
		if (row.name === "timezone" && typeof value === "string" && value !== "") {
			zone = value;
		}
	}
	return { createMissing, zone };
};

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
