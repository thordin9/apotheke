// `backup.json`, scanned a value at a time (plan §5 Phase 5 S3b, D223).
//
// v3 reads it twice: `Restorer::inspect()` copies the entry out of the zip, hashes nothing, and
// `scan()` walks it with `JsonReader` — a streaming reader — so a catalogue too large for PHP's
// memory is still checked. `finish` is a dry run, and its answers are `{tables, photos, created_at,
// driver, warnings}`, so the scan is what produces them.
//
// The shape is therefore the same here: **no part of `backup.json` is ever held whole.** The entry's
// bytes arrive from `ZipReader.entryBytes()` as 64 KiB slices, and this file walks them with the same
// rules `JsonReader` + `scan()` + `scanTable()` apply, in the same order, because the sentences are
// v3's and a client matches on them:
//
//   * JSON at depth 64 (`Restorer::DEPTH`); anything `json_decode()` would refuse is
//     `backup.json is not valid JSON.`
//   * a key named twice, in the document's own objects, is `backup.json names the same key twice.`
//   * `format`, `version` (an integer, at most 1), `tables` and `schema` present; schema versions the
//     install does not know are refused by name.
//   * each table: a known name, `columns` before `rows`, each column known to the database and named
//     once, and each row an array of exactly that many plain values (no `true`/`false`, no nested
//     array or object).
//
// **Two bounds are v4's, named.** v3 guarded a value with PHP's remaining memory (`JsonReader`'s
// `$fits` closure, and `LengthException` → `TOO_LARGE`); a Worker has no such number to read, so:
//
//   * a value this file *builds* — `format`, `version`, `created_at`, `driver`, `schema` — is capped
//     at `MAX_VALUE` bytes of JSON text (1 MiB). A schema is a few dozen short strings.
//   * a *row* is never built: it is walked element by element, so its size costs nothing. A table's
//     column list is bounded by the database's own columns, because a name that is not one of them is
//     refused as soon as it is read.
//
// Both refusals are v3's `TOO_LARGE` sentence, which is what v3 answered when a value did not fit.
//
// **`settings` is read here since S3f.** Until then this walk skipped it and recorded only its
// presence, because no reader existed; the restore's permitted branch hands it to `import()`, so it is
// built at the cursor that already holds it (capped by `readValue()`'s `MAX_VALUE`, which is v3's
// `TOO_LARGE`). A list is read too, because `is_array($b['settings'])` accepts one and `import()` then
// sees the keys `"0"`, `"1"`, … — every one of them unknown, hence ignored, which is v3's answer.

import { UserError } from "../auth/users";
import { FORMAT, VERSION, validAttachmentName, validPhotoName } from "./dump";

/** v3's `TOO_LARGE`: a value that does not fit. */
export const TOO_LARGE = "This backup is too large to restore within the memory limit. Nothing was changed.";

/** `Restorer::DEPTH`. */
const MAX_DEPTH = 64;

/** The bytes of JSON text one built value may take (see the header). */
const MAX_VALUE = 1 << 20;

/** `Backups::FILE_COLUMNS`. */
const FILE_COLUMNS: Readonly<Record<string, string>> = {
	items: "image",
	item_photos: "file",
	item_attachments: "file",
};

/** The walk's shared state: what only a later check may report, and how far the tables got. */
interface ScanState {
	twice: boolean;
	tablesSeen: boolean;
	error: string | null;
	counts: Map<string, number>;
	columns: Map<string, readonly string[]>;
	seenTables: Set<string>;
	hasSettings: boolean;
	/** `$b['settings']`, kept for the restore (S3f): the map, or a list whose keys are `"0"`, … */
	settings: unknown;
}

/** What the scan answers: `scan()`'s return, without the parts only a restore needs. */
export interface ScanResult {
	/** Row counts, in the order the tables appear in the document. */
	readonly counts: readonly (readonly [string, number])[];
	readonly photoFiles: readonly string[];
	readonly attachmentFiles: readonly string[];
	readonly created_at: string;
	readonly driver: string;
	/** Each table's columns, in the document's order (`scan()`'s `columns`). */
	readonly columns: ReadonlyMap<string, readonly string[]>;
	/** Whether the document carries a `settings` object (`is_array($b['settings'])`). */
	readonly hasSettings: boolean;
	/**
	 * The `settings` value as the document carries it, or null (`$b['settings']` in `Restorer` `:484`).
	 * Read here rather than in the restore because this pass already has the bytes at the cursor, and
	 * `readValue()` caps it at `MAX_VALUE` — v3's `json_decode()` read the whole file, so a settings
	 * object too large for that cap is v3's `TOO_LARGE` sentence, not a new one.
	 */
	readonly settings: unknown;
}

