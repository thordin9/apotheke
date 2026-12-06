// What a batch actually costs, and what the two pages' reads would cost batched (plan §5 P7.5-b,
// D564). P7.5-a measured the ceilings and found that a duplicate-read cache cannot reach §5's 1.5×
// and that batching is the only mechanism whose ceiling is big enough in CALLS — but the per-statement
// cost the performance page measures (0.8–1.5 ms) bundles statement execution with trip overhead, so
// arithmetic cannot price a batch. This file prices it: the same statement issued N times as N calls
// and as one `batch()` of N, per driver, 20 warm-up + 200 timed each.
//
// It is a MEASUREMENT, not a budget: no wall-clock assertion goes into CI (D557 — a shared runner's
// timing is not evidence). What it does assert is the arithmetic that makes the numbers mean what the
// columns say: every timed run issued exactly the statements and the calls its shape claims, the
// warm-up is not in the sample, and the dependency-constrained grouping is computed from the request
// trace rather than typed in.
//
// Two shapes, two different ceilings:
//
//   * `separate` — N calls, each one statement. What the two pages do today.
//   * `batch` — one call carrying N statements. What a batching layer would do.
//
// The statement is a real one from the pages (`SELECT name, value FROM settings`), answered from the
// same seeded state the budget uses, so its execution cost is representative rather than a `SELECT ?`.

import { beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migration-runner";
import type { Sql, Statement, StatementResult } from "../../src/db/sql";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { DRIVERS, seed, send, signedIn } from "../helpers/page-cost";
import { resetSchema } from "../helpers/schema";
import { countingSql, type StatementCount } from "../helpers/statement-count";

/** The statement both shapes issue. A real page read, so its execution is in the measurement. */
const READ = "SELECT name, value FROM settings";

/**
 * P7.5-b's sizes: 1 is the per-call baseline the performance page's 0.8–1.5 ms was taken at; 3, 17 and
 * 30 are the sizes the two pages' dependency-constrained groups actually have (`BATCHGROUPS`), so the
 * projection multiplies measured batches instead of extrapolating from 37.
 */
const SIZES = [1, 2, 3, 4, 8, 16, 17, 30, 37] as const;
const WARMUP = 20;
const TIMED = 200;

interface Timed {
	readonly shape: "separate" | "batch";
	readonly n: number;
	readonly totalMs: number;
	readonly calls: number;
	readonly statements: number;
}

/**
 * One shape, timed. The warm-up runs first and its counts are discarded with `reset()`, so the sample
 * is exactly TIMED iterations — the instrument checks that rather than trusting the loop.
 */
const timeShape = async (counted: StatementCount, shape: "separate" | "batch", n: number): Promise<Timed> => {
	const once = async (): Promise<void> => {
		if (shape === "batch") {
			await counted.sql.batch(Array.from({ length: n }, () => ({ sql: READ })));
		} else {
			for (let i = 0; i < n; i++) await counted.sql.all({ sql: READ });
		}
	};

	for (let i = 0; i < WARMUP; i++) await once();
	// The warm-up is not a sample: everything it counted goes, and the assertions below prove the
	// sample is the timed loop and nothing else.
	counted.reset();
	const started = performance.now();
	for (let i = 0; i < TIMED; i++) await once();
	const totalMs = performance.now() - started;

	return { shape, n, totalMs, calls: counted.calls(), statements: counted.statements() };
};

/** `separate` pays a trip per statement; `batch` pays one for all of them. */
const msPerStatement = (t: Timed): number => t.totalMs / (TIMED * t.n);

describe("the timing instrument, before it is trusted", () => {
	/** A `Sql` that answers nothing: the counting arithmetic is what is under test, not a driver. */
	const nothing: Sql = {
		async all(): Promise<[]> {
			return [];
		},
		async batch(batch: readonly Statement[]): Promise<readonly StatementResult[]> {
			return batch.map(() => ({ changes: null, lastRowId: null }));
		},
	};

	it("counts a batch of n as one call and n statements", async () => {
		const counted = countingSql(nothing);
		await counted.sql.batch([{ sql: READ }, { sql: READ }, { sql: READ }]);

		expect(counted.calls()).toBe(1);
		expect(counted.statements()).toBe(3);
	});

	it("counts n separate calls as n calls", async () => {
		const counted = countingSql(nothing);
		for (let i = 0; i < 3; i++) await counted.sql.all({ sql: READ });

		expect(counted.calls()).toBe(3);
		expect(counted.statements()).toBe(3);
	});

	it("does not sample its own warm-up", async () => {
		// The timed run's counts are the timed run's: TIMED iterations of 4 statements, 4 calls each,
		// and the 20 warm-up iterations are gone. An instrument that timed the warm-up as well would
		// print 220 here and a per-statement cost 10% low.
		const counted = countingSql(nothing);
		const timed = await timeShape(counted, "separate", 4);

		expect(timed.statements).toBe(TIMED * 4);
		expect(timed.calls).toBe(TIMED * 4);
	});
});

describe("what a batch costs, per driver", () => {
	for (const driver of DRIVERS) {
		describe.skipIf(driver.skip)(driver.name, () => {
			let sql: Sql;
			beforeEach(async () => {
				sql = driver.sql();
				await resetSchema(sql);
				await runMigrations(sql);
				await seed(sql);
			});

			it(
				"times N statements as N calls and as one batch of N",
				async () => {
					const counted = countingSql(sql);
					const rows: Timed[] = [];

					for (const n of SIZES) {
						for (const shape of ["separate", "batch"] as const) {
							const timed = await timeShape(counted, shape, n);
							// The shape's arithmetic: a batch of n is one call and n statements, n calls
							// are n of each. This is the plant's guard — a loop that issued n calls in
							// the batch arm would red here, naming driver, shape and size.
							expect(
								timed.calls,
								`${driver.name} ${shape} n=${n}: the timed loop issued ${timed.calls} calls`,
							).toBe(shape === "batch" ? TIMED : TIMED * n);
							expect(
								timed.statements,
								`${driver.name} ${shape} n=${n}: the timed loop issued ${timed.statements} statements`,
							).toBe(TIMED * n);
							rows.push(timed);
						}
					}

					for (const timed of rows) {
						const label = timed.shape === "batch" ? "ms/batch" : "ms/call";
						console.log(
							`BATCHPRICE ${driver.name} ${timed.shape} n=${timed.n} ` +
								`${label}=${(timed.totalMs / TIMED).toFixed(3)} ` +
								`ms/statement=${msPerStatement(timed).toFixed(3)} ` +
								`iteration=${timed.totalMs.toFixed(1)}ms`,
						);
					}
					console.log(
						`BATCHPRICE ${driver.name} agent=${navigator.userAgent} ` +
							`node=${String((globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node ?? "n/a")}`,
					);
				},
				SLOW_TEST_MS * 4,
			);
		});
	}
});

/**
 * Which reads cannot join the batch that is open when they are issued, because a bind comes from an
 * earlier statement's rows. Declared from the source, one entry per reader — the trace tells us the
 * order and the texts; it cannot tell us where a bind came from, and guessing from values would be
 * wrong here (the uid arrives inside the session blob's JSON, not as a column of a previous row).
 */
const SESSION_READ = "SELECT data, expires_at FROM sessions WHERE id = ? AND expires_at > ?";
const WAITERS: readonly { readonly sql: string; readonly why: string }[] = [
	{
		sql: "SELECT id, password_hash, session_epoch FROM users WHERE id = ?",
		why: "src/session/store.ts:214-219 — the uid comes out of the session row",
	},
	{
		sql: "SELECT id, username, role, status, password_hash, session_epoch FROM users WHERE id = ?",
		why: "src/auth/users.ts:122 — the row is read by the session's uid",
	},
];

/** The index of the statement a read waits on, or null when its binds are available on arrival. */
const waitsOn = (trace: readonly { sql: string }[]): (number | null)[] => {
	const waiterTexts = new Set(WAITERS.map((w) => w.sql));
	let lastSession = -1;

	return trace.map((record, at) => {
		if (record.sql === SESSION_READ) {
			lastSession = at;

			return null;
		}
		if (!waiterTexts.has(record.sql) || lastSession < 0) {
			return null;
		}

		return lastSession;
	});
};

/**
 * The dependency-constrained grouping: statements are issued in order, and a batch closes when the
 * next statement's binds are not yet available — a result of a statement still open in that batch.
 * Results of a closed batch are available to every later batch, so a reader that waits on the session
 * read only splits it once.
 */
const groups = (trace: readonly { sql: string }[]): number[][] => {
	const deps = waitsOn(trace);
	const closed = new Set<number>();
	const batches: number[][] = [];
	let open: number[] = [];

	const flush = (): void => {
		for (const at of open) closed.add(at);
		batches.push(open);
		open = [];
	};

	for (let at = 0; at < trace.length; at++) {
		const dep = deps[at] ?? null;
		if (dep !== null && !closed.has(dep) && open.length > 0) flush();
		open.push(at);
	}
	if (open.length > 0) batches.push(open);

	return batches;
};

describe("the dependency-constrained grouping of the two pages", () => {
	for (const driver of DRIVERS) {
		describe.skipIf(driver.skip)(driver.name, () => {
			let sql: Sql;
			beforeEach(async () => {
				sql = driver.sql();
				await resetSchema(sql);
				await runMigrations(sql);
				await seed(sql);
			});

			it(
				"groups the reads a batching layer could merge without a dependency crossing",
				async () => {
					const counted = countingSql(sql);
					const admin = await signedIn(sql, "admin");

					for (const [request, path] of [
						["GET /", "/"],
						["GET /item/1", "/item/1"],
					] as ReadonlyArray<readonly [string, string]>) {
						counted.reset();
						const sent = await send(counted, "GET", path, { cookie: admin });
						expect(sent.status, `${request}: ${sent.text.slice(0, 200)}`).toBe(200);
						const trace = counted.trace();
						const batches = groups(trace);
						const deps = waitsOn(trace);
						const singles = batches.filter((b) => b.length === 1).length;

						console.log(
							`BATCHGROUPS ${driver.name} ${request} statements=${trace.length} ` +
								`groups=[${batches.map((b) => b.length).join(",")}] calls=${batches.length} ` +
								`edges=[${deps
									.map((d, at) => (d === null ? null : `${at}<-${d}`))
									.filter((x) => x !== null)
									.join(",")}] forced-singletons=${singles}`,
						);
						// A grouping that lost a statement would price a page nobody runs.
						expect(
							batches.flat().length,
							`${request} on ${driver.name}: the grouping dropped statements`,
						).toBe(trace.length);
					}
				},
				SLOW_TEST_MS,
			);
		});
	}
});
