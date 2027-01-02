import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { D1Sql } from "../src/db/d1";
import { installQuotas } from "../src/db/quotas";
import { statement } from "../src/db/sql";
import { Imports } from "../src/import-export/imports";
import { importsForJob } from "../src/jobs/import-commit";
import { loadConfig } from "../src/platform/config";
import { readLimits } from "../src/platform/limits";
import { Secrets } from "../src/platform/secrets";
import { prepareInstallation, readinessResponse } from "../src/readiness";
import { readPageData } from "../src/settings";
import { openSettings } from "../src/settings/service";
import { MemoryBlobs } from "./helpers/blobs";
import { resetSchema } from "./helpers/schema";

const sql = new D1Sql(env.DB);
beforeEach(async () => {
	for (const db of [sql, new D1Sql(env.RESTORE_DB)]) {
		await installQuotas(db, {});
		await resetSchema(db);
	}
});
it.each([
	["items", "items"],
	["users", "users"],
	["photos", "item_photos"],
] as const)("keeps concurrent %s adds inside the last slot", async (key, table) => {
	await sql.batch([statement(`CREATE TABLE ${table}(id INTEGER PRIMARY KEY)`)]);
	await installQuotas(sql, { [key]: { hard: 1 } });
	const add = statement(`INSERT INTO ${table} DEFAULT VALUES`);
	await expect(sql.batch([add, add])).rejects.toMatchObject({ status: 422 });
	expect(await sql.all(statement(`SELECT * FROM ${table}`))).toHaveLength(0);
	const attempts = await Promise.allSettled(Array.from({ length: 4 }, () => sql.batch([add])));
	expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	expect(await sql.all(statement(`SELECT * FROM ${table}`))).toHaveLength(1);
});

const now = "2026-01-02 00:00:00";
const hosted = (limits: unknown) =>
	loadConfig({ APOTHEKE_HOSTED: "1", APOTHEKE_LIMITS: { ok: true, limits }, SEED_DEFAULTS: "0" });
