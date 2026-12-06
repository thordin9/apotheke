// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `Restorer`'s apply path (plan §5 Phase 5 S3d, D233) against v3's own case file,
// `tests/Modules/Backup/StagedRestoreTest.php` — one case per method carried, **named after it**:
//
//   `:68`  `testAStagedRestoreGivesTheSourcesRowsAndIds`
//   `:82`  `testAStopBeforeOrAfterTheSwap`
//   `:103` `testThePreflightRefusesBeforeAnythingIsStaged`
//   `:227` `testAColumnNamedTwiceIsRefusedOnEveryPath`
//
// `:175` and `:198` are a confirm found stopped, which is `RestoreUploads::interruptedManifest()` and
// belongs to S4; `D1RestoreTest` (14) is a PDO↔D1 parity comparison with no second backend in v4
// (D235), and `RestorerFatalCleanupTest:64` is a temp copy `restore-open.ts` deliberately does not make
// (S3b reads the upload twice instead), so neither has a case here — both are named rather than skipped.
//
// **Expected throws in this leg's log, all deliberate:** each refusal below is a
// `NOT NULL constraint failed: uow_guard.ok` in workerd's uncaught-exception log even though the case
// catches it (the same note `v4/test/sqlite.spec.ts` and `restore-stage.spec.ts` carry). The guard *is*
// an insert that cannot succeed, so a quiet run would mean the guard stopped working.
//
// **The oracle is a real v3 backup.** `php-restore-finish.json`'s `good` archive is `Backups::create()`
// run by v3 itself over S2's seeded catalogue (18 sources, `created_at` pinned with `APOTHEKE_CLOCK`),
// so what this restores is v3's own writer's output, and the assertion is readback: every carried table's
// rows, in every column the document names, are the rows the document carries. A capture of the restore
// itself is impossible — there is no HTTP route to it in v4 yet (S4), and v3's answer is not a route's —
// so the quoted anchors and the readback are the evidence, as S3c's were.
//
// **What is asserted where v3 asserted a dialect v4 does not have.** Every `modes()` provider of v3's
// file is (SQLite, PostgreSQL) × (transaction, batch). v4 is SQLite-only and batch-only (§10), so each
// case runs as the `sqlite batch` provider, which is the only one that exists here — and `:227`'s
// "on every path" is one path, because `restoreRows()` has no v4 subject (named in `restore-apply.ts`).

import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { Actor } from "../../src/auth/permission";
import { TABLES } from "../../src/backup/dump";
import {
	CATALOG,
	RESTORED_ACTION,
	type RestoreDependencies,
	restore,
	SETTINGS_NOT_PERMITTED,
} from "../../src/backup/restore-apply";
import { RestoreStage } from "../../src/backup/restore-stage";
import { ZipWriter } from "../../src/backup/zip";
import { ZipReader, type ZipSource } from "../../src/backup/zip-read";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { KNOWN_VERSIONS } from "../../src/db/migrations";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import { type Sql, statement } from "../../src/db/sql";
import { loadConfig } from "../../src/platform/config";
import { SECRETBOX_NONCE_BYTES } from "../../src/platform/secretbox";
import { Secrets } from "../../src/platform/secrets";
import { SettingsSchema } from "../../src/settings/schema";
import { openSettings } from "../../src/settings/service";
import fixture from "../fixtures/php-restore-finish.json";
import { MemoryBlobs } from "../helpers/blobs";

const ZIPS = fixture.zips as unknown as Readonly<Record<string, string>>;

const bytesOf = (name: string): Uint8Array => new Uint8Array(Buffer.from(ZIPS[name] as string, "base64"));

/** The archive as a `ZipSource`: any window, from bytes in hand. */
const source = (bytes: Uint8Array): ZipSource => ({
	size: bytes.length,
	read: async (at, length) => bytes.subarray(at, Math.min(at + length, bytes.length)),
});

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
};

