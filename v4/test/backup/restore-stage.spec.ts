// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `RestoreStage` (plan §5 Phase 5 S3c) against v3's own case file,
// `tests/Modules/Backup/RestoreStageTest.php` — **one case per method, named after it**, all fifteen.
//
// v3 ran each method under a `#[DataProvider]`: four dialect/mode combinations (SQLite and PostgreSQL,
// each in transaction and batch mode). v4 is SQLite-only and every backend it ships is batch-only
// (§10), so what runs here is the `sqlite batch` provider of each — and the assertion v3 wrote inside
// a `if ($driver === 'sqlite')` is the one carried, not the PostgreSQL one. That is the whole reason
// the provider column exists in v3's file, so this is the same evidence on the only dialect there is,
// not a reduced one: `testThePreflightRefusesWhatDoesNotFit`, `testOnlyCarriedTablesArePrefixedCopies`,
// `testABackupLeavesTheCopiesOut`, `testAHundredThousandRowsAreStagedInChunksAndSwappedAtOnce` and
// `testStageCapsByRowCountAndItemsByteBudget` are `drivers`-only in v3, and each keeps its case here.
//
// **No capture, and why.** These are SQL semantics, not routes: there is no HTTP answer to record
// (D198's method needs a request). The oracle is the PHP file at the anchor, quoted at the line each
// case names, and the evidence is readback from a real migrated database — the same thing v3 asserted,
// asserted the same way.
//
// Named in the port rather than hidden (see `src/backup/restore-stage.ts`): the PostgreSQL branches of
// `liveBytes()`, `stage()`, `swap()` and `seq()`; the `connection()` branch of `liveBytes()` (a
// `Sql` has no connection and no `PRAGMA` settings — `v4/test/sqlite.spec.ts` fact 5); and the Rust
// "400 rows" of v3's `advanceSequences`, which is `sqlite_sequence` here.
//
// Expected throws in this leg's log, all five deliberate: every guard refusal below is a
// `NOT NULL constraint failed: uow_guard.ok` in workerd's uncaught-exception log even though the case
// catches it (the same four-lines note `v4/test/sqlite.spec.ts` carries for its own refusals). The
// guard *is* an insert that cannot succeed, so a quiet run would mean the guard stopped working.
//
// Two bounds are v4's and are asserted as such, not as v3's: `oneBatch()`'s byte count is UTF-8
// (`TextEncoder`) where v3 counted PHP string bytes, and `stage()`'s chunk size measures
// `JSON.stringify`'s output, which does not escape non-ASCII — so an all-ASCII catalogue packs into
// exactly the same chunks as v3's and a non-ASCII one packs slightly tighter. Every case below is
// ASCII, so the chunk counts are v3's numbers.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { UserError } from "../../src/auth/users";
import { Dump, TABLES } from "../../src/backup/dump";
import {
	APPLIED,
	CHUNK_BYTES,
	CHUNK_BYTES_FOR,
	CHUNK_ROWS,
	copy,
	KEEP,
	LEASE,
	LOCK,
	LogicError,
	NONE,
	PREFIX,
	REPLACED,
	RestoreStage,
} from "../../src/backup/restore-stage";
import { FAILED } from "../../src/backup/zip-read";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { GuardFailed } from "../../src/db/guard";
import { runMigrations } from "../../src/db/migration-runner";
import { type Sql, type Statement, statement } from "../../src/db/sql";
import { loadConfig } from "../../src/platform/config";

const CONFIG = loadConfig({ CURRENCY: "EUR", TZ: "Europe/Athens" });