export interface ScanOptions {
	/** The migration versions this install has (`Restorer`'s `known` closure). */
	readonly known: readonly string[];
	/** `Backups::tables()`: the twelve a backup carries. */
	readonly tables: readonly string[];
	/** `Backups::columns($t)`: the table's columns in the current database. */
	readonly columns: (table: string) => Promise<readonly string[]>;
}

/** Thrown for anything `json_decode()` would refuse; the caller turns it into v3's sentence. */
class BadJson extends Error {}

const bad = (): never => {
	throw new BadJson();
};

/** The bytes, one window at a time, with the four reads every token needs. */
class Pull {
	private buf: Uint8Array = new Uint8Array(0);
	private pos = 0;
	private ended = false;
	private readonly iterator: AsyncIterator<Uint8Array>;

	constructor(source: AsyncIterable<Uint8Array>) {
		this.iterator = source[Symbol.asyncIterator]();
	}

	private async fill(): Promise<boolean> {
		if (this.ended) {
			return false;
		}
		const step = await this.iterator.next();
		if (step.done === true) {
			this.ended = true;
			return false;
		}
		const rest = this.buf.subarray(this.pos);
		if (rest.length === 0) {
			this.buf = step.value;
		} else {
			const merged = new Uint8Array(rest.length + step.value.length);
			merged.set(rest, 0);
			merged.set(step.value, rest.length);
			this.buf = merged;
		}
		this.pos = 0;
		return true;
	}

	/** The next byte without consuming it, or -1 at the end. White space is not skipped. */
	async peek(): Promise<number> {
		for (;;) {
			if (this.pos < this.buf.length) {
				return this.buf[this.pos] ?? -1;
			}
			if (!(await this.fill())) {
				return -1;
			}
		}
	}

	async take(): Promise<number> {
		const byte = await this.peek();
		if (byte >= 0) {
			this.pos += 1;
		}
		return byte;
	}

	/** Skip white space and answer the next byte. */
	async ws(): Promise<number> {
		for (;;) {
			const byte = await this.peek();
			if (byte === 32 || byte === 9 || byte === 10 || byte === 13) {
				this.pos += 1;
				continue;
			}
			return byte;
		}
	}

	async expect(byte: number): Promise<void> {
		if ((await this.ws()) !== byte) {
			bad();
		}
		this.pos += 1;
	}

	/**
	 * Every byte until one `accept` refuses, across as many windows as it takes. A token is never
	 * copied out one window at a time: `1|2900` split across two reads would be two numbers.
	 */
	async whileRun(accept: (byte: number) => boolean): Promise<Uint8Array> {
		const parts: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			const run = await this.run((byte) => !accept(byte));
			if (run.length > 0) {
				parts.push(new Uint8Array(run));
				total += run.length;
			}
			const next = await this.peek();
			if (next < 0 || !accept(next)) {
				break;
			}
		}
		const out = new Uint8Array(total);
		let at = 0;
		for (const part of parts) {
			out.set(part, at);
			at += part.length;
		}
		return out;
	}

	/**
	 * The bytes up to the next one `stop` matches, without consuming it. The slice is only valid until
	 * the next read from this cursor.
	 */
	async run(stop: (byte: number) => boolean): Promise<Uint8Array> {
		for (;;) {
			if (this.pos < this.buf.length) {
				let end = this.pos;
				while (end < this.buf.length && !stop(this.buf[end] ?? 0)) {
					end += 1;
				}
				const slice = this.buf.subarray(this.pos, end);
				this.pos = end;
				return slice;
			}
			if (!(await this.fill())) {
				return new Uint8Array(0);
			}
		}
	}
}

const isDigit = (byte: number): boolean => byte >= 48 && byte <= 57;
const isHex = (byte: number): boolean =>
	isDigit(byte) || (byte >= 65 && byte <= 70) || (byte >= 97 && byte <= 102);

