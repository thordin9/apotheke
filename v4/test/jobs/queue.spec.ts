// Citations (D168/D172): every `tests/Modules` and `modules/` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// `JobQueue` (plan §5 Phase 5 S4, D240) against v3's own case file
// `tests/Modules/Core/JobQueueTest.php` — one case per method carried, **named after it**:
//
//   :49  testEnqueueStoresAQueuedJob
//   :73  testEnqueueRefusesABadTypeOrAPayloadOverTheLimit
//   :80  testThePayloadLimitIsInclusive
//   :90  testClaimTakesTheOldestDueJobOnce
//   :107 testOnlyOneWorkerWinsAClaim
//   :119 testAnExpiredLeaseIsTakenOverAndTheOldOwnerLosesIt
//   :142 testOwnerAndAttemptBothGuardTheLease
//   :162 testAJobWhoseLastAttemptExpiredFails
//   :175 testAnExpiredLastAttemptIsNotClaimedEvenDirectly
//   :186 testTheRetryWaitGrowsWithEachAttempt
//   :198 testCheckpointCompleteAndFail
//   :235 testReleaseHandsTheJobBackWithoutUsingAnAttempt
//   :250 testPruneDeletesOnlyOldFinishedJobs
//
// **Two of v3's cases have no v4 subject, named rather than skipped:**
//   * `:267 testEveryStatementStaysWithinD1Limits` reads `JobQueue.php` and greps it for `BEGIN`/`COMMIT`.
//     v4's queue is TypeScript over an interface with no transaction at all (`src/db/sql.ts:5-7`), so the
//     property is the interface's rather than a file's; the equivalent assertion would grep the source,
//     and a Worker cannot read its own source at runtime.
//   * v3 runs every case twice, on `sqlite` and `pgsql` (`drivers()`). v4 is SQLite-only (§10), so each
//     case runs as the one provider that exists here.
//
// **`testOnlyOneWorkerWinsAClaim` is carried, not dropped.** v3's case is two `tryClaim()` calls on two
// connections, the second *after* the first returned — a sequential double claim, not a race — and v4
// expresses it exactly: the second call sees `status = 'running'` and refuses. Nothing there needs a
// second process, which is what the direction assumed.
//
// `RETRY_SECONDS` and the back-off are carried and exercised (`:186`) because they are live for every
// job type but `restore.confirm`; `ONCE = 1` is what makes them unreachable for *that* type, and
// `restore-confirm.spec.ts` pins that instead.

import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { type Sql, statement, utcNow } from "../../src/db/sql";
import { EXPIRED_ERROR, JobArgumentError, JobQueue, PAYLOAD_MAX } from "../../src/jobs/queue";