/** A fresh, migrated installation. Each one is its own Durable Object, so no case sees another's rows. */
let n = 0;
const database = async (): Promise<Sql> => {
	n += 1;
	const sql = durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s3c-stage-${n}`)) as unknown as InstallationStub,
	);
	await runMigrations(sql);
	return sql;
};

/** `SELECT * FROM t WHERE 1 = 0`'s field names, in order: v3's `columns()`. */
const columnsOf = async (sql: Sql, table: string): Promise<string[]> => {
	const rows = await sql.all(statement(`PRAGMA table_info(${table})`));
	return rows.map((r) => String(r.name));
};

/** Every carried table, ordered, values as text (or null): v3's `dump()`. */
const dumpOf = async (sql: Sql): Promise<Record<string, Record<string, string | null>[]>> => {
	const out: Record<string, Record<string, string | null>[]> = {};
	for (const table of TABLES) {
		const columns = await columnsOf(sql, table);
		const order = columns.includes("id") ? "id" : columns.join(", ");
		const rows = await sql.all(statement(`SELECT * FROM ${table} ORDER BY ${order}`));
		out[table] = rows.map((row) =>
			Object.fromEntries(columns.map((c) => [c, row[c] === null ? null : String(row[c])])),
		);
	}
	return out;
};

/** The staging copies there are, in `TABLES` order: v3's `copies()`. */
const copiesOf = async (sql: Sql): Promise<string[]> => {
	const rows = await sql.all(statement("SELECT name FROM sqlite_master WHERE type = 'table'"));
	const names = new Set(rows.map((r) => String(r.name)).filter((name) => name.startsWith(PREFIX)));
	return TABLES.map(copy).filter((name) => names.has(name));
};

/**
 * v3's `RestoreStageTest` runs on a database with no catalogue; a v4 install seeds the sixteen starter
 * locations and categories (plan S2.1d-h), so the fixtures below clear them first — otherwise 'Old'
 * would be a second default location and id 5 a second row.
 */
const emptyCatalogue = async (sql: Sql): Promise<void> => {
	await sql.batch([
		statement("DELETE FROM item_tags"),
		statement("DELETE FROM items"),
		statement("DELETE FROM locations"),
		statement("DELETE FROM categories"),
	]);
};

/** The started install: one location and one item that a restore must replace. */
const target = async (): Promise<Sql> => {
	const sql = await database();
	await emptyCatalogue(sql);
	await sql.batch([
		statement(
			"INSERT INTO locations (name, name_key, is_default, created_at) VALUES ('Old', 'old', 1, '2025-01-01 00:00:00')",
		),
		statement(
			"INSERT INTO items (name, quantity, notes, search, created_at, updated_at) VALUES ('Old', 1, '', 'old', '2025-01-01 00:00:00', '2025-01-01 00:00:00')",
		),
	]);
	return sql;
};

interface Source {
	readonly tables: Record<string, { readonly columns: string[]; readonly rows: unknown[][] }>;
	readonly dump: Record<string, Record<string, string | null>[]>;
}

/**
 * The rows to restore, as v3's `source()` seeds them (`RestoreStageTest.php:668-697`): location 2 is a
 * child of location 5 and is staged **before** its parent (`ORDER BY id DESC`), and the history names
 * item 40, past the last item.
 */
const source = async (): Promise<Source> => {
	const sql = await database();
	await emptyCatalogue(sql);
	const at = "'2026-01-02 08:00:00'";
	await sql.batch([
		statement(
			`INSERT INTO locations (id, name, name_key, is_default, created_at, parent_id) VALUES (5, 'Shed', 'shed', 0, ${at}, NULL)`,
		),
		statement(
			`INSERT INTO locations (id, name, name_key, is_default, created_at, parent_id) VALUES (2, 'Shelf', 'shelf', 0, ${at}, 5)`,
		),
		statement(
			`INSERT INTO categories (id, name, name_key, is_default, created_at) VALUES (3, 'Tools', 'tools', 1, ${at})`,
		),
		statement(
			`INSERT INTO items (id, name, location_id, quantity, notes, search, created_at, updated_at, category_id, value_cents) VALUES (4, 'Saw ''n'' file', 2, 2, 'ü "quoted" \\ back', 'saw', ${at}, ${at}, 3, 1999)`,
		),
		statement(
			`INSERT INTO items (id, name, location_id, quantity, notes, search, created_at, updated_at, category_id, value_cents) VALUES (9, 'Lamp', 5, 1, '', 'lamp', ${at}, ${at}, NULL, NULL)`,
		),
		statement(
			`INSERT INTO tags (id, name, name_key, sort_key, created_at) VALUES (6, 'red', 'red', 'red', ${at})`,
		),
		statement("INSERT INTO item_tags (item_id, tag_id) VALUES (4, 6)"),
		statement("INSERT INTO item_tags (item_id, tag_id) VALUES (9, 6)"),
		statement(
			`INSERT INTO activity (id, item_id, item_name, action, details, created_at) VALUES (11, 40, 'Gone', 'deleted', '{}', ${at})`,
		),
	]);
	const tables: Record<string, { columns: string[]; rows: unknown[][] }> = {};
	for (const table of TABLES) {
		const columns = await columnsOf(sql, table);
		const order = table === "locations" ? " ORDER BY id DESC" : ""; // the child before its parent
		const rows = await sql.all(
			statement(`SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM ${table}${order}`),
		);
		tables[table] = { columns, rows: rows.map((row) => columns.map((c) => row[c])) };
	}
	return { tables, dump: await dumpOf(sql) };
};

/** Stage every carried table, in `TABLES` order: v3's `stageAll()`. */
const stageAll = async (
	stage: RestoreStage,
	src: Source,
): Promise<{
	tables: string[];
	staged: Record<string, { columns: readonly string[]; rows: number }>;
	withId: string[];
}> => {
	const tables = [...TABLES];
	await stage.begin(tables);
	const staged: Record<string, { columns: readonly string[]; rows: number }> = {};
	const withId: string[] = [];
	for (const table of tables) {
		const { columns, rows } = src.tables[table] as { columns: string[]; rows: unknown[][] };
		staged[table] = { columns, rows: await stage.stage(table, columns, rows) };
		if (columns.includes("id")) {
			withId.push(table);
		}
	}
	return { tables, staged, withId };
};

/** `batch()` as the unit v3's `run()` was, with every statement kept so a case can read them back. */
interface Recorder extends Sql {
	readonly runs: Statement[][];
	readonly paramLens: number[];
	readonly largest: { value: number };
}

const recording = (inner: Sql): Recorder => {
	const runs: Statement[][] = [];
	const paramLens: number[] = [];
	const largest = { value: 0 };
	return {
		runs,
		paramLens,
		largest,
		all: (one: Statement) => inner.all(one),
		async batch(statements: readonly Statement[]) {
			runs.push([...statements]);
			for (const entry of statements) {
				const lens = (entry.params ?? []).map((p) => (typeof p === "string" ? p.length : 0));
				largest.value = Math.max(largest.value, (entry.params ?? []).length, ...lens);
				for (const [i, p] of (entry.params ?? []).entries()) {
					void i;
					if (typeof p === "string" && p.startsWith("[")) {
						paramLens.push(p.length);
					}
				}
			}
			return await inner.batch(statements);
		},
	};
};

/** `fn()`'s value, or what it threw — including a *synchronous* throw, which `.catch()` never sees. */
const attempt = async (fn: () => unknown): Promise<unknown> => {
	try {
		return await fn();
	} catch (error) {
		return error;
	}
};

/** A clock a case can wind forward, as v3's `static function () use (&$at)`. */
const windable = (start: number): { clock: () => number; advance: (seconds: number) => void } => {
	let at = start;
	return { clock: () => at, advance: (seconds: number) => (at += seconds) };
};

const AT = Math.floor(new Date("2026-11-01T18:00:00Z").getTime() / 1000);

describe("RestoreStage", () => {
	/**
	 * `:70 testASwapRestoresTheSameRowsIdsAndSequences` — the same rows, ids and sequences as the
	 * source, with a child location staged before its parent (deferred foreign keys — this database
	 * enforces them, measured) and history past the last item; the copies are gone after `drop()`.
	 */
	it("testASwapRestoresTheSameRowsIdsAndSequences", async () => {
		const src = await source();
		const dst = await target();
		const stage = new RestoreStage(dst);
		const { tables, staged, withId } = await stageAll(stage, src);
		await stage.swap(tables, staged, withId, "run-1", "a".repeat(64));
		expect(await dumpOf(dst)).toStrictEqual(src.dump);
		expect(await stage.applied("run-1")).toBe(true);
		expect(await stage.applied("run-0")).toBe(false);
		expect(await copiesOf(dst)).toStrictEqual(TABLES.map(copy));
		const seq = await dst.all(
			statement(
				"SELECT name, seq, typeof(seq) AS t FROM sqlite_sequence WHERE name IN ('items', 'locations', 'activity') ORDER BY name",
			),
		);
		expect(seq.map((r) => ({ name: String(r.name), seq: String(r.seq), t: String(r.t) }))).toStrictEqual([
			{ name: "activity", seq: "11", t: "text" },
			{ name: "items", seq: "40", t: "text" },
			{ name: "locations", seq: "5", t: "text" },
		]);
		const next = await dst.batch([
			statement(
				"INSERT INTO items (name, quantity, notes, search, created_at, updated_at) VALUES ('Next', 1, '', 'next', '2026-11-01 18:00:00', '2026-11-01 18:00:00')",
			),
			statement(
				"INSERT INTO locations (name, name_key, is_default, created_at) VALUES ('Next', 'next', 0, '2026-11-01 18:00:00')",
			),
		]);
		void next;
		const rows = await dst.all(
			statement(
				"SELECT (SELECT id FROM items WHERE name = 'Next') AS i, (SELECT id FROM locations WHERE name = 'Next') AS l",
			),
		);
		expect([Number(rows[0]?.i), Number(rows[0]?.l)]).toStrictEqual([41, 6]);
		await stage.drop();
		expect(await copiesOf(dst)).toStrictEqual([]);
	});

	/**
	 * `:92 testAStopBeforeTheSwapChangesNothing` — nothing changed, the run is not applied, and its
	 * leftover copies are dropped. A copy that holds fewer rows than were staged is refused by the
	 * swap's own guard.
	 */
	it("testAStopBeforeTheSwapChangesNothing", async () => {
		const src = await source();
		const dst = await target();
		const before = await dumpOf(dst);
		const stage = new RestoreStage(dst);
		const { tables, staged, withId } = await stageAll(stage, src);
		expect(await copiesOf(dst)).toStrictEqual(TABLES.map(copy));
		expect(await dumpOf(dst)).toStrictEqual(before);
		expect(await stage.applied("run-1")).toBe(false);
		await dst.batch([statement(`DELETE FROM ${copy("items")} WHERE id = 9`)]);
		const refused = await stage
			.swap(tables, staged, withId, "run-1", "a".repeat(64))
			.catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(GuardFailed);
		expect(await dumpOf(dst)).toStrictEqual(before);
		expect(await stage.applied("run-1")).toBe(false);
		await stage.drop();
		expect(await copiesOf(dst)).toStrictEqual([]);
	});

	/**
	 * `:118 testAStopAfterTheSwapIsApplied` — the run is applied; the next `begin()` starts from empty
	 * copies, and L-1707 keeps both runs with the first one replaced.
	 */
	it("testAStopAfterTheSwapIsApplied", async () => {
		const src = await source();
		const dst = await target();
		const stage = new RestoreStage(dst);
		const { tables, staged, withId } = await stageAll(stage, src);
		await stage.swap(tables, staged, withId, "run-1", "a".repeat(64));
		expect(await stage.applied("run-1")).toBe(true);
		expect(await copiesOf(dst)).toHaveLength(TABLES.length);
		await stage.begin(["items"]);
		expect(await copiesOf(dst)).toStrictEqual([copy("items")]);
		expect(await dst.all(statement(`SELECT * FROM ${copy("items")}`))).toStrictEqual([]);
		await stage.swap(
			["items"],
			{ items: { columns: ["id", "name", "created_at", "updated_at"], rows: 0 } },
			["items"],
			"run-2",
			"b".repeat(64),
		);
		expect([
			await stage.applied("run-1"),
			await stage.applied("run-2"),
			await stage.outcome("run-1"),
			await stage.outcome("run-2"),
		]).toStrictEqual([true, true, REPLACED, APPLIED]);
		await stage.drop();
		expect(await copiesOf(dst)).toStrictEqual([]);
	});

	/**
	 * `:141 testTwoStagedRestoresCannotSwapEachOthersRows` — L-1700. While A holds the lock B is
	 * refused (409); once A's lease expired and B took it over, A can neither stage, swap nor drop,
	 * and B swaps in its own rows.
	 */
	it("testTwoStagedRestoresCannotSwapEachOthersRows", async () => {
		const src = await source();
		const dst = await target();
		const before = await dumpOf(dst);
		const at = windable(AT);
		const a = new RestoreStage(dst, at.clock);
		const b = new RestoreStage(dst, at.clock);
		const { tables, staged, withId } = await stageAll(a, src);
		const refused = await b.begin(tables).catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(UserError);
		expect((refused as UserError).status).toBe(409);
		at.advance(LEASE + 1);
		await b.begin(["items"]);
		const cols = ["id", "name", "quantity", "notes", "search", "created_at", "updated_at"];
		expect(
			await b.stage("items", cols, [
				[77, "B only", 1, "", "b only", "2026-11-01 18:00:00", "2026-11-01 18:00:00"],
			]),
		).toBe(1);
		const steps = [
			() =>
				a.stage("items", cols, [[78, "A late", 1, "", "a", "2026-11-01 18:00:00", "2026-11-01 18:00:00"]]),
			() => a.swap(["items"], { items: { columns: ["id"], rows: 1 } }, ["items"], "run-a", "a".repeat(64)),
			() => a.swap(tables, staged, withId, "run-a", "a".repeat(64)),
			() => a.drop(),
		];
		for (const step of steps) {
			expect(await step().catch((error: unknown) => error)).toBeInstanceOf(GuardFailed);
		}
		expect(await dumpOf(dst)).toStrictEqual(before);
		expect(await a.applied("run-a")).toBe(false);
		await a.release(); // not A's any more: B keeps it
		await b.swap(["items"], { items: { columns: cols, rows: 1 } }, ["items"], "run-b", "b".repeat(64));
		const rows = await dst.all(statement("SELECT id, name FROM items"));
		expect(rows.map((r) => [String(r.id), String(r.name)])).toStrictEqual([["77", "B only"]]);
		await b.finish();
		expect(await copiesOf(dst)).toStrictEqual([]);
		expect(await dst.all(statement("SELECT run FROM restore_marker"))).toStrictEqual([{ run: "run-b" }]);
	});

	/**
	 * `:190 testEachChunkRenewsTheLockUntilItIsReallyStale` — L-1708: staging that runs well past
	 * LEASE keeps the lock; it is taken over only once LEASE has passed since the last chunk, and then
	 * the stopped stage can no longer write.
	 */
	it("testEachChunkRenewsTheLockUntilItIsReallyStale", async () => {
		const dst = await target();
		const at = windable(AT);
		const a = new RestoreStage(dst, at.clock);
		const b = new RestoreStage(dst, at.clock);
		await a.begin(["items"]);
		const cols = ["id", "name", "quantity", "notes", "search", "created_at", "updated_at"];
		const row = (id: number, name: string) => [
			id,
			name,
			1,
			"",
			"row",
			"2026-01-02 08:00:00",
			"2026-01-02 08:00:00",
		];
		for (let i = 1; i <= 4; i += 1) {
			at.advance(LEASE - 10);
			const busy = await b.claim().catch((error: unknown) => error);
			expect((busy as UserError).status).toBe(409);
			expect(await a.stage("items", cols, [row(i, `Row ${i}`)])).toBe(1);
		}
		at.advance(LEASE - 1);
		expect(((await b.claim().catch((e: unknown) => e)) as UserError).status).toBe(409);
		at.advance(2);
		await b.claim();
		expect(await a.stage("items", cols, [row(9, "Late")]).catch((e: unknown) => e)).toBeInstanceOf(
			GuardFailed,
		);
		await b.finish();
	});

	/**
	 * `:224 testTheLeaseUsesTheDatabaseClockAndTheSweepReadsFirst` — N-1711 and N-1710: without a test
	 * clock the lease is on the database's clock, and the sweep only reads when there is nothing to
	 * clear or the lock is held, then clears a stale lock with its copies.
	 */
	it("testTheLeaseUsesTheDatabaseClockAndTheSweepReadsFirst", async () => {
		const dst = await target();
		// v3's pattern escapes `_`: a table whose name merely *looks* like a copy (`apotheke?stage?…`)
		// is not one, and the sweep must still take the no-write path. Without the case the escape is
		// invisible — measured: dropping `ESCAPE '!'` survives every other case in this file.
		await dst.batch([statement("CREATE TABLE apothekeXstageZtrap (id INTEGER)")]);
		const exec = recording(dst);
		expect(await new RestoreStage(exec).sweep()).toBe(true);
		expect(exec.runs).toHaveLength(0); // nothing to clear: no write
		const a = new RestoreStage(dst);
		await a.begin(["items"]);
		const lock = await dst.all(statement("SELECT applied_at FROM restore_marker WHERE run = 'lock'"));
		const until = Math.floor(new Date(`${String(lock[0]?.applied_at)}Z`.replace(" ", "T")).getTime() / 1000);
		expect(Math.abs(until - (Math.floor(Date.now() / 1000) + LEASE))).toBeLessThanOrEqual(60);
		exec.runs.length = 0;
		expect(await new RestoreStage(exec).sweep()).toBe(false);
		expect(exec.runs).toHaveLength(0); // a held lock: no write
		await dst.batch([
			statement("UPDATE restore_marker SET applied_at = '2000-01-01 00:00:00' WHERE run = 'lock'"),
		]);
		expect(await new RestoreStage(exec).sweep()).toBe(true);
		expect(await copiesOf(dst)).toStrictEqual([]);
		expect(await dst.all(statement("SELECT run FROM restore_marker"))).toStrictEqual([]);
	});

	/**
	 * `:284 testTheLeaseIsTwoMinutes` — L-1712: a lock is held 119 seconds after its last write and
	 * free at 121, so a much shorter or longer lease fails here; and on the database's clock the lease
	 * is `LEASE`.
	 */
	it("testTheLeaseIsTwoMinutes", async () => {
		const dst = await target();
		const at = windable(AT);
		const a = new RestoreStage(dst, at.clock);
		const b = new RestoreStage(dst, at.clock);
		await a.begin(["items"]);
		at.advance(119);
		expect(((await b.claim().catch((e: unknown) => e)) as UserError).status).toBe(409);
		at.advance(2);
		await b.claim();
		await b.finish();
		await new RestoreStage(dst).begin(["items"]);
		const lock = await dst.all(statement("SELECT applied_at FROM restore_marker WHERE run = 'lock'"));
		const stamp = Math.floor(new Date(`${String(lock[0]?.applied_at)}Z`.replace(" ", "T")).getTime() / 1000);
		expect(Math.abs(stamp - (Math.floor(Date.now() / 1000) + LEASE))).toBeLessThanOrEqual(5);
	});

	/**
	 * `:310 testRunsInTheSameSecondKeepTheirOrder` — L-1713: runs are ordered by the database, not by
	 * `applied_at` (whole seconds); of two runs swapped in the same second the later is applied and the
	 * earlier replaced, and the pruning keeps the newest KEEP.
	 */
	it("testRunsInTheSameSecondKeepTheirOrder", async () => {
		const dst = await target();
		const at = windable(Math.floor(new Date("2026-11-01T18:00:00Z").getTime() / 1000));
		const stage = new RestoreStage(dst, at.clock);
		const swap = async (runner: RestoreStage, run: string): Promise<void> => {
			await runner.begin(["items"]);
			await runner.swap(
				["items"],
				{ items: { columns: ["id", "name", "created_at", "updated_at"], rows: 0 } },
				["items"],
				run,
				"a".repeat(64),
			);
			await runner.finish();
		};
		const runs = Array.from({ length: KEEP + 2 }, (_, i) => `run-${String(i + 1).padStart(2, "0")}`);
		await swap(stage, runs[0] as string);
		await swap(stage, runs[1] as string);
		expect([await stage.outcome(runs[0] as string), await stage.outcome(runs[1] as string)]).toStrictEqual([
			REPLACED,
			APPLIED,
		]);
		for (const run of runs.slice(2)) {
			await swap(stage, run);
		}
		const kept = await dst.all(statement("SELECT run FROM restore_marker WHERE run <> 'lock' ORDER BY run"));
		expect(kept.map((r) => String(r.run))).toStrictEqual(runs.slice(2));
		expect([
			await stage.outcome(runs[1] as string),
			await stage.outcome(runs[2] as string),
			await stage.outcome(runs[runs.length - 1] as string),
		]).toStrictEqual([null, REPLACED, APPLIED]);
		const stamps = await dst.all(statement("SELECT applied_at FROM restore_marker"));
		expect([...new Set(stamps.map((r) => String(r.applied_at)))]).toStrictEqual(["2026-11-01 18:00:00"]);
		await swap(new RestoreStage(dst), "run-db");
		const marked = await dst.all(statement("SELECT applied_at FROM restore_marker WHERE run = 'run-db'"));
		const stamp = Math.floor(
			new Date(`${String(marked[0]?.applied_at)}Z`.replace(" ", "T")).getTime() / 1000,
		);
		expect(Math.abs(stamp - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(5);
	});

	/**
	 * `:338 testTheSwapIsOneBatch` — L-1701: every live table's delete and insert, the sequences and
	 * the marker in **one** batch.
	 */
	it("testTheSwapIsOneBatch", async () => {
		const src = await source();
		const dst = await target();
		const exec = recording(dst);
		const stage = new RestoreStage(exec);
		const { tables, staged, withId } = await stageAll(stage, src);
		exec.runs.length = 0;
		await stage.swap(tables, staged, withId, "run-1", "a".repeat(64));
		expect(exec.runs).toHaveLength(1);
		const sql = (exec.runs[0] ?? []).map((s) => s.sql);
		for (const table of tables) {
			expect(sql).toContain(`DELETE FROM ${table}`);
		}
		const inserts = sql.filter((one) =>
			new RegExp(
				`^INSERT INTO (?!uow_guard|restore_marker|sqlite_sequence)\\w+ \\(.*\\) SELECT .* FROM ${PREFIX}`,
			).test(one),
		);
		expect(inserts).toHaveLength(Object.keys(staged).length);
		const sequences = sql.filter((one) => /^INSERT INTO sqlite_sequence/.test(one));
		expect(sequences).toHaveLength(withId.length);
		expect(
			sql[sql.length - 1]?.startsWith("INSERT INTO restore_marker (run, sha256, applied_at) VALUES (?, ?, "),
		).toBe(true);
		expect(await dumpOf(dst)).toStrictEqual(src.dump);
	});

	/**
	 * `:360 testThePreflightRefusesWhatDoesNotFit` — refused before staging when the current data and
	 * the copies would pass the limit (0 is none), with v3's sentence and 413.
	 */
	it("testThePreflightRefusesWhatDoesNotFit", async () => {
		const cases: Array<[number, number, number, boolean]> = [
			[100, 50, 0, true],
			[100, 50, 150, true],
			[100, 50, 149, false],
			[50, 100, 200, true],
			[50, 100, 199, false],
		];
		for (const [live, staged, limit, fits] of cases) {
			if (fits) {
				expect(() => RestoreStage.preflight(live, staged, limit)).not.toThrow();
				continue;
			}
			const refused = (() => {
				try {
					RestoreStage.preflight(live, staged, limit);
					return null;
				} catch (error) {
					return error;
				}
			})();
			expect(refused).toBeInstanceOf(UserError);
			expect((refused as UserError).message).toBe(
				"This backup does not fit next to the current data within the database size limit. Nothing was changed.",
			);
			expect((refused as UserError).status).toBe(413);
		}
		const dst = await target();
		expect(await new RestoreStage(dst).liveBytes()).toBeGreaterThan(0);
	});

	/**
	 * `:377 testOnlyCarriedTablesArePrefixedCopies` — the copies' prefix names no real table, and only
	 * carried tables and plain column names are staged.
	 */
	it("testOnlyCarriedTablesArePrefixedCopies", async () => {
		const dst = await target();
		const names = (await dst.all(statement("SELECT name FROM sqlite_master WHERE type = 'table'"))).map((r) =>
			String(r.name).toLowerCase(),
		);
		expect(names).toContain("items");
		expect(names.filter((name) => name.startsWith(PREFIX))).toStrictEqual([]);
		const stage = new RestoreStage(dst);
		const steps = [
			() => stage.begin(["restore_marker"]),
			() => copy("jobs"),
			() => stage.stage("items", ["name; DROP"], [["x"]]),
			() => stage.stage("items", ["Name"], [["x"]]),
			() => stage.stage("items", ["name"], [["x", "y"]]),
		];
		for (const step of steps) {
			expect(await attempt(step)).toBeInstanceOf(LogicError);
		}
	});

	/**
	 * `:398 testStagedColumnsAndValuesAreCheckedAsRestorerDoes` — N-1704: only the live table's
	 * columns, each once, and values as `Restorer` binds them: a boolean as 1 or 0, an array refused.
	 * Nothing is staged when refused.
	 */
	it("testStagedColumnsAndValuesAreCheckedAsRestorerDoes", async () => {
		const dst = await target();
		const stage = new RestoreStage(dst);
		await stage.begin(["items"]);
		const refusedColumns: Array<[string[], unknown[][]]> = [
			[["id", "id"], [[1, 2]]],
			[["id", "nope"], [[1, 2]]],
			[[], [[]]],
		];
		for (const [columns, rows] of refusedColumns) {
			const refused = await stage.stage("items", columns, rows).catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(UserError);
			expect((refused as UserError).message).toBe(
				"The backup names a column the table does not have, or one column twice. Nothing was changed.",
			);
		}
		const cols = ["id", "name", "quantity", "notes", "search", "created_at", "updated_at"];
		const row = (id: number, quantity: unknown) => [
			id,
			`Item ${id}`,
			quantity,
			"",
			"item",
			"2026-01-02 08:00:00",
			"2026-01-02 08:00:00",
		];
		const array = await stage.stage("items", cols, [row(7, ["x"])]).catch((error: unknown) => error);
		expect((array as UserError).message).toBe(FAILED);
		const copyName = copy("items");
		expect(await dst.all(statement(`SELECT COUNT(*) AS n FROM ${copyName}`))).toStrictEqual([{ n: 0 }]);
		expect(await stage.stage("items", cols, [row(7, true), row(8, false)])).toBe(2);
		const got = await dst.all(
			statement(`SELECT id, quantity, typeof(quantity) AS t FROM ${copyName} ORDER BY id`),
		);
		expect(got.map((r) => [String(r.id), String(r.quantity), String(r.t)])).toStrictEqual([
			["7", "1", "integer"],
			["8", "0", "integer"],
		]);
		await stage.drop();
	});

	/**
	 * `:432 testABackupLeavesTheCopiesOut` — leftover copies of a stopped restore are not carried: a
	 * backup made next to them neither names nor holds them.
	 */
	it("testABackupLeavesTheCopiesOut", async () => {
		const dst = await database();
		await new RestoreStage(dst).begin([...TABLES]);
		await dst.batch([
			statement(
				`INSERT INTO ${copy("items")} (id, name, quantity, notes, search, created_at, updated_at) VALUES (7, 'Staged', 1, '', 'staged', '2026-01-02 08:00:00', '2026-01-02 08:00:00')`,
			),
		]);
		const dump = new Dump({ sql: dst, config: CONFIG, now: "2026-11-01 18:00:00", driver: "sqlite" });
		let json = "";
		for await (const piece of dump.chunks()) {
			json += piece;
		}
		expect(json).toContain('"items"');
		expect(json).not.toContain(PREFIX);
		expect(json).not.toContain("Staged");
		expect(json).not.toContain("restore_marker");
	});

	/**
	 * `:457 testAHundredThousandRowsAreStagedInChunksAndSwappedAtOnce` — the largest dataset on the
	 * batch-only database: one bind per statement, no larger than `CHUNK_BYTES` and `CHUNK_ROWS`, and
	 * swapped in one batch.
	 */
	it("testAHundredThousandRowsAreStagedInChunksAndSwappedAtOnce", async () => {
		const dst = await target();
		const exec = recording(dst);
		const stage = new RestoreStage(exec);
		const cols = ["id", "item_id", "item_name", "action", "details", "created_at"];
		const rows = (function* () {
			for (let i = 1; i <= 100_000; i += 1) {
				yield [
					i,
					i % 500,
					`Item ${i}`,
					"edited",
					'{"field":"quantity","from":1,"to":2}',
					"2026-11-01 18:00:00",
				];
			}
		})();
		await stage.begin(["activity"]);
		expect(await stage.stage("activity", cols, rows)).toBe(100_000);
		const chunks = exec.runs.length - 2;
		expect(chunks).toBeGreaterThanOrEqual(15);
		expect(exec.largest.value).toBeLessThanOrEqual(CHUNK_BYTES + 2);
		await stage.swap(
			[...TABLES],
			{ activity: { columns: cols, rows: 100_000 } },
			["activity"],
			"run-big",
			"c".repeat(64),
		);
		const counted = await dst.all(statement("SELECT COUNT(*) AS n, MAX(id) AS m FROM activity"));
		expect([Number(counted[0]?.n), Number(counted[0]?.m)]).toStrictEqual([100_000, 100_000]);
		await stage.drop();
	}, 120_000);

	/**
	 * `:517 testStageCapsByRowCountAndItemsByteBudget` — N-1759: `stage()` also caps by `CHUNK_ROWS`,
	 * and `items` uses a smaller byte budget so a wide table cannot spend the whole request on one
	 * statement.
	 */
	it("testStageCapsByRowCountAndItemsByteBudget", async () => {
		const dst = await target();
		const exec = recording(dst);
		const stage = new RestoreStage(exec);
		const cols = ["id", "name", "quantity", "notes", "search", "created_at", "updated_at"];
		const at = "2026-01-02 08:00:00";
		expect(CHUNK_ROWS).toBe(1000);
		const tiny = (function* () {
			for (let i = 1; i <= 1001; i += 1) {
				yield [i, `n${i}`, 1, "", "s", at, at];
			}
		})();
		await stage.begin(["items"]);
		expect(await stage.stage("items", cols, tiny)).toBe(1001);
		expect(exec.paramLens).toHaveLength(2);
		await stage.finish();

		exec.paramLens.length = 0;
		const wide = "w".repeat(180_000);
		const itemsCap = CHUNK_BYTES_FOR.items as number;
		expect(itemsCap).toBe(256 * 1024);
		expect(itemsCap).toBeLessThan(CHUNK_BYTES);
		const second = new RestoreStage(exec);
		const wideRows = [
			[1, "a", 1, wide, "s", at, at],
			[2, "b", 1, wide, "s", at, at],
			[3, "c", 1, wide, "s", at, at],
		];
		await second.begin(["items"]);
		expect(await second.stage("items", cols, wideRows)).toBe(3);
		expect(exec.paramLens).toHaveLength(3);
		for (const len of exec.paramLens) {
			expect(len).toBeLessThanOrEqual(itemsCap + 2);
			expect(len).toBeGreaterThan(100_000);
		}
		await second.finish();
	});

	it("the lock row is not a run id, and a run id is not the lock", async () => {
		const dst = await target();
		const stage = new RestoreStage(dst);
		await stage.begin(["items"]);
		const swap = await stage
			.swap(["items"], { items: { columns: ["id"], rows: 0 } }, ["items"], LOCK, "a".repeat(64))
			.catch((error: unknown) => error);
		expect(swap).toBeInstanceOf(LogicError);
		expect(await stage.applied(LOCK)).toBe(false);
		expect(await stage.outcome(LOCK)).toBe(NONE);
		await stage.finish();
	});
});
