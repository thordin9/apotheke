// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit
// before the PHP app was retired; the fixture was dumped from `785fc514`.
//
// `export()` `:377` and `import()` `:412` against v3's own answers (plan §5 Phase 2 S2.1c,
// D297-D302). The oracle is `php-settings-import.json`: `gen-settings-import-fixture.sh` builds a
// database, seeds every one of the 64 keys and runs v3's `SettingsService` over it, then runs fifteen
// imports on fresh databases — each with its input, its actor, the rows before and the rows after. So
// every sentence, count and stored value asserted here is v3's answer to v3's code.
//
// What is asserted, and why each case exists:
//
//   * the export's envelope (`format`, `version`, `exported_at`) and its complete key set, in v3's
//     definition order, with every value v3 answered;
//   * the four keys that were stored and are absent from it — `autofill_token`, `password_hash`,
//     `logo`, `auth_enabled` — so the omission is `isProtected()`'s and not an empty table's;
//   * two invalid stored rows exports as their defaults (validate-on-read, `:509-511`);
//   * the fifteen import states, one case each: v3's `applied`/`errors`/`ignored`/`token_cleared`, or
//     the sentence it threw, and the rows the call left behind;
//   * the 256 KiB boundary (`:414-416`): one byte under is read, one byte over is refused with v3's
//     sentence, and `maxBytes` null (v3's command line, `Restorer` `:488`) has no limit at all.
//
// Not here, and named: the three route rows (`GET settings/export.json`, `HEAD` the same, `POST
// settings/import`) keep answering 501 — the controller is S2.1d (D299); `readImportFile()` `:394`
// drops (D301), so its cap is the controller's multipart refusal, not this file's.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Actor } from "../../src/auth/permission";
import { UserError } from "../../src/auth/users";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import { type Sql, statement } from "../../src/db/sql";
import { loadConfig } from "../../src/platform/config";
import { SECRETBOX_NONCE_BYTES } from "../../src/platform/secretbox";
import { Secrets } from "../../src/platform/secrets";
import {
	IMPORT_MAX_BYTES,
	openSettings,
	type Settings,
	type SettingsImportResult,
} from "../../src/settings/service";
import fixture from "../fixtures/php-settings-import.json";

// The fixture's own clock, so `exported_at` is the answer v3 gave.
const NOW = fixture.clock;

const APP_KEY = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");
const fixedNonce = (): Uint8Array => new Uint8Array(SECRETBOX_NONCE_BYTES).fill(3);

const ROLES = { admin: "Admin", editor: "Editor", viewer: "Viewer" } as const;

/** v3's four actors, as `import()`'s one question sees them (D300). */
const ADMIN: Actor = {
	id: 1,
	role: "admin",
	anon: false,
	guest: false,
	username: "admin",
	roleName: "Admin",
	perms: [],
};
/** Sign-in off: role `admin`, `anon` false, `guest` true — `CurrentUser::resolve()`'s own shape. */
const ANONYMOUS_ADMIN: Actor = {
	id: null,
	role: "admin",
	anon: false,
	guest: true,
	username: "",
	roleName: "Admin",
	perms: [],
};
/** Guest browsing: role `guest`, `anon` true — the visitor a refusal sends to sign-in. */
const ANON_VISITOR: Actor = {
	id: null,
	role: "guest",
	anon: true,
	guest: true,
	username: "",
	roleName: "Guest",
	perms: [],
};

/**
 * v3's `errors` is a PHP array, which JSON-encodes as `[]` when it is empty and as an object when it
 * is not. v4's answer is a map, so the empty case reads `{}` — the one shape difference in the whole
 * answer, and one no reader can see: the controller prints the messages, it never encodes this object
 * (S2.1d). The test normalises the empty case rather than shipping `[]` in TypeScript.
 */
const errorsOf = (errors: object): Record<string, string> =>
	Array.isArray(errors) ? {} : (errors as Record<string, string>);

/**
 * The fixture's row maps are JSON, so TypeScript types each one precisely (and the empty ones as
 * `never[]`); the table they describe is name => stored text, whatever the map happens to hold.
 */
const stored = (map: object): Record<string, string> => map as Record<string, string>;

const ACTORS: Readonly<Record<string, Actor | null>> = {
	admin: ADMIN,
	nobody: null,
	anonymous_admin: ANONYMOUS_ADMIN,
	guest_browsing: ANON_VISITOR,
};

