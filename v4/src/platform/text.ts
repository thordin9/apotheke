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
export const PHP_SPACE =
	/[\t\n\v\f\r \u0085\u00A0\u1680\u180E\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/gu;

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

// `Text::fold()` (`modules/Core/Libraries/Text.php:25-29`, read at `5d65939e^`), added by S5b because
// nothing before the CSV import folded a name. It is `strtr(mb_strtolower($s), FOLD)`: the table below
// is v3's `FOLD` constant key for key and value for value, applied per character after the lower-case
// pass — which is what `strtr()` does with an array of single-code-point keys.
//
// `Text::tags()` is **not** here, and the reason is a boundary rather than a preference: it throws
// `UserError`, which lives in `auth/users.ts`, and `auth/users.ts` imports *this* file for
// `cleanLine()` — so putting `tags()` here would be a cycle the dependency graph forbids. It sits in
// `import-export/imports.ts`, beside its only caller, with v3's sentences unchanged.
//
// One measured difference, named rather than papered over: JavaScript's `toLowerCase()` and PHP's
// `mb_strtolower()` both apply Unicode's default full case mapping, so they agree on every character
// this app stores; the class where they can differ is a titlecase letter whose lowercase is two code
// points (U+0130), which no name `validName()` accepts reaches, and a two-code-point result would
// still fold to the same key.

/** v3's `Text::FOLD` (`modules/Core/Libraries/Text.php:25-29`), verbatim. */
const FOLD: Readonly<Record<string, string>> = {
	ά: "α",
	έ: "ε",
	ή: "η",
	ί: "ι",
	ό: "ο",
	ύ: "υ",
	ώ: "ω",
	ϊ: "ι",
	ΐ: "ι",
	ϋ: "υ",
	ΰ: "υ",
	ς: "σ",
	à: "a",
	á: "a",
	â: "a",
	ã: "a",
	ä: "a",
	å: "a",
	ç: "c",
	è: "e",
	é: "e",
	ê: "e",
	ë: "e",
	ì: "i",
	í: "i",
	î: "i",
	ï: "i",
	ñ: "n",
	ò: "o",
	ó: "o",
	ô: "o",
	õ: "o",
	ö: "o",
	ø: "o",
	ù: "u",
	ú: "u",
	û: "u",
	ü: "u",
	ý: "y",
	ÿ: "y",
	ß: "ss",
};

/** `Text::fold()`: the case- and accent-insensitive key a name is compared by. */
export const fold = (text: string): string => {
	let out = "";
	for (const ch of text.toLowerCase()) {
		out += FOLD[ch] ?? ch;
	}
	return out;
};
