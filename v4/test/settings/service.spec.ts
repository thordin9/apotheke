// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit
// before the PHP app was retired; the fixture was dumped from `785fc514`.
//
// The settings service's read and save family (plan §5 Phase 2 S2.1b, D290): `values()` `:497`,
// `save()` `:327` and `store()` `:464` against the rules v3's file states in its own comments, plus the
// four token rules around them (`setAutofillToken()` `:209`, `dropTokenIfMoved()` `:576`,
// `rowNonEmpty()` `:565`, `normaliseUrl()` `:592`).
//
// Cases are named after the v3 method where one exists, and after the v3 line where the rule is a line
// inside it. The post-condition is always the table read back, never a statement's count (D26).
//
// What is *not* asserted here, and why: `hosted` (P6, no `HostedLimits` in v4), `resetSection()` (needs
// the brand store, S5c), `rotateSecrets()`/`secretStorageWarning()`/`sealPlaintextRows()` (need
// `SecretBox::key()`/`problem()`), `accountCount()`, `readImportFile()` and the CLI surface — all cut by
// D290 and named in `src/settings/service.ts`'s header rather than stubbed.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Actor } from "../../src/auth/permission";
import { UserError } from "../../src/auth/users";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { type Sql, statement } from "../../src/db/sql";
import { loadConfig } from "../../src/platform/config";
import { SECRETBOX_NONCE_BYTES } from "../../src/platform/secretbox";
import { Secrets } from "../../src/platform/secrets";
import { openSettings, type Settings } from "../../src/settings/service";
import { SAVE_FAILED } from "../../src/settings-write";

const NOW = "2026-01-02 00:00:00";

/** A 32-byte key, base64, as `APP_KEY` is stored. */
const APP_KEY = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");

/** A fixed nonce, so a sealed value is reproducible and can be asserted byte for byte. */
const fixedNonce = (): Uint8Array => new Uint8Array(SECRETBOX_NONCE_BYTES).fill(3);

const ROLES = { admin: "Admin", editor: "Editor", viewer: "Viewer", nurse: "Nurse" } as const;

