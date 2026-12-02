// Citations (D168/D172): every `tests/Modules` and `modules/` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// `JobRunner` (plan §5 Phase 5 S4, D242) against v3's `tests/Modules/Core/JobRunnerTest.php` — one case
// per method carried, named after it:
//
//   :46  testARunStoresTheResult
//   :55  testAnUnknownTypeFailsWithoutARetry
//   :62  testJobFailedIsFinalAndShowsItsMessage
//   :69  testAnyOtherErrorIsRetriedAndItsMessageIsOnlyLogged
//   :80  testARetryResumesFromTheCheckpoint
//   :103 testAStopCheckpointsAndHandsTheJobBack
//   :127 testALostLeaseLeavesTheRowToItsNewOwner
//
// `:143 testWorkStopsAtItsLimits` has **no v4 subject**: `work()` is the CLI worker's polling loop
// (`php spark jobs:work`), and v4 has no CLI worker — an alarm runs one job and decides whether to ask
// for another (`trigger.ts`). `runOnce()` is the surface, and `restores-confirm.spec.ts` drives it from
// the alarm.

import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import type { Sql } from "../../src/db/sql";
import { type Job, JobFailed, JobInterrupted, JobQueue } from "../../src/jobs/queue";
import { type Handler, INTERNAL_ERROR, type JobContext, JobRunner } from "../../src/jobs/runner";

let n = 0;
const database = async (): Promise<Sql> => {
	n += 1;
	const sql = durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s4-runner-${n}`)) as unknown as InstallationStub,
	);
	await runMigrations(sql);
	return sql;
};

const clock = (start = "2026-11-01 10:00:00") => {
	let at = Date.parse(`${start.replace(" ", "T")}Z`) / 1000;
	return {
		now: () => at,
		set: (iso: string): void => {
			at = Date.parse(`${iso.replace(" ", "T")}Z`) / 1000;
		},
	};
};

const handler = (run: (job: Job, context: JobContext) => Promise<Record<string, unknown>>): Handler => ({
	run,
});

it("testARunStoresTheResult", async () => {
	const sql = await database();
	const q = new JobQueue(sql, { now: clock().now });
	const id = await q.enqueue("sum", { a: 2, b: 3 });
	const runner = new JobRunner(
		q,
		{ sum: handler(async (job) => ({ sum: Number(job.payload.a) + Number(job.payload.b) })) },
		"w1",
	);
	expect(await runner.runOnce()).toEqual({ id, type: "sum", status: "done" });
	expect([(await q.find(id))?.status, (await q.find(id))?.result]).toEqual(["done", { sum: 5 }]);
	expect(await runner.runOnce()).toBeNull();
});

it("testAnUnknownTypeFailsWithoutARetry", async () => {
	const sql = await database();
	const q = new JobQueue(sql, { now: clock().now });
	const id = await q.enqueue("nope", {});
	expect(await new JobRunner(q, {}, "w1").runOnce()).toEqual({ id, type: "nope", status: "failed" });
	expect([(await q.find(id))?.status, (await q.find(id))?.error, (await q.find(id))?.attempts]).toEqual([
		"failed",
		"Unknown job type.",
		1,
	]);
});

it("testJobFailedIsFinalAndShowsItsMessage", async () => {
	const sql = await database();
	const q = new JobQueue(sql, { now: clock().now });
	const id = await q.enqueue("a", {});
	const runner = new JobRunner(
		q,
		{
			a: handler(async () => {
				throw new JobFailed("The file is not a CSV file.");
			}),
		},
		"w1",
	);
	await runner.runOnce();
	expect([(await q.find(id))?.status, (await q.find(id))?.error]).toEqual([
		"failed",
		"The file is not a CSV file.",
	]);
});

it("testAnyOtherErrorIsRetriedAndItsMessageIsOnlyLogged", async () => {
	const sql = await database();
	const q = new JobQueue(sql, { now: clock().now });
	const id = await q.enqueue("a", {});
	const logged: string[] = [];
	const runner = new JobRunner(
		q,
		{
			a: handler(async () => {
				throw new Error("SQLSTATE[08006] host=db password=placeholder");
			}),
		},
		"w1",
		{ log: (line) => logged.push(line) },
	);
	expect((await runner.runOnce())?.status).toBe("queued");
	const job = await q.find(id);
	// Internals never reach the row an API client reads.
	expect([job?.status, job?.error]).toEqual(["queued", INTERNAL_ERROR]);
	expect(logged.length).toBe(1);
	expect(logged[0]).toContain(`job ${id} (a) attempt 1: Error: SQLSTATE[08006]`);
});

it("testARetryResumesFromTheCheckpoint", async () => {
	const sql = await database();
	const c = clock();
	const q = new JobQueue(sql, { now: c.now });
	const id = await q.enqueue("rows", { total: 4 });
	const seen: number[] = [];
	const runner = new JobRunner(
		q,
		{
			rows: handler(async (job, context) => {
				const from = Number(context.state()?.next ?? 0);
				seen.push(from);
				for (let row = from; row < Number(job.payload.total); row += 1) {
					if (row === 2 && from === 0) {
						throw new Error("connection lost");
					}
					await context.checkpoint({ next: row + 1 });
				}
				return { rows: Number(job.payload.total) };
			}),
		},
		"w1",
		{ log: () => {} },
	);
	expect((await runner.runOnce())?.status).toBe("queued");
	c.set("2026-11-01 10:00:30");
	expect((await runner.runOnce())?.status).toBe("done");
	expect(seen).toEqual([0, 2]);
	expect((await q.find(id))?.result).toEqual({ rows: 4 });
});

it("testAStopCheckpointsAndHandsTheJobBack", async () => {
	const sql = await database();
	const q = new JobQueue(sql, { now: clock().now });
	const id = await q.enqueue("long", {});
	let stop = false;
	const runner = new JobRunner(
		q,
		{
			long: handler(async (_job, context) => {
				await context.checkpoint({ step: 1 });
				if (JSON.stringify(context.state()) !== JSON.stringify({ step: 1 })) {
					throw new JobFailed("state() is not the last checkpoint");
				}
				stop = true; // SIGTERM arrives
				if (context.stopRequested()) {
					await context.checkpoint({ step: 2 });
					throw new JobInterrupted();
				}
				return {};
			}),
		},
		"w1",
		{ stop: () => stop },
	);
	expect(await runner.runOnce()).toEqual({ id, type: "long", status: "queued" });
	const job = await q.find(id);
	expect([job?.status, job?.attempts, job?.checkpoint, job?.error]).toEqual(["queued", 0, { step: 2 }, null]);
});

it("testALostLeaseLeavesTheRowToItsNewOwner", async () => {
	const sql = await database();
	const c = clock();
	const q = new JobQueue(sql, { now: c.now });
	const id = await q.enqueue("slow", {});
	const runner = new JobRunner(
		q,
		{
			slow: handler(async (_job, context) => {
				c.set("2026-11-01 10:06:00");
				await q.claim("other"); // another worker took over the expired lease
				await context.checkpoint({ n: 1 });
				return { never: true };
			}),
		},
		"w1",
	);
	expect(await runner.runOnce()).toEqual({ id, type: "slow", status: "lost" });
	const job = await q.find(id);
	expect([job?.status, job?.leaseOwner, job?.checkpoint, job?.result]).toEqual([
		"running",
		"other",
		null,
		null,
	]);
});
