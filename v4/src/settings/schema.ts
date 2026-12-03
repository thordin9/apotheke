// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit
// before the PHP app was retired; the fixture was dumped from `785fc514`.
//
// `SettingsSchema` — v3's `modules/Settings/SettingsSchema.php`, 430 lines, 18 methods — minus the
// parts that need something v4 does not have. The rows live in `definitions.ts` (a transcription,
// pinned by the fixture); this file is the behaviour over them.
//
// Carried: `definitions()` `:151`, `has()` `:156`, `keys()` `:161`, `section()` `:166`, `type()`
// `:171`, `isProtected()` `:176`, `isSecret()` `:181`, `sectionKeys()` `:187`, `default()` `:194`,
// `withAccountRoles()` `:143` and `validate()` `:246` with its nine helpers (`:275-429`).
//
// Cut, and why (plan §5 S2.1b, D290) — none of these is stubbed, because a stub that answers would
// make the next reader believe the behaviour exists:
//
//   * `__construct`'s `$accountRoles` default is `BUILTIN_ACCOUNT_ROLES`, kept, but the *table* is
//     never read from here: `SettingsService#schema()` injects the install's own roles (S2.1b's third
//     disposition) so a `role` setting validates against v4's `roles` table, not v3's.
//   * `default()`'s PHP body — its `cfg:` walk, its `cfg_auth`/`cfg_hash` branches and its
//     `password_hash()` — is **not** duplicated. It delegates to `settingDefault()` in
//     `src/db/settings-schema.ts`, which already owns every computed default and is seeded and tested
//     from there. The one difference it carries: `cfg_hash` answers `""` here, because hashing is
//     async and belongs to the seed (`settings-schema.ts:186-190`).
//
// Two deltas that are this file's own shape, both named where they happen: a refusal is a `UserError`
// with status 422 (v3 throws a bare `UserError` whose code is 0 and its controller turns that into
// 422), and `timezone` checks `timezones.ts` (generated from `DateTimeZone::listIdentifiers()`) rather
// than asking the runtime's ICU build (D290).

import { UserError } from "../auth/users";
import { type SettingValue, settingDefault } from "../db/settings-schema";
import { tags as parseTags } from "../import-export/imports";
import type { AppConfig } from "../platform/config";
import { cleanLine } from "../platform/text";
import {
	ACCENT_DEFAULT,
	AUTOFILL_IMAGE_BYTES_MAX,
	AUTOFILL_IMAGE_BYTES_MIN,
	AUTOFILL_SIDE_MIN,
	BUILTIN_ACCOUNT_ROLES,
	DEFINITIONS,
	type Definition,
	type DefinitionOptions,
	PROTECTED_TYPES,
	SETTING_ROWS,
	type SettingKind,
} from "./definitions";
import { TIMEZONES } from "./timezones";

export * from "./definitions";

/** `UserError`'s status for a refused value: v3's controllers answer 422 for a code-0 `UserError`. */
export const INVALID = 422;

/**
 * PHP's `trim()`: exactly SPACE, TAB, LF, CR, NUL and VT are stripped. `String#trim()` would also
 * strip NBSP and the Unicode spaces, which PHP keeps — so a value that differs only by one of those
 * would validate differently.
 */
const phpTrim = (raw: string): string => raw.replace(/^[ \t\n\r\0\v]+/u, "").replace(/[ \t\n\r\0\v]+$/u, "");

/**
 * `is_scalar($raw) || $raw === null ? trim((string)$raw) : null` (`:251`): a list or a map is `null`,
 * which every type refuses in its own words. PHP's casts are `"1"`/`""` for booleans and its own
 * number formatting; JavaScript's `String()` agrees for every value a form, an import or a row holds.
 */
const rawString = (raw: unknown): string | null => {
	if (raw === null || raw === undefined) return "";
	if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
		return phpTrim(String(raw));
	}
	return null;
};

/** `mb_strlen()`: code points, not UTF-16 units. */
const charLength = (text: string): number => [...text].length;

/** `filter_var($str, FILTER_VALIDATE_BOOL, FILTER_NULL_ON_FAILURE)`'s exact value table. */
const asBool = (text: string): boolean | null => {
	switch (text.toLowerCase()) {
		case "1":
		case "true":
		case "on":
		case "yes":
			return true;
		case "0":
		case "false":
		case "off":
		case "no":
		case "":
			return false;
		default:
			return null;
	}
};

/** `SettingsSchema`, validating `role` settings against the account roles it was built with. */
export class SettingsSchema {
	/** `:133`: role key => name; `admin` is never a valid registration role. */
	constructor(readonly accountRoles: Readonly<Record<string, string>> = BUILTIN_ACCOUNT_ROLES) {}