let n = 0;
const database = async (): Promise<Sql> => {
	n += 1;
	const sql = durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.1b-settings-${n}`)) as unknown as InstallationStub,
	);
	await runMigrations(sql);
	return sql;
};

const seed = async (sql: Sql, map: Readonly<Record<string, string>>): Promise<void> => {
	await sql.batch(
		Object.entries(map).map(([name, value]) =>
			statement(
				"INSERT INTO settings (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
				[name, value, NOW],
			),
		),
	);
};

/** Only the rows a case names: the Installation seeds all 64 defaults before a test runs. */
const pick = (rows: Record<string, string>, keys: readonly string[]): Record<string, string> =>
	Object.fromEntries(keys.map((key) => [key, rows[key] ?? "<absent>"]));

const readback = async (sql: Sql): Promise<Record<string, string>> => {
	const rows = await sql.all(statement("SELECT name, value FROM settings ORDER BY name"));
	const out: Record<string, string> = {};
	for (const row of rows) out[String(row.name)] = String(row.value);
	return out;
};

/** A service over one database, with the test's own roles and a key/nonce of the case's choosing. */
const serviceOn = (sql: Sql, options: { key?: string | undefined; actor?: Actor | null } = {}): Settings =>
	openSettings({
		sql,
		config: loadConfig(env),
		roles: ROLES,
		now: NOW,
		actor: options.actor ?? null,
		secrets: Secrets.create("key" in options ? options.key : APP_KEY, fixedNonce),
	});

describe("values()", () => {
	it("answers all 64 keys from an empty table, each at its default", async () => {
		const sql = await database();
		const values = await serviceOn(sql).values();
		expect(Object.keys(values)).toHaveLength(64);
		expect(values.app_name).toBe("Apotheke");
		expect(values.autofill_timeout).toBe(50);
		expect(values.theme_default).toBe("auto");
	});

	it("reads an invalid row as its default, which is v3's `:509-511` rule", async () => {
		const sql = await database();
		// `app_name` is required and `autofill_timeout` is 3–60; both rows are the wrong shape.
		await seed(sql, { app_name: '"   "', autofill_timeout: "999" });
		const values = await serviceOn(sql).values();
		expect(values.app_name).toBe("Apotheke");
		expect(values.autofill_timeout).toBe(50);
	});

	it("opens a sealed secret row on read", async () => {
		const sql = await database();
		const first = serviceOn(sql);
		await first.setAutofillToken("tok-sealed");
		// The row is sealed, so only the service can read the token back.
		expect((await readback(sql)).autofill_token).toContain("enc:v1:");
		expect(await serviceOn(sql).autofillToken()).toBe("tok-sealed");
	});

	it("leaves a secret row it cannot open empty rather than throwing", async () => {
		const sql = await database();
		await serviceOn(sql).setAutofillToken("tok-other-key");
		const wrongKey = Buffer.from(new Uint8Array(32).fill(9)).toString("base64");
		expect(await serviceOn(sql, { key: wrongKey }).autofillToken()).toBe("");
	});
});

describe("store()", () => {
	it("an empty map is not a unit of work at all, which is v3's `:466`", async () => {
		const sql = await database();
		const before = await readback(sql);
		expect(await serviceOn(sql).store({})).toBe(false);
		expect(await readback(sql)).toEqual(before);
	});

	it("writes a value as its JSON encoding with v3's `updated_at`", async () => {
		const sql = await database();
		await serviceOn(sql).store({ app_name: "Pharmacy", autofill_timeout: 30 });
		expect(pick(await readback(sql), ["app_name", "autofill_timeout"])).toEqual({
			app_name: '"Pharmacy"',
			autofill_timeout: "30",
		});
		const times = await sql.all(
			statement("SELECT updated_at FROM settings WHERE name IN ('app_name', 'autofill_timeout')"),
		);
		expect(times.map((row) => row.updated_at)).toEqual([NOW, NOW]);
	});

	it("seals a secret at rest and writes a non-secret one plainly", async () => {
		const sql = await database();
		await serviceOn(sql).store({ autofill_token: "tok", password_hash: "hash" });
		const rows = await readback(sql);
		// `autofill_token` is a recoverable secret; `password_hash` never is (`isAtRest()` `:143`).
		expect(rows.autofill_token).toMatch(/^"enc:v1:/u);
		expect(rows.password_hash).toBe('"hash"');
	});

	it("keeps a secret in plaintext when no key is configured, as PHP's `Secrets` does", async () => {
		const sql = await database();
		await serviceOn(sql, { key: undefined }).store({ autofill_token: "tok-plain" });
		expect((await readback(sql)).autofill_token).toBe('"tok-plain"');
	});

	it("drops the token when the service address changes, and says it did: `dropTokenIfMoved()` `:576`", async () => {
		const sql = await database();
		const service = serviceOn(sql);
		await service.store({ autofill_url: "http://a.example:8080", autofill_token: "tok" });
		const cleared = await service.store({ autofill_url: "http://b.example:8080" });
		expect(cleared).toBe(true);
		expect(service.tokenCleared()).toBe(true);
		expect((await readback(sql)).autofill_token).toBe('""');
	});

	it("keeps the token when the address is the same apart from case and trailing slashes", async () => {
		const sql = await database();
		const service = serviceOn(sql);
		await service.store({ autofill_url: "http://a.example:8080", autofill_token: "tok" });
		expect(await service.store({ autofill_url: "HTTP://A.EXAMPLE:8080/" })).toBe(false);
		expect(service.tokenCleared()).toBe(false);
		expect((await readback(sql)).autofill_token).toMatch(/^"enc:v1:/u);
	});

	it("clears the token in the same write when a guard is given: v3's `:478-481`", async () => {
		const sql = await database();
		const service = serviceOn(sql);
		await service.store({ autofill_url: "http://a.example:8080", autofill_token: "tok" });
		const cleared = await service.store({ autofill_url: "http://b.example:8080" }, () => undefined);
		expect(cleared).toBe(true);
		expect((await readback(sql)).autofill_token).toBe('""');
	});

	it("a guard that refuses leaves the rows as they were and keeps its own sentence", async () => {
		const sql = await database();
		const service = serviceOn(sql);
		await service.store({ app_name: "Before" });
		const before = await readback(sql);
		const refusal = new UserError("Set by your hosting plan.", 422);
		const thrown = await service
			.store({ app_name: "After" }, () => {
				throw refusal;
			})
			.catch((error: unknown) => error);
		expect(thrown).toBe(refusal);
		expect(await readback(sql)).toEqual(before);
	});
});

describe("save()", () => {
	it("saves every valid value, in one write", async () => {
		const sql = await database();
		const service = serviceOn(sql);
		expect(await service.save({ app_name: "Pharmacy", autofill_timeout: "45" })).toEqual({});
		expect(pick(await readback(sql), ["app_name", "autofill_timeout"])).toEqual({
			app_name: '"Pharmacy"',
			autofill_timeout: "45",
		});
	});

	it("writes nothing at all when any value is invalid, which is v3's `:327-352`", async () => {
		const sql = await database();
		const service = serviceOn(sql);
		const before = await readback(sql);
		const errors = await service.save({ app_name: "", autofill_timeout: "999", timezone: "Europe/Athens" });
		expect(errors).toEqual({
			app_name: "App name cannot be empty.",
			autofill_timeout: "Timeout (seconds): between 3 and 60.",
		});
		// Not even the valid `timezone` is written: one refusal, no unit of work.
		expect(await readback(sql)).toEqual(before);
	});

	it("refuses an unknown key by name and saves nothing with it", async () => {
		const sql = await database();
		const before = await readback(sql);
		expect(await serviceOn(sql).save({ nope: "x", app_name: "Fine" })).toEqual({
			nope: "Unknown setting “nope”.",
		});
		expect(await readback(sql)).toEqual(before);
	});

	it("saves an already-validated `$extra` value together with the rest, v3's `:344`", async () => {
		const sql = await database();
		await serviceOn(sql).save({ autofill_url: "http://a.example" }, { autofill_token: "tok" });
		const rows = await readback(sql);
		expect(rows.autofill_url).toBe('"http://a.example"');
		expect(rows.autofill_token).toMatch(/^"enc:v1:/u);
	});

	it("reports a failed write as v3's one sentence, never the driver's text", async () => {
		const sql = await database();
		await sql.batch([
			statement(
				"CREATE TRIGGER refuse_app_name BEFORE INSERT ON settings FOR EACH ROW WHEN NEW.name = 'app_name' BEGIN SELECT RAISE(ABORT, 'driver text'); END",
			),
		]);
		const error = await serviceOn(sql)
			.save({ app_name: "Pharmacy" })
			.catch((thrown: unknown) => thrown);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe(SAVE_FAILED);
	});
});

describe("the token's own rules", () => {
	it("setAutofillToken() stores a printable token and trims it", async () => {
		const sql = await database();
		const service = serviceOn(sql);
		await service.setAutofillToken("  tok_123  ");
		expect(await service.autofillToken()).toBe("tok_123");
	});

	it("setAutofillToken() refuses a space in v3's sentence, and accepts 512 characters", async () => {
		const sql = await database();
		const service = serviceOn(sql);
		await expect(service.setAutofillToken("has space")).rejects.toThrow(
			new UserError("Token: 1–512 printable characters, no spaces.", 422),
		);
		await service.setAutofillToken("x".repeat(512));
		expect((await service.autofillToken()).length).toBe(512);
	});

	it("clearAutofillToken() writes the empty string", async () => {
		const sql = await database();
		const service = serviceOn(sql);
		await service.setAutofillToken("tok");
		await service.clearAutofillToken();
		expect((await readback(sql)).autofill_token).toBe('""');
	});

	it("get() refuses a write-only setting and an unknown name, in v3's two sentences", async () => {
		const sql = await database();
		const service = serviceOn(sql);
		await expect(service.get("autofill_token")).rejects.toThrow("Setting autofill_token is write-only");
		await expect(service.get("nope")).rejects.toThrow("Unknown setting nope");
	});

	it("stored() answers the row itself, unvalidated, so a reader can clamp it", async () => {
		const sql = await database();
		await seed(sql, { autofill_timeout: "999" });
		const service = serviceOn(sql);
		expect(await service.stored("autofill_timeout")).toBe(999);
		expect((await service.values()).autofill_timeout).toBe(50);
	});
});

describe("role settings", () => {
	it("validates against the injected map, so a role v4 knows is accepted", async () => {
		const sql = await database();
		expect(await serviceOn(sql).save({ auth_register_role: "nurse" })).toEqual({});
		expect((await readback(sql)).auth_register_role).toBe('"nurse"');
	});
});
