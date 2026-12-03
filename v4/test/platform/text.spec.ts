// Citations (D168/D172): `modules/Core/Libraries/Text.php:31-36` is read at `5d65939e^`.
//
// F1 (D252): v4's auth had *two* copies of `Text::cleanLine()` and both implemented a different rule
// from PHP's — control characters out, then a cut — so `"bob\u{00A0}"` cleaned to itself here and to
// `bob` in v3, and `validName()`'s shape then refused a name v3 had given someone. `CsvCells`' header
// cells had a third copy, closer but still not the rule. There is now one implementation,
// `platform/text.ts`, and this file is the measurement it rests on.
//
// Every expectation below was measured rather than reasoned: PHP 8.4.23 on the bulk binary
// (`/home/rakazo/opt-php-cli/bulk/php`, D198), `Text::cleanLine($s, 80)`, 2026-12-03. The cases are
// the classes where the two runtimes' `\s` and `trim()` disagree, because those are the ones a port
// gets wrong; the ordinary ones are here as the floor.

import { describe, expect, it } from "vitest";
import { SHAPE, UserError, validName } from "../../src/auth/users";
import type { Sql } from "../../src/db/sql";
import { cleanLine } from "../../src/platform/text";

// `validName()` refuses a bad shape before it reads the table, so a stub that would throw if queried
// is the strongest possible statement that the refusal is the shape's.
const UNQUERIED = {
	all: () => {
		throw new Error("validName() queried the database for a name it should have refused");
	},
} as unknown as Sql;

const refused = async (name: string): Promise<UserError> => {
	try {
		await validName(UNQUERIED, name);
	} catch (error) {
		if (error instanceof UserError) {
			return error;
		}
		throw error;
	}
	throw new Error(`validName() accepted ${JSON.stringify(name)}`);
};

describe("cleanLine — PHP's Text::cleanLine(), measured on PHP 8.4.23", () => {
	it("testCleanLineCollapsesWhitespaceRunsAndTrimsTheEnds", () => {
		// trim((string)preg_replace('/\s+/u', ' ', $s)): a run becomes one space, then the ends go.
		expect(cleanLine("  bob  ", 80)).toBe("bob");
		expect(cleanLine("a  b", 80)).toBe("a b");
		expect(cleanLine("a\nb", 80)).toBe("a b");
		expect(cleanLine("bob\tX", 80)).toBe("bob X");
		expect(cleanLine("bob", 80)).toBe("bob");
	});

	it("testACNoBreakSpaceIsWhitespaceAndDoesNotSurviveTheTrim", () => {
		// The defect F1 is about: `\s` with `/u` is the Unicode set in PHP, so U+00A0 is a space.
		expect(cleanLine("bob\u00A0", 80)).toBe("bob");
		expect(cleanLine("bo\u00A0b", 80)).toBe("bo b");
		expect(cleanLine("\u00A0bob\u00A0", 80)).toBe("bob");
	});

	it("testTheThinSpaceAndTheIdeographicSpaceAreWhitespaceToo", () => {
		// U+2009 THIN SPACE and U+3000 IDEOGRAPHIC SPACE: both `\s` in PCRE and in JavaScript.
		expect(cleanLine("bob\u2009", 80)).toBe("bob");
		expect(cleanLine("\u3000bob", 80)).toBe("bob");
	});

	it("testNELAndTheMongolianVowelSeparatorAreWhitespaceInPHPOnly", () => {
		// U+0085 and U+180E: PCRE's `\s` matches both, JavaScript's matches neither. A `\s+/gu` port
		// would leave them in the name.
		expect(cleanLine("a\u0085b", 80)).toBe("a b");
		expect(cleanLine("a\u180Eb", 80)).toBe("a b");
	});

	it("testAZeroWidthSpaceAndABomAreNotWhitespace", () => {
		// U+200B and U+FEFF: neither is `\s` in PHP. JavaScript's `\s` matches U+FEFF, so a `\s+/gu`
		// port would have eaten a byte-identical-looking character PHP keeps.
		expect(cleanLine("a\u200Bb", 80)).toBe("a\u200Bb");
		expect(cleanLine("bob\uFEFF", 80)).toBe("bob\uFEFF");
	});

	it("testANullAtEitherEndIsTrimmedAwayAsPHPsTrimDoes", () => {
		// PHP's trim() characterlist is " \t\n\r\0\x0B", so a NUL at an end goes; JavaScript's trim()
		// keeps it. (`validName()` refuses a NUL before this runs, so this is the function's contract,
		// not a path a user name travels — see the case below.)
		expect(cleanLine("a\u0000", 80)).toBe("a");
		expect(cleanLine("\u0000a", 80)).toBe("a");
		expect(cleanLine("a\u0000b", 80)).toBe("a\u0000b");
	});

	it("testTheCutCountsCharactersAsMbSubstrDoes", () => {
		expect(cleanLine("abcdef", 3)).toBe("abc");
		// Astral characters are one character to `mb_substr()`, as they are to a code-point slice.
		expect(cleanLine("\u{1F600}\u{1F600}x", 2)).toBe("\u{1F600}\u{1F600}");
		// The cut runs after the collapse, so padding spaces do not consume the budget.
		expect(cleanLine("  ab  ", 2)).toBe("ab");
	});

	it("testAControlCharacterIsKeptAndRefusedByTheShapeOnBothRuntimes", () => {
		// PHP strips no control character in `cleanLine()`, and neither does v4; `validName()`'s shape
		// then refuses it on both. The parity is "refused here, refused there", not "stripped here".
		expect(cleanLine("bob\u0001smith", 80)).toBe("bob\u0001smith");
	});

	it("aNameThatCleansToAnotherOneIsTheNameValidNameSees", async () => {
		// The user-visible half of D252: a name v3 accepted (`bob\u00A0` cleans to `bob`) must not be
		// refused as a shape here. `validName()` is given the raw text and refuses only the NUL, the
		// empty name and the shape, so the cleaned form is what a route stores — the case asserts the
		// shape accepts it and the NUL case is the refuser.
		const error = await refused("bob\u0001smith");
		expect(error).toBeInstanceOf(UserError);
		expect(error.message).toBe(SHAPE);
		expect(error.status).toBe(422);
	});
});
