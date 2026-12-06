// How many database statements a request issues, counted where the app meets the database (plan §5
// P7.1, D534). Test-side on purpose: `Sql` is the one seam every handler goes through, so a wrapper
// here measures the real path without a counter in `src` and without changing one production line.
//
// Two numbers, because the backends bill differently and v3's own budgets were two numbers (PHP's
// `RoundTripBudgetTest` pinned round trips on D1 and statements on SQLite):
//
//   * `statements()` — every statement sent, so a `batch()` of 9 counts 9. This is the number the
//     SQLite budget is stated in, and the one that grows when a page adds an N+1.
//   * `calls()` — every trip through the interface, so a `batch()` of 9 counts 1. On D1 a `batch()`
//     is one round trip (one batch call), as it is one `POST /db/execute` on rqlite and one RPC on
//     the Durable Object — this is the number the round-trip budget is stated in.
//
// What it does NOT see: anything that does not go through `Sql`. In a request there is nothing —
// `requestSql()` hands every handler, filter and the session the one `Sql` — but migrations, the
// seed and the boot gate run before a request and directly on their own driver, and a driver's
// internal retry (`RqliteSql`'s 503 budget) re-sends a statement it already counted once. Those are
// named rather than hidden; none of them is a page's cost.

import type { Row, Sql, Statement, StatementResult } from "../../src/db/sql";

export interface StatementCount {
	/** Every statement sent: a `batch()` of n adds n. */
	readonly statements: () => number;
	/** Every interface call: a `batch()` of n adds 1. */
	readonly calls: () => number;
	/** Both back to zero, for the next request. */
	readonly reset: () => void;
	/** The wrapped `Sql`: hand this to the session and the router and nothing else. */
	readonly sql: Sql;
}

/** `Sql` with two counters in front of it. `inner` is a driver, untampered. */
export const countingSql = (inner: Sql): StatementCount => {
	let statements = 0;
	let calls = 0;

	return {
		statements: () => statements,
		calls: () => calls,
		reset: () => {
			statements = 0;
			calls = 0;
		},
		sql: {
			async all(statement: Statement): Promise<Row[]> {
				statements += 1;
				calls += 1;

				return inner.all(statement);
			},
			async batch(batch: readonly Statement[]): Promise<readonly StatementResult[]> {
				// `Sql.batch()` with nothing to send never touches a backend, so it is neither a
				// statement nor a trip — the drivers return early themselves.
				if (batch.length > 0) {
					statements += batch.length;
					calls += 1;
				}

				return inner.batch(batch);
			},
		},
	};
};
