// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The restore.confirm job (plan §5 Phase 5 S4, D228/D240/D242) against v3's own case file
// `tests/Modules/Backup/RestoreConfirmJobTest.php` — one case per method carried, **named after it**:
//
//   :67  testAConnectionStaysSynchronousAndABatchDatabaseIsAJob
//   :76  testTheJobRestoresOnceAndASecondRunDoesNot
//   :99  testACrashAfterApplyingDoesNotRestoreAgain
//   :120 testASecondWorkerDoesNotClaimTheRunningJob
//   :133 testTheSameUploadIsNotQueuedTwice
//   :148 testAnExpiredClaimKeepsTheFinishedResult
//   :173 testAnExpiredMissingUploadIsTerminal
//   :203 testARemoteConfirmRunsOnceThroughTheProductionBridge
//   :223 testACrashAfterTheManifestIsRestoredIsRecordedOnTheJob
//   :253 testAnExpiryFailureIsNotASecondJob
//   :268 testAnExpiryFailureOfAReadyUploadIsQueuedAgain
//   :289 testADeadClaimBeforeApplyingCanBeTakenOver
//   :343 testALiveWorkerKeepsTheJobAfterTheLeaseClockMoves
//   :379 testATerminalJobIsNotGivenAnotherResult
//   :407 testTheRestoreJobIndexKeepsTheOldestDuplicateAndSurvivesARollback
//
// **`asynchronous()` is v4's answer, not v3's signature.** v3's case passes a `ConnectionExecutor`, a
// `LocalBatchExecutor` and `null`; v4's `Sql` has no `connection()` (D228), so the property is asserted
// on the interface (there is no such member) and on the function (it answers true) rather than on three
// executors v4 does not have.
//
// **The oracle, and where each case's rows come from.** `:203` is v4's own shape of "through the
// production bridge": every case here goes through `R2Blobs` — v4's store *is* R2, there is no local
// disk branch to compare with — and `:203` and `:76` restore v3's real archive
// (`php-restore-finish.json`'s `good`, made by `Backups::create()` over S2's catalogue) through S3d's
// `restore()`, reading the rows back. The protocol cases use a counting closure in the restore's place,
// exactly as v3's `:99`, `:148` and the recovery cases do (their assertion is the manifest, not the rows).

import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { restore } from "../../src/backup/restore-apply";
import { INTERRUPTED, manifestKey, NOT_FOUND, RestoreUploads } from "../../src/backup/restores";
import type { ZipSource } from "../../src/backup/zip-read";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { KNOWN_VERSIONS, MIGRATIONS } from "../../src/db/migrations";
import { type Sql, statement } from "../../src/db/sql";
import { EXPIRED_ERROR, JobLeaseLost, JobQueue, view } from "../../src/jobs/queue";
import { RestoreConfirmRecovery } from "../../src/jobs/recovery";
import {
	asynchronous,
	type ConfirmDependencies,
	ONCE,
	payload,
	resultOf,
	run as runConfirm,
	TYPE,
} from "../../src/jobs/restore-confirm";
import { JobContext, JobRunner } from "../../src/jobs/runner";
import { columnsOf } from "../../src/jobs/trigger";
import { type Blobs, INSTALLATION_ID, R2Blobs } from "../../src/platform/blobs";
import { loadConfig } from "../../src/platform/config";
import { Secrets } from "../../src/platform/secrets";
import fixture from "../fixtures/php-restore-finish.json";
import { MemoryBlobs } from "../helpers/blobs";

const ZIPS = fixture.zips as unknown as Readonly<Record<string, string>>;
const bytesOf = (name: string): Uint8Array => new Uint8Array(Buffer.from(ZIPS[name] as string, "base64"));

