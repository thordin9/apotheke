// `Text::cleanLine()` — one implementation, because three copies of it disagreed with the PHP
// original in three different ways (D252).
//
// Read at `5d65939e^`, `modules/Core/Libraries/Text.php:31-36`:
//
//     $s = trim((string)preg_replace('/\s+/u', ' ', $s));
//     return mb_substr($s, 0, $max);
//
// Both halves are PHP's, not JavaScript's, and the differences are measurable rather than theoretical
// (probe: PHP 8.4.23 on the bulk binary, `/home/rakazo/opt-php-cli/bulk/php`, 2026-12-03):
//
//  1. What `\s` matches. In PCRE with `/u`, `\s` is the Unicode whitespace set **plus** U+0085 NEL
//     and U+180E (Mongolian vowel separator, still in PCRE's list after Unicode 6.3 made it a format
//     character). JavaScript's `\s` is a different set: it matches U+FEFF, which PHP's does not, and
//     it misses U+0085 and U+180E, which PHP's does. `\s+/gu` therefore both over- and under-matches,
//     so the class below is written out. Measured both ways.
//  2. What `trim()` strips. PHP's default characterlist is " \t\n\r\0\x0B" — a NUL at either end
//     disappears, which JavaScript's `trim()` keeps. Measured: `"a\0"` cleans to `a` in PHP. And
//     JavaScript's `trim()` strips more than PHP's (U+FEFF among them), so it cannot stand in for it
//     either: after the collapse the only characters left at an end are a single space or a NUL.
//  3. Order: the whitespace collapse runs *before* the trim, so a run of tabs or newlines at an end
//     becomes one space and is then trimmed, and `\x0C` (not in PHP's trim list) is still removed
//     because `\s` caught it first.
//
// `mb_substr($s, 0, $max)` counts characters, which is `[...s].slice(0, max)` for code points.
//
// Not changed here, and named so the next reader knows: `validName()` (`auth/users.ts`) checks for a
// NUL *before* this runs and its shape refuses every control character, so `"bob\x01smith"` cleans to
// itself and is then refused on both runtimes — the parity is "refused here, refused there", not
// "stripped here".

/** PCRE's `\s` under `/u`: HT LF VT FF CR, SP, NEL, U+180E, and the Zs/Zl/Zp set PCRE carries. */
const PHP_SPACE = /[\t\n\v\f\r \u0085\u00A0\u1680\u180E\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/gu;

/** PHP `trim()`'s characterlist, minus the members the collapse above has already turned into spaces. */
const trimPhp = (text: string): string => {
	let start = 0;
	let end = text.length;
	const edge = (ch: string): boolean => ch === " " || ch === "\u0000";
	while (start < end && edge(text[start] as string)) {
		start++;
	}
	while (end > start && edge(text[end - 1] as string)) {
		end--;
	}
	return text.slice(start, end);
};

/** `Text::cleanLine(string $s, int $max)`: whitespace runs collapsed, trimmed, at most `max` characters. */
export const cleanLine = (raw: string, max: number): string =>
	[...trimPhp(raw.replace(PHP_SPACE, " "))].slice(0, max).join("");
