// `backup.json` (plan §5 Phase 5 S2, D210): v3's `Backups::writeDump()`, produced as a stream.
//
// The document is one JSON object whose text is v3's — same keys in the same order, same values — and
// it is generated a piece at a time so that no part of it has to be in memory whole:
//
//   {"format":"apotheke-backup","version":1,"created_at":"…","app":"Apotheke","driver":"sqlite",
//    "schema":["0001",…],"tables":{"items":{"columns":[…],"rows":[[…],…]},…},"settings":{…}}
//
// Three details are v3's and are not obvious from the shape:
//
//   * **`schema` is the migration versions this backup's rows need**, which is every version except
//     the ones that only add tables a backup does not carry: v3's 0029–0035 (jobs, import_rows,
//     uow_guard/uow_refs, restore_marker, the jobs index) and v4's own 0036 (`_write_log`, D10), which
//     is the same class. So both runtimes write 0001…0028, and a backup from either restores into a
//     2.6.x install.
//   * **Rows are read in pages of 500** by the table's `id` (or its first two columns when it has
//     none), which is `Backups::pages()`: a `SELECT` of a whole table on rqlite or D1 is one response
//     that grows with the catalogue. Paging is a read per page and no transaction, exactly as v3
//     reads the hosted database — a catalogue that changes mid-backup is a state v3 accepts.
//   * **`tables` is `[]` when the database has none of the twelve**, not `{}`: v3 writes `[]` there
//     (`$put($first ? '[]' : '}')`), because `json_encode([])` of an empty array is `[]`. Faithful to
//     the byte, odd as it reads.
//
// The `settings` member is `SettingsService::export()['settings']`: every setting, typed, except the
// four the schema marks protected — `logo`, `autofill_token`, `auth_enabled`, `password_hash` — so a
// backup carries the panel's configuration and never a secret. v4 has no per-key validator yet, so a
// row is taken as stored; v3 re-validates and falls back to the default for a row it cannot read.
// That is the one named delta on this member (D196's class), and it shows only on a hand-written row.

import { decodeSetting, SETTING_SPECS, settingDefault } from "../db/settings-schema";
import type { Row, Sql, Statement } from "../db/sql";
import { statement } from "../db/sql";
import type { AppConfig } from "../platform/config";

/** `Backups::UNCARRIED_MIGRATIONS`: only tables a backup does not carry — plus v4's 0036 (D10). */
export const UNCARRIED_MIGRATIONS: readonly string[] = [
	"0029",
	"0030",
	"0031",
	"0032",
	"0033",
	"0034",
	"0035",
	// v4 only: `_write_log`. The same rule, not an exception to it.
	"0036",
];

/** `Backups::FORMAT` and `::VERSION`. */
export const FORMAT = "apotheke-backup";
export const VERSION = 1;

/** `Backups::BATCH`: rows per page. */
export const BATCH = 500;

/** `Backups::tables()`: the twelve, in foreign-key order, parents first. */
export const TABLES: readonly string[] = [
	"locations",
	"categories",
	"tags",
	"items",
	"item_photos",
	"item_tags",
	"item_attachments",
	"app_settings",
	"activity",
	"saved_filters",
	"stocktakes",
	"stocktake_lines",
];

/** `ImageStore::validName()`: `[a-f0-9]{32}.jpg`. */
export const validPhotoName = (value: unknown): value is string =>
	typeof value === "string" && /^[a-f0-9]{32}\.jpg$/.test(value);

/** `Attachments::validName()`: `[a-f0-9]{32}` and a type the app serves. */
export const validAttachmentName = (value: unknown): value is string =>
	typeof value === "string" && /^[a-f0-9]{32}\.(pdf|jpg|png|webp)$/.test(value);

/** `Restorer::originalNameOk()`: the kept camera file's name. */
export const validOriginalName = (value: unknown): boolean =>
	typeof value === "string" && /^[a-f0-9]{64}\.(jpg|png|webp|gif|heic)$/.test(value);

/** The column of each carried table whose values name a stored file, and which rule decides it. */
const FILE_COLUMN: Readonly<Record<string, { readonly column: string; readonly attachment: boolean }>> = {
	items: { column: "image", attachment: false },
	item_photos: { column: "file", attachment: false },
	item_attachments: { column: "file", attachment: true },
};

/** The setting keys `SettingsSchema::isProtected()` covers: types `secret` and `internal`. */
export const PROTECTED_SETTINGS: readonly string[] = [
	"logo",
	"autofill_token",
	"auth_enabled",
	"password_hash",
];

/** What the dump needs: a database, the settings defaults' config, and the two clock-derived values. */
export interface DumpSources {
	readonly sql: Sql;
	readonly config: AppConfig;
	/** `gmdate('Y-m-d H:i:s')` — `Clock::now()`, the same string every other row stores. */
	readonly now: string;
	/** `d1` on the hosted driver, `sqlite` on rqlite and the Durable Object (`Backups::driver()`). */
	readonly driver: "d1" | "sqlite";
}

/** PHP's `json_encode($v, JSON_UNESCAPED_UNICODE|JSON_UNESCAPED_SLASHES|JSON_THROW_ON_ERROR)`. */
const enc = (value: unknown): string => {
	if (typeof value === "number" && !Number.isFinite(value)) {
		throw new TypeError("backup dump: a non-finite number cannot be encoded");
	}
	if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
		// v3 hands json_encode() a binary string here and it throws; `{}` would be a silent corruption.
		throw new TypeError("backup dump: a blob value cannot be encoded");
	}
	return JSON.stringify(value) as string;
};

