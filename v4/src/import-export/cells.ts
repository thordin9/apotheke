// Citations (D168/D172): every `modules/`, `tests/` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `CsvCells` (plan §5 Phase 5 S5a, D248): the CSV codec, whole — `modules/ImportExport/CsvCells.php`,
// 106 lines and five methods. One class, because the export's guard and the import's parser are the
// same thing seen from two sides: `protect()` writes the apostrophe that stops a spreadsheet running a
// cell, `unprotect()` takes it back off, and both sides use one `FORMULA` pattern so a file v4 writes
// is a file v4 reads unchanged.
//
// Three details are v3's bytes rather than a reasonable approximation, each measured on the runtime v3
// uses (PHP 8.4.23, the bulk binary of D198) rather than recalled from its documentation:
//
//   * `line()` encloses a cell that holds a space or a tab as well as `,`, `"`, the escape character,
//     CR or LF — `fputcsv($fh, ['a b'], ',', '"', '\')` writes `"a b"`. The escape character is *not*
//     doubled; only the enclosure is (`"` becomes `""`), so `a\b` becomes `"a\b"` and `a"b` becomes
//     `"a""b"`. S5a's plan text said "quoted when they contain the delimiter, quote, escape, \n or
//     \r" — a cell with a space would have been written bare and every item name with a space would
//     have differed from v3's file. `test/import-export/cells.spec.ts` pins the classes.
//   * `parse()` disables the escape character — `fgetcsv($fh, null, $delim, '"', '')` — so a backslash
//     inside a quoted field is a backslash, and a field is quoted only when the quote is the field's
//     *first* character. `a"b` stays the literal `a"b`; `"a"b` is `ab`.
//   * Windows-1252 is a table rather than `TextDecoder('windows-1252')`, for determinism and not
//     because the two disagree. Both map the five bytes CP1252 leaves undefined
//     (`0x81 0x8D 0x8F 0x90 0x9D`) to the C1 control characters themselves — `U+0081 U+008D U+008F
//     U+0090 U+009D`. Measured 2026-12-03 (D251): the WHATWG index's entries 1, 13, 15, 16 and 29 are
//     exactly those code points, and `new TextDecoder('windows-1252').decode([0x81,0x8d,0x8f,0x90,
//     0x9d])` on node 22 is exactly those five. PHP agrees: `mb_convert_encoding("\x80…\x9F",
//     'UTF-8', 'Windows-1252')` is 32 characters on the bulk binary, and byte 6 of that string is
//     `c281`. The table is written out so the result cannot depend on the engine's build; an earlier
//     wording here said WHATWG answers `U+FFFD`, which was false and is corrected forward.
//
// And one name that means two things in the PHP app: `Text::cleanLine()` collapses whitespace runs and
// trims (`preg_replace('/\s+/u', ' ', $s)` then `trim`), which is what an import header needs, while
// `v4/src/auth/users.ts:45` and `v4/src/auth/sign-in.ts:40` implement a *different* rule under the same
// citation (control characters out, no whitespace collapse). Both are ported from the same function
// and they do not agree on `"  bob  "`; the one below is PHP's rule, because it decides which column a
// header cell names.

import { UserError } from "../auth/users";
// The header cells take PHP's `Text::cleanLine()` — one implementation, shared with the auth
// pages (D252), because `\s` and `trim()` are not the same sets on the two runtimes.
import { cleanLine } from "../platform/text";

/** `CsvCells::MAX_ROWS`: more rows than this is refused rather than read. */
export const MAX_ROWS = 5000;

/** `CsvCells::FORMULA`: apostrophes, then one of the characters a spreadsheet treats as a formula. */
const FORMULA = /^'*[=+\-@\t\r]/;

/** PHP's `(string)` of a scalar: `true` is `"1"`, `false` and null are `""`. */
const scalar = (value: unknown): string => {
	if (typeof value === "string") return value;
	if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
	if (typeof value === "boolean") return value ? "1" : "";
	return "";
};

/** `CsvCells::protect()`: the value as a cell, with the apostrophe a spreadsheet needs. */
export const protect = (value: unknown): string => {
	const text = scalar(value);
	return formulaLike(text) ? `'${text}` : text;
};

/** `CsvCells::formulaLike()`: whether a spreadsheet would run the cell. */
export const formulaLike = (text: string): boolean => FORMULA.test(text);

/** `CsvCells::unprotect()`: one apostrophe off, when and only when `protect()` put one on. */
export const unprotect = (text: string): string =>
	text.startsWith("'") && FORMULA.test(text) ? text.slice(1) : text;

/** `number_format(5000)` without decimals: `5,000`. A grouping regex, not `toLocaleString()`, so the
 * sentence does not depend on the runtime's locale data. */
const numberFormat = (value: number): string => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** CP1252's `0x80`–`0x9F`. The five bytes CP1252 leaves undefined are the C1 controls, which is what
 * PHP's mbstring and the WHATWG index both give (D251, measured); the table is written out so the
 * answer cannot depend on the engine's build. */
const CP1252_HIGH =
	"\u20AC\u0081\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u008D\u017D\u008F" +
	"\u0090\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u009D\u017E\u0178";

