// Citations (D168/D172): every `modules/`, `tests/` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `CsvCells` (plan §5 Phase 5 S5a, D248): `modules/ImportExport/CsvCells.php`, five methods.
//
// Every expected byte in the `line()` table was produced by `fputcsv()` on the bulk binary (PHP 8.4.23,
// D198) — the escape character is the backslash, and the runtime encloses a cell holding a space or a
// tab as well as one holding the delimiter, the enclosure or a newline. That table is what this file
// exists for: the export's bytes are compared with a real v3 file, and a quoting rule that is
// "reasonable" rather than measured fails that comparison on the first item name with a space in it.

import { describe, expect, it } from "vitest";
import { formulaLike, line, MAX_ROWS, parse, protect, unprotect } from "../../src/import-export/cells";

describe("CsvCells::protect / unprotect / formulaLike", () => {
	it("testProtectGuardsTheCharactersASpreadsheetRuns", () => {
		// `=`, `+`, `-`, `@`, TAB and CR are the six; a leading apostrophe is not a guard on its own.
		expect(["=SUM(A1)", "+1", "-2", "@name", "\tx", "\rx"].map(protect)).toEqual([
			"'=SUM(A1)",
			"'+1",
			"'-2",
			"'@name",
			"'\tx",
			"'\rx",
		]);
		expect(["plain", "a=b", "", "1+1"].map(protect)).toEqual(["plain", "a=b", "", "1+1"]);
		// PHP's `(string)` of a scalar, cell for cell.
		expect([protect(7), protect(true), protect(false), protect(null), protect([])]).toEqual([
			"7",
			"1",
			"",
			"",
			"",
		]);
	});

	it("testUnprotectTakesOffOnlyTheApostropheProtectPutOn", () => {
		// `'x` is not a formula, so nothing comes off; `''=x` loses exactly one.
		expect(["'plain", "''=x", "'=x", "plain", "'"].map(unprotect)).toEqual([
			"'plain",
			"'=x",
			"=x",
			"plain",
			"'",
		]);
		// A protected cell survives the round trip, including one that already began with apostrophes.
		expect(["=SUM(A1)", "'=not a formula", "'''-3", "plain"].map((cell) => unprotect(protect(cell)))).toEqual(
			["=SUM(A1)", "'=not a formula", "'''-3", "plain"],
		);
	});

	it("testFormulaLikeIsTheSamePatternOnBothSides", () => {
		expect(["?x", "=x", "'=x", "''=x", "'-x", "x=", " x"].map(formulaLike)).toEqual([
			false,
			true,
			true,
			true,
			true,
			false,
			false,
		]);
	});
});

describe("CsvCells::line", () => {
	/** `[cell, the bytes fputcsv() wrote for it]`, measured on PHP 8.4.23. */
	const MEASURED: ReadonlyArray<readonly [string, string]> = [
		["plain", "plain\n"],
		["=1+1", "=1+1\n"],
		["'=1+1", "'=1+1\n"],
		["with,comma", '"with,comma"\n'],
		['with"quote', '"with""quote"\n'],
		["with\\backslash", '"with\\backslash"\n'],
		["tab\there", '"tab\there"\n'],
		["nl\nhere", '"nl\nhere"\n'],
		["cr\rhere", '"cr\rhere"\n'],
		[" leading", '" leading"\n'],
		["trail ", '"trail "\n'],
		["", "\n"],
		["  ", '"  "\n'],
	];
	for (const [cell, bytes] of MEASURED) {
		it(`writes ${JSON.stringify(cell)} as ${JSON.stringify(bytes)}`, () => {
			expect(line([cell])).toBe(bytes);
		});
	}

	it("testALineJoinsItsCellsWithCommasAndEndsWithANewline", () => {
		expect(line(["a", "b c", "d"])).toBe('a,"b c",d\n');
		expect(line([])).toBe("\n");
	});
});