/**
 * A JSON string at the cursor: `capture` returns its value, otherwise it is only checked.
 *
 * The check is `json_decode()`'s: the bytes are UTF-8, and an escape is one of `"\ / b f n r t` or
 * `u` and four hex digits. A captured string is decoded from its raw text by `JSON.parse`, which is
 * where surrogate pairs and `\u` escapes behave exactly as PHP's do.
 */
const readString = async (pull: Pull, capture: boolean): Promise<string> => {
	await pull.expect(34);
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
	const parts: Uint8Array[] = [];
	const collect = (bytes: Uint8Array): void => {
		if (capture) {
			parts.push(new Uint8Array(bytes));
		}
	};
	try {
		for (;;) {
			const run = await pull.run((byte) => byte === 34 || byte === 92);
			if (run.length > 0) {
				decoder.decode(run, { stream: true });
				collect(run);
			}
			// A run ends at a quote, at a backslash, or at the end of the window it was read from;
			// only the first two say anything about the string.
			const next = await pull.peek();
			if (next === 34) {
				await pull.take();
				decoder.decode(new Uint8Array(0));
				break;
			}
			if (next === 92) {
				await pull.take();
			} else if (next < 0) {
				return bad();
			} else {
				continue;
			}
			const escaped = await pull.take();
			if (escaped < 0) {
				return bad();
			}
			const one = new Uint8Array(escaped === 117 ? 6 : 2);
			one[0] = 92;
			one[1] = escaped;
			if (escaped === 117) {
				for (let i = 0; i < 4; i += 1) {
					const hex = await pull.take();
					if (!isHex(hex)) {
						return bad();
					}
					one[i + 2] = hex;
				}
				collect(one);
				continue;
			}
			if (![34, 92, 47, 98, 102, 110, 114, 116].includes(escaped)) {
				return bad();
			}
			collect(one);
		}
	} catch {
		return bad();
	}
	if (!capture) {
		return "";
	}
	let total = 0;
	for (const part of parts) {
		total += part.length;
		if (total > MAX_VALUE) {
			throw new UserError(TOO_LARGE, 422);
		}
	}
	const bytes = new Uint8Array(total);
	let at = 0;
	for (const part of parts) {
		bytes.set(part, at);
		at += part.length;
	}
	const text = `"${new TextDecoder().decode(bytes)}"`;
	try {
		return JSON.parse(text) as string;
	} catch {
		return bad();
	}
};

/** A number, `true`, `false` or `null` at the cursor, as `json_decode()` gives it. */
const readScalar = async (pull: Pull): Promise<unknown> => {
	const first = await pull.ws();
	const numberByte = (byte: number): boolean =>
		isDigit(byte) || byte === 45 || byte === 43 || byte === 46 || byte === 69 || byte === 101;
	const wordByte = (byte: number): boolean => byte >= 97 && byte <= 122;
	if (first === 45 || isDigit(first)) {
		const token = await pull.whileRun(numberByte);
		const text = new TextDecoder().decode(token);
		if (text === "" || !/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(text)) {
			return bad();
		}
		return Number(text);
	}
	const word =
		first === 116 || first === 102 || first === 110
			? new TextDecoder().decode(await pull.whileRun(wordByte))
			: "";
	if (word === "true") {
		return true;
	}
	if (word === "false") {
		return false;
	}
	if (word === "null") {
		return null;
	}
	return bad();
};

const skipValue = async (pull: Pull, depth: number): Promise<void> => {
	const byte = await pull.ws();
	if (byte === 34) {
		await readString(pull, false);
		return;
	}
	if (byte === 123 || byte === 91) {
		if (depth + 1 > MAX_DEPTH) {
			return bad();
		}
		for await (const _key of keys(pull, depth + 1)) {
			await skipValue(pull, depth + 1);
		}
		return;
	}
	await readScalar(pull);
};