it("rejects unavailable policy before migrations or seed", async () => {
	for (const bad of [
		null,
		undefined,
		[],
		{ ok: false, limits: {} },
		{ ok: true, limits: [] },
		{ ok: true, limits: { itmes: { hard: 4 } } },
		{ ok: true, limits: { items: { hrd: 5 } } },
	])
		expect(readLimits(bad)).toBeNull();
	for (const hard of [-1, 0.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "2", true])
		expect(hosted({ items: { hard } }).limits).toBeNull();
	for (const soft of [-0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
		expect(hosted({ photos: { soft } }).limits).toBeNull();
	const rejected = await prepareInstallation(sql, hosted(null), now);
	expect(rejected).toMatchObject({ ok: false, code: "backend" });
	expect(readinessResponse(rejected, "d1").status).toBe(503);
	expect(await sql.all(statement("SELECT name FROM sqlite_master WHERE name='items'"))).toEqual([]);
});
it("reads policy once into a snapshot, rounds soft up, and ignores it outside hosted mode", () => {
	let reads = 0;
	const policy = { ok: true, limits: { photos: { soft: 1.2, hard: null }, users: { hard: 0 } } };
	const config = loadConfig({
		APOTHEKE_HOSTED: "1",
		get APOTHEKE_LIMITS() {
			reads++;
			return policy;
		},
	});
	policy.limits.users.hard = 4;
	expect(config.limits?.photos).toEqual({ soft: 2 });
	expect(config.limits?.users?.hard).toBe(0);
	expect(config.limits?.items).toBeUndefined();
	expect(
		loadConfig({
			get APOTHEKE_LIMITS() {
				throw Error("unexpected policy read");
			},
		}).limits,
	).toBeUndefined();
	expect(reads).toBe(1);
});
it("isolates installations, rolls back bulk restore and reconciles plan changes", async () => {
	const other = new D1Sql(env.RESTORE_DB);
	const create = statement("CREATE TABLE items(id INTEGER PRIMARY KEY)");
	const add = statement("INSERT INTO items DEFAULT VALUES");
	await sql.batch([create, add]);
	await other.batch([create, add]);
	await installQuotas(sql, { items: { hard: 1 } });
	await installQuotas(other, { items: { hard: 2 } });
	await other.batch([add]);
	await expect(
		sql.batch([statement("DELETE FROM items"), statement("INSERT INTO items SELECT 2 UNION ALL SELECT 3")]),
	).rejects.toThrow("Your plan allows 1 items.");
	expect(await sql.all(statement("SELECT * FROM items"))).toEqual([{ id: 1 }]);
	await installQuotas(sql, { items: { hard: 0 } });
	await sql.batch([statement("DELETE FROM items")]);
	await expect(sql.batch([add])).rejects.toMatchObject({ status: 422 });
	await installQuotas(sql, {});
	await sql.batch([add, add, add]);
	expect(await other.all(statement("SELECT * FROM items"))).toHaveLength(2);
});
it("enforces hosted settings on save, import and reads after a downgrade", async () => {
	const config = hosted({ import_file_bytes: { hard: 5 * 1048576 + 12 } });
	expect(await prepareInstallation(sql, config, now)).toMatchObject({ ok: true });
	const settings = (config: ReturnType<typeof hosted>) =>
		openSettings({
			sql,
			config,
			roles: { admin: "Admin" },
			actor: null,
			secrets: Secrets.create(env.APP_KEY),
			now,
		});
	const service = settings(config);
	expect(await service.save({ max_upload_mb: "6", attach_max_mb: "50", app_name: "ignored" })).toEqual({
		max_upload_mb: "Your plan allows at most 5.",
		attach_max_mb: "Your plan allows at most 5.",
	});
	expect(await service.get("app_name")).toBe("Apotheke");
	expect(await service.save({ max_upload_mb: "5", attach_max_mb: "1", autofill_url: "" })).toEqual({});
	expect(await service.save({ autofill_url: "http://example.org" })).toEqual({
		autofill_url: "Set by your hosting plan.",
	});
	const imported = await service.import(
		JSON.stringify({
			format: "apotheke-settings",
			version: 1,
			settings: { autofill_url: "http://example.org", max_upload_mb: 9, app_name: "Mine" },
		}),
	);
	expect(imported).toMatchObject({
		errors: { max_upload_mb: "Your plan allows at most 5." },
		ignored: ["autofill_url"],
		applied: 1,
	});
	expect(await service.get("autofill_url")).toBe("http://autofill.internal");
	expect(await settings(hosted({ import_file_bytes: { hard: 1024 } })).get("max_upload_mb")).toBe(0);
	expect(await settings(hosted({})).save({ max_upload_mb: "150" })).toEqual({});
	expect(
		await settings(loadConfig({})).save({ max_upload_mb: "200", autofill_url: "http://example.org" }),
	).toEqual({});
}, 30000);
it("counts pending accounts and all items' photos, keeps hosted sign-in and gates registration", async () => {
	const config = hosted({ users: { hard: 1 }, photos: { hard: 1 } });
	expect(await prepareInstallation(sql, config, now)).toMatchObject({ ok: true });
	await sql.batch([
		statement("UPDATE settings SET value='false' WHERE name IN ('auth_enabled','auth_register_disabled')"),
	]);
	expect(await readPageData(sql, config, "/")).toMatchObject({
		signInEnabled: true,
		registrationOpen: false,
	});
	const account = statement(
		"INSERT INTO users(username,username_key,password_hash,role,status,created_at) VALUES('a','a','x','admin','active',CURRENT_TIMESTAMP)",
	);
	await sql.batch([account]);
	expect(await readPageData(sql, config, "/")).toMatchObject({ signInEnabled: true, registrationOpen: true });
	await sql.batch([statement("UPDATE users SET status='pending',username='b',username_key='b'")]);
	await expect(sql.batch([account])).rejects.toThrow("user accounts");
	const item = statement(
		"INSERT INTO items(name,created_at,updated_at) VALUES('x',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
	);
	const photo = (id: number) =>
		statement("INSERT INTO item_photos(item_id,file,position,created_at) VALUES(?,?,0,CURRENT_TIMESTAMP)", [
			id,
			id + ".jpg",
		]);
	await sql.batch([item, photo(1)]);
	await expect(sql.batch([item, photo(2)])).rejects.toThrow("photos");
	expect(await sql.all(statement("SELECT id FROM items"))).toHaveLength(1);
	await sql.batch([
		statement("UPDATE items SET name='edited' WHERE id=1"),
		statement("DELETE FROM item_photos WHERE item_id=1"),
		photo(1),
	]);
	expect(await sql.all(statement("SELECT name FROM items"))).toEqual([{ name: "edited" }]);
}, 30000);
it("checks actual CSV bytes and rolls back only the over-quota line", async () => {
	const config = hosted({ items: { hard: 1 } });
	expect(await prepareInstallation(sql, config, now)).toMatchObject({ ok: true });
	const bytes = new TextEncoder().encode("name\nRope\nSaw\n");
	const file = { bytes, size: bytes.length, error: 0, name: "items.csv" };
	const blobs = new MemoryBlobs();
	const withCap = (fileLimit: number) =>
		new Imports({
			sql,
			blobs,
			fileLimit,
			now: new Date("2026-01-02T00:00:00Z"),
			zone: "UTC",
			createMissing: true,
			actor: "admin",
			admin: true,
			guest: false,
		});
	const imports = withCap(bytes.length);
	await expect(withCap(1).upload({ ...file, size: 1 })).rejects.toMatchObject({ status: 422 });
	const id = await imports.upload(file);
	const imp = await imports.get(id);
	if (!imp) throw Error("missing import");
	const reduced = await importsForJob({ sql, blobs, config: hosted({ import_file_bytes: { hard: 1 } }) });
	await expect(reduced.rows(imp)).rejects.toMatchObject({ status: 422 });
	const job = await importsForJob({ sql, blobs, config });
	await expect(
		job.commitRows({ ...imp, mapping: ["name"], options: { create: true, skip_errors: false } }),
	).rejects.toThrow("Some rows have errors");
	expect(await sql.all(statement("SELECT name FROM items"))).toEqual([{ name: "Rope" }]);
	expect(await sql.all(statement("SELECT line,error FROM import_rows WHERE state='error'"))).toEqual([
		{ line: 3, error: "Your plan allows 1 items." },
	]);
}, 30000);

it("does not install ceilings on an unhosted database", async () => {
	const config = loadConfig({
		APOTHEKE_LIMITS: { ok: true, limits: { items: { hard: 0 }, users: { hard: 0 }, photos: { hard: 0 } } },
	});
	expect(await prepareInstallation(sql, config, now)).toMatchObject({ ok: true });
	expect(
		await sql.all(
			statement("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'apotheke_quota_%'"),
		),
	).toEqual([]);
	await sql.batch([
		statement(
			"INSERT INTO items(name,created_at,updated_at) VALUES ('free',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
		),
	]);
	expect(await sql.all(statement("SELECT name FROM items"))).toEqual([{ name: "free" }]);
}, 30000);