	/** `:143`: the same schema over another install's roles. */
	withAccountRoles(accountRoles: Readonly<Record<string, string>>): SettingsSchema {
		return new SettingsSchema(accountRoles);
	}

	/** `:151`. */
	definitions(): Readonly<Record<string, Definition>> {
		return DEFINITIONS;
	}

	/** `:156`. */
	has(key: string): boolean {
		return Object.hasOwn(DEFINITIONS, key);
	}

	/** `:161`: v3's definition order, which every form and export walks. */
	keys(): readonly string[] {
		return SETTING_ROWS.map(([key]) => key);
	}

	/** `:166`: the section a key belongs to (`null` when there is no such key). */
	section(key: string): string | null {
		return DEFINITIONS[key]?.section ?? null;
	}

	/** `:171`. */
	type(key: string): SettingKind | null {
		return DEFINITIONS[key]?.kind ?? null;
	}

	/** `:176`: secret or internal — not on the generic forms, not exported, imported or CLI-set. */
	isProtected(key: string): boolean {
		const kind = this.type(key);
		return kind !== null && PROTECTED_TYPES.includes(kind);
	}

	/** `:181`. */
	isSecret(key: string): boolean {
		return this.type(key) === "secret";
	}

	/** `:187`: a section's keys that the generic form edits, in definition order. */
	sectionKeys(section: string): readonly string[] {
		return SETTING_ROWS.filter(
			([, def]) => def.section === section && !PROTECTED_TYPES.includes(def.kind),
		).map(([key]) => key);
	}

	/**
	 * `:194`: a key's default. A `cfg:` default is resolved and validated by `settingDefault()`, whose
	 * own rule is v3's — an invalid config value becomes `null` rather than refusing the install.
	 */
	default(key: string, config: AppConfig): SettingValue {
		return settingDefault(key, config);
	}

	/**
	 * `:246`: validate and type a raw value from a form, an import, the CLI or a database row. Throws
	 * `UserError` with v3's sentence; never returns a partially valid value.
	 */
	validate(key: string, raw: unknown): SettingValue {
		const def = DEFINITIONS[key];
		if (def === undefined) {
			throw new UserError(`Unknown setting “${key}”.`, INVALID);
		}
		const { label, kind, options } = def;
		const text = rawString(raw);

		switch (kind) {
			case "bool":
			case "internal":
				return this.boolOrInternal(key, kind, label, raw, text);
			case "secret":
				if (typeof raw === "string") return raw;
				throw new UserError(`${label}: invalid.`, INVALID);
			case "int":
				return this.int(label, text, options);
			case "af_model":
				return this.maxLine(label, text, options);
			case "af_size":
				return this.afSize(label, text, options);
			case "af_bytes":
				return this.afBytes(label, text);
			case "role":
				if (text !== null && Object.hasOwn(this.accountRoles, text) && text !== "admin") return text;
				throw new UserError(`${label}: choose a role other than admin.`, INVALID);
			case "enum":
				if (text !== null && Object.hasOwn(options.options ?? {}, text)) return text;
				throw new UserError(`${label}: choose one of the options.`, INVALID);
			case "color":
				return this.color(label, text);
			case "timezone":
				if (text !== null && (TIMEZONES.includes(text) || text === "UTC")) return text;
				throw new UserError(`${label}: unknown time zone.`, INVALID);
			case "url":
				return this.url(label, text);
			case "tags":
				return this.tags(label, text, options);
			default:
				return this.string(label, text, options);
		}
	}

	/** `:275`: `internal` is a bool except `logo`, which is the stored extension or `""`. */
	private boolOrInternal(
		key: string,
		kind: SettingKind,
		label: string,
		raw: unknown,
		text: string | null,
	): SettingValue {
		if (kind === "internal" && key === "logo") {
			if (raw !== "" && raw !== "svg" && raw !== "png") {
				throw new UserError("Invalid logo.", INVALID);
			}
			return raw;
		}
		if (typeof raw === "boolean") return raw;
		const value = text === null ? null : asBool(text);
		if (value === null) {
			throw new UserError(`${label}: yes or no.`, INVALID);
		}
		return value;
	}

	/** `:296`. */
	private int(label: string, text: string | null, options: DefinitionOptions): number | null {
		if (text === "" || text === null) {
			if (options.nullable === true) return null;
			throw new UserError(`${label}: enter a number.`, INVALID);
		}
		if (!/^-?\d{1,9}$/u.test(text)) {
			throw new UserError(`${label}: enter a whole number.`, INVALID);
		}
		const value = Number(text);
		const min = options.min ?? 0;
		const max = options.max ?? 0;
		if (value < min || value > max) {
			throw new UserError(`${label}: between ${min} and ${max}.`, INVALID);
		}
		return value;
	}

