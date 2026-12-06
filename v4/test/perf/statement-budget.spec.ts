// The statement budget (plan §5 P7.1, D534): how many database statements a request issues, counted
// through a test-side wrapper around `Sql` (`test/helpers/statement-count.ts`) — no counter exists in
// `src`, so no production path changed shape to be measurable. The seeded state and `send()` live in
// `test/helpers/page-cost.ts`, because P7.5-a's headroom measurement needs the same seam.
//
// PHP's `RoundTripBudgetTest` (2 methods, retired at `5d65939e`) stated two numbers: round trips on
// D1, statements on SQLite. v4 keeps both, because they bill differently — a `batch()` of n is n
// statements but one round trip, and on rqlite a round trip is an HTTP call while on D1 rows read are
// billed. So each page is measured twice on every driver:
//
//   statements — the count a page grows by when someone adds an N+1, the number the budget is stated in;
//   calls      — the interface trips, which is what a round trip costs on every backend.
//
// THE BUDGET IS ONE NUMBER — `BUDGET` below — and the page that sets it is named here and in
// `v4/docs/statement-budget.md`. It is measured-plus-margin, not a guess: the measured maxima are in
// that document, per page per driver, with the driver each was taken on.
//
// `/healthz` is deliberately not in the table. v3 sent one round trip / three statements at it (a DB
// ping); v4 answers it before the router and touches no `Sql` at all (`src/index.ts`: "must not touch
// a database backend"), so its budget is zero by construction and proving it would prove the code
// says what the comment says. `test/health.spec.ts` already pins that it answers without a backend.
//
// What is NOT counted, and why: migrations and the seed run before a request on the driver directly
// (not through a request's `Sql`), and `RqliteSql`'s 503 retry re-sends a statement it already
// counted once. Neither is a page's cost.

import { beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migration-runner";
import type { Sql } from "../../src/db/sql";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { CSRF, cost, DRIVERS, form, seed, send, signedIn } from "../helpers/page-cost";
import { resetSchema } from "../helpers/schema";
import { countingSql } from "../helpers/statement-count";

/**
 * The budget, as ONE number: the most statements any request in the table may issue. It is the
 * measured maximum in `v4/docs/statement-budget.md` — 37, `GET /` — plus a margin of 5. A full page
 * of an accidental N+1 adds 12 and reds it, so the margin cannot hide one.
 */
const BUDGET = 42;

/**
 * The measured table, pinned exactly: what each request costs on **every** driver, statements and
 * calls. The budget above catches a page that grows on all three at once; this catches a driver
 * that stops agreeing with the other two — which is the property the document states ("identical on
 * all three drivers, which is the point of the `Sql` interface") and that nothing used to defend.
 *
 * Both numbers are asserted with `toBe`, so a drift reds naming the driver and the request, and the
 * failure prints the whole table it measured. A change here is a decision, not a re-baseline: the
 * numbers live in `v4/docs/statement-budget.md` and this constant is that table.
 */
const MEASURED: Readonly<Record<string, { readonly statements: number; readonly calls: number }>> = {
	"GET / (list)": { statements: 37, calls: 37 },
	"GET /item/1 (detail)": { statements: 24, calls: 21 },
	"POST /save (new)": { statements: 22, calls: 17 },
	"POST /save (edit)": { statements: 34, calls: 28 },
	"GET /api/v1/users (admin list)": { statements: 12, calls: 12 },
	"GET /import/5 (map)": { statements: 13, calls: 13 },
	"POST /api/v1/imports/5/commit": { statements: 35, calls: 35 },
	"GET /api/v1/me": { statements: 11, calls: 11 },
};

describe("the statement budget, measured for every page §7 names", () => {
	for (const driver of DRIVERS) {
		describe.skipIf(driver.skip)(driver.name, () => {
			/** The one `Sql` this case measures: a fresh Durable Object per case, or the bindings'. */
			let sql: Sql;
			beforeEach(async () => {
				sql = driver.sql();
				await resetSchema(sql);
				await runMigrations(sql);
				await seed(sql);
			});

			it(
				"every page stays inside the one statement budget, and inside it as round trips too",
				async () => {
					const counted = countingSql(sql);
					const admin = await signedIn(sql, "admin");

					const measured: Record<string, { statements: number; calls: number }> = {};

					measured["GET / (list)"] = await cost(
						counted,
						() => send(counted, "GET", "/", { cookie: admin }),
						200,
					);
					measured["GET /item/1 (detail)"] = await cost(
						counted,
						() => send(counted, "GET", "/item/1", { cookie: admin }),
						200,
					);
					measured["POST /save (new)"] = await cost(
						counted,
						() =>
							send(counted, "POST", "/save", {
								cookie: admin,
								csrf: CSRF,
								body: form({ name: "Budget item", quantity: "1", notes: "n", csrf: CSRF }),
								accept: "application/json",
							}),
						200,
					);
					measured["POST /save (edit)"] = await cost(
						counted,
						() =>
							send(counted, "POST", "/save", {
								cookie: admin,
								csrf: CSRF,
								body: form({ id: "1", name: "Mug, edited", quantity: "1", notes: "n", csrf: CSRF }),
								accept: "application/json",
							}),
						200,
					);
					measured["GET /api/v1/users (admin list)"] = await cost(
						counted,
						() => send(counted, "GET", "/api/v1/users", { cookie: admin }),
						200,
					);
					measured["GET /import/5 (map)"] = await cost(
						counted,
						() => send(counted, "GET", "/import/5", { cookie: admin }),
						200,
					);
					measured["POST /api/v1/imports/5/commit"] = await cost(
						counted,
						() =>
							send(counted, "POST", "/api/v1/imports/5/commit", {
								cookie: admin,
								csrf: CSRF,
								body: '{"skip_errors":true}',
								type: "application/json",
							}),
						202,
					);
					// `/api/v1/me` was one of v3's six budgeted requests and costs a session and a read.
					measured["GET /api/v1/me"] = await cost(
						counted,
						() => send(counted, "GET", "/api/v1/me", { cookie: admin }),
						200,
					);

					const report = `${driver.name} ${JSON.stringify(measured)}`;
					console.log(report);
					// The table is closed: a page added or renamed here is a decision, not a silent extra row.
					expect(Object.keys(measured).sort(), report).toEqual(Object.keys(MEASURED).sort());
					for (const [request, { statements: n, calls }] of Object.entries(measured)) {
						const pinned = MEASURED[request];
						if (pinned === undefined) {
							throw new Error(`${request} is measured but not pinned: ${report}`);
						}
						// Exact, per driver: a driver issuing one more statement than the other two reds here
						// naming both, where the ceiling alone would pass.
						expect(n, `${request} statements on ${report}`).toBe(pinned.statements);
						expect(calls, `${request} calls on ${report}`).toBe(pinned.calls);
						// And the ceiling stays: it catches a page growing on all three, where the pin would
						// only say the three moved together.
						expect(n, `${request} ${report}`).toBeLessThanOrEqual(BUDGET);
						expect(calls, `${request} ${report}`).toBeLessThanOrEqual(BUDGET);
					}
					// A fresh installation per driver — the 36-migration chain plus the seed — and three
					// drivers in one case: 1.3 s here, the class `testing.md` gives SLOW_TEST_MS to.
				},
				SLOW_TEST_MS,
			);
		});
	}
});
