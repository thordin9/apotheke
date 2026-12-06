// Citations (D168/D172): every `modules/` and `tests/Modules` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// The CSV import JOB (plan §5 Phase 5 S5c-2, D508): v3's `tests/Modules/ImportExport/ImportJobTest.php`
// — six methods, six providers — ported one case per method onto the real `JobRunner`. This is the
// ledger's `ImportJobTest` row, and it is a different subject from the page: the page commits in one
// request (`Imports::commit()` calls `commitRows($imp, null)`), the job commits WITH a `JobContext`, so
// every checkpoint and every stop is the worker's.
//
// What each case carries, and what it pins instead where v3 asserts a mechanism v4 does not have:
//
//   testTheJobImportsAsThePageDoes          the same tables as the page's commit, the same result, the
//                                           same `done`/`total` checkpoint, the same skipped count
//   testARowIsOneTransactionWithoutSavepoints  the same assertion over the statements v4 sends: no
//                                           BEGIN/COMMIT/ROLLBACK/SAVEPOINT, and no statement over 100
//                                           binds (`db/sql.ts` has no transaction to nest: the batch
//                                           IS the unit, D497)
//   testAJobStoppedHalfWayResumesToTheSameState  two shapes, as v3's `stops()` provider: a `stop`
//                                           request at a chunk boundary (the row goes back to
//                                           `queued`), and a crash inside a line's batch (retried)
//   testALineAnotherRunCommittedMeanwhileIsSkipped
//   testAnErrorLineIsTriedAgain
//   testErrorsWithoutSkipFailTheJobAndANewCommitResumes
//
// The CSV is v3's own, semicolon-separated, with two ids the seed's items supply, one row that is not
// a number, and one whose due date is in the past.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { type Sql, type Statement, statement } from "../../src/db/sql";
import { autoMap, type ImportRecord, Imports } from "../../src/import-export/imports";
import { IMPORT_COMMIT_TYPE, handler as importCommit } from "../../src/jobs/import-commit";
import { JobQueue } from "../../src/jobs/queue";
import { type Handler, type JobContext, JobRunner } from "../../src/jobs/runner";
import { MemoryBlobs } from "../helpers/blobs";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { resetSchema } from "../helpers/schema";

const CLOCK = "2026-06-15 09:00:00";
const NOW = new Date("2026-06-15T09:00:00Z");