	/** `:316`. */
	private maxLine(label: string, text: string | null, options: DefinitionOptions): string {
		if (text === null) {
			throw new UserError(`${label}: invalid.`, INVALID);
		}
		const value = cleanLine(text, 1000);
		const max = options.max ?? 0;
		if (charLength(value) > max) {
			throw new UserError(`${label}: at most ${max} characters.`, INVALID);
		}
		return value;
	}

	/** `:330`: `autofill_image_size` — `0` is "full size", otherwise 64 px up to the option's `max`. */
	private afSize(label: string, text: string | null, options: DefinitionOptions): number {
		if (text === "" || text === null || text === "0") return 0;
		const max = options.max ?? 0;
		if (!/^\d{1,5}$/u.test(text) || Number(text) < AUTOFILL_SIDE_MIN || Number(text) > max) {
			throw new UserError(`${label}: between ${AUTOFILL_SIDE_MIN} and ${max} px.`, INVALID);
		}
		return Number(text);
	}

	/**
	 * `:343`: `'auto'`, or an explicit byte cap. v3's sentence here names the bounds and offers no unit
	 * suffix — the value is bytes by definition (`65536` to `10485760`); `"auto"` is the only word.
	 */
	private afBytes(label: string, text: string | null): number | string {
		const message = `${label}: auto, or a whole number of bytes from ${AUTOFILL_IMAGE_BYTES_MIN} to ${AUTOFILL_IMAGE_BYTES_MAX}.`;
		if (text === null) {
			throw new UserError(message, INVALID);
		}
		if (text === "" || text.toLowerCase() === "auto") return "auto";
		if (!/^\d{1,8}$/u.test(text)) {
			throw new UserError(message, INVALID);
		}
		const value = Number(text);
		if (value < AUTOFILL_IMAGE_BYTES_MIN || value > AUTOFILL_IMAGE_BYTES_MAX) {
			throw new UserError(message, INVALID);
		}
		return value;
	}

	/** `:363`: `#rgb` or `#rrggbb`, upper-cased, with the two defaults kept in their stored spelling. */
	private color(label: string, text: string | null): string {
		const match = text === null ? null : /^#?([0-9a-f]{3}|[0-9a-f]{6})$/iu.exec(text);
		if (match === null) {
			throw new UserError(`${label}: a colour like #C8502D.`, INVALID);
		}
		let hex = match[1] ?? "";
		if (hex.length === 3) {
			hex = [...hex].map((c) => c + c).join("");
		}
		const lower = `#${hex.toLowerCase()}`;
		if (lower === ACCENT_DEFAULT.toLowerCase()) return ACCENT_DEFAULT;
		// The previous default stays in the spelling 2.6.x stored, so an upgrade does not rewrite the row.
		if (lower === "#4f46e5") return "#4f46e5";
		return `#${hex.toUpperCase()}`;
	}

	/** `:385`: trailing slashes off, scheme and host's case kept as written apart from the scheme. */
	private url(label: string, text: string | null): string {
		if (text === null) {
			throw new UserError(`${label}: invalid.`, INVALID);
		}
		let value = text.replace(/\/+$/u, "");
		value = value.replace(/^(https?):\/\//iu, (_all, scheme: string) => `${scheme.toLowerCase()}://`);
		if (value !== "" && (!/^https?:\/\/[A-Za-z0-9.\-[\]:]+(\/[^\s]*)?$/u.test(value) || value.length > 200)) {
			throw new UserError(`${label}: a full address starting with http:// or https://.`, INVALID);
		}
		return value;
	}

	/** `:401`: at most `max` characters, then v3's own normalisation — `Text::tags()`, joined. */
	private tags(label: string, text: string | null, options: DefinitionOptions): string {
		if (text === null) {
			throw new UserError(`${label}: invalid.`, INVALID);
		}
		const max = options.max ?? 0;
		if (charLength(text) > max) {
			throw new UserError(`${label}: at most ${max} characters.`, INVALID);
		}
		return parseTags(text).join(", ");
	}

	/** `:414`. */
	private string(label: string, text: string | null, options: DefinitionOptions): string {
		if (text === null) {
			throw new UserError(`${label}: invalid.`, INVALID);
		}
		const value = cleanLine(text, 1000);
		const max = options.max ?? 0;
		if (charLength(value) > max) {
			throw new UserError(`${label}: at most ${max} characters.`, INVALID);
		}
		if (options.required === true && value === "") {
			throw new UserError(`${label} cannot be empty.`, INVALID);
		}
		return value;
	}
}