/** A value this file builds (a scalar or `schema`), bounded by `MAX_VALUE`. */
const readValue = async (pull: Pull, depth: number): Promise<unknown> => {
	const byte = await pull.ws();
	if (byte === 34) {
		return readString(pull, true);
	}
	if (byte === 91) {
		if (depth + 1 > MAX_DEPTH) {
			return bad();
		}
		const out: unknown[] = [];
		for await (const _index of keys(pull, depth + 1)) {
			out.push(await readValue(pull, depth + 1));
			if (out.length > 4096) {
				throw new UserError(TOO_LARGE, 422);
			}
		}
		return out;
	}
	if (byte === 123) {
		if (depth + 1 > MAX_DEPTH) {
			return bad();
		}
		const out: Record<string, unknown> = {};
		for await (const key of keys(pull, depth + 1)) {
			out[key] = await readValue(pull, depth + 1);
			if (Object.keys(out).length > 4096) {
				throw new UserError(TOO_LARGE, 422);
			}
		}
		return out;
	}
	return readScalar(pull);
};

/**
 * The keys of the object (or the indices of the array) at the cursor, in document order. The caller
 * consumes exactly one value after each key; one left unconsumed is skipped, as `JsonReader` does.
 */
async function* keys(pull: Pull, depth: number): AsyncGenerator<string> {
	const open = await pull.ws();
	if (open !== 123 && open !== 91) {
		bad();
	}
	if (depth > MAX_DEPTH) {
		bad();
	}
	await pull.take();
	const close = open === 123 ? 125 : 93;
	if ((await pull.ws()) === close) {
		await pull.take();
		return;
	}
	let index = 0;
	for (;;) {
		let key: string;
		if (open === 123) {
			key = await readString(pull, true);
			await pull.expect(58);
		} else {
			key = String(index);
			index += 1;
		}
		yield key;
		const next = await pull.ws();
		if (next === 44) {
			await pull.take();
			continue;
		}
		if (next === close) {
			await pull.take();
			return;
		}
		// A value the caller left behind: check it and carry on, as `JsonReader::entries()` does.
		await skipValue(pull, depth);
		const after = await pull.ws();
		if (after === 44) {
			await pull.take();
			continue;
		}
		if (after === close) {
			await pull.take();
			return;
		}
		bad();
	}
}

/** Whether a value of `table`'s file column names a file the app serves (`Restorer::fileName()`). */
const fileName = (table: string, value: string | null): string | null => {
	if (value === null) {
		return null;
	}
	const ok = table === "item_attachments" ? validAttachmentName(value) : validPhotoName(value);
	return ok ? value : null;
};

/** `Restorer::scanTable()`: one table, its columns checked and its rows counted. */
const scanTable = async (
	pull: Pull,
	table: string,
	depth: number,
	options: ScanOptions,
	state: ScanState,
	files: { photo: Set<string>; attachment: Set<string> },
): Promise<string | null> => {
	const malformed = `Table ${table} is malformed.`;
	const first = await pull.ws();
	if (first !== 123 && first !== 91) {
		await skipValue(pull, depth);
		return malformed;
	}
	let columns: string[] | null = null;
	let rows: number | null = null;
	let error: string | null = null;
	let badShape = false;
	const seen = new Set<string>();
	const kind = table === "item_attachments" ? "attachment" : "photo";
	for await (const key of keys(pull, depth)) {
		if (seen.has(key)) {
			state.twice = true;
		}
		seen.add(key);
		if (key === "columns") {
			const value = await readValue(pull, depth);
			if (!Array.isArray(value)) {
				continue;
			}
			const have = await options.columns(table);
			const named = new Set<string>();
			for (const column of value) {
				if (typeof column !== "string" || !have.includes(column)) {
					error ??= `Unknown column ${table}.${typeof column === "string" ? column.slice(0, 40) : "Array"} in backup.`;
					break;
				}
				if (named.has(column)) {
					error ??= `Column ${table}.${column} is named twice in backup.`;
					break;
				}
				named.add(column);
			}
			columns = value as string[];
			continue;
		}
		if (key !== "rows") {
			await skipValue(pull, depth);
			continue;
		}
		// Stricter than legacy: the columns come first, as backups write them.
		const kindOf = await pull.ws();
		if ((kindOf !== 123 && kindOf !== 91) || columns === null) {
			await skipValue(pull, depth);
			badShape = true;
			continue;
		}
		const count = (columns as string[]).length;
		const at = (columns as string[]).indexOf(FILE_COLUMNS[table] ?? "");
		rows = 0;
		for await (const _index of keys(pull, depth + 1)) {
			const start = await pull.ws();
			if (start !== 91) {
				await skipValue(pull, depth + 1);
				rows += 1;
				error ??= `A row in ${table} has the wrong number of values.`;
				continue;
			}
			let length = 0;
			let plain = true;
			let named: string | null = null;
			for await (const _value of keys(pull, depth + 2)) {
				const byte = await pull.ws();
				if (byte === 116 || byte === 102 || byte === 123 || byte === 91) {
					plain = false;
				}
				if (length === at && byte === 34) {
					named = await readString(pull, true);
				} else {
					await skipValue(pull, depth + 2);
				}
				length += 1;
			}
			rows += 1;
			if (length !== count) {
				error ??= `A row in ${table} has the wrong number of values.`;
				continue;
			}
			if (!plain) {
				error ??= `A value in ${table} is not a plain value.`;
			}
			const named2 = at === -1 ? null : fileName(table, named);
			if (named2 !== null) {
				files[kind].add(named2);
			}
		}
	}
	if (badShape || columns === null || rows === null) {
		return malformed;
	}
	state.counts.set(table, rows);
	state.columns.set(table, columns as string[]);
	return error;
};