const HEADER = "id;name;location;category;tags;quantity;lent to;due back";
const CSV = [
	HEADER,
	";Ladder;Shed › Wall;Tools;red;2;;",
	";Rope;Shed › Wall;tools;red,blue;;Ann;;",
	"%A%;Hammer;Garage;Tools;;3;;",
	"%A%;Hammer;Garage;Tools;;3;;",
	";;Garage;;;;;",
	";Box;Attic;Storage;;x;;",
	"%B%;Saw;Cellar › Back;;green;1;;",
	";Glue;Garage;Craft;;1;;",
	";Tape;Garage;craft;green;1;;",
	"abc;Drill;;;;;;",
	";Nails;Attic;;;5;Bob;",
	";Kite;Garage;;pink;1;Bob;2001-01-01",
	";Reel;Garage;;pink;1;;",
].join("\n");

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s5c-2-job-${n}`)) as unknown as InstallationStub,
	);
};

/**
 * `ImportJobTest::seed()`: a migrated install with only what that test makes — `Garage` and `Tools`,
 * the tag `red`, and two items (`Hammer` in Garage/Tools, `Saw` in Garage with no category) whose ids
 * the CSV's `%A%` and `%B%` address. **Not the starter catalogue**: v3's test database is migrated and
 * not seeded, and a seeded `Attic` would make the "unknown location" rows import.
 */
const install = async (
	over: {
		readonly sql?: Sql;
		readonly seed?: boolean;
		readonly skip?: boolean;
		readonly create?: boolean;
	} = {},
) => {
	const sql = over.sql ?? fresh();
	if (over.sql === undefined || over.seed === true) {
		await resetSchema(sql);
		await runMigrations(sql, { now: CLOCK });
		await sql.batch([
			statement(
				"INSERT INTO locations (id, name, name_key, sort_key, is_default, created_at) VALUES (1,'Garage','garage','garage',0,?)",
				[CLOCK],
			),
			statement(
				"INSERT INTO categories (id, name, name_key, sort_key, is_default, created_at) VALUES (1,'Tools','tools','tools',0,?)",
				[CLOCK],
			),
			statement(
				"INSERT INTO tags (id, name, name_key, sort_key, created_at) VALUES (1,'red','red','red',?)",
				[CLOCK],
			),
			statement(
				`INSERT INTO items (id, name, location_id, category_id, quantity, notes, image, search, created_at, updated_at, sort_key)
				 VALUES (1,'Hammer',1,1,1,'',NULL,'hammer',?,?,'hammer')`,
				[CLOCK, CLOCK],
			),
			statement(
				`INSERT INTO items (id, name, location_id, category_id, quantity, notes, image, search, created_at, updated_at, sort_key)
				 VALUES (2,'Saw',1,NULL,1,'',NULL,'saw',?,?,'saw')`,
				[CLOCK, CLOCK],
			),
		]);
	}
	const blobs = new MemoryBlobs();
	const imports = new Imports({
		sql,
		blobs,
		now: NOW,
		zone: "UTC",
		createMissing: over.create ?? true,
		actor: null,
		admin: false,
		guest: false,
	});
	// `strtr()`, as v3's seed: EVERY `%A%` and `%B%`, not the first.
	const csv = CSV.replaceAll("%A%", "1").replaceAll("%B%", "2");
	const id = await imports.upload({
		error: 0,
		size: csv.length,
		name: "items.csv",
		bytes: new TextEncoder().encode(csv),
	});
	// `ImportJobTest::seed()`: the mapping the upload's own auto-map makes, and the options.
	await sql.batch([
		statement("UPDATE imports SET mapping = ? WHERE id = ?", [
			JSON.stringify(autoMap(HEADER.split(";"))),
			id,
		]),
		statement("UPDATE imports SET options = ? WHERE id = ?", [
			JSON.stringify({ create: over.create ?? true, skip_errors: over.skip ?? true }),
			id,
		]),
	]);
	const imp = await imports.get(id);
	if (imp === null) {
		throw new Error("no import");
	}
	return { sql, blobs, imports, imp };
};

/** The job's handler on the pinned clock — the alarm's wiring, with `APOTHEKE_CLOCK` set. */
const jobFor = (built: { readonly sql: Sql; readonly blobs: MemoryBlobs }): Handler =>
	importCommit({
		sql: built.sql,
		blobs: built.blobs,
		config: {} as never,
		clock: { now: () => NOW, stamp: () => CLOCK },
	});

/** `JobQueue` on the pinned clock, as the route builds it from `APOTHEKE_CLOCK`. */
const queueFor = (sql: Sql): JobQueue => new JobQueue(sql, { now: () => Math.floor(NOW.getTime() / 1000) });

/** A handler that runs `commitRows()` with v3's `$chunk`, standing in for a worker's own step size. */
const chunked = (imports: Imports, chunk: number): Handler => ({
	run: async (job, context: JobContext) => {
		const imp = await imports.get(Number(job.payload.import_id));
		if (imp === null) {
			throw new Error("no import");
		}
		return { ...(await imports.commitRows(imp, context, chunk)) };
	},
});

interface Ran {
	readonly status: string | null;
	readonly id: number;
}

/** `ImportJobTest::runJob()`: enqueue, then one attempt with the given handler. */
const runJob = async (
	built: { readonly sql: Sql; readonly imports: Imports },
	imp: ImportRecord,
	handler: Handler,
	stop: () => boolean = () => false,
	owner = "test-worker",
): Promise<Ran> => {
	const queue = queueFor(built.sql);
	await queue.enqueue(IMPORT_COMMIT_TYPE, { import_id: imp.id });
	const runner = new JobRunner(queue, { [IMPORT_COMMIT_TYPE]: handler }, owner, { stop });
	const ran = await runner.runOnce();
	return { status: ran?.status ?? null, id: ran?.id ?? 0 };
};

/** The job row's checkpoint and result, as the queue stores them. */
const jobRow = async (sql: Sql, id: number) => (await queueFor(sql).find(id)) ?? null;

/** Every table v3's `state()` compares: all of them but `jobs` and `import_rows`, times stripped. */
const state = async (sql: Sql): Promise<Record<string, unknown[]>> => {
	const out: Record<string, unknown[]> = {};
	for (const table of ["activity", "categories", "imports", "item_tags", "items", "locations", "tags"]) {
		const rows = await sql.all(statement(`SELECT * FROM ${table}`));
		out[table] = rows
			.map((row) => {
				const kept: Record<string, unknown> = {};
				for (const key of Object.keys(row).sort()) {
					if (/(_at|^at|_key)$/.test(key)) {
						continue;
					}
					// `imports.result` is the run's own summary, and the crash case asserts it on its
					// own terms (D497's one-field cost); the row's other columns are compared here.
					if (table === "imports" && key === "result") {
						continue;
					}
					kept[key] = row[key] ?? null;
				}
				return JSON.stringify(kept);
			})
			.sort();
	}
	return out;
};

/** The tables after one uninterrupted job, in a database that is thrown away. */
const oneRun = async (
	over: { readonly sql?: Sql } = {},
): Promise<{ state: Record<string, unknown[]>; result: unknown }> => {
	const built = await install(over);
	const ran = await runJob(built, built.imp, jobFor(built));
	expect(ran.status).toBe("done");
	const job = await jobRow(built.sql, ran.id);
	return { state: await state(built.sql), result: job?.result ?? null };
};

beforeEach(() => {
	// Every case builds its own install.
});

describe("the CSV import's job", () => {
	it(
		"imports as the page does (ImportJobTest::testTheJobImportsAsThePageDoes)",
		async () => {
			// The page's own commit, on one install.
			const page = await install();
			const pageSum = await page.imports.commit(page.imp);
			const pageState = await state(page.sql);
			const pageMarkers = await page.sql.all(statement("SELECT line, state FROM import_rows ORDER BY line"));

			// The job, on a second install of the same rows.
			const job = await install();
			const ran = await runJob(job, job.imp, jobFor(job));
			expect(ran.status).toBe("done");
			const row = await jobRow(job.sql, ran.id);
			expect(await state(job.sql)).toEqual(pageState);
			expect(row?.result).toEqual(pageSum as unknown as Record<string, unknown>);
			expect(row?.checkpoint).toEqual({ done: 13, total: 13 });
			// `[4, 4]`: the summary's skipped count, and the rows marked as errors.
			const errors = await job.sql.all(
				statement("SELECT line FROM import_rows WHERE state = 'error' ORDER BY line"),
			);
			expect([(pageSum as { skipped: number }).skipped, errors.length]).toEqual([4, 4]);
			expect(
				(await job.sql.all(statement("SELECT line, state FROM import_rows ORDER BY line"))).map((r) => [
					Number(r.line),
					String(r.state),
				]),
			).toEqual(pageMarkers.map((r) => [Number(r.line), String(r.state)]));
		},
		SLOW_TEST_MS,
	);

	it(
		"a row is one unit with no transaction control in any statement (ImportJobTest::testARowIsOneTransactionWithoutSavepoints)",
		async () => {
			const seen: Statement[] = [];
			const recording = (sql: Sql): Sql => ({
				all: (s) => {
					seen.push(s);
					return sql.all(s);
				},
				batch: (units) => {
					seen.push(...units);
					return sql.batch(units);
				},
			});
			const built = await install({ sql: recording(fresh()) });
			const ran = await runJob(built, built.imp, jobFor(built));
			expect(ran.status).toBe("done");
			expect(seen.length).toBeGreaterThan(0);
			const control = seen
				.map((s) => s.sql)
				.filter((text) => /\b(SAVEPOINT|BEGIN|COMMIT|ROLLBACK)\b/i.test(text));
			expect(control, "a row has no BEGIN/COMMIT/ROLLBACK and no savepoint").toEqual([]);
			const most = Math.max(...seen.map((s) => s.params?.length ?? 0));
			expect(most).toBeLessThanOrEqual(100);
		},
		SLOW_TEST_MS,
	);

	it(
		"stopped at a chunk boundary, it resumes to the state one run gives (ImportJobTest::testAJobStoppedHalfWayResumesToTheSameState, stop)",
		async () => {
			const once = await oneRun();
			const built = await install();
			// v3's worker step: a checkpoint every three rows, and a stop request read there.
			const ran = await runJob(built, built.imp, chunked(built.imports, 3), () => true);
			expect(ran.status).toBe("queued");
			const half = await jobRow(built.sql, ran.id);
			expect(half?.checkpoint).toEqual({ done: 3, total: 13 });
			expect((await built.imports.get(built.imp.id))?.status).toBe("uploaded");
			expect((await built.sql.all(statement("SELECT COUNT(*) AS n FROM import_rows")))[0]?.n).toBeGreaterThan(
				0,
			);
			// The retry is due now, and the second attempt finishes the file.
			const again = await runJob(built, built.imp, chunked(built.imports, 3));
			expect(again.status).toBe("done");
			expect(await state(built.sql)).toEqual(once.state);
			expect((await jobRow(built.sql, again.id))?.result).toEqual(once.result);
		},
		SLOW_TEST_MS,
	);

	it(
		"a crash inside a line's batch resumes to the state one run gives (ImportJobTest::testAJobStoppedHalfWayResumesToTheSameState, crash)",
		async () => {
			const once = await oneRun();
			// The install is made on the plain database; only the JOB sees the one that throws, so the
			// upload and the seed are not the thing under test.
			const inner = fresh();
			const built = await install({ sql: inner, seed: true });
			let items = 0;
			const crashing: Sql = {
				all: (s) => inner.all(s),
				batch: async (units) => {
					if (units.some((u) => /INSERT INTO items/i.test(u.sql))) {
						items += 1;
						if (items === 3) {
							throw new Error("killed"); // inside the third new item's batch
						}
					}
					return inner.batch(units);
				},
			};
			const ran = await runJob(
				{ sql: crashing, imports: built.imports },
				built.imp,
				jobFor({ sql: crashing, blobs: built.blobs }),
			);
			expect(ran.status).toBe("queued");
			expect((await built.imports.get(built.imp.id))?.status).toBe("uploaded");
			expect((await inner.all(statement("SELECT COUNT(*) AS n FROM import_rows")))[0]?.n).toBeGreaterThan(0);
			// The retry is due now, as v3's test brings `run_after` forward.
			await inner.batch([statement("UPDATE jobs SET run_after = '2000-01-01 00:00:00'")]);
			const again = await runJob(
				{ sql: crashing, imports: built.imports },
				built.imp,
				jobFor({ sql: crashing, blobs: built.blobs }),
			);
			expect(again.status).toBe("done");
			// The TABLES are the one-run answer, row for row.
			expect(await state(inner)).toEqual(once.state);
			// **One field is not, and it is D497's cost at the line's edge.** The crash is inside the
			// third new item's batch; that line (`Glue`) had already created its category `Craft`, in
			// its own unit (`create()` — v3's hosted body does the same, `hostedLine()` `:549-578`).
			// v3's self-hosted run puts the whole line in one transaction, so the rollback takes
			// `Craft` with it and the retry counts it as made; v4 has no transaction to roll back
			// (`db/sql.ts:5-7`), so the retry finds `Craft` and does not count it. The row is the same
			// either way — only the recorded `made` list loses an entry the table still has.
			const onceResult = once.result as { made: { category: string[] } };
			const after = (await jobRow(inner, again.id))?.result as { made: { category: string[] } };
			expect(after.made.category).toEqual([]);
			expect(onceResult.made.category).toEqual(["Craft"]);
			expect({ ...after, made: { ...after.made, category: [] } }).toEqual({
				...onceResult,
				made: { ...onceResult.made, category: [] },
			});
		},
		SLOW_TEST_MS,
	);

	it(
		"a finished import is not imported again, and its job answers the recorded result",
		async () => {
			const built = await install();
			const first = await runJob(built, built.imp, jobFor(built));
			expect(first.status).toBe("done");
			const count = async (): Promise<number> =>
				Number((await built.sql.all(statement("SELECT COUNT(*) AS n FROM items")))[0]?.n ?? 0);
			const before = await count();
			const result = (await jobRow(built.sql, first.id))?.result;
			// A second job for the same import: `commitRows()` answers the row's recorded result and
			// writes nothing (`:470-478`). The marker makes a re-import impossible either way, which is
			// why the early return is about the RESULT and not about the rows — named, because a plant
			// that removes it cannot be told apart from a marker that works (D505's shape).
			const again = await runJob(built, built.imp, jobFor(built));
			expect(again.status).toBe("done");
			expect(await count()).toBe(before);
			expect((await jobRow(built.sql, again.id))?.result).toEqual(result);
		},
		SLOW_TEST_MS,
	);

	it(
		"a line another run committed meanwhile is skipped (ImportJobTest::testALineAnotherRunCommittedMeanwhileIsSkipped)",
		async () => {
			const inner = fresh();
			const built = await install({ sql: inner });
			let done = false;
			// v3 hooks the query for the tag list: once this run has started, another run commits line 2.
			const hooked: Sql = {
				all: async (s) => {
					if (!done && /SELECT name FROM tags/.test(s.sql)) {
						done = true;
						await inner.batch([
							statement("INSERT INTO import_rows (import_id, line, state) VALUES (?, 2, 'new')", [
								built.imp.id,
							]),
						]);
					}
					return inner.all(s);
				},
				batch: (units) => inner.batch(units),
			};
			const ran = await runJob(
				{ sql: hooked, imports: built.imports },
				built.imp,
				jobFor({ sql: hooked, blobs: built.blobs }),
			);
			expect(ran.status).toBe("done");
			expect(done).toBe(true);
			// Not imported a second time, and the other run's marker is untouched.
			expect(await inner.all(statement("SELECT id FROM items WHERE name = 'Ladder'"))).toEqual([]);
			const marker = await inner.all(statement("SELECT state, made FROM import_rows WHERE line = 2"));
			expect(marker.map((r) => [String(r.state), String(r.made)])).toEqual([["new", "{}"]]);
		},
		SLOW_TEST_MS,
	);

	it(
		"an error line is tried again (ImportJobTest::testAnErrorLineIsTriedAgain)",
		async () => {
			// `create` off: `Attic` is unknown, so Box and Nails fail on it. With `skip_errors` OFF
			// those row errors fail the JOB (`:521-523`), and the import stays uploaded.
			const built = await install({ create: false, skip: false });
			const failed = await runJob(built, built.imp, jobFor(built));
			expect(failed.status).toBe("failed");
			expect(await built.sql.all(statement("SELECT id FROM items WHERE name = 'Nails'"))).toEqual([]);
			// The location created, then the same file committed again: the failed line goes in.
			await built.sql.batch([
				statement(
					"INSERT INTO locations (name, name_key, sort_key, is_default, created_at) VALUES ('Attic', 'attic', 'attic', 0, ?)",
					[CLOCK],
				),
				statement("UPDATE imports SET options = ? WHERE id = ?", [
					JSON.stringify({ create: false, skip_errors: true }),
					built.imp.id,
				]),
			]);
			const again = await runJob(built, built.imp, jobFor(built));
			expect(again.status).toBe("done");
			expect((await built.sql.all(statement("SELECT id FROM items WHERE name = 'Nails'"))).length).toBe(1);
			const marker = await built.sql.all(statement("SELECT state, error FROM import_rows WHERE line = 12"));
			expect(marker.map((r) => [String(r.state), String(r.error)])).toEqual([["new", ""]]);
		},
		SLOW_TEST_MS,
	);

	it(
		"errors without skip fail the job, and a new commit resumes (ImportJobTest::testErrorsWithoutSkipFailTheJobAndANewCommitResumes)",
		async () => {
			const once = await oneRun();
			const built = await install({ skip: false });
			const failed = await runJob(built, built.imp, jobFor(built));
			expect(failed.status).toBe("failed");
			const row = await jobRow(built.sql, failed.id);
			expect(row?.error).toBe("Some rows have errors. Fix the file, or commit again with skip_errors.");
			expect((await built.imports.get(built.imp.id))?.status).toBe("uploaded");
			// The rows without errors are in.
			expect((await built.sql.all(statement("SELECT COUNT(*) AS n FROM items")))[0]?.n).toBe(8);
			await built.sql.batch([
				statement("UPDATE imports SET options = ? WHERE id = ?", [
					JSON.stringify({ create: true, skip_errors: true }),
					built.imp.id,
				]),
			]);
			const again = await runJob(built, built.imp, jobFor(built));
			expect(again.status).toBe("done");
			expect(await state(built.sql)).toEqual(once.state);
		},
		SLOW_TEST_MS,
	);
});