/** `mb_convert_encoding($bytes, 'UTF-8', 'Windows-1252')`. */
const decode1252 = (bytes: Uint8Array): string => {
	let out = "";
	for (const byte of bytes) {
		out += byte >= 0x80 && byte <= 0x9f ? CP1252_HIGH[byte - 0x80] : String.fromCharCode(byte);
	}
	return out;
};

/** `mb_check_encoding($csv, 'UTF-8')`: strict, so an overlong or truncated sequence is not UTF-8. */
const isUtf8 = (bytes: Uint8Array): boolean => {
	try {
		new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		return true;
	} catch {
		return false;
	}
};

/** `str_replace(["\r\n", "\r"], "\n", $csv)`: CRLF first, then a lone CR. */
const normalise = (text: string): string => text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

/**
 * `fgetcsv($fh, null, $delim, '"', '')`: the records of a file, in order. The escape character is
 * disabled; a quote opens a quoted field only as the field's first character; a newline inside one is
 * part of the value. A blank line comes back as `[""]`, which `parse()` drops — the same decision as
 * v3's `$r === [null]`.
 */
const records = (text: string, delimiter: string): string[][] => {
	const out: string[][] = [];
	let row: string[] = [];
	let field = "";
	let quoted = false;
	let at = 0;
	while (at < text.length) {
		const ch = text[at];
		if (quoted) {
			if (ch === '"') {
				if (text[at + 1] === '"') {
					field += '"';
					at += 2;
					continue;
				}
				quoted = false;
				at += 1;
				continue;
			}
			field += ch;
			at += 1;
			continue;
		}
		if (ch === '"' && field === "") {
			quoted = true;
			at += 1;
			continue;
		}
		if (ch === delimiter) {
			row.push(field);
			field = "";
			at += 1;
			continue;
		}
		if (ch === "\n") {
			row.push(field);
			out.push(row);
			row = [];
			field = "";
			at += 1;
			continue;
		}
		field += ch;
		at += 1;
	}
	if (field !== "" || row.length > 0) {
		row.push(field);
		out.push(row);
	}
	return out;
};

/** The delimiter: the most frequent of `,` `;` and TAB in the first line, ties going to `,`. */
const delimiterOf = (first: string): string => {
	const counts: ReadonlyArray<readonly [string, number]> = [
		[",", first.split(",").length - 1],
		[";", first.split(";").length - 1],
		["\t", first.split("\t").length - 1],
	];
	// `arsort()` is a stable descending sort since PHP 8.0 and the array was built in this order, so a
	// tie keeps `,` before `;` before TAB — measured on the bulk binary, not assumed.
	let best = counts[0] as readonly [string, number];
	for (const entry of counts.slice(1)) {
		if (entry[1] > best[1]) best = entry;
	}
	return best[0];
};

export interface ParsedCsv {
	/** The header cells, each through `Text::cleanLine()` at 80 characters. */
	readonly header: readonly string[];
	/** The data rows, every cell through `unprotect()`. */
	readonly rows: readonly (readonly string[])[];
	readonly delimiter: string;
}

/**
 * `CsvCells::parse()`: a BOM stripped, non-UTF-8 read as Windows-1252, CRLF/CR as LF, the delimiter
 * detected, every cell unprotected, the header cleaned. v3's two refusals, word for word and 422.
 */
export const parse = (csv: string | Uint8Array): ParsedCsv => {
	let bytes = typeof csv === "string" ? new TextEncoder().encode(csv) : csv;
	if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
		bytes = bytes.subarray(3);
	}
	const text = normalise(isUtf8(bytes) ? new TextDecoder("utf-8").decode(bytes) : decode1252(bytes));
	// `strtok($csv, "\n")`: the first line, before any record parsing.
	const delimiter = delimiterOf(text.split("\n", 1)[0] ?? "");

	const rows: string[][] = [];
	for (const record of records(text, delimiter)) {
		if (record.length === 1 && (record[0] ?? "").trim() === "") {
			continue;
		}
		rows.push(record.map((cell) => unprotect(cell)));
		if (rows.length > MAX_ROWS + 1) {
			throw new UserError(
				`That file has more than ${numberFormat(MAX_ROWS)} rows. Split it into smaller files.`,
				422,
			);
		}
	}
	if (rows.length < 2) {
		throw new UserError("The file needs a header row and at least one item.", 422);
	}
	const header = (rows.shift() ?? []).map((cell) => cleanLine(cell, 80));
	return { header, rows, delimiter };
};

/** The characters `_php_csv_is_enclosed()` looks for: `,`, `"`, the escape character, space, TAB, CR, LF. */
const NEEDS_QUOTES = /[," \\ \t\r\n]/;

/**
 * `CsvCells::line()`: `fputcsv($fh, $cells, ',', '"', '\')`, one cell at a time — a cell holding a
 * delimiter, the enclosure, the escape character, a space, a TAB, CR or LF is enclosed, and its
 * quotation marks are doubled. The trailing newline is part of the line, as `fputcsv()` writes it.
 */
export const line = (cells: readonly string[]): string => {
	const out = cells.map((cell) => (NEEDS_QUOTES.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell));
	return `${out.join(",")}\n`;
};
