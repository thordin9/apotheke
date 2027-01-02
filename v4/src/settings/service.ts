// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit
// before the PHP app was retired; the fixture was dumped from `785fc514`.
//
// The settings service (plan §5 Phase 2 S2.1b, D290) — the part of v3's
// `modules/Settings/SettingsService.php` (598 lines, 29 declarations) that a library can carry with no
// route, no controller and no page. The 76 settings rows keep answering 501; this file is what those
// controllers will call.
//
// Carried, method for method:
//
//   save()             :327  validate every value, then store all of them or nothing
//   store()            :464  encode, seal, write in one unit; answers whether the token was dropped
//   values()           :497  every key typed, a bad row falling back to its default
//   all()              :159  every readable setting (secrets left out)
//   get()              :171  one key, refusing a secret and an unknown name
//   stored()           :189  a row decoded but not validated, for a reader that clamps it itself
//   isAtRest()         :143  a recoverable secret, `password_hash` excepted
//   schema()           :149  the schema over this install's roles
//   autofillToken()    :203 · setAutofillToken() :209 · clearAutofillToken() :218
//   tokenCleared()     :280 · rowNonEmpty() :565 · dropTokenIfMoved() :576 · normaliseUrl() :592
//
// Cut, each with an owner (D290) — and none of them is stubbed:
//
//   * **`resetSection('appearance')`** `:354-369` — carried whole since S2.1d-e-b (D364): its branch
//     `:360-364` appends `logo`, clears the brand store (`BrandStore::clear()`) and stores `logo` empty
//     before the section's own defaults, which is four statements and one order. The store arrives as
//     an injected dep (`SettingsDeps.brand`), because this module must not know about R2.
//   * **`rotateSecrets()`** `:246`, `secretStorageWarning()` `:228`, `sealPlaintextRows()` `:544` — the
//     three that need `SecretBox::key()`/`problem()`/`label()` and a write inside a read. `store()`'s
//     and `values()`'s *own* seal/open step is not among them: see the delta below.
//   * **`accountCount()`** `:315` (P6's summary line, and v4 counts per role), `readImportFile()`
//     `:394` (filesystem; the multipart upload replaces it, D301), and the 15 `php spark settings:*`
//     commands, which drop under D260.
//
// Carried since S2.1c (D297-D302), riding the `store()` above:
//
//   export()           :377  every readable value, order and shape as v3 answers them
//   import()           :412  validate what is known, report what is not, then one store()
//
// Two deltas that are v4's shape, both named where they happen: **sealing uses the adapter v4 already
// has**, `platform/secrets.ts` (`Secrets#seal`/`#open`, PHP's `enc:v1:` envelope byte for byte), which
// is why `store()` seals and `values()` opens; and the *upgrade* of a legacy plaintext row happens on
// the next `save()` rather than inside `values()`, because v4 has no write inside a read.
//
// One delta `import()` carries, named here so no reader has to find it: `errors` is a map, so an
// import with no errors answers `{}` where v3's empty PHP array JSON-encodes as `[]`. No reader of the
// answer can see the difference — the controller prints the messages rather than encoding this object
// (S2.1d) — and `test/settings/import-export.spec.ts` normalises that one empty case, saying so.
//
// The decision that is v3's, kept: **nothing is written when any value is invalid** — `save()` validates
// every key before `store()` is called once, and `store()` is one `batch()` (`settings-write.ts`, §10.2
// D228/D269), so a failure mid-statement leaves every row as it was.

import type { Actor } from "../auth/permission";
import { UserError } from "../auth/users";
import { decodeSetting, encodeSetting, type SettingValue } from "../db/settings-schema";
import type { Sql } from "../db/sql";
import type { AppConfig } from "../platform/config";
import type { Secrets } from "../platform/secrets";
import { type Guard, type Rows, rows as readRows, replace } from "../settings-write";
import { INVALID, SECTIONS, SettingsSchema } from "./schema";