/**
 * `Restorer::scan()` over a stream: the checks, in v3's order, and the facts `open()` answers with.
 */
export const scanBackupJson = async (
	source: AsyncIterable<Uint8Array>,
	options: ScanOptions,
): Promise<ScanResult> => {
	const pull = new Pull(source);
	const state: ScanState = {
		twice: false,
		tablesSeen: false,
		error: null,
		counts: new Map<string, number>(),
		columns: new Map<string, readonly string[]>(),
		seenTables: new Set<string>(),
		hasSettings: false,
		settings: null,
	};
	const files = { photo: new Set<string>(), attachment: new Set<string>() };
	const top = new Map<string, unknown>();

	try {
		if ((await pull.ws()) !== 123) {
			await skipValue(pull, 0);
		} else {
			const topKeys = new Set<string>();
			for await (const key of keys(pull, 1)) {
				if (topKeys.has(key) || (key === "tables" && state.tablesSeen)) {
					state.twice = true;
				}
				topKeys.add(key);
				const kind = await pull.ws();
				if (key === "tables" && (kind === 123 || kind === 91)) {
					state.tablesSeen = true;
					for await (const table of keys(pull, 2)) {
						if (state.counts.has(table) || state.seenTables.has(table)) {
							state.twice = true;
						}
						state.seenTables.add(table);
						if (!options.tables.includes(table)) {
							state.error ??= `Unknown table in backup: ${table.slice(0, 40)}`;
							await skipValue(pull, 2);
							continue;
						}
						const problem = await scanTable(pull, table, 3, options, state, files);
						state.error ??= problem;
					}
					continue;
				}
				if (["format", "version", "created_at", "driver", "schema"].includes(key)) {
					top.set(key, await readValue(pull, 1));
					continue;
				}
				// `settings`: `is_array($b['settings'])` is what the restore's two branches ask, and the
				// permitted branch hands the value to `import()` — so it is read here, once, where the
				// bytes already are (S3f).
				if (key === "settings" && (kind === 123 || kind === 91)) {
					state.hasSettings = true;
					state.settings = await readValue(pull, 1);
					top.set(key, null);
					continue;
				}
				await skipValue(pull, 1);
				top.set(key, null);
			}
			if ((await pull.ws()) !== -1) {
				bad();
			}
		}
	} catch (error) {
		if (error instanceof BadJson) {
			throw new UserError("backup.json is not valid JSON.", 422);
		}
		throw error;
	}

	if (state.twice) {
		throw new UserError("backup.json names the same key twice.", 422);
	}
	if (top.get("format") !== FORMAT) {
		throw new UserError("This is not an Apotheke backup.", 422);
	}
	const version = top.get("version");
	if (typeof version !== "number" || !Number.isInteger(version) || version > VERSION) {
		throw new UserError("This backup was made by a newer version of Apotheke.", 422);
	}
	const schema = top.get("schema");
	if (!state.tablesSeen || !Array.isArray(schema)) {
		throw new UserError("The backup is incomplete.", 422);
	}
	const unknown = (schema as unknown[])
		.map((entry) => (typeof entry === "string" || typeof entry === "number" ? String(entry) : "Array"))
		.filter((entry) => !options.known.includes(entry));
	if (unknown.length > 0) {
		throw new UserError(`This backup needs a newer version of Apotheke (schema ${unknown.join(", ")}).`, 422);
	}
	if (state.error !== null) {
		throw new UserError(state.error, 422);
	}
	for (const table of ["locations", "categories", "items"]) {
		if (!state.counts.has(table)) {
			throw new UserError(`The backup has no ${table} table.`, 422);
		}
	}
	const sorts = (set: Set<string>): string[] => [...set].sort();

	return {
		counts: [...state.counts.entries()],
		photoFiles: sorts(files.photo),
		attachmentFiles: sorts(files.attachment),
		columns: state.columns,
		hasSettings: state.hasSettings,
		settings: state.settings,
		created_at: scalarText(top.get("created_at")),
		driver:
			top.get("driver") === undefined || top.get("driver") === null ? "?" : scalarText(top.get("driver")),
	};
};

