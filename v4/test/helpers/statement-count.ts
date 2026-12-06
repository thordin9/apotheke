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
// The trace below is the same wrapper keeping what it saw, for P7.5-a's headroom measurement: the
// statements whose SQL text repeats one already issued in the same request (the most a
// duplicate-read cache could remove), and how much of the traffic is already inside a `batch()`
// (where a batching layer has nothing left to win). It is a record of the requests as they were
// made, not a second count: `statements()` and `calls()` read the same two integers they always did.
//
// What it does NOT see: anything that does not go through `Sql`. In a request there is nothing —
// `requestSql()` hands every handler, filter and the session the one `Sql` — but migrations, the
// seed and the boot gate run before a request and directly on their own driver, and a driver's
// internal retry (`RqliteSql`'s 503 budget) re-sends a statement it already counted once. Those are
// named rather than hidden; none of them is a page's cost.

import type { Row, Sql, Statement, StatementResult } from "../../src/db/sql";

/** One statement as it crossed the seam: its SQL text, and whether it rode inside a `batch()`. */
export interface StatementRecord {
	readonly sql: string;
	readonly params: readonly unknown[];
	readonly batched: boolean;
}

export interface StatementCount {
	/** Every statement sent: a `batch()` of n adds n. */
	readonly statements: () => number;
	/** Every interface call: a `batch()` of n adds 1. */
	readonly calls: () => number;
	/** Both back to zero, for the next request. */
	readonly reset: () => void;
	/** Every statement in issue order. */
	readonly trace: () => readonly StatementRecord[];
	/** Statements whose SQL text was already issued earlier in the same request. */
	readonly duplicates: () => number;
	/** Statements whose SQL text AND parameters repeat an earlier one: what a cache could answer. */
	readonly duplicatesExact: () => number;
	/** Distinct SQL texts in the request. `duplicates() === statements() - distinct()`. */
	readonly distinct: () => number;
	/** Statements that rode inside a `batch()`. */
	readonly batchedStatements: () => number;
	/** `batch()` calls. Their statements are already paid for; the trips are lower. */
	readonly batchedCalls: () => number;
	/** The wrapped `Sql`: hand this to the session and the router and nothing else. */
	readonly sql: Sql;
}

/** `Sql` with two counters in front of it. `inner` is a driver, untampered. */
export const countingSql = (inner: Sql): StatementCount => {
	let statements = 0;
	let calls = 0;
	let batchedStatements = 0;
	let batchedCalls = 0;
	let records: StatementRecord[] = [];
	const seen = new Set<string>();
	const seenExact = new Set<string>();
	let duplicates = 0;
	let duplicatesExact = 0;

	const issue = (sql: string, params: readonly unknown[], batched: boolean): void => {
		const exact = `${sql}\u0000${JSON.stringify(params)}`;
		records.push({ sql, params, batched });
		if (seen.has(sql)) {
			duplicates += 1;
		} else {
			seen.add(sql);
		}
		if (seenExact.has(exact)) {
			duplicatesExact += 1;
		} else {
			seenExact.add(exact);
		}
	};

	return {
		statements: () => statements,
		calls: () => calls,
		reset: () => {
			statements = 0;
			calls = 0;
			batchedStatements = 0;
			batchedCalls = 0;
			records = [];
			seen.clear();
			seenExact.clear();
			duplicates = 0;
			duplicatesExact = 0;
		},
		trace: () => records,
		duplicates: () => duplicates,
		duplicatesExact: () => duplicatesExact,
		distinct: () => seen.size,
		batchedStatements: () => batchedStatements,
		batchedCalls: () => batchedCalls,
		sql: {
			async all(statement: Statement): Promise<Row[]> {
				statements += 1;
				calls += 1;
				issue(statement.sql, statement.params ?? [], false);

				return inner.all(statement);
			},
			async batch(batch: readonly Statement[]): Promise<readonly StatementResult[]> {
				// `Sql.batch()` with nothing to send never touches a backend, so it is neither a
				// statement nor a trip — the drivers return early themselves.
				if (batch.length > 0) {
					statements += batch.length;
					calls += 1;
					batchedStatements += batch.length;
					batchedCalls += 1;
					for (const s of batch) {
						issue(s.sql, s.params ?? [], true);
					}
				}

				return inner.batch(batch);
			},
		},
	};
};