/** What the service needs: the database, the config, this install's roles and the clock. */
export interface SettingsDeps {
	readonly sql: Sql;
	readonly config: AppConfig;
	/** `role key => name`, injected from `auth/roles.ts` — never v3's table (D290's third disposition). */
	readonly roles: Readonly<Record<string, string>>;
	/** The stored form of "now" (`utcNow()`), as the row's `updated_at`. */
	readonly now: string;
	/** At-rest sealing (`platform/secrets.ts`); without a key it keeps plaintext, as PHP does. */
	readonly secrets: Secrets;
	/**
	 * Who is asking, for the one question `import()` asks about the sign-in section (SEC-M1). `null`
	 * is v3's `Nobody` — no request, so no admin. `save()` and the readers never look at it.
	 */
	readonly actor: Actor | null;
	/** Where `apotheke autofill: token cleared: …` goes; v3's `error_log`. */
	readonly log?: (message: string) => void;
	/**
	 * The brand store, for `resetSection('appearance')`'s one line (`BrandStore::clear()`). Optional
	 * because a caller that never resets that section has no store to pass; the branch refuses by name
	 * when it is absent rather than half-resetting the section.
	 */
	readonly brand?: { clear(): Promise<void> };
}

/** `IMPORT_MAX_BYTES` `:40`: the largest settings file `import()` accepts by default. */
export const IMPORT_MAX_BYTES = 256 * 1024;

/** `export()`'s answer (`:386`), byte for byte: the object a controller JSON-encodes (D302). */
export interface SettingsExport {
	readonly format: "apotheke-settings";
	readonly version: 1;
	readonly exported_at: string;
	readonly settings: Record<string, SettingValue>;
}

/** `import()`'s answer (`:451`): what was written, what was refused, what was skipped (D297). */
export interface SettingsImportResult {
	/** v3's `count($ok)`: the values that were stored, never the ignored ones. */
	readonly applied: number;
	/** `key => v3's sentence` for a known, unprotected, allowed key whose value was refused. */
	readonly errors: Record<string, string>;
	/** The keys nothing was done with, in the file's own order: unknown, protected or not allowed. */
	readonly ignored: string[];
	/** Whether `store()` dropped the stored autofill token because the address moved. */
	readonly token_cleared: boolean;
}

/** The service object: v3's instance state, per request. */
export interface Settings {
	schema(): SettingsSchema;
	values(): Promise<Record<string, SettingValue>>;
	all(): Promise<Record<string, SettingValue>>;
	get(key: string): Promise<SettingValue>;
	stored(key: string): Promise<SettingValue | null>;
	save(
		raw: Readonly<Record<string, unknown>>,
		extra?: Readonly<Record<string, SettingValue>>,
	): Promise<Record<string, string>>;
	/**
	 * `resetSection()` `:354-368`: back to the config/built-in defaults for one section. v3 also
	 * clears the brand store for `appearance`; that store is S2.1d-e's (D343), so this refuses the
	 * section by name rather than storing half of what v3 stores.
	 */
	resetSection(section: string): Promise<void>;
	store(values: Readonly<Record<string, SettingValue>>, guard?: Guard): Promise<boolean>;
	export(): Promise<SettingsExport>;
	import(json: string, maxBytes?: number | null, guard?: Guard): Promise<SettingsImportResult>;
	isAtRest(key: string): boolean;
	autofillToken(): Promise<string>;
	setAutofillToken(token: string): Promise<void>;
	clearAutofillToken(): Promise<void>;
	tokenCleared(): boolean;
}

/** `LogicException`'s two sentences (`:175`, `:178`): a caller bug, not a user's. */
const unknownSetting = (key: string): Error => new Error(`Unknown setting ${key}`);
const writeOnly = (key: string): Error => new Error(`Setting ${key} is write-only`);

/** `:414-416`'s sentence, and `:417-420`'s. */
const TOO_LARGE = "That settings file is too large.";
const NOT_A_FILE = "That is not an Apotheke settings file.";

/** PHP's `strlen()`, which `:414` compares with: bytes, not UTF-16 units. */
const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/**
 * `json_decode($json, true)` plus the shape check at `:417-420`: the `settings` map, or null when the
 * file is not one of ours. A list is accepted as the map, because PHP's `is_array()` accepts one and
 * its keys then read `"0"`, `"1"`, … — so each is unknown and ignored, which is v3's own answer.
 */