let n = 0;
const database = async (): Promise<Sql> => {
	n += 1;
	const sql = durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s4-confirm-${n}`)) as unknown as InstallationStub,
	);
	await runMigrations(sql);
	return sql;
};

const bucket = (): Blobs => {
	n += 1;
	return new R2Blobs(env.BLOBS, `${INSTALLATION_ID}-s4-confirm-${n}`);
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

const store = (over: { now?: () => number } = {}): { uploads: RestoreUploads; blobs: Blobs } => {
	const blobs = bucket();
	const uploads = new RestoreUploads(blobs, {
		chunkBytes: 1_048_576,
		maxBytes: 20 * 1_048_576,
		maxOpen: 8,
		owner: async () => "local",
		now: over.now ?? (() => Math.floor(Date.now() / 1000)),
		mtime: async (key: string) => (await blobs.head(key))?.uploadedAt ?? null,
	});
	return { uploads, blobs };
};

/** An upload of `bytes`, `finish()`ed: `ready`, and therefore confirmable. */
const ready = async (uploads: RestoreUploads, bytes: Uint8Array): Promise<string> => {
	const [id] = await uploads.create(bytes.length, null);
	await uploads.append(id, 0, bytes, bytes.length);
	await uploads.finish(id, async () => []);
	return id;
};

/** The restore the store will call: counts itself, and answers what v3's restorer answers. */
const counting = (
	answer: Record<string, unknown> = { tables: { items: 1 }, photos: 0, warnings: [], token_cleared: false },
) => {
	const calls: string[] = [];
	const deps: ConfirmDependencies = {
		uploads: undefined as unknown as RestoreUploads, // replaced per case
		restore: async (zip: ZipSource, manifest) => {
			calls.push(`${zip.size}:${manifest.fingerprint ?? ""}`);
			return answer;
		},
	};
	return { calls, deps };
};

const depsFor = (
	uploads: RestoreUploads,
	restoreFn: ConfirmDependencies["restore"],
): ConfirmDependencies => ({
	uploads,
	restore: restoreFn,
});

/** The handler + queue + runner for a case: `ONCE` attempts, recovery wired in, nothing logged. */
const worker = (sql: Sql, deps: ConfirmDependencies, at: () => number) => {
	const queue = new JobQueue(sql, { now: at });
	const recovery = new RestoreConfirmRecovery(queue, deps.uploads);
	const runner = new JobRunner(
		queue,
		{ [TYPE]: { run: (job, context) => runConfirm(job, context, deps) } },
		"worker-a",
		{
			recovery,
			log: () => {},
		},
	);
	return { queue, recovery, runner };
};

it("testAConnectionStaysSynchronousAndABatchDatabaseIsAJob", async () => {
	// v4 has no `connection()` anywhere on the interface, so every backend is the batch one (D228).
	const sql = await database();
	expect("connection" in sql).toBe(false);
	expect(asynchronous()).toBe(true);
	// The type is the queue's constant, by construction (v3: `TYPE = JobQueue::ONE_ACTIVE_TYPE`).
	expect(TYPE).toBe("restore.confirm");
	expect(ONCE).toBe(1);
});

it("testTheJobRestoresOnceAndASecondRunDoesNot", async () => {
	const sql = await database();
	const { uploads } = store();
	const seen: { size: number; fingerprint: string | null }[] = [];
	const deps = depsFor(uploads, async (zip, manifest) => {
		seen.push({ size: zip.size, fingerprint: manifest.fingerprint ?? null });
		return { tables: { items: 1 }, photos: 0, warnings: [], token_cleared: false };
	});
	const id = await ready(uploads, new TextEncoder().encode("a real archive, in bytes"));
	const { queue, runner } = worker(sql, deps, clock().now);
	const job = await queue.enqueue(TYPE, payload(id, "local", false), "ada", ONCE);
	expect((await runner.runOnce())?.status).toBe("done");
	const done = await queue.find(job);
	expect(done?.checkpoint).toEqual({ done: 1, total: 1 });
	expect((await uploads.get(id)).status).toBe("restored");
	// The restore saw the whole archive and the digest `confirm()` wrote as the fingerprint before it
	// applied (N-1594) — the value v3 read with `hash_file('sha256', $zipPath)`.
	expect(seen.length).toBe(1);
	expect(seen[0]?.size).toBe("a real archive, in bytes".length);
	expect(seen[0]?.fingerprint).toMatch(/^[a-f0-9]{64}$/);

	const again = await queue.enqueue(TYPE, payload(id, "local", false), "ada", ONCE);
	expect((await runner.runOnce())?.status).toBe("done");
	expect(seen.length).toBe(1);
	expect((await queue.find(again))?.result).toEqual(done?.result);
});

it("testACrashAfterApplyingDoesNotRestoreAgain", async () => {
	const sql = await database();
	const { uploads, blobs } = store();
	const { calls } = counting();
	const deps = depsFor(uploads, async () => {
		calls.push("restored");
		return {};
	});
	const id = await ready(uploads, new TextEncoder().encode("abc"));
	// What a process killed inside the restore leaves behind: `applying` with its fingerprint, and the
	// bytes still in place (v3's `:99` writes the same state by hand).
	const raw = await blobs.get(manifestKey(id));
	const stored = JSON.parse(new TextDecoder().decode(raw as ArrayBuffer)) as Record<string, unknown>;
	await blobs.put(
		manifestKey(id),
		JSON.stringify({ ...stored, status: "applying", fingerprint: "ab".repeat(32) }),
	);
	const { queue, runner } = worker(sql, deps, clock().now);
	const jobId = await queue.enqueue(TYPE, payload(id, "local", false), "ada", ONCE);
	expect((await runner.runOnce())?.status).toBe("failed");
	expect((await queue.find(jobId))?.error).toBe(INTERRUPTED);
	expect(calls).toEqual([]);
	expect((await uploads.get(id)).status).toBe("interrupted");
});

it("testASecondWorkerDoesNotClaimTheRunningJob", async () => {
	const sql = await database();
	const { uploads } = store();
	const deps = depsFor(uploads, async () => ({}));
	const { queue } = worker(sql, deps, clock().now);
	const id = await queue.enqueue(TYPE, payload("ab".repeat(16), "local", false), "ada", ONCE);
	expect(await queue.tryClaim(id, "worker-a")).not.toBeNull();
	expect(await queue.tryClaim(id, "worker-b")).toBeNull();
	const held = await queue.find(id);
	expect([held?.leaseOwner, held?.attempts]).toEqual(["worker-a", 1]);
});

it("testTheSameUploadIsNotQueuedTwice", async () => {
	const sql = await database();
	const { uploads } = store();
	const deps = depsFor(uploads, async () => ({}));
	const { queue } = worker(sql, deps, clock().now);
	const one = payload("cd".repeat(16), "local", true);
	const first = await queue.enqueue(TYPE, one, "ada", ONCE);
	const second = await queue.enqueue(TYPE, one, "ada", ONCE);
	expect(second).toBe(first);
	const rows = await sql.all(statement("SELECT COUNT(*) AS n FROM jobs"));
	expect(Number(rows[0]?.n)).toBe(1);
});

it("testAnExpiredClaimKeepsTheFinishedResult", async () => {
	const sql = await database();
	const c = clock();
	const { uploads } = store();
	const deps = depsFor(uploads, async () => ({}));
	const { queue, recovery } = worker(sql, deps, c.now);
	const id = await queue.enqueue(TYPE, payload("ef".repeat(16), "local", false), "ada", ONCE);
	const job = await queue.claim("worker-a");
	expect(job?.id).toBe(id);
	c.set("2026-11-01 10:10:00");
	expect(await queue.claim("worker-b")).toBeNull();
	const result = { restored: true, tables: { items: 1 }, photos: 0, warnings: [], token_cleared: false };
	expect(await queue.complete(job as NonNullable<typeof job>, result)).toBe(true);
	const done = await recovery.recover(
		(await queue.find(id)) as NonNullable<Awaited<ReturnType<typeof queue.find>>>,
	);
	expect([done.status, done.result, done.error]).toEqual(["done", result, null]);
});

it("testAnExpiredMissingUploadIsTerminal", async () => {
	const sql = await database();
	const c = clock();
	const { uploads } = store();
	const deps = depsFor(uploads, async () => ({}));
	const { queue, recovery } = worker(sql, deps, c.now);
	const missing = "ab".repeat(16);
	const jobId = await queue.enqueue(TYPE, payload(missing, "local", false), "ada", ONCE);
	const job = await queue.claim("worker-a");
	expect(job).not.toBeNull();
	c.set("2026-11-01 10:05:00");
	expect(await queue.checkpoint(job as NonNullable<typeof job>, { done: 0, total: 1 })).toBe(true);
	expect(view(await recovery.recover(job as NonNullable<typeof job>))).toEqual({
		id: jobId,
		type: TYPE,
		status: "running",
		progress: { done: 0, total: 1 },
		result: null,
		error: null,
	});
	c.set("2026-11-01 10:15:00");
	const seen = view(
		await recovery.recover((await queue.find(jobId)) as NonNullable<Awaited<ReturnType<typeof queue.find>>>),
	);
	expect([seen.status, seen.error, seen.result]).toEqual(["failed", NOT_FOUND, null]);
	expect(
		await queue.complete(job as NonNullable<typeof job>, {
			restored: true,
			tables: { items: 9 },
			photos: 4,
			warnings: [],
			token_cleared: true,
		}),
	).toBe(false);
	expect(
		view(
			await recovery.recover(
				(await queue.find(jobId)) as NonNullable<Awaited<ReturnType<typeof queue.find>>>,
			),
		),
	).toEqual(seen);
	expect((await queue.find(jobId))?.result).toBeNull();
});

it("testARemoteConfirmRunsOnceThroughTheProductionBridge", async () => {
	// v4's store is R2 through `R2Blobs` in every mode, so this is the ordinary path: v3's own archive,
	// restored by S3d's `restore()`, read back row for row.
	const sql = await database();
	const { uploads } = store();
	const bytes = bytesOf("good");
	const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
	const deps = depsFor(uploads, async (zip, manifest, options) => {
		const out = await restore(
			zip,
			{
				sql,
				known: KNOWN_VERSIONS,
				columns: columnsOf(sql),
				media: { data: new MemoryBlobs(), originals: null },
				// S3f: the queued path's actor is nobody, which is v3's CLI (`restore-settings.ts`).
				settings: async () => ({
					config: loadConfig(env),
					roles: { admin: "Admin", editor: "Editor", viewer: "Viewer" },
					now: "2026-12-06 03:00:00",
					secrets: Secrets.create(undefined),
					actor: null,
				}),
			},
			{
				settings: options.settings,
				run: options.upload,
				sha256: manifest.fingerprint ?? sha,
				by: options.by,
			},
		);
		return { ...out };
	});
	const id = await ready(uploads, bytes);
	const { queue, runner } = worker(sql, deps, clock().now);
	await queue.enqueue(TYPE, payload(id, "local", false), "ada", ONCE);
	expect((await runner.runOnce())?.status).toBe("done");
	const done = await queue.find(1);
	expect(done?.status).toBe("done");
	expect((await uploads.get(id)).status).toBe("restored");
	// The rows v3's own catalogue carries (S2's fixture), read back from the target.
	const items = await sql.all(statement("SELECT name FROM items ORDER BY name"));
	expect(items.map((row) => String(row.name))).toEqual(["Mug", "Stove", "Tent"]);
	const markers = await sql.all(statement("SELECT run, sha256 FROM restore_marker"));
	expect(markers).toEqual([{ run: id, sha256: sha }]);
	// A second enqueue and a second run: the manifest says restored, so nothing is applied again.
	const count = Number((await sql.all(statement("SELECT COUNT(*) AS n FROM items")))[0]?.n);
	await queue.enqueue(TYPE, payload(id, "local", false), "ada", ONCE);
	expect((await runner.runOnce())?.status).toBe("done");
	expect(Number((await sql.all(statement("SELECT COUNT(*) AS n FROM items")))[0]?.n)).toBe(count);
});

it("testACrashAfterTheManifestIsRestoredIsRecordedOnTheJob", async () => {
	const sql = await database();
	const { uploads } = store();
	const deps = depsFor(uploads, async () => ({}));
	const id = await ready(uploads, new TextEncoder().encode("abc"));
	const { queue, recovery, runner } = worker(sql, deps, clock().now);
	const jobId = await queue.enqueue(TYPE, payload(id, "local", false), "ada", ONCE);
	const job = await queue.claim("worker-a");
	expect(job).not.toBeNull();
	// The manifest says restored with a result the job never saw (the process died after the store wrote it).
	await uploads.confirm(id, async () => ({
		tables: { items: 1 },
		photos: 0,
		warnings: [],
		token_cleared: false,
	}));
	const first = view(await recovery.recover(job as NonNullable<typeof job>));
	const second = view(
		await recovery.recover((await queue.find(jobId)) as NonNullable<Awaited<ReturnType<typeof queue.find>>>),
	);
	expect(first.status).toBe("done");
	expect(first.result).toEqual(
		resultOf({ tables: { items: 1 }, photos: 0, warnings: [], token_cleared: false }),
	);
	expect(first.error).toBeNull();
	expect(second).toEqual(first);
	// A runner with recovery wired finds nothing to do.
	expect(await runner.runOnce()).toBeNull();
	expect((await queue.find(jobId))?.status).toBe("done");
});

it("testAnExpiryFailureIsNotASecondJob", async () => {
	const sql = await database();
	const { uploads } = store();
	const deps = depsFor(uploads, async () => ({}));
	const { queue } = worker(sql, deps, clock().now);
	const one = payload("ab".repeat(16), "local", false);
	const id = await queue.enqueue(TYPE, one, "ada", ONCE);
	await sql.batch([
		statement("UPDATE jobs SET status = 'failed', error = ?, result = NULL WHERE id = ?", [
			EXPIRED_ERROR,
			id,
		]),
	]);
	expect(await queue.enqueue(TYPE, one, "ada", ONCE)).toBe(id);
	expect(Number((await sql.all(statement("SELECT COUNT(*) AS n FROM jobs")))[0]?.n)).toBe(1);
});

it("testAnExpiryFailureOfAReadyUploadIsQueuedAgain", async () => {
	const sql = await database();
	const { uploads } = store();
	const deps = depsFor(uploads, async () => ({}));
	const { queue, recovery } = worker(sql, deps, clock().now);
	const id = await ready(uploads, new TextEncoder().encode("abc"));
	const jobId = await queue.enqueue(TYPE, payload(id, "local", false), "ada", ONCE);
	const job = await queue.claim("worker-a");
	expect(job).not.toBeNull();
	await sql.batch([
		statement(
			"UPDATE jobs SET status = 'failed', error = ?, result = NULL, lease_owner = NULL, lease_until = NULL WHERE id = ?",
			[EXPIRED_ERROR, jobId],
		),
	]);
	const failed = await queue.find(jobId);
	const seen = view(await recovery.recover(failed as NonNullable<typeof failed>));
	expect([seen.status, seen.error, seen.result]).toEqual(["queued", null, null]);
	expect(
		await queue.complete(job as NonNullable<typeof job>, {
			restored: true,
			tables: { items: 9 },
			photos: 4,
			warnings: [],
			token_cleared: true,
		}),
	).toBe(false);
	expect((await uploads.get(id)).status).toBe("ready");
	expect(await queue.enqueue(TYPE, payload(id, "local", false), "ada", ONCE)).toBe(jobId);
});

it("testADeadClaimBeforeApplyingCanBeTakenOver", async () => {
	const sql = await database();
	const c = clock();
	const { uploads } = store();
	const deps = depsFor(uploads, async () => ({
		tables: { items: 1 },
		photos: 0,
		warnings: [],
		token_cleared: false,
	}));
	const { queue, recovery, runner } = worker(sql, deps, c.now);
	const id = await ready(uploads, new TextEncoder().encode("abc"));
	const jobId = await queue.enqueue(TYPE, payload(id, "local", false), "ada", ONCE);
	const job = await queue.claim("worker-a");
	expect(job).not.toBeNull();
	c.set("2026-11-01 10:10:00");
	const seen = view(await recovery.recover(job as NonNullable<typeof job>));
	expect([seen.status, seen.error, seen.result]).toEqual(["queued", null, null]);
	// v3's `attempts = 0`: the same row goes back on the queue without spending an attempt, which is what
	// lets a worker claim it again under `ONCE = 1`.
	expect((await queue.find(jobId))?.attempts).toBe(0);
	// The original worker wakes up and must not apply: its checkpoint is refused.
	await expect(
		runConfirm(
			job as NonNullable<typeof job>,
			new JobContext(queue, job as NonNullable<typeof job>, () => false),
			deps,
		),
	).rejects.toBeInstanceOf(JobLeaseLost);
	expect((await uploads.get(id)).status).toBe("ready");
	// The next worker takes the same row over and restores once.
	const other = new JobQueue(sql, { now: c.now });
	const runnerB = new JobRunner(
		other,
		{ [TYPE]: { run: (j, ctx) => runConfirm(j, ctx, deps) } },
		"worker-b",
		{
			recovery: new RestoreConfirmRecovery(other, uploads),
			log: () => {},
		},
	);
	expect((await runnerB.runOnce())?.status).toBe("done");
	expect((await uploads.get(id)).status).toBe("restored");
	expect((await queue.find(jobId))?.id).toBe(jobId);
	expect((await queue.find(jobId))?.status).toBe("done");
	expect(await runnerB.runOnce()).toBeNull();
	void runner;
});

it("testALiveWorkerKeepsTheJobAfterTheLeaseClockMoves", async () => {
	const sql = await database();
	const c = clock();
	const { uploads } = store();
	const deps = depsFor(uploads, async () => ({ tables: [], photos: 0, warnings: [], token_cleared: false }));
	const { queue, recovery } = worker(sql, deps, c.now);
	const id = await ready(uploads, new TextEncoder().encode("abc"));
	const jobId = await queue.enqueue(TYPE, payload(id, "local", false), "ada", ONCE);
	const job = await queue.claim("worker-a");
	expect(job).not.toBeNull();
	c.set("2026-11-01 10:10:00");
	expect(await queue.checkpoint(job as NonNullable<typeof job>, { done: 0, total: 1 })).toBe(true);
	const seen = view(await recovery.recover(job as NonNullable<typeof job>));
	expect([seen.status, seen.error]).toEqual(["running", null]);
	const other = new JobQueue(sql, { now: c.now });
	expect(await other.claim("worker-b")).toBeNull();
	expect(await queue.enqueue(TYPE, payload(id, "local", false), "ada", ONCE)).toBe(jobId);
	let ran = 0;
	await uploads.confirm(id, async () => {
		ran += 1;
		return { tables: [], photos: 0, warnings: [], token_cleared: false };
	});
	expect(ran).toBe(1);
	expect((await queue.find(jobId))?.leaseOwner).toBe("worker-a");
});

it("testATerminalJobIsNotGivenAnotherResult", async () => {
	const sql = await database();
	const { uploads } = store();
	const deps = depsFor(uploads, async () => ({}));
	const { queue, recovery } = worker(sql, deps, clock().now);
	const id = await ready(uploads, new TextEncoder().encode("abc"));
	const jobId = await queue.enqueue(TYPE, payload(id, "local", false), "ada", ONCE);
	const job = await queue.claim("worker-a");
	expect(job).not.toBeNull();
	const kept = { restored: true, tables: { items: 1 }, photos: 0, warnings: [], token_cleared: false };
	expect(await queue.complete(job as NonNullable<typeof job>, kept)).toBe(true);
	// The manifest is rewritten with a different result; the finished job keeps its own.
	await uploads.confirm(id, async () => ({
		tables: { items: 9 },
		photos: 4,
		warnings: ["no"],
		token_cleared: true,
	}));
	expect(
		(await recovery.recover((await queue.find(jobId)) as NonNullable<Awaited<ReturnType<typeof queue.find>>>))
			.result,
	).toEqual(kept);
});

it("testTheRestoreJobIndexKeepsTheOldestDuplicateAndSurvivesARollback", async () => {
	const sql = await database();
	// 0033's own plan, run over rows that predate its index — v3's case drops the index and re-runs the
	// migration, which is what "survives a rollback" means for an idempotent step.
	const step = MIGRATIONS.find((m) => m.version === "0033");
	expect(step?.plan).toBeDefined();
	if (step?.plan === undefined) {
		return;
	}
	await sql.batch([statement("DROP INDEX IF EXISTS idx_jobs_restore_confirm_active")]);
	const at = "2026-01-01 00:00:00";
	const insert = (type: string, status: string, payloadText: string): void => {
		void sql.batch([
			statement(
				"INSERT INTO jobs (type, status, payload, attempts, max_attempts, run_after, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?)",
				[type, status, payloadText, at, at, at],
			),
		]);
	};
	for (const [type, status, body] of [
		["restore.confirm", "queued", '{"upload":"aa"}'],
		["restore.confirm", "queued", '{"upload":"aa"}'],
		["restore.confirm", "running", '{"upload":"bb"}'],
		["restore.confirm", "queued", '{"upload":"bb"}'],
		["restore.confirm", "done", '{"upload":"cc"}'],
		["restore.confirm", "queued", '{"upload":"cc"}'],
		["ok", "queued", "{}"],
		["ok", "queued", "{}"],
	] as const) {
		insert(type, status, body);
	}
	// One batch, then the plan, so the inserts are settled before it reads them.
	const plan = await step.plan({ now: at, all: (text, params) => sql.all(statement(text, params)) });
	await sql.batch(plan);
	const rows = await sql.all(statement("SELECT id, type, status, payload, error FROM jobs ORDER BY id"));
	const byPayload = new Map<string, Record<string, unknown>[]>();
	for (const row of rows) {
		const key = `${String(row.type)} ${String(row.payload)}`;
		byPayload.set(key, [...(byPayload.get(key) ?? []), row]);
	}
	expect(byPayload.get('restore.confirm {"upload":"aa"}')?.map((r) => r.status)).toEqual([
		"queued",
		"failed",
	]);
	expect(byPayload.get('restore.confirm {"upload":"aa"}')?.[1]?.error).toBe(
		"This restore is already queued.",
	);
	expect(byPayload.get('restore.confirm {"upload":"bb"}')?.map((r) => r.status)).toEqual([
		"running",
		"failed",
	]);
	expect(byPayload.get('restore.confirm {"upload":"cc"}')?.map((r) => r.status)).toEqual(["done", "queued"]);
	expect(byPayload.get("ok {}")?.length).toBe(2);
	const before = JSON.stringify(rows);
	await sql.batch([statement("DROP INDEX IF EXISTS idx_jobs_restore_confirm_active")]);
	await sql.batch(plan);
	expect(
		JSON.stringify(await sql.all(statement("SELECT id, type, status, payload, error FROM jobs ORDER BY id"))),
	).toBe(before);
	await expect(
		sql.batch([
			statement(
				"INSERT INTO jobs (type, status, payload, attempts, max_attempts, run_after, created_at, updated_at) VALUES ('restore.confirm', 'queued', '{\"upload\":\"aa\"}', 1, 1, ?, ?, ?)",
				[at, at, at],
			),
		]),
	).rejects.toThrow(/UNIQUE/);
});