let n = 0;
const database = async (): Promise<Sql> => {
	n += 1;
	const sql = durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.1c-settings-${n}`)) as unknown as InstallationStub,
	);
	await runMigrations(sql);
	return sql;
};

/** Store these rows as v3's `store()` would: the value JSON-encoded, at the fixture's timestamp. */
const seed = async (sql: Sql, map: Readonly<Record<string, string>>): Promise<void> => {
	const entries = Object.entries(map);
	if (entries.length === 0) return;
	await sql.batch(
		entries.map(([name, value]) =>
			statement(
				"INSERT INTO settings (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
				[name, value, NOW],
			),
		),
	);
};

const readback = async (sql: Sql): Promise<Record<string, string>> => {
	const rows = await sql.all(statement("SELECT name, value FROM settings ORDER BY name"));
	const out: Record<string, string> = {};
	for (const row of rows) out[String(row.name)] = String(row.value);
	return out;
};

/** Only the rows a case names: the Installation seeds all 64 defaults before a test runs. */
const pick = (rows: Record<string, string>, keys: readonly string[]): Record<string, string> =>
	Object.fromEntries(keys.map((key) => [key, rows[key] ?? "<absent>"]));

const serviceOn = (sql: Sql, actor: Actor | null): Settings =>
	openSettings({
		sql,
		config: loadConfig(env),
		roles: ROLES,
		now: NOW,
		actor,
		secrets: Secrets.create(APP_KEY, fixedNonce),
	});

describe("export()", () => {
	it("answers v3's envelope and every value, in v3's order", async () => {
		const sql = await database();
		const rows: Record<string, string> = {};
		for (const [key, value] of Object.entries(fixture.export.settings)) {
			rows[key] = encodeSetting(value as SettingValue);
		}
		// The four protected rows exist too: the omission below must be `isProtected()`'s doing.
		rows.autofill_token = encodeSetting("tok_stored_fixture");
		rows.password_hash = encodeSetting("hash-stored-fixture");
		rows.logo = encodeSetting("png");
		rows.auth_enabled = encodeSetting(true);
		await seed(sql, rows);

		const out = await serviceOn(sql, ADMIN).export();
		expect(out).toEqual({
			format: "apotheke-settings",
			version: 1,
			exported_at: NOW,
			settings: fixture.export.settings,
		});
		// Key order is v3's definition order, which `toEqual` does not see.
		expect(Object.keys(out.settings)).toEqual(Object.keys(fixture.export.settings));
	});

	it("omits every isProtected() key, and none of them is omitted for being unset", async () => {
		const sql = await database();
		const rows: Record<string, string> = { logo: encodeSetting("png"), auth_enabled: encodeSetting(true) };
		rows.autofill_token = encodeSetting("tok_stored_fixture");
		rows.password_hash = encodeSetting("hash-stored-fixture");
		await seed(sql, rows);

		const before = await readback(sql);
		const out = await serviceOn(sql, ADMIN).export();
		expect(fixture.export_omitted).toHaveLength(4);
		for (const key of fixture.export_omitted) {
			expect(before[key]).not.toBe("<absent>");
			expect(out.settings).not.toHaveProperty(key);
		}
	});

	it("answers an invalid stored row as its default, which is v3's `:509-511`", async () => {
		const sql = await database();
		await seed(sql, fixture.export_invalid_rows.rows);
		const out = await serviceOn(sql, ADMIN).export();
		for (const [key, value] of Object.entries(fixture.export_invalid_rows.settings)) {
			expect(out.settings[key]).toEqual(value);
		}
	});
});

describe("import()", () => {
	for (const one of fixture.cases) {
		it(one.name, async () => {
			const sql = await database();
			await seed(sql, stored(one.rows_before));
			const service = serviceOn(sql, ACTORS[one.actor] ?? null);

			const thrown: string[] = [];
			let result: SettingsImportResult | null = null;
			try {
				result = await service.import(one.input);
			} catch (error) {
				if (!(error instanceof UserError)) throw error;
				thrown.push(error.message);
			}

			if ("threw" in one) {
				expect(thrown).toEqual([one.threw]);
			} else {
				expect(thrown).toEqual([]);
				expect(result).toEqual({ ...one.result, errors: errorsOf(one.result.errors) });
			}

			// The rows the call left behind, over the keys the case can have touched.
			const watched = [
				...new Set([...Object.keys(stored(one.rows_before)), ...Object.keys(stored(one.rows_after))]),
			];
			if (watched.length > 0) {
				expect(pick(await readback(sql), watched)).toEqual(pick(stored(one.rows_after), watched));
			}
		});
	}

	it("refuses a file one byte over the cap, and reads one byte under it", async () => {
		const sql = await database();
		const service = serviceOn(sql, ADMIN);
		const shell = (padding: number): string =>
			`{"format":"apotheke-settings","version":1,"settings":{},"pad":"${"a".repeat(padding)}"}`;
		const head = shell(0).length;

		// `:414` compares `strlen()` with the cap, so exactly the cap is read and one more is refused.
		expect(new TextEncoder().encode(shell(IMPORT_MAX_BYTES - head)).length).toBe(IMPORT_MAX_BYTES);
		await expect(service.import(shell(IMPORT_MAX_BYTES - head))).resolves.toEqual({
			applied: 0,
			errors: {},
			ignored: [],
			token_cleared: false,
		});
		await expect(service.import(shell(IMPORT_MAX_BYTES - head + 1))).rejects.toThrow(
			expect.objectContaining({ message: fixture.max_bytes.sentence }),
		);
		expect(IMPORT_MAX_BYTES).toBe(fixture.max_bytes.value);
	});

	it("takes no cap at all when maxBytes is null, which is v3's command line", async () => {
		const sql = await database();
		const service = serviceOn(sql, ADMIN);
		const padded = `{"format":"apotheke-settings","version":1,"settings":{},"pad":"${"a".repeat(IMPORT_MAX_BYTES)}"}`;
		// Read, not refused for its size: the cap was not applied at all.
		await expect(service.import(padded, null)).resolves.toEqual({
			applied: 0,
			errors: {},
			ignored: [],
			token_cleared: false,
		});
		await expect(service.import("not json at all", null)).rejects.toThrow(
			expect.objectContaining({ message: "That is not an Apotheke settings file." }),
		);
	});
});
