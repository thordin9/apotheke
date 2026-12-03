// `modules/Catalog/Items/ItemInput.php`, 120 lines / 7 methods, read at `5d65939e^` (plan §5 Phase 5
// S5b, D255). Pure: "today" is a parameter, never read here. The CSV import is its first caller in
// v4; P2 imports the same file for the item form rather than writing a second set of rules.
//
// Two method pairs looked like duplicates in v3 and are not, so they are kept apart:
//   * `expiryDate()` is *not* `purchaseDate()` — it has no "not after tomorrow" rule and it bounds the
//     far end at 2999-12-31; it is also what the import uses for a loan's due date.
//   * `limit()` throws where the import's notes branch cuts. v3 cuts notes with `mb_substr()` and
//     refuses a long name with `limit()`; both behaviours are below (`limit()` here, the cut at the
//     call site), because `Ci4ApiImportsTest`'s over-long-name case pins the refusal.
//
// `filter_var($s, FILTER_VALIDATE_INT, ['min_range' => …, 'max_range' => …])` is `phpInt()`:
// a sign is allowed, leading zeros are not (PHP's default), and anything else is `false` — which
// each caller turns into its own sentence.

import { UserError } from "../auth/users";
import { PHP_SPACE } from "../platform/text";

/** `ItemInput::NAME_MAX` … `SERIAL_MAX`. */
export const NAME_MAX = 200;
export const NOTES_MAX = 5000;
export const TAGS_MAX = 2000;
export const SERIAL_MAX = 100;
export const BARCODE_MAX = 64;

/** `number_format($n)`: thousands separators, no decimals. */
const numberFormat = (n: number): string => n.toLocaleString("en-US");

/** `mb_strlen()` — code points, not UTF-16 units. */
const length = (text: string): number => [...text].length;

/** `ItemInput::limit()`: a field past its limit is an error, not cut short. */
export const limit = (label: string, value: string, max: number): void => {
	if (length(value) > max) {
		throw new UserError(`${label} is too long (at most ${numberFormat(max)} characters).`, 422);
	}
};

/**
 * `filter_var(…, FILTER_VALIDATE_INT, ['min_range' => $min, 'max_range' => $max])`, including its
 * two behaviours that look like carelessness and are not: a sign is accepted (`"+5"`, `"-0"`), and a
 * leading zero is not (`"01"` is `false`).
 */
export const phpInt = (raw: string, min: number, max: number): number | false => {
	if (!/^[+-]?[0-9]+$/.test(raw)) {
		return false;
	}
	if (/^[+-]?0[0-9]/.test(raw)) {
		return false;
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		return false;
	}
	return value;
};

/** `ItemInput::money()`: "12.5", "1,234.50", "1.234,50", "€ 12" → cents; "" → null. */
export const money = (raw: string): number | null => {
	// `preg_replace('/[\p{Sc}\s]+/u', '', $s)`, with PCRE's `\s` rather than JavaScript's.
	const s = raw.replace(/[\p{Sc}]+/gu, "").replace(PHP_SPACE, "");
	if (s === "") {
		return null;
	}
	const m = /^(\d{1,3}(?:([.,])\d{3})*|\d+)(?:([.,])(\d{1,2}))?$/.exec(s);
	if (m === null) {
		throw new UserError("Value must be a number like 49.90.", 422);
	}
	const int = m[1] ?? "";
	const group = m[2] ?? "";
	const sep = m[3] ?? "";
	const dec = m[4] ?? "";
	if (group !== "" && group === sep) {
		throw new UserError("Value must be a number like 49.90.", 422);
	}
	if (group !== "" && dec === "") {
		throw new UserError("Value is ambiguous – write it like 1234.50.", 422);
	}
	const cents = Number(int.replace(/\D/gu, "")) * 100 + (dec !== "" ? Number(dec.padEnd(2, "0")) : 0);
	if (cents > 100_000_000_000) {
		throw new UserError("That value is too large.", 422);
	}
	return cents;
};

/** `ItemInput::moneyInput()`: the form's value for stored cents. */
export const moneyInput = (cents: number | null): string => (cents === null ? "" : (cents / 100).toFixed(2));

/** `!Y-m-d`: a date that survives its own round trip, exactly as `createFromFormat()` then `format()`. */
const ymd = (s: string): string | null => {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
	if (m === null) {
		return null;
	}
	const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
	if (mo < 1 || mo > 12 || d < 1) {
		return null;
	}
	const at = new Date(Date.UTC(y, mo - 1, d));
	if (at.getUTCFullYear() !== y || at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d) {
		return null;
	}
	return s;
};

/** `ItemInput::purchaseDate()`: valid, from 1900, not after tomorrow (the app clock's date + a day). */
export const purchaseDate = (raw: string, tomorrow: string): string | null => {
	const s = raw.trim();
	if (s === "") {
		return null;
	}
	if (ymd(s) === null || s < "1900-01-01") {
		throw new UserError("Purchase date must be a valid date (YYYY-MM-DD).", 422);
	}
	if (s > tomorrow) {
		throw new UserError("Purchase date cannot be in the future.", 422);
	}
	return s;
};

/** `ItemInput::expiryDate()`: 1900-01-01 to 2999-12-31. */
export const expiryDate = (raw: string): string | null => {
	const s = raw.trim();
	if (s === "") {
		return null;
	}
	if (ymd(s) === null || s < "1900-01-01" || s > "2999-12-31") {
		throw new UserError("Expiry date must be a valid date (YYYY-MM-DD).", 422);
	}
	return s;
};

/** `ItemInput::minQty()`: "" → null (no alert), else 0…1,000,000. */
export const minQty = (raw: string): number | null => {
	const s = raw.trim();
	if (s === "") {
		return null;
	}
	const value = phpInt(s, 0, 1_000_000);
	if (value === false) {
		throw new UserError("“Running low at” must be a whole number (0 or more).", 422);
	}
	return value;
};

/**
 * `[\x00-\x1F\x7F]`, written as a code-point test so the range stays readable — the same shape
 * `session/consent.ts` uses, and for the same reason: a control character inside a regular expression
 * is a lint error here, and a stripped set is easier to check by eye than `\u0000-\u0008`.
 */
export const stripControls = (text: string): string => {
	let out = "";
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		if ((code >= 0 && code <= 0x1f) || code === 0x7f) {
			continue;
		}
		out += ch;
	}
	return out;
};

/** `ItemInput::barcode()`: no whitespace or control characters, at most 64 characters. */
export const barcode = (code: string): string =>
	[...stripControls(code).replace(PHP_SPACE, "")].slice(0, BARCODE_MAX).join("");
