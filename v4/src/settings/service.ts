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
//   * **hosted** — `isHosted()` `:95`, `hostedProblem()` `:104`, the hosted branches of `values()`
//     `:520-522` and of the two sign-in questions (`:291`, `:309`). P6's, and `HostedLimits` has no v4
//     subject. `save()` therefore has no `hostedProblem()` step, which is exactly v3's behaviour on a
//     self-hosted install (`HostedLimits::off()`), not a narrowing.
//   * **`resetSection()`** `:354` — it clears the brand store (`BrandStore::clear()`, S5c's block).
//   * **`rotateSecrets()`** `:246`, `secretStorageWarning()` `:228`, `sealPlaintextRows()` `:544` — the
//     three that need `SecretBox::key()`/`problem()`/`label()` and a write inside a read. `store()`'s
//     and `values()`'s *own* seal/open step is not among them: see the delta below.
//   * **`accountCount()`** `:315` (P6's summary line, and v4 counts per role), `readImportFile()`
//     `:394` (filesystem; the multipart upload replaces it), `import()`/`export()` `:412`/`:377` (the
//     next sub-slice — `import()` brings the repository's `rewrite()` and the multipart path), and the
//     15 `php spark settings:*` commands, which drop under D260.
//
// Two deltas that are v4's shape, both named where they happen: **sealing uses the adapter v4 already
// has**, `platform/secrets.ts` (`Secrets#seal`/`#open`, PHP's `enc:v1:` envelope byte for byte), which
// is why `store()` seals and `values()` opens; and the *upgrade* of a legacy plaintext row happens on
// the next `save()` rather than inside `values()`, because v4 has no write inside a read.
//
// The decision that is v3's, kept: **nothing is written when any value is invalid** — `save()` validates
// every key before `store()` is called once, and `store()` is one `batch()` (`settings-write.ts`, §10.2
// D228/D269), so a failure mid-statement leaves every row as it was.

import { UserError } from "../auth/users";
import { decodeSetting, encodeSetting, type SettingValue } from "../db/settings-schema";
import type { Sql } from "../db/sql";
import type { AppConfig } from "../platform/config";
import type { Secrets } from "../platform/secrets";
import { type Guard, type Rows, rows as readRows, replace } from "../settings-write";
import { SettingsSchema } from "./schema";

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
	/** Where `apotheke autofill: token cleared: …` goes; v3's `error_log`. */
	readonly log?: (message: string) => void;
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
	store(values: Readonly<Record<string, SettingValue>>, guard?: Guard): Promise<boolean>;
	isAtRest(key: string): boolean;
	autofillToken(): Promise<string>;
	setAutofillToken(token: string): Promise<void>;
	clearAutofillToken(): Promise<void>;
	tokenCleared(): boolean;
}

/** `LogicException`'s two sentences (`:175`, `:178`): a caller bug, not a user's. */
const unknownSetting = (key: string): Error => new Error(`Unknown setting ${key}`);
const writeOnly = (key: string): Error => new Error(`Setting ${key} is write-only`);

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
					ok[key] = schema().validate(key, value);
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
		store,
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