/** PHP's `(string)$value` for the scalars a backup carries. */
const scalarText = (value: unknown): string => {
	if (typeof value === "string") {
		return value;
	}
	if (typeof value === "number") {
		return String(value);
	}
	if (value === true) {
		return "1";
	}
	return "";
};

/**
 * One table of `backup.json`, as a restore reads it: its `columns` and its `rows`, in the document's
 * order. `Restorer::tableRows()`'s half of `scanTable()`, minus the checks — the scan has already been
 * read over the same bytes and refused anything wrong.
 */
export interface TablePart {
	readonly columns: readonly string[];
	readonly rows: AsyncIterable<readonly unknown[]>;
}

export type TableVisitor = (table: string, part: TablePart) => Promise<void>;

/** The rows of the array at the cursor, one value per column, each row built as it is read. */
async function* rowsAt(pull: Pull, depth: number): AsyncGenerator<readonly unknown[]> {
	for await (const _index of keys(pull, depth)) {
		const row = await readValue(pull, depth + 1);
		if (!Array.isArray(row)) {
			bad();
		}
		yield row as readonly unknown[];
	}
}

/** One table's `columns` and `rows`, handed to the visitor while the cursor is inside the object. */
const walkTable = async (pull: Pull, table: string, depth: number, visit: TableVisitor): Promise<void> => {
	if ((await pull.ws()) !== 123) {
		await skipValue(pull, depth);
		return;
	}
	let columns: readonly string[] | null = null;
	for await (const key of keys(pull, depth)) {
		if (key === "columns") {
			const value = await readValue(pull, depth + 1);
			if (Array.isArray(value) && value.every((column) => typeof column === "string")) {
				columns = value as string[];
			}
			continue;
		}
		if (key === "rows" && columns !== null) {
			// `Restorer::tableRows()`: the rows, a value at a time. The visitor must take them all before
			// the walk can continue — it does, and anything it leaves is drained here so the cursor is
			// where the object's next key expects it.
			const rows = rowsAt(pull, depth + 1);
			await visit(table, { columns, rows });
			for await (const _left of rows) {
				// a visitor that stopped early: the rest is skipped, and `scan()` has already checked it
			}
			continue;
		}
		await skipValue(pull, depth);
	}
};

/**
 * `Restorer::tableRows()` over the stream, for a restore: `scan()` has been read over the same bytes and
 * answered, so this walk only parses — a table the document does not carry is never visited, and one it
 * carries without `columns` is skipped (the scan refused that shape before anything was staged).
 */
export const walkTableRows = async (
	source: AsyncIterable<Uint8Array>,
	options: { readonly tables: readonly string[] },
	visit: TableVisitor,
): Promise<void> => {
	const pull = new Pull(source);
	try {
		if ((await pull.ws()) !== 123) {
			await skipValue(pull, 0);
			return;
		}
		for await (const key of keys(pull, 1)) {
			const kind = await pull.ws();
			if (key === "tables" && kind === 123) {
				for await (const table of keys(pull, 2)) {
					if (!options.tables.includes(table)) {
						await skipValue(pull, 2);
						continue;
					}
					await walkTable(pull, table, 3, visit);
				}
				continue;
			}
			await skipValue(pull, 1);
		}
		if ((await pull.ws()) !== -1) {
			bad();
		}
	} catch (error) {
		if (error instanceof BadJson) {
			throw new UserError("backup.json is not valid JSON.", 422);
		}
		throw error;
	}
};