/** `backup.json` of the `good` archive, as the document carries it. */
const document = async (
	bytes: Uint8Array,
): Promise<{
	readonly tables: Record<string, { columns: string[]; rows: unknown[][] }>;
	readonly settings: Record<string, unknown>;
}> => {
	const zip = await ZipReader.open(source(bytes));
	const entry = zip.entry("backup.json");
	const parts: Uint8Array[] = [];
	if (entry === undefined) {
		throw new Error("the fixture archive has no backup.json");
	}
	for await (const slice of zip.entryBytes(entry)) {
		parts.push(new Uint8Array(slice));
	}
	const total = parts.reduce((n, part) => n + part.length, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return JSON.parse(new TextDecoder().decode(out)) as {
		tables: Record<string, { columns: string[]; rows: unknown[][] }>;
		settings: Record<string, unknown>;
	};
};

let n = 0;
const database = async (): Promise<Sql> => {
	n += 1;
	const sql = durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s3d-apply-${n}`)) as unknown as InstallationStub,
	);
	await runMigrations(sql);
	return sql;
};

const columnsOf =
	(sql: Sql) =>
	async (table: string): Promise<readonly string[]> => {
		if (!/^[a-z_]+$/.test(table)) {
			return [];
		}
		return (await sql.all(statement(`PRAGMA table_info(${table})`))).map((row) => String(row.name));
	};

const deps = (sql: Sql, log?: (line: string) => void, actor: Actor | null = null): RestoreDependencies => ({
	sql,
	known: KNOWN_VERSIONS,
	columns: columnsOf(sql),
	media: { data: new MemoryBlobs(), originals: null },
	// S3f: `Restorer` was built with `Services::settings()`, whose actor is `CurrentUser` on the web
	// path and nobody on the CLI's — so a case that names an actor is the request path, and the
	// default is the queue worker's.
	settings: async () => ({
		config: loadConfig(env),
		roles: ROLES,
		now: NOW,
		secrets: Secrets.create(APP_KEY, fixedNonce),
		actor,
	}),
	...(log === undefined ? {} : { log }),
});

/** Every carried table's rows, as the document's own values: `Restorer`'s `dump()` on the target. */
const dump = async (
	sql: Sql,
	tables: Record<string, { columns: string[]; rows: unknown[][] }>,
): Promise<Record<string, string[]>> => {
	const out: Record<string, string[]> = {};
	for (const table of TABLES) {
		const part = tables[table];
		if (part === undefined) {
			continue;
		}
		const rows = await sql.all(statement(`SELECT ${part.columns.join(", ")} FROM ${table}`));
		out[table] = rows.map((row) => JSON.stringify(part.columns.map((column) => row[column]))).sort();
	}
	return out;
};

const expected = (
	tables: Record<string, { columns: string[]; rows: unknown[][] }>,
): Record<string, string[]> => {
	const out: Record<string, string[]> = {};
	for (const table of TABLES) {
		const part = tables[table];
		if (part === undefined) {
			continue;
		}
		out[table] = part.rows.map((row) => JSON.stringify(row)).sort();
	}
	return out;
};

/** The staging copies, by name (`Restorer::copies()`). */
const copies = async (sql: Sql): Promise<string[]> =>
	(
		await sql.all(
			statement(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'apotheke!_stage!_%' ESCAPE '!'",
			),
		)
	)
		.map((row) => String(row.name))
		.sort();

const markers = async (sql: Sql): Promise<Record<string, unknown>[]> =>
	await sql.all(statement("SELECT run, sha256 FROM restore_marker ORDER BY rowid"));

/**
 * v3's `stopping()`: the database, with one refusal injected. `before` refuses the swap's batch (nothing
 * changed); `after` lets it commit and then throws (the rows are in, the steps after them are not).
 */
const stopping = (sql: Sql, when: "before" | "after"): Sql => ({
	all: (query) => sql.all(query),
	batch: async (statements) => {
		// The swap is the one batch that reads a staging copy; `RestoreFence::claim()` writes the same
		// marker table, and a wrapper that matched it would stop the restore before it read anything.
		// The swap is the one batch that opens with `PRAGMA defer_foreign_keys` (`RestoreStage::swap()`);
		// `begin()` also reads the staging copies, and `claim()` writes the same marker table.
		const swap = statements.some((entry) => entry.sql === "PRAGMA defer_foreign_keys = ON");
		if (swap && when === "before") {
			throw new Error("stopped before the swap");
		}
		const out = await sql.batch(statements);
		if (swap && when === "after") {
			throw new Error("stopped after the swap");
		}
		return out;
	},
});

/** v3's `clock`: the row timestamps a settings write stamps. */
const NOW = "2026-12-06 03:00:00";
/** The key `SettingsDeps` seals with; any 32 bytes, as `test/settings/import-export.spec.ts` uses. */
const APP_KEY = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");
const fixedNonce = (): Uint8Array => new Uint8Array(SECRETBOX_NONCE_BYTES).fill(3);
const ROLES = { admin: "Admin", editor: "Editor", viewer: "Viewer" } as const;
const ADMIN: Actor = {
	id: 1,
	role: "admin",
	anon: false,
	guest: false,
	username: "root",
	roleName: "Admin",
	perms: ["settings"],
};
const EDITOR: Actor = { ...ADMIN, id: 2, role: "editor", username: "eve", roleName: "Editor", perms: [] };

/** The four settings rows the cases below start from: the archive's values must replace them. */
const seedSettings = async (sql: Sql, values: Record<string, SettingValue>): Promise<void> => {
	await sql.batch(
		Object.entries(values).map(([name, value]) =>
			statement(
				"INSERT INTO settings (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
				[name, encodeSetting(value), NOW],
			),
		),
	);
};

/**
 * The `good` archive with one settings value replaced, written the way `Backups::create()` writes it:
 * every entry copied, `backup.json` rebuilt. Answers the bytes and the sentence validation will give
 * the value (so the case states v3's own message rather than a transcription of it).
 */
const withSetting = async (
	key: string,
	value: unknown,
): Promise<{ readonly bytes: Uint8Array; readonly refused: string }> => {
	const original = bytesOf("good");
	const zip = await ZipReader.open(source(original));
	const doc = (await document(original)) as unknown as Record<string, unknown> & {
		settings: Record<string, unknown>;
	};
	doc.settings = { ...doc.settings, [key]: value };
	const parts: Uint8Array[] = [];
	const writer = new ZipWriter(async (chunk) => {
		parts.push(new Uint8Array(chunk));
	}, new Date("2026-11-12T09:30:00Z"));
	for (const entry of zip.entries) {
		if (entry.name === "backup.json") {
			await writer.add("backup.json", new TextEncoder().encode(JSON.stringify(doc)), "deflate");
			continue;
		}
		const chunks: Uint8Array[] = [];
		for await (const slice of zip.entryBytes(entry)) {
			chunks.push(new Uint8Array(slice));
		}
		const total = chunks.reduce((n, chunk) => n + chunk.length, 0);
		const bytes = new Uint8Array(total);
		let at = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, at);
			at += chunk.length;
		}
		await writer.add(entry.name, bytes, "auto");
	}
	await writer.finish();
	const total = parts.reduce((n, part) => n + part.length, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	// v3's sentence, from the schema the restore imports through — not a copy of it.
	let refused = "";
	try {
		new SettingsSchema(ROLES).validate(key, String(value));
	} catch (error) {
		refused = (error as Error).message;
	}
	return { bytes: out, refused };
};

it("a staged restore gives the sources rows and ids (:68)", async () => {
	const sql = await database();
	const bytes = bytesOf("good");
	const doc = await document(bytes);
	// A row in the target the backup does not carry: the restore replaces it.
	await sql.batch([statement("DELETE FROM items")]);
	const out = await restore(source(bytes), deps(sql), {
		settings: false,
		run: "run-a",
		sha256: await sha256Hex(bytes),
	});
	// v3: `array_intersect_key($out['tables'], …)` — the counts are the document's own.
	expect(out.tables.locations).toBe(doc.tables.locations?.rows.length);
	expect(out.tables.items).toBe(doc.tables.items?.rows.length);
	expect(out.tables.activity).toBe(doc.tables.activity?.rows.length);
	// `$this->source` — every carried table, every column the document names.
	expect(await dump(sql, doc.tables)).toEqual(expected(doc.tables));
	// No copy and no lock left; the run is marked with the archive's digest.
	expect(await copies(sql)).toEqual([]);
	expect(await markers(sql)).toEqual([{ run: "run-a", sha256: await sha256Hex(bytes) }]);
	// Past the restored ids *and* the history: v3 asserts 41, one past item 40 named by `activity`.
	const next = await sql.all(
		statement(
			"SELECT (SELECT COALESCE(MAX(id), 0) FROM items) AS i, (SELECT COALESCE(MAX(item_id), 0) FROM activity) AS a",
		),
	);
	const id = Number(next[0]?.i ?? 0) + 1;
	expect(id).toBeGreaterThan(Number(next[0]?.a ?? 0));
	// The sequence row is v3's: text, one past the maximum (read before an insert moves it again).
	const seq = await sql.all(
		statement("SELECT seq, typeof(seq) AS t FROM sqlite_sequence WHERE name = 'items'"),
	);
	expect(seq).toEqual([{ seq: String(id - 1), t: "text" }]);
	await sql.batch([
		statement(
			"INSERT INTO items (name, quantity, notes, search, created_at, updated_at) VALUES ('Next', 1, '', 'next', '2026-11-01 18:00:00', '2026-11-01 18:00:00')",
		),
	]);
	const made = await sql.all(statement("SELECT id FROM items WHERE name = 'Next'"));
	expect(Number(made[0]?.id)).toBe(id);
});

it("a stop before or after the swap (:82)", async () => {
	for (const [when, applied] of [
		["before", false],
		["after", true],
	] as const) {
		const sql = await database();
		const bytes = bytesOf("good");
		const doc = await document(bytes);
		const before = await dump(sql, doc.tables);
		const logs: string[] = [];
		const run = `run-${when}`;
		// The settings are the archive's to write, so a failure at the swap must leave them alone: v3
		// imports them *after* the rows (`:484-495`), and a restore that wrote them first would leave an
		// install whose settings say one thing and whose catalog says another.
		// A value the archive does not carry, so "unchanged" is distinguishable from "restored": the
		// seeded default and the archive's app name are both `Apotheke`.
		await seedSettings(sql, { app_name: "This install" });
		const seeded = await sql.all(
			statement("SELECT value FROM settings WHERE name = 'app_name' ORDER BY rowid"),
		);
		const INSTALL_APP_NAME = seeded[0]?.value;
		expect(INSTALL_APP_NAME).toBe(encodeSetting("This install"));
		await expect(
			restore(
				source(bytes),
				deps(stopping(sql, when), (line) => logs.push(line), ADMIN),
				{
					settings: true,
					run,
					sha256: await sha256Hex(bytes),
				},
			),
		).rejects.toThrow("The backup could not be restored. Nothing was changed.");
		expect(await dump(sql, doc.tables)).toEqual(applied ? expected(doc.tables) : before);
		expect(
			await sql.all(statement("SELECT value FROM settings WHERE name = 'app_name' ORDER BY rowid")),
		).toEqual([{ value: INSTALL_APP_NAME }]);
		expect(await new RestoreStage(sql).applied(run)).toBe(applied);
		expect(await copies(sql)).toEqual([]);
		const locks = await sql.all(statement("SELECT run FROM restore_marker WHERE run = 'lock'"));
		expect(locks).toEqual([]);
		// One line, its step, and the class of the cause — never the driver's text.
		expect(logs).toEqual(["[apotheke] restore failed at swap: Error"]);
	}
});

it("the preflight refuses before anything is staged (:103)", async () => {
	const sql = await database();
	const bytes = bytesOf("good");
	const doc = await document(bytes);
	const before = await dump(sql, doc.tables);
	const live = await new RestoreStage(sql).liveBytes();
	await expect(
		restore(source(bytes), deps(sql), {
			settings: false,
			sha256: await sha256Hex(bytes),
			dbMaxBytes: live,
		}),
	).rejects.toThrow(
		"This backup does not fit next to the current data within the database size limit. Nothing was changed.",
	);
	expect(await dump(sql, doc.tables)).toEqual(before);
	expect(await copies(sql)).toEqual([]);
	expect(await markers(sql)).toEqual([]);
	// Within the limit: the same archive restores.
	await restore(source(bytes), deps(sql), {
		settings: false,
		sha256: await sha256Hex(bytes),
		dbMaxBytes: live + 4 * 1024 * 1024,
	});
	expect(await dump(sql, doc.tables)).toEqual(expected(doc.tables));
});

it("a column named twice is refused (:227)", async () => {
	const bytes = bytesOf("good");
	const doc = await document(bytes);
	const items = doc.tables.items;
	if (items === undefined) {
		throw new Error("the fixture archive carries no items");
	}
	// v3 rebuilt the archive with `ZipArchive`; v4's own writer does that here, over the same document.
	const parts: Uint8Array[] = [];
	const writer = new ZipWriter(async (chunk) => {
		parts.push(new Uint8Array(chunk));
	}, new Date("2026-11-12T09:30:00Z"));
	const broken = {
		...doc,
		tables: {
			...doc.tables,
			items: {
				columns: [...items.columns, "id"],
				rows: items.rows.map((row) => [...row, 100 + Number(row[0])]),
			},
		},
	};
	await writer.add("backup.json", new TextEncoder().encode(JSON.stringify(broken)), "deflate");
	await writer.finish();
	const total = parts.reduce((n, part) => n + part.length, 0);
	const archive = new Uint8Array(total);
	let at = 0;
	for (const part of parts) {
		archive.set(part, at);
		at += part.length;
	}
	const sql = await database();
	const before = await dump(sql, doc.tables);
	await expect(
		restore(source(archive), deps(sql), { settings: false, sha256: await sha256Hex(archive) }),
	).rejects.toThrow("Column items.id is named twice in backup.");
	expect(await dump(sql, doc.tables)).toEqual(before);
	expect(await copies(sql)).toEqual([]);
	// The fence was given back even though nothing was staged.
	expect(await sql.all(statement("SELECT run FROM restore_marker WHERE run = 'fence'"))).toEqual([]);
});

it("a backup's settings are not restored without the permission, and v3 says so", async () => {
	const sql = await database();
	const bytes = bytesOf("good");
	const doc = await document(bytes);
	expect(Object.keys(doc.settings).length).toBeGreaterThan(0);
	const out = await restore(source(bytes), deps(sql), { settings: false, sha256: await sha256Hex(bytes) });
	// The two `images/` entries this fixture's writer made are placeholder bytes, not JPEGs, so since
	// S3e (D276) the restore skips them with v3's sentence (`Restorer::restorePhotos()` `:1123`) before
	// `is_array($b['settings']) && !$settings` adds v3's other one — photo warnings first, as v3's order is.
	expect(out.warnings).toEqual([
		"Photo 00112233445566778899aabbccddeeff.jpg is not a JPEG and was skipped.",
		"Photo a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg is not a JPEG and was skipped.",
		SETTINGS_NOT_PERMITTED,
	]);
	// v3 increments the photo count only for a photo that passed the JPEG check (`:1142`).
	expect(out.photos).toBe(0);
	expect(out.token_cleared).toBe(false);
});

it("an admin's restore completes and the settings are the archive's", async () => {
	const sql = await database();
	const bytes = bytesOf("good");
	const doc = await document(bytes);
	// The install's own values first, so the assertion is that the ARCHIVE's replaced them.
	await seedSettings(sql, { app_name: "This install", currency: "USD", accent: "#000000" });
	const out = await restore(source(bytes), deps(sql, undefined, ADMIN), {
		settings: true,
		sha256: await sha256Hex(bytes),
	});
	// `Restorer` `:484-495`: no `errors` in this archive, so no `Setting … was not restored` sentence —
	// only the two the media half adds for the fixture's placeholder photos.
	expect(out.warnings).toEqual([
		"Photo 00112233445566778899aabbccddeeff.jpg is not a JPEG and was skipped.",
		"Photo a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg is not a JPEG and was skipped.",
	]);
	// The read back is the service's own `values()` — v3's `SettingsService` typed and validated —
	// and each of the three keys the install held is the archive's value now.
	const settings = openSettings({
		sql,
		config: loadConfig(env),
		roles: ROLES,
		now: NOW,
		secrets: Secrets.create(APP_KEY, fixedNonce),
		actor: ADMIN,
	});
	const values = await settings.values();
	for (const key of ["app_name", "currency", "accent"]) {
		expect(values[key], key).toEqual(doc.settings[key]);
	}
	// Every key the archive carries and the schema knows: the archive's (v3's export wrote all of them).
	for (const [key, value] of Object.entries(doc.settings)) {
		expect(values[key], key).toEqual(value);
	}
	expect(out.token_cleared).toBe(false);
});

it("an editor's restore keeps the settings and says why, word for word", async () => {
	const sql = await database();
	const bytes = bytesOf("good");
	await seedSettings(sql, { app_name: "This install" });
	// `settings: false` is what `may(ctx, "settings")` answers for an editor, and v3's answer is the
	// warning on the restore, not a failed one.
	const out = await restore(source(bytes), deps(sql, undefined, EDITOR), {
		settings: false,
		sha256: await sha256Hex(bytes),
	});
	expect(out.warnings).toEqual([
		"Photo 00112233445566778899aabbccddeeff.jpg is not a JPEG and was skipped.",
		"Photo a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg is not a JPEG and was skipped.",
		SETTINGS_NOT_PERMITTED,
	]);
	const rows = await sql.all(statement("SELECT value FROM settings WHERE name = 'app_name'"));
	expect(rows).toEqual([{ value: encodeSetting("This install") }]);
});

it("a setting validation refuses arrives as a warning and the restore still completes", async () => {
	const sql = await database();
	// The `good` archive with one settings value the schema will not take (`page_size` is `int` with
	// `min: 1`, so `-1` is v3's range sentence), rebuilt the way a backup carries it.
	const { bytes, refused } = await withSetting("page_size", -1);
	const doc = await document(bytes);
	expect(doc.settings.page_size).toBe(-1);
	const out = await restore(source(bytes), deps(sql, undefined, ADMIN), {
		settings: true,
		sha256: await sha256Hex(bytes),
	});
	// `Restorer` `:485-487`: `errors` become `Setting $k was not restored: $msg`, v3's sentence, and the
	// restore itself is a success — the rows are in and the other settings are stored.
	expect(out.warnings).toContain(`Setting page_size was not restored: ${refused}`);
	expect(out.warnings).toHaveLength(3);
	const rows = await sql.all(statement("SELECT value FROM settings WHERE name = 'page_size'"));
	expect(rows).not.toEqual([{ value: encodeSetting(-1) }]);
	expect(await dump(sql, doc.tables)).toEqual(expected(doc.tables));
});

it("an account's restore adds one activity row (:535)", async () => {
	const sql = await database();
	const bytes = bytesOf("good");
	const doc = await document(bytes);
	const out = await restore(source(bytes), deps(sql), {
		settings: false,
		by: "account-1",
		sha256: await sha256Hex(bytes),
	});
	const rows = await sql.all(
		statement("SELECT item_id, item_name, action, details, actor FROM activity WHERE action = ?", [
			RESTORED_ACTION,
		]),
	);
	expect(rows).toEqual([
		{
			item_id: null,
			item_name: CATALOG,
			action: RESTORED_ACTION,
			details: JSON.stringify({ items: out.tables.items }),
			actor: "account-1",
		},
	]);
	// The row is v3's, and it is one row even though the backup carried its own history.
	expect(await sql.all(statement("SELECT COUNT(*) AS n FROM activity"))).toEqual([
		{ n: (doc.tables.activity?.rows.length ?? 0) + 1 },
	]);
});
