// The headroom a duplicate-read cache or a batching layer could buy on the two pages that set §5's
// p95 claim (plan §5 P7.5-a, D559). This is a measurement, not a budget: it asserts only the
// invariants that make the numbers mean something, prints the table, and leaves the decision to
// whoever reads `v4/docs/performance.md`.
//
// Why these four columns (DoD 1):
//
//   * `statements` — every statement the request sent, through the same test-side wrapper P7.1's
//     budget uses (`test/helpers/statement-count.ts`), so the two documents share one instrument.
//   * `calls` — every trip through `Sql`, which is what a round trip costs on every backend.
//   * `duplicates` — statements whose SQL text was already issued earlier in the SAME request. That
//     is the OUTER bound of a duplicate-read cache's ceiling; `duplicatesExact` narrows it to
//     statements that repeat the binds too, which is what a cache could actually answer. On both
//     pages the two numbers are equal, so the text bound is not doing any work here — it is printed
//     because a page whose repeats were all different binds would make that distinction load-bearing.
//   * `batchedStatements` / `batchedCalls` — how much of the traffic already rides inside a
//     `batch()`. A batching layer's ceiling is the calls NOT already batched, merged into one, so a
//     page that already batches has nothing left to win there.
//
// The dataset is P7.1's seeded state — twelve items, the same one the budget's 37/24 were measured
// on — because the question is about those numbers. The statement count per page is row-independent
// (the list pages at a fixed size, the detail reads one item), so this is the same request the p95
// harness times at 200 items.

import { beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migration-runner";
import type { Sql, Statement, StatementResult } from "../../src/db/sql";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { DRIVERS, seed, send, signedIn } from "../helpers/page-cost";
import { resetSchema } from "../helpers/schema";
import { countingSql } from "../helpers/statement-count";

/** What one request cost, as the four ceilings plus the two counts they are stated against. */
interface Ceiling {
	readonly request: string;
	readonly statements: number;
	readonly calls: number;
	readonly distinct: number;
	readonly duplicates: number;
	readonly batchedStatements: number;
	readonly batchedCalls: number;
	/** Text repeats, and how many of those repeat the parameters too — the two different ceilings. */
	readonly duplicatesExact: number;
}

/** Each repeated SQL text in a request, with how often it ran and how often with the same params. */
const repeats = (trace: readonly { sql: string; params: readonly unknown[] }[]): unknown[] => {
	const byText = new Map<string, { times: number; exact: number }>();
	const seenExact = new Set<string>();
	for (const { sql, params } of trace) {
		const at = byText.get(sql);
		const exact = `${sql}\u0000${JSON.stringify(params)}`;
		const first = !seenExact.has(exact);
		seenExact.add(exact);
		if (at === undefined) {
			byText.set(sql, { times: 1, exact: 1 });
		} else {
			at.times += 1;
			if (first) at.exact += 1;
		}
	}

	return [...byText.entries()]
		.filter(([, n]) => n.times > 1)
		.map(([sql, n]) => ({ sql: sql.replace(/\s+/g, " ").slice(0, 90), ...n }));
};

describe("the instrument, before it is trusted", () => {
	/** A `Sql` that answers nothing: the counter's arithmetic is what is under test, not a driver. */
	const nothing: Sql = {
		async all(): Promise<[]> {
			return [];
		},
		async batch(batch: readonly Statement[]): Promise<readonly StatementResult[]> {
			return batch.map(() => ({ changes: null, lastRowId: null }));
		},
	};

	it("counts a statement repeated later in the request as one duplicate, not zero", async () => {
		const counted = countingSql(nothing);
		await counted.sql.all({ sql: "SELECT 1" });
		await counted.sql.all({ sql: "SELECT 2" });
		await counted.sql.all({ sql: "SELECT 1" });

		expect(counted.statements()).toBe(3);
		expect(counted.calls()).toBe(3);
		expect(counted.distinct()).toBe(2);
		// The plant: an instrument that only compared with the preceding statement would say 0 here.
		expect(counted.duplicates()).toBe(1);
	});

	it("counts a repeat inside one batch as a duplicate too", async () => {
		const counted = countingSql(nothing);
		await counted.sql.batch([{ sql: "SELECT 1" }, { sql: "SELECT 1" }]);

		expect(counted.statements()).toBe(2);
		expect(counted.calls()).toBe(1);
		expect(counted.distinct()).toBe(1);
		expect(counted.duplicates()).toBe(1);
		expect(counted.batchedStatements()).toBe(2);
		expect(counted.batchedCalls()).toBe(1);
	});

	it("counts a batch's statements as statements and the batch as one call", async () => {
		const counted = countingSql(nothing);
		await counted.sql.all({ sql: "SELECT 1" });
		await counted.sql.batch([{ sql: "UPDATE a" }, { sql: "UPDATE b" }]);

		expect(counted.statements()).toBe(3);
		expect(counted.calls()).toBe(2);
		expect(counted.duplicates()).toBe(0);
		expect(counted.batchedStatements()).toBe(2);
		expect(counted.batchedCalls()).toBe(1);
	});

	it("forgets the previous request on reset", async () => {
		const counted = countingSql(nothing);
		await counted.sql.all({ sql: "SELECT 1" });
		counted.reset();
		await counted.sql.all({ sql: "SELECT 1" });

		expect(counted.statements()).toBe(1);
		expect(counted.duplicates()).toBe(0);
		expect(counted.distinct()).toBe(1);
	});
});

describe("headroom on the two pages that set the p95 claim", () => {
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
				"counts the statements, the trips, the repeats and what is already batched",
				async () => {
					const counted = countingSql(sql);
					const admin = await signedIn(sql, "admin");
					const measured: Ceiling[] = [];

					for (const [request, path] of [
						["GET / (list)", "/"],
						["GET /item/1 (detail)", "/item/1"],
					] as ReadonlyArray<readonly [string, string]>) {
						counted.reset();
						const sent = await send(counted, "GET", path, { cookie: admin });
						expect(sent.status, `${request} on ${driver.name}: ${sent.text.slice(0, 200)}`).toBe(200);
						const statements = counted.statements();
						const distinct = counted.distinct();

						measured.push({
							request,
							statements,
							calls: counted.calls(),
							distinct,
							duplicates: counted.duplicates(),
							duplicatesExact: counted.duplicatesExact(),
							batchedStatements: counted.batchedStatements(),
							batchedCalls: counted.batchedCalls(),
						});
						console.log(`${driver.name} ${request} repeats ${JSON.stringify(repeats(counted.trace()))}`);

						// The invariants that make the numbers mean what the columns say.
						expect(counted.duplicates(), `${request} ${driver.name}`).toBe(statements - distinct);
						expect(counted.duplicatesExact(), `${request} ${driver.name}`).toBeLessThanOrEqual(
							counted.duplicates(),
						);
						expect(counted.batchedStatements(), `${request} ${driver.name}`).toBeLessThanOrEqual(statements);
						expect(counted.batchedCalls(), `${request} ${driver.name}`).toBeLessThanOrEqual(counted.calls());
						expect(statements, `${request} ${driver.name}`).toBeGreaterThan(0);
					}

					console.log(`${driver.name} ${JSON.stringify(measured)}`);
				},
				SLOW_TEST_MS,
			);
		});
	}
});