const settingsOf = (json: string): Record<string, unknown> | null => {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return null; // v3's `json_decode()` answers null, which the shape check refuses.
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const file = parsed as { format?: unknown; settings?: unknown };
	if (file.format !== "apotheke-settings") return null;
	const settings = file.settings;
	if (typeof settings !== "object" || settings === null) return null;
	return settings as Record<string, unknown>;
};

/**
 * `:435`'s cast, kept expression for expression: a bool stays one, a scalar or null becomes its
 * string (`(string)null` is `""`), and anything else is passed on for `validate()` to refuse.
 *
 * One edge this carries and no case exercises: PHP prints a float of magnitude 1e21 and up in
 * exponent form (`1.0E+21`) where `String()` says `1e+21`. v3's own export never writes such a
 * number into a settings value, and a hand-written file that did would be refused by the type it
 * lands on long before the two spellings could differ in an answer.
 */
const castValue = (value: unknown): unknown => {
	if (typeof value === "boolean") return value;
	if (value === null) return "";
	if (typeof value === "string" || typeof value === "number") return String(value);
	return value;
};

const HOSTED_URL = "http://autofill.internal";
const cappedKeys = ["max_upload_mb", "attach_max_mb"];

/** Legacy `autofill_normalise_url()`: trailing slashes off, scheme and host lower-cased. */
export const normaliseUrl = (raw: string): string =>
	raw
		.trim()
		.replace(/\/+$/u, "")
		.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/?#@]+)/iu, (_all, scheme: string, host: string) =>
			(scheme + host).toLowerCase(),
		);

/**
 * `SettingsService`. One instance per request, as v3 builds it once per request: `values` and `rows`
 * are its cache, and every write drops them.
 */