describe("CsvCells::parse", () => {
	it("testParseStripsABomAndReadsTheHeaderThroughCleanLine", () => {
		const parsed = parse("\uFEFF  item   name , notes \nMug,x\n");
		// `Text::cleanLine()`: whitespace runs collapse, the ends are trimmed, 80 characters at most.
		expect(parsed.header).toEqual(["item name", "notes"]);
		expect(parsed.rows).toEqual([["Mug", "x"]]);
	});

	it("testParseReadsWindows1252WhenTheFileIsNotUtf8", () => {
		// `h` and a newline (UTF-8 already), then 0x80…0x9F and a plain 0xE9. No byte above 0x7F here is
		// a valid continuation, so the file is not UTF-8 and v3 converts it as Windows-1252. PHP's
		// mbstring keeps the five bytes CP1252 leaves undefined as C1 controls rather than replacing
		// them, which is why this is a table and not a `TextDecoder`.
		const bytes = new Uint8Array(35);
		bytes[0] = 0x68;
		bytes[1] = 0x0a;
		for (let i = 0; i < 32; i += 1) bytes[2 + i] = 0x80 + i;
		bytes[34] = 0xe9;
		const high =
			"\u20AC\u0081\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u008D\u017D\u008F" +
			"\u0090\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u009D\u017E\u0178";
		const parsed = parse(bytes);
		expect(parsed.header).toEqual(["h"]);
		expect(parsed.rows).toEqual([[`${high}\u00E9`]]);
	});

	it("testParseNormalisesCrlfAndLoneCr", () => {
		expect(parse("a,b\r\nc,d\r\ne,f").rows).toEqual([
			["c", "d"],
			["e", "f"],
		]);
		expect(parse("a,b\rc,d\r").rows).toEqual([["c", "d"]]);
	});

	it("testParseDetectsTheDelimiterFromTheFirstLine", () => {
		// The most frequent of `,` `;` and TAB; a tie keeps `,` (arsort() is stable since PHP 8).
		expect([parse("a;b\n1;2\n").delimiter, parse("a\tb\n1\t2\n").delimiter]).toEqual([";", "\t"]);
		expect(parse("a,b;c\n1,2\n").delimiter).toBe(",");
		expect(parse("a;b,c\n1;2\n").delimiter).toBe(",");
		expect(parse("a;b;c,d\n1;2\n").delimiter).toBe(";");
		expect(parse("abc\n1\n").delimiter).toBe(",");
	});

	it("testParseSkipsBlankLinesAndUnprotectsEveryCell", () => {
		expect(parse("h1,h2\n\n   \n'=x,'y\n").rows).toEqual([["=x", "'y"]]);
		expect(parse('h1,h2\n"",""\n').rows).toEqual([["", ""]]);
		expect(parse("h1,h2\n,\n").rows).toEqual([["", ""]]);
	});

	it("testParseKeepsQuotedFieldsWhole", () => {
		expect(parse('a,b\n"x,y","q""r"\n').rows).toEqual([["x,y", 'q"r']]);
		expect(parse('a,b\n"multi\nline",z\n').rows).toEqual([["multi\nline", "z"]]);
		// A quote opens a field only as its first character, so `"a"b` is `ab` and `a"b` is `a"b`.
		expect(parse('a,b\n"a"b,c\n').rows).toEqual([["ab", "c"]]);
		expect(parse('a,b\na"b,c\n').rows).toEqual([['a"b', "c"]]);
		// The escape character is disabled: a backslash inside a quoted field is a backslash.
		expect(parse('a,b\n"x\\y",z\n').rows).toEqual([["x\\y", "z"]]);
	});

	it("testTheFileNeedsAHeaderRowAndAtLeastOneItem", () => {
		for (const text of ["", "only,a,header\n", "\n\n"]) {
			expect(() => parse(text)).toThrowError(
				expect.objectContaining({
					message: "The file needs a header row and at least one item.",
					status: 422,
				}),
			);
		}
	});

	it("testMoreRowsThanTheCapAreRefused", () => {
		const tooMany = ["h"].concat(new Array(MAX_ROWS + 1).fill("x")).join("\n");
		expect(() => parse(tooMany)).toThrowError(
			expect.objectContaining({
				message: "That file has more than 5,000 rows. Split it into smaller files.",
				status: 422,
			}),
		);
		// The cap itself is still read: a header and 5,000 items.
		const atTheCap = ["h"].concat(new Array(MAX_ROWS).fill("x")).join("\n");
		expect(parse(atTheCap).rows.length).toBe(MAX_ROWS);
	});
});