/**
 * The dump in progress. `chunks()` is the document; after it is consumed, `photos()` and
 * `attachments()` hold the names the rows referred to, which is what `create()` adds to the zip.
 */
export class Dump {
	readonly counts: Record<string, number> = {};
	private readonly photoNames = new Set<string>();
	private readonly attachmentNames = new Set<string>();
	private wroteTable = false;

	constructor(private readonly sources: DumpSources) {}

	/** The photo names the rows named, sorted: v3 `ksort()`s them before adding anything. */
	photos(): string[] {
		return [...this.photoNames].sort();
	}

	attachments(): string[] {
		return [...this.attachmentNames].sort();
	}

	/** The document, in chunks of whole JSON fragments. */
	async *chunks(): AsyncGenerator<string> {
		const { sql, config, now, driver } = this.sources;
		const schema = await this.schema(sql);
		yield `{"format":${enc(FORMAT)},"version":${VERSION},"created_at":${enc(now)},"app":"Apotheke","driver":${enc(driver)},"schema":${enc(schema)},"tables":`;
		for (const table of TABLES) {
			const columns = await this.columns(sql, table);
			if (columns === null) {
				continue;
			}
			yield `${this.wroteTable ? "," : "{"}${enc(table)}:{"columns":${enc(columns)},"rows":[`;
			this.wroteTable = true;
			const file = FILE_COLUMN[table];
			const at = file === undefined ? -1 : columns.indexOf(file.column);
			let rows = 0;
			for await (const page of this.pages(sql, table, columns)) {
				for (const row of page) {
					const values = columns.map((column) => row[column] ?? null);
					yield `${rows === 0 ? "" : ","}${enc(values)}`;
					rows += 1;
					if (at >= 0) {
						const value = values[at];
						if (file?.attachment === true ? validAttachmentName(value) : validPhotoName(value)) {
							(file?.attachment === true ? this.attachmentNames : this.photoNames).add(value as string);
						}
					}
				}
			}
			yield "]}";
			this.counts[table] = rows;
		}
		// v3: `json_encode([])` of no tables at all is `[]`, not `{}`.
		yield this.wroteTable ? "}" : "[]";
		yield `,"settings":${enc(await this.settings(sql, config))}}`;
	}

	/** `schema_migrations` minus the uncarried versions, in version order. */
	async schema(sql: Sql): Promise<string[]> {
		if (!(await this.exists(sql, "schema_migrations"))) {
			return [];
		}
		const rows = await sql.all({ sql: "SELECT version FROM schema_migrations ORDER BY version" });
		return rows
			.map((row) => String(row.version))
			.filter((version) => !UNCARRIED_MIGRATIONS.includes(version));
	}

	/** `SettingsService::export()['settings']`: every key in schema order, minus the protected four. */
	async settings(sql: Sql, config: AppConfig): Promise<Record<string, unknown>> {
		const stored = new Map<string, string>();
		if (await this.exists(sql, "settings")) {
			for (const row of await sql.all({ sql: "SELECT name, value FROM settings" })) {
				stored.set(String(row.name), typeof row.value === "string" ? row.value : String(row.value));
			}
		}
		const out: Record<string, unknown> = {};
		for (const [key] of SETTING_SPECS) {
			if (PROTECTED_SETTINGS.includes(key)) {
				continue;
			}
			const raw = stored.get(key);
			out[key] = raw === undefined ? settingDefault(key, config) : decodeSetting(raw);
		}
		return out;
	}

	/** `columnTypes()`'s sqlite branch: the table's columns, in their order, or null when it is not there. */
	private async columns(sql: Sql, table: string): Promise<string[] | null> {
		// v3 guards the interpolation the same way (`Backups::columnTypes()`).
		if (!/^[a-z_]+$/.test(table)) {
			return [];
		}
		if (!(await this.exists(sql, table))) {
			return null;
		}
		const rows = await sql.all({ sql: `PRAGMA table_info(${table})` });
		if (rows.length === 0) {
			return null;
		}
		return rows.map((row) => String(row.name));
	}

	/**
	 * `rows()` + `pages()`: the table's rows in v3's order — by `id`, or by its first two columns when
	 * it has none — a page at a time. `(key) > (…)` is SQLite's row comparison: the same rows in the
	 * same order as one `SELECT`, without reading the table in one go.
	 */
	private async *pages(sql: Sql, table: string, columns: string[]): AsyncGenerator<Row[]> {
		const key = columns.includes("id") ? ["id"] : columns.slice(0, 2);
		if (key.length === 0) {
			return;
		}
		const select = `SELECT ${columns.map((column) => `"${column}"`).join(", ")} FROM ${table}`;
		const order = ` ORDER BY ${key.map((column) => `"${column}"`).join(", ")}`;
		let after: unknown[] = [];
		for (;;) {
			const where =
				after.length === 0
					? ""
					: ` WHERE (${key.map((column) => `"${column}"`).join(", ")}) > (${key.map(() => "?").join(", ")})`;
			const query: Statement = statement(`${select}${where}${order} LIMIT ${BATCH}`, after);
			const rows = await sql.all(query);
			if (rows.length === 0) {
				return;
			}
			yield rows;
			if (rows.length < BATCH) {
				return;
			}
			const last = rows[rows.length - 1] ?? {};
			after = key.map((column) => last[column]);
		}
	}

	private async exists(sql: Sql, table: string): Promise<boolean> {
		const rows = await sql.all({
			sql: "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
			params: [table],
		});
		return rows.length > 0;
	}
}