let n = 0;
const database = async (): Promise<Sql> => {
	n += 1;
	const sql = durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s4-queue-${n}`)) as unknown as InstallationStub,
	);
	await runMigrations(sql);
	return sql;
};

/** v3's `putenv('APOTHEKE_CLOCK=…')`: one clock a case can move. */
const clock = (start = "2026-11-01 10:00:00") => {
	let at = Date.parse(`${start.replace(" ", "T")}Z`) / 1000;
	return {
		now: () => at,
		set: (iso: string): void => {
			at = Date.parse(`${iso.replace(" ", "T")}Z`) / 1000;
		},
	};
};

const times = async (sql: Sql, id: number, ...cols: string[]): Promise<Record<string, string | null>> => {
	const rows = await sql.all(statement(`SELECT ${cols.join(", ")} FROM jobs WHERE id = ?`, [id]));
	const row = rows[0] ?? {};
	const out: Record<string, string | null> = {};
	for (const col of cols) {
		out[col] = row[col] === null || row[col] === undefined ? null : String(row[col]);
	}
	return out;
};

const T0 = "2026-11-01 10:00:00";

it("testEnqueueStoresAQueuedJob", async () => {
	const sql = await database();
	const q = new JobQueue(sql, { now: clock().now });
	const id = await q.enqueue("import.commit", { import_id: 7, name: "Café" }, "ada");
	const job = await q.find(id);
	expect(
		job === null
			? null
			: [job.id, job.type, job.status, job.payload, job.checkpoint, job.attempts, job.maxAttempts, job.actor],
	).toEqual([id, "import.commit", "queued", { import_id: 7, name: "Café" }, null, 0, 3, "ada"]);
	expect(await times(sql, id, "created_at", "updated_at", "run_after")).toEqual({
		created_at: T0,
		updated_at: T0,
		run_after: T0,
	});
	expect(await q.find(id + 1)).toBeNull();
	// v3 stored the payload as PHP encodes it: the accent is UTF-8, not `\u00e9`.
	const raw = await sql.all(statement("SELECT payload FROM jobs WHERE id = ?", [id]));
	expect(String(raw[0]?.payload)).toBe('{"import_id":7,"name":"Café"}');
});

it("testEnqueueRefusesABadTypeOrAPayloadOverTheLimit", async () => {
	const sql = await database();
	const q = new JobQueue(sql, { now: clock().now });
	const bad: readonly [string, Record<string, unknown>][] = [
		["", {}],
		["Import", {}],
		["import commit", {}],
		["a".repeat(65), {}],
		["import.commit", { x: "a".repeat(PAYLOAD_MAX) }],
	];
	for (const [type, payload] of bad) {
		await expect(q.enqueue(type, payload), JSON.stringify(type).slice(0, 20)).rejects.toBeInstanceOf(
			JobArgumentError,
		);
	}
	await expect(q.enqueue("a", {}, null, 0)).rejects.toThrow("A job needs at least one attempt.");
	expect(await q.enqueue("a", {}, null, 1)).toBe(1);
});

it("testThePayloadLimitIsInclusive", async () => {
	const sql = await database();
	const q = new JobQueue(sql, { now: clock().now });
	const fill = PAYLOAD_MAX - '{"x":""}'.length;
	const id = await q.enqueue("a", { x: "a".repeat(fill) });
	expect(String((await q.find(id))?.payload.x).length).toBe(fill);
	expect((await q.find(await q.enqueue("a".repeat(64), {})))?.type).toBe("a".repeat(64));
});

it("testClaimTakesTheOldestDueJobOnce", async () => {
	const sql = await database();
	const c = clock();
	const q = new JobQueue(sql, { now: c.now });
	const later = await q.enqueue("a", {}, null, 3, "2026-11-01 10:05:00");
	const first = await q.enqueue("a", { n: 1 });
	const second = await q.enqueue("a", { n: 2 });
	const job = await q.claim("w1");
	expect(job === null ? null : [job.id, job.status, job.attempts, job.leaseOwner]).toEqual([
		first,
		"running",
		1,
		"w1",
	]);
	expect(await times(sql, first, "started_at", "lease_until")).toEqual({
		started_at: T0,
		lease_until: "2026-11-01 10:05:00",
	});
	expect((await q.claim("w2"))?.id).toBe(second);
	expect(await q.claim("w3")).toBeNull();
	c.set("2026-11-01 10:05:00");
	expect((await q.claim("w3"))?.id).toBe(later);
});

it("testOnlyOneWorkerWinsAClaim", async () => {
	const sql = await database();
	const q = new JobQueue(sql, { now: clock().now });
	const id = await q.enqueue("a", {});
	expect(await q.tryClaim(id, "w1")).not.toBeNull();
	expect(await q.tryClaim(id, "w2")).toBeNull();
	expect((await q.find(id))?.leaseOwner).toBe("w1");
	expect((await q.find(id))?.attempts).toBe(1);
});

it("testAnExpiredLeaseIsTakenOverAndTheOldOwnerLosesIt", async () => {
	const sql = await database();
	const c = clock();
	const q = new JobQueue(sql, { now: c.now });
	const id = await q.enqueue("a", {});
	const old = await q.claim("w1");
	expect(old).not.toBeNull();
	if (old === null) {
		return;
	}
	c.set("2026-11-01 10:04:59");
	expect(await q.claim("w2")).toBeNull();
	c.set("2026-11-01 10:05:01");
	const fresh = await q.claim("w2");
	expect(fresh === null ? null : [fresh.id, fresh.leaseOwner, fresh.attempts]).toEqual([id, "w2", 2]);
	expect(await q.checkpoint(old, { n: 1 })).toBe(false);
	expect(await q.complete(old, {})).toBe(false);
	expect(await q.fail(old, "x", true)).toBe(false);
	expect(await q.release(old)).toBe(false);
	const row = await q.find(id);
	expect(row === null ? null : [row.status, row.leaseOwner, row.checkpoint]).toEqual(["running", "w2", null]);
});

it("testOwnerAndAttemptBothGuardTheLease", async () => {
	const sql = await database();
	const q = new JobQueue(sql, { now: clock().now });
	const id = await q.enqueue("a", {});
	const job = await q.claim("w1");
	expect(job).not.toBeNull();
	if (job === null) {
		return;
	}
	const forged = { ...job, leaseOwner: "w2", attempts: job.attempts };
	const stale = { ...job, leaseOwner: "w1", attempts: job.attempts + 1 };
	for (const [name, other] of [
		["forged owner, same attempt", forged],
		["same owner, other attempt", stale],
	] as const) {
		expect(await q.checkpoint(other, { x: 1 }), name).toBe(false);
		expect(await q.complete(other, {}), name).toBe(false);
		expect(await q.fail(other, "x", false), name).toBe(false);
		expect(await q.release(other), name).toBe(false);
	}
	const row = await q.find(id);
	expect(row === null ? null : [row.status, row.leaseOwner, row.attempts, row.checkpoint]).toEqual([
		"running",
		"w1",
		1,
		null,
	]);
	expect(await q.complete(job, {})).toBe(true);
});

it("testAJobWhoseLastAttemptExpiredFails", async () => {
	const sql = await database();
	const c = clock();
	const q = new JobQueue(sql, { now: c.now });
	const id = await q.enqueue("a", {}, null, 1);
	expect(await q.claim("w1")).not.toBeNull();
	c.set("2026-11-01 10:05:01");
	expect(await q.claim("w2")).toBeNull();
	const job = await q.find(id);
	expect(job === null ? null : [job.status, job.error, job.leaseOwner]).toEqual([
		"failed",
		EXPIRED_ERROR,
		null,
	]);
	expect(await times(sql, id, "finished_at")).toEqual({ finished_at: "2026-11-01 10:05:01" });
});

it("testAnExpiredLastAttemptIsNotClaimedEvenDirectly", async () => {
	const sql = await database();
	const c = clock();
	const q = new JobQueue(sql, { now: c.now });
	const id = await q.enqueue("a", {}, null, 1);
	expect(await q.tryClaim(id, "w1")).not.toBeNull();
	c.set("2026-11-01 10:05:01");
	expect(await q.tryClaim(id, "w2")).toBeNull();
	expect((await q.find(id))?.leaseOwner).toBe("w1");
});

it("testTheRetryWaitGrowsWithEachAttempt", async () => {
	const sql = await database();
	const c = clock();
	const q = new JobQueue(sql, { now: c.now });
	const id = await q.enqueue("a", {});
	const first = await q.claim("w");
	expect(first).not.toBeNull();
	expect(await q.fail(first as NonNullable<typeof first>, "x", true)).toBe(true);
	expect(await times(sql, id, "run_after")).toEqual({ run_after: "2026-11-01 10:00:30" });
	c.set("2026-11-01 10:00:30");
	const second = await q.claim("w");
	expect(await q.fail(second as NonNullable<typeof second>, "x", true)).toBe(true);
	expect(await times(sql, id, "run_after", "started_at")).toEqual({
		run_after: "2026-11-01 10:01:30",
		started_at: T0,
	});
});

it("testCheckpointCompleteAndFail", async () => {
	const sql = await database();
	const c = clock();
	const q = new JobQueue(sql, { now: c.now });
	const id = await q.enqueue("a", {});
	const job = await q.claim("w1");
	expect(job).not.toBeNull();
	if (job === null) {
		return;
	}
	c.set("2026-11-01 10:03:00");
	expect(await q.checkpoint(job, { row: 120 })).toBe(true);
	expect((await q.find(id))?.checkpoint).toEqual({ row: 120 });
	expect(await times(sql, id, "lease_until", "updated_at")).toEqual({
		lease_until: "2026-11-01 10:08:00",
		updated_at: "2026-11-01 10:03:00",
	});
	expect(await q.complete(job, { rows: 200 })).toBe(true);
	const done = await q.find(id);
	expect(done === null ? null : [done.status, done.result, done.leaseOwner, done.error]).toEqual([
		"done",
		{ rows: 200 },
		null,
		null,
	]);
	expect(await times(sql, id, "finished_at", "lease_until")).toEqual({
		finished_at: "2026-11-01 10:03:00",
		lease_until: null,
	});
	expect(await q.complete(job, {})).toBe(false);

	const retry = await q.enqueue("a", {}, null, 2);
	const again = await q.claim("w1");
	expect(again?.id).toBe(retry);
	expect(await q.fail(again as NonNullable<typeof again>, "Try again.", true)).toBe(true);
	const queued = await q.find(retry);
	expect(queued === null ? null : [queued.status, queued.error, queued.leaseOwner, queued.attempts]).toEqual([
		"queued",
		"Try again.",
		null,
		1,
	]);
	expect(await times(sql, retry, "run_after")).toEqual({ run_after: "2026-11-01 10:03:30" });
	expect(await q.claim("w1")).toBeNull();
	c.set("2026-11-01 10:03:30");
	const second = await q.claim("w1");
	expect(second === null ? null : [second.id, second.attempts]).toEqual([retry, 2]);
	expect(await q.fail(second as NonNullable<typeof second>, "Still broken.", true)).toBe(true);
	expect([(await q.find(retry))?.status, (await q.find(retry))?.error]).toEqual(["failed", "Still broken."]);
	expect(await times(sql, retry, "finished_at")).toEqual({ finished_at: "2026-11-01 10:03:30" });

	const final = await q.enqueue("a", {});
	const last = await q.claim("w1");
	expect(await q.fail(last as NonNullable<typeof last>, "Bad file.", false)).toBe(true);
	expect([(await q.find(final))?.status, (await q.find(final))?.attempts]).toEqual(["failed", 1]);
});

it("testReleaseHandsTheJobBackWithoutUsingAnAttempt", async () => {
	const sql = await database();
	const q = new JobQueue(sql, { now: clock().now });
	const id = await q.enqueue("a", {}, null, 1);
	const job = await q.claim("w1");
	expect(job).not.toBeNull();
	if (job === null) {
		return;
	}
	expect(await q.checkpoint(job, { row: 5 })).toBe(true);
	expect(await q.release(job)).toBe(true);
	const back = await q.find(id);
	expect(back === null ? null : [back.status, back.attempts, back.leaseOwner, back.checkpoint]).toEqual([
		"queued",
		0,
		null,
		{ row: 5 },
	]);
	const again = await q.claim("w2");
	expect(again === null ? null : [again.id, again.attempts, again.checkpoint]).toEqual([id, 1, { row: 5 }]);
});

it("testPruneDeletesOnlyOldFinishedJobs", async () => {
	const sql = await database();
	const c = clock();
	const q = new JobQueue(sql, { now: c.now });
	const old = await q.enqueue("a", {});
	expect(await q.complete((await q.claim("w")) as NonNullable<Awaited<ReturnType<typeof q.claim>>>, {})).toBe(
		true,
	);
	const oldFailed = await q.enqueue("a", {});
	expect(
		await q.fail((await q.claim("w")) as NonNullable<Awaited<ReturnType<typeof q.claim>>>, "x", false),
	).toBe(true);
	const waiting = await q.enqueue("a", {});
	c.set("2026-11-08 10:00:01");
	const recent = await q.enqueue("a", {});
	expect(await q.complete((await q.claim("w")) as NonNullable<Awaited<ReturnType<typeof q.claim>>>, {})).toBe(
		true,
	);
	expect(await q.prune(7)).toBe(2);
	expect([await q.find(old), await q.find(oldFailed)]).toEqual([null, null]);
	expect(await q.find(waiting)).not.toBeNull();
	expect(await q.find(recent)).not.toBeNull();
});

it("the enqueue readback answers the row the insert wrote", async () => {
	const sql = await database();
	const q = new JobQueue(sql, { now: clock().now });
	const first = await q.enqueue("a", { x: 1 });
	const second = await q.enqueue("a", { x: 1 });
	expect(second).not.toBe(first);
	// `utcNow` is the stored form v3 uses: `gmdate('Y-m-d H:i:s')`, never a local offset.
	expect(utcNow(new Date(Date.parse("2026-11-01T08:00:00Z")))).toBe("2026-11-01 08:00:00");
});