export const openSettings = (deps: SettingsDeps): Settings => {
	const hosted = deps.config.hosted;
	const bytes = deps.config.limits?.import_file_bytes?.hard;
	const ceiling = hosted && bytes !== undefined ? Math.floor(bytes / 1048576) : undefined;
	const hostedProblem = (key: string, value: SettingValue): string | null => {
		if (!hosted) return null;
		if (key === "autofill_url" && value !== "" && value !== HOSTED_URL) return "Set by your hosting plan.";
		if (ceiling !== undefined && cappedKeys.includes(key) && Number(value) > ceiling)
			return `Your plan allows at most ${ceiling}.`;
		return null;
	};
	let cache: Record<string, SettingValue> | null = null;
	let rawRows: Rows | null = null;
	let tokenCleared = false;
	let resolved: SettingsSchema | null = null;

	const rows = async (): Promise<Rows> => {
		rawRows ??= await readRows(deps.sql);
		return rawRows;
	};

	const schema = (): SettingsSchema => {
		resolved ??= new SettingsSchema(deps.roles);
		return resolved;
	};

	const isAtRest = (key: string): boolean => key !== "password_hash" && schema().isSecret(key);

	/**
	 * `CurrentUser::isAdmin()` `:55-58` over `admits()` `:68-77` (D300): nobody and the `anon`
	 * visitor are never admin, and the anonymous admin is — sign-in off resolves it as role `admin`
	 * with `anon: false` (`guest: true`), so it admits. Not a permission check, not a role compare.
	 */
	const isAdmin = (): boolean => deps.actor !== null && !deps.actor.anon && deps.actor.role === "admin";

	/** `:565`: whether the stored row holds a non-empty string, before decryption. */
	const rowNonEmpty = async (name: string): Promise<boolean> => {
		const row = (await rows())[name];
		if (row === undefined) return false;
		const decoded = decodeSetting(row);
		return typeof decoded === "string" && decoded !== "";
	};

	const values = async (): Promise<Record<string, SettingValue>> => {
		if (cache !== null) return cache;
		const stored = await rows();
		const out: Record<string, SettingValue> = {};
		for (const key of schema().keys()) {
			const row = stored[key];
			if (row !== undefined) {
				try {
					const decoded = decodeSetting(row);
					if (isAtRest(key) && typeof decoded === "string" && decoded !== "") {
						out[key] = schema().validate(key, deps.secrets.open(decoded));
						continue;
					}
					out[key] = schema().validate(key, decoded);
					continue;
				} catch (error) {
					// An invalid row reads as its default (`:509-511`); anything else is a bug, not a row.
					if (!(error instanceof UserError)) throw error;
				}
			}
			out[key] = schema().default(key, deps.config);
		}
		if (hosted) out.autofill_url = HOSTED_URL;
		if (ceiling !== undefined) for (const key of cappedKeys) out[key] = Math.min(Number(out[key]), ceiling);
		cache = out;
		return out;
	};

	const dropTokenIfMoved = async (oldUrl: string): Promise<boolean> => {
		// The stored row, not the decrypted value: a token sealed with another key still moves.
		if (!(await rowNonEmpty("autofill_token"))) return false;
		if (normaliseUrl(oldUrl) === normaliseUrl(String((await values()).autofill_url ?? ""))) return false;
		await store({ autofill_token: "" });
		(deps.log ?? (() => {}))("apotheke autofill: token cleared: the service address changed");
		return true;
	};

	const store = async (input: Readonly<Record<string, SettingValue>>, guard?: Guard): Promise<boolean> => {
		if (Object.keys(input).length === 0) return false;
		for (const [key, value] of Object.entries(input)) {
			const problem = hostedProblem(key, value);
			if (problem) throw new UserError(problem, 422);
		}
		const moves = Object.hasOwn(input, "autofill_url") && !Object.hasOwn(input, "autofill_token");
		const oldUrl = moves ? String((await values()).autofill_url ?? "") : "";
		const encoded: Record<string, string> = {};
		for (const [key, value] of Object.entries(input)) {
			encoded[key] = encodeSetting(
				isAtRest(key) && typeof value === "string" && value !== "" ? deps.secrets.seal(value) : value,
			);
		}
		const clearToken = guard !== undefined && moves && (await rowNonEmpty("autofill_token"));
		if (clearToken) {
			encoded.autofill_token = encodeSetting("");
		}
		await replace(deps.sql, encoded, deps.now, guard);
		cache = null;
		rawRows = null;
		if (clearToken) {
			tokenCleared = true;
			(deps.log ?? (() => {}))("apotheke autofill: token cleared: the service address changed");
			return true;
		}
		const cleared = moves ? await dropTokenIfMoved(oldUrl) : false;
		tokenCleared = cleared;
		return cleared;
	};

	/** `:377-393`: every readable value, in definition order, under v3's four-key envelope. */
	const exportSettings = async (): Promise<SettingsExport> => {
		const settings: Record<string, SettingValue> = {};
		for (const [key, value] of Object.entries(await values())) {
			if (!schema().isProtected(key)) settings[key] = value;
		}
		return { format: "apotheke-settings", version: 1, exported_at: deps.now, settings };
	};

	/**
	 * `:412-462`: validate what is known, report what is not, and store what is left in one write.
	 * `maxBytes` null is v3's command-line answer (`Restorer` `:488` passes it) — no limit; the
	 * multipart upload that replaces `readImportFile()` is S2.1d's (D301).
	 */
	const importSettings = async (
		json: string,
		maxBytes: number | null = IMPORT_MAX_BYTES,
		guard?: Guard,
	): Promise<SettingsImportResult> => {
		if (maxBytes !== null && byteLength(json) > maxBytes) {
			throw new UserError(TOO_LARGE, INVALID);
		}
		const file = settingsOf(json);
		if (file === null) {
			throw new UserError(NOT_A_FILE, INVALID);
		}
		const ok: Record<string, SettingValue> = {};
		const errors: Record<string, string> = {};
		const ignored: string[] = [];
		for (const [name, raw] of Object.entries(file)) {
			const key = String(name);
			if ((hosted && key === "autofill_url") || !schema().has(key) || schema().isProtected(key)) {
				ignored.push(key);
				continue;
			}
			// SEC-M1: the sign-in settings are the same actions as granting admin and turning sign-in
			// off, so they need an admin account (v3's command line is the other half, and drops).
			if (schema().section(key) === "security" && !isAdmin()) {
				ignored.push(key);
				continue;
			}
			let valid: SettingValue;
			try {
				valid = schema().validate(key, castValue(raw));
			} catch (error) {
				if (!(error instanceof UserError)) throw error;
				errors[key] = error.message;
				continue;
			}
			const problem = hostedProblem(key, valid);
			if (problem !== null) {
				errors[key] = problem;
				continue;
			}
			ok[key] = valid;
		}
		const tokenCleared = await store(ok, guard);
		return { applied: Object.keys(ok).length, errors, ignored, token_cleared: tokenCleared };
	};

	const service: Settings = {
		schema,
		isAtRest,
		values,
		async all() {
			const out: Record<string, SettingValue> = {};
			for (const [key, value] of Object.entries(await values())) {
				if (!schema().isSecret(key)) out[key] = value;
			}
			return out;
		},
		async get(key) {
			const all = await values();
			if (!Object.hasOwn(all, key)) throw unknownSetting(key);
			if (schema().isSecret(key)) throw writeOnly(key);
			return all[key] ?? null;
		},
		async stored(key) {
			if (!schema().has(key)) throw unknownSetting(key);
			if (schema().isSecret(key)) throw writeOnly(key);
			const row = (await rows())[key];
			return row === undefined ? null : decodeSetting(row);
		},
		async save(raw, extra = {}) {
			const ok: Record<string, SettingValue> = {};
			const errors: Record<string, string> = {};
			tokenCleared = false;
			for (const [key, value] of Object.entries(raw)) {
				try {
					const valid = schema().validate(key, value);
					const problem = hostedProblem(key, valid);
					if (problem) errors[key] = problem;
					else ok[key] = valid;
				} catch (error) {
					if (!(error instanceof UserError)) throw error;
					errors[key] = error.message;
				}
			}
			if (Object.keys(errors).length === 0) {
				try {
					// `$extra`: already-validated values saved together (a new token).
					await store({ ...ok, ...extra });
				} catch (error) {
					if (!(error instanceof UserError)) throw error;
					// A configured key that cannot be used (#78 M-1) lands on the token's own row.
					errors.autofill_token = error.message;
				}
			}
			return errors;
		},
		async resetSection(section) {
			if (!SECTIONS.some(([key]) => key === section)) {
				throw new UserError("Unknown section.", 404);
			}
			// `:359`: the section's keys, and `:360-364` prepends the one the generic form cannot edit.
			const keys = [...schema().sectionKeys(section)];
			if (section === "appearance") {
				// `logo` is `internal` (`SettingsSchema.php:68`), so `sectionKeys()` leaves it out and this
				// branch is the only way back to the bundled logo: append the key, clear every brand file,
				// then store the empty one. Same order as v3, so a concurrent read can see the files gone
				// and the setting not yet cleared, which is the state v3 shows too.
				if (deps.brand === undefined) {
					throw new Error("resetSection('appearance') needs the brand store");
				}
				keys.push("logo");
				await deps.brand.clear();
				await store({ logo: "" });
			}
			const values: Record<string, SettingValue> = {};
			for (const key of keys) {
				if (hosted && key === "autofill_url") continue;
				const value = schema().default(key, deps.config);
				if (ceiling !== undefined && cappedKeys.includes(key)) {
					if (ceiling > 0) values[key] = Math.min(Number(value), ceiling);
				} else values[key] = value;
			}
			await store(values);
		},
		store,
		export: exportSettings,
		import: importSettings,
		async autofillToken() {
			return String((await values()).autofill_token ?? "");
		},
		async setAutofillToken(token) {
			const trimmed = token.trim();
			if (!/^[\x21-\x7e]{1,512}$/u.test(trimmed)) {
				throw new UserError("Token: 1–512 printable characters, no spaces.", 422);
			}
			await store({ autofill_token: trimmed });
		},
		async clearAutofillToken() {
			await store({ autofill_token: "" });
		},
		tokenCleared: () => tokenCleared,
	};

	return service;
};
