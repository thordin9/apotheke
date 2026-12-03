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
import { TABLES } from "../../src/backup/dump";
import {
	CATALOG,
	RESTORED_ACTION,
	type RestoreDependencies,
	restore,
	SETTINGS_NOT_PERMITTED,
} from "../../src/backup/restore-apply";
import { LogicError, RestoreStage } from "../../src/backup/restore-stage";
import { ZipWriter } from "../../src/backup/zip";
import { ZipReader, type ZipSource } from "../../src/backup/zip-read";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { KNOWN_VERSIONS } from "../../src/db/migrations";
import { type Sql, statement } from "../../src/db/sql";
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

const deps = (sql: Sql, log?: (line: string) => void): RestoreDependencies => ({
	sql,
	known: KNOWN_VERSIONS,
	columns: columnsOf(sql),
	media: { data: new MemoryBlobs(), originals: null },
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
		await expect(
			restore(
				source(bytes),
				deps(stopping(sql, when), (line) => logs.push(line)),
				{
					settings: false,
					run,
					sha256: await sha256Hex(bytes),
				},
			),
		).rejects.toThrow("The backup could not be restored. Nothing was changed.");
		expect(await dump(sql, doc.tables)).toEqual(applied ? expected(doc.tables) : before);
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

it("asking for the settings is refused before anything is claimed", async () => {
	const sql = await database();
	const bytes = bytesOf("good");
	const doc = await document(bytes);
	const before = await dump(sql, doc.tables);
	await expect(
		restore(source(bytes), deps(sql), { settings: true, sha256: await sha256Hex(bytes) }),
	).rejects.toBeInstanceOf(LogicError);
	expect(await dump(sql, doc.tables)).toEqual(before);
	expect(await markers(sql)).toEqual([]);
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
