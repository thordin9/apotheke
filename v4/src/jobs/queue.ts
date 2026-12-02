// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The jobs table (plan §5 Phase 5 S4, D240), v3's `modules/Core/Jobs/JobQueue.php` — 410 lines,
// 24 methods — ported onto `Sql`. The table is v3's own, migrated verbatim by v4 (`0029_jobs`, plus
// `0033`'s partial unique index), because `accepted()` reads the row back on the request path and D12
// keeps the Installation DO off that path. The DO's alarm is only the trigger (`src/jobs/trigger.ts`);
// nothing here knows about it.
//
// **What v3 read from `affectedRows()` is read back here.** v3 guarded every step with one statement and
// asked the driver how many rows it changed; `Sql`'s `changes` is `null` on the single-process backend
// by design (D26), so each step is followed by a read of the same row and the post-condition is
// asserted on the values instead. That is one more read per step and no more: the guards themselves
// (`status = 'running' AND lease_owner = ? AND attempts = ?`) are still in the statement, so a lost
// lease still changes nothing — the readback only reports it. On a backend where another worker could
// slip between the UPDATE and the read, the row it would leave is the one that says "not yours", which
// is the answer both branches want (D26's rule, and `auth/users.ts`'s `create()` for the id).
//
// **v3's `insertID()` is a readback too**, for the same reason: `enqueue()` inserts and then finds the
// row it just wrote by its own shape (`type` + `payload`, newest id), which is exactly what v3's
// `enqueueOne()` already does to answer the id of a row that was there before.
//
// The methods with no v4 subject are named where they would have been, not stubbed:
//   * v3's `claim()` is a five-row scan because several workers poll; a DO alarm asks for the work it
//     scheduled, so the scan stays (the rows are read by the ported cases directly) but nothing depends
//     on it finding a job among five.
//   * `RETRY_SECONDS` and `requeueExpiredFailure()` are carried unchanged: they are unreachable for
//     `restore.confirm` (`ONCE = 1` makes `attempts < maxAttempts` false on the first failure) and
//     reachable for every other type, which is what `JobQueueTest` exercises.

import { type Row, type Sql, statement, utcNow } from "../db/sql";

/** `JobQueue::PAYLOAD_MAX`: the encoded payload's ceiling, and it is inclusive. */
export const PAYLOAD_MAX = 65_536;
/** `JobQueue::RETRY_SECONDS`: the first retry waits this long, the second twice as long. */
export const RETRY_SECONDS = 30;
/** `JobQueue::EXPIRED_ERROR`: what a job whose last lease ran out is stored with. */
export const EXPIRED_ERROR = "The job stopped without finishing.";
/** `JobQueue::ONE_ACTIVE_TYPE`: at most one queued or running row per payload, for this type. */
export const ONE_ACTIVE_TYPE = "restore.confirm";
/** `JobQueue`'s private `TYPE`. */
export const JOB_TYPE = /^[a-z][a-z0-9_.-]{0,63}$/;
/** `JobQueue`'s private `CANDIDATES`. */
export const CANDIDATES = 5;

/** v3's `InvalidArgumentException`: a caller's mistake, never a client's (no user sentence). */
export class JobArgumentError extends Error {}

/** `Core\Jobs\JobFailed`: terminal; the message is shown to the client. */
export class JobFailed extends Error {}

/** `Core\Jobs\JobInterrupted`: the worker was asked to stop; the row goes back to `queued`. */
export class JobInterrupted extends Error {}

/** `Core\Jobs\JobLeaseLost`: another worker owns this attempt; touch nothing. */
export class JobLeaseLost extends Error {}

/** `Core\Jobs\Job`: one row of the jobs table, as the queue read it. */
export interface Job {
	readonly id: number;
	readonly type: string;
	readonly status: string;
	readonly payload: Record<string, unknown>;
	readonly checkpoint: Record<string, unknown> | null;
	readonly result: Record<string, unknown> | null;
	readonly error: string | null;
	readonly attempts: number;
	readonly maxAttempts: number;
	readonly actor: string | null;
	readonly leaseOwner: string | null;
}

/** `Job::view()`: the six fields `GET /api/v1/jobs/{id}` shows, in v3's order. */
export const view = (job: Job): Record<string, unknown> => {
	const c = job.checkpoint;
	const progress =
		Number.isInteger(c?.done) && Number.isInteger(c?.total)
			? { done: c?.done as number, total: c?.total as number }
			: null;
	return {
		id: job.id,
		type: job.type,
		status: job.status,
		progress,
		result: job.result,
		error: job.error,
	};
};

/** `JobQueue::encode()`: PHP's `JSON_THROW_ON_ERROR|JSON_UNESCAPED_UNICODE|JSON_UNESCAPED_SLASHES`. */
export const encode = (value: Record<string, unknown>): string => JSON.stringify(value);

/** `JobQueue::decode()`: null stays null, anything unreadable is `[]`. */
export const decode = (json: unknown): Record<string, unknown> | null => {
	if (json === null || json === undefined) {
		return null;
	}
	try {
		const value = JSON.parse(String(json)) as unknown;
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
};

/** Canonical JSON, so two objects written by different paths compare by value (v3's `==`). */
const canonical = (value: unknown): string => {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value) ?? "null";
	}
	if (Array.isArray(value)) {
		return `[${value.map(canonical).join(",")}]`;
	}
	const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	);
	return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(",")}}`;
};

const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

/** `JobQueue::job()`: one row as a `Job`. */
const jobOf = (row: Row): Job => ({
	id: Number(row.id),
	type: String(row.type),
	status: String(row.status),
	payload: decode(row.payload) ?? {},
	checkpoint: decode(row.checkpoint),
	result: decode(row.result),
	error: row.error === null || row.error === undefined ? null : String(row.error),
	attempts: Number(row.attempts),
	maxAttempts: Number(row.max_attempts),
	actor: row.actor === null || row.actor === undefined ? null : String(row.actor),
	leaseOwner: row.lease_owner === null || row.lease_owner === undefined ? null : String(row.lease_owner),
});

export interface JobQueueOptions {
	/** "Now" in Unix seconds; v3's `Clock`. */
	readonly now?: () => number;
	/** The lease a claim takes, in seconds: v3's `Config\Services::jobQueue()` uses 300. */
	readonly leaseSeconds?: number;
}

/**
 * The jobs table. One guarded statement per step (v3's rule, and the reason D1 needs no transaction
 * across a step), each followed by a read of the row it wrote — see the header.
 */
export class JobQueue {
	private readonly now: () => number;
	private readonly leaseSeconds: number;

	constructor(
		private readonly sql: Sql,
		options: JobQueueOptions = {},
	) {
		this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
		this.leaseSeconds = options.leaseSeconds ?? 300;
	}

	/** `JobQueue::enqueue()`: a queued row, and its id. */
	async enqueue(
		type: string,
		payload: Record<string, unknown>,
		actor: string | null = null,
		maxAttempts = 3,
		runAfter: string | null = null,
	): Promise<number> {
		if (!JOB_TYPE.test(type)) {
			throw new JobArgumentError(`Job type must match ${JOB_TYPE.source}.`);
		}
		if (maxAttempts < 1) {
			throw new JobArgumentError("A job needs at least one attempt.");
		}
		const json = encode(payload);
		if (json.length > PAYLOAD_MAX) {
			throw new JobArgumentError(`Job payload is over ${PAYLOAD_MAX} bytes.`);
		}
		const now = this.at(0);
		const run = runAfter ?? now;
		if (type === ONE_ACTIVE_TYPE) {
			return await this.enqueueOne(type, json, maxAttempts, actor, run, now);
		}
		await this.sql.batch([
			statement(
				"INSERT INTO jobs (type, status, payload, attempts, max_attempts, actor, run_after, created_at, updated_at) VALUES (?, 'queued', ?, 0, ?, ?, ?, ?, ?)",
				[type, json, maxAttempts, actor, run, now, now],
			),
		]);
		const rows = await this.sql.all(
			statement("SELECT id FROM jobs WHERE type = ? AND payload = ? ORDER BY id DESC LIMIT 1", [type, json]),
		);
		const id = rows[0]?.id;
		if (id === undefined || id === null) {
			throw new JobArgumentError("The job could not be queued.");
		}
		return Number(id);
	}

	/**
	 * `JobQueue::enqueueOne()`: one statement, insert only when no row holds this payload. The partial
	 * unique index (`0033`) is what makes two concurrent inserts one row; a refusal from it is answered
	 * with the row that won, which is the same rule v3 reads after `affectedRows()`.
	 */
	private async enqueueOne(
		type: string,
		json: string,
		maxAttempts: number,
		actor: string | null,
		run: string,
		now: string,
	): Promise<number> {
		try {
			await this.sql.batch([
				statement(
					`INSERT INTO jobs (type, status, payload, attempts, max_attempts, actor, run_after, created_at, updated_at)
					 SELECT v.type, 'queued', v.payload, 0, v.max_attempts, v.actor, v.run_after, v.created_at, v.updated_at
					 FROM (SELECT ? AS type, ? AS payload, ? AS max_attempts, ? AS actor, ? AS run_after, ? AS created_at, ? AS updated_at) v
					 WHERE NOT EXISTS (
						SELECT 1 FROM jobs WHERE type = v.type AND payload = v.payload AND (
							status IN ('queued', 'running') OR (status = 'failed' AND error = ? AND result IS NULL)
						)
					 )`,
					[type, json, maxAttempts, actor, run, now, now, EXPIRED_ERROR],
				),
			]);
		} catch (error) {
			const existing = await this.holdingEncoded(type, json);
			if (existing !== null) {
				return existing.id;
			}
			throw error;
		}
		const holding = await this.holdingEncoded(type, json);
		if (holding !== null) {
			return holding.id;
		}
		throw new JobArgumentError("The job could not be queued.");
	}

	/** `JobQueue::find()`. */
	async find(id: number): Promise<Job | null> {
		const rows = await this.sql.all(statement("SELECT * FROM jobs WHERE id = ?", [id]));
		const row = rows[0];
		return row === undefined ? null : jobOf(row);
	}

	/** `JobQueue::active()`: the queued or running row of this type with exactly this payload. */
	async active(type: string, payload: Record<string, unknown>): Promise<Job | null> {
		return await this.activeEncoded(type, encode(payload));
	}

	private async activeEncoded(type: string, json: string): Promise<Job | null> {
		return await this.holdingEncoded(type, json, false);
	}

	/**
	 * `JobQueue::holdingEncoded()`: queued, running, or a `restore.confirm` row a lease expiry failed
	 * before its result was stored. That last branch is what stops a crashed confirm from spawning a
	 * second job on the next request, and it is the line S4 most needs to keep.
	 */
	private async holdingEncoded(type: string, json: string, includeExpired = true): Promise<Job | null> {
		let sql = "SELECT * FROM jobs WHERE type = ? AND payload = ? AND (status IN ('queued', 'running')";
		const binds: unknown[] = [type, json];
		if (includeExpired && type === ONE_ACTIVE_TYPE) {
			sql += " OR (status = 'failed' AND error = ? AND result IS NULL)";
			binds.push(EXPIRED_ERROR);
		}
		const rows = await this.sql.all(statement(`${sql}) ORDER BY id LIMIT 1`, binds));
		const row = rows[0];
		return row === undefined ? null : jobOf(row);
	}

	/** `JobQueue::needsReconcile()`: running rows past their lease, and expiry failures with no result. */
	async needsReconcile(type: string): Promise<Job[]> {
		const now = this.at(0);
		const rows = await this.sql.all(
			statement(
				"SELECT * FROM jobs WHERE type = ? AND result IS NULL AND ((status = 'running' AND lease_until < ?) OR (status = 'failed' AND error = ?)) ORDER BY id",
				[type, now, EXPIRED_ERROR],
			),
		);
		return rows.map(jobOf);
	}

	/**
	 * `JobQueue::replaceWithOutcome()`: copy a finished outcome onto this attempt. A lease-expiry
	 * failure is replaced; a row that is already done is left as it is.
	 */
	async replaceWithOutcome(
		job: Job,
		error: string | null,
		result: Record<string, unknown> | null,
	): Promise<Job> {
		const now = this.at(0);
		if (result !== null) {
			await this.sql.batch([
				statement(
					"UPDATE jobs SET status = 'done', result = ?, error = NULL, lease_owner = NULL, lease_until = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND attempts = ? AND result IS NULL AND (status = 'running' OR (status = 'failed' AND error = ?))",
					[encode(result), now, now, job.id, job.attempts, EXPIRED_ERROR],
				),
			]);
		} else if (error !== null) {
			await this.sql.batch([
				statement(
					"UPDATE jobs SET status = 'failed', error = ?, lease_owner = NULL, lease_until = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND attempts = ? AND result IS NULL AND (status = 'running' OR (status = 'failed' AND error = ?))",
					[error, now, now, job.id, job.attempts, EXPIRED_ERROR],
				),
			]);
		}
		return (await this.find(job.id)) ?? job;
	}

	/**
	 * `JobQueue::requeueExpiredLease()`: a lease that ended with no result puts the same row back on
	 * the queue. Null when the lease was renewed, the row is another attempt, or another row of this
	 * payload is already active.
	 */
	async requeueExpiredLease(job: Job): Promise<Job | null> {
		const now = this.at(0);
		await this.sql.batch([
			statement(
				"UPDATE jobs SET status = 'queued', attempts = 0, lease_owner = NULL, lease_until = NULL, error = NULL, finished_at = NULL, started_at = NULL, run_after = ?, updated_at = ? WHERE id = ? AND type = ? AND status = 'running' AND result IS NULL AND lease_until < ? AND attempts >= max_attempts",
				[now, now, job.id, ONE_ACTIVE_TYPE, now],
			),
		]);
		const after = await this.find(job.id);
		if (after !== null && after.status === "queued" && after.attempts === 0 && after.error === null) {
			return after;
		}
		return await this.requeueExpiredFailure(job, now);
	}

	/** `JobQueue::requeueExpiredFailure()`: an expiry failure of work that never stored a result. */
	private async requeueExpiredFailure(job: Job, now: string): Promise<Job | null> {
		const payload = encode(job.payload);
		await this.sql.batch([
			statement(
				"UPDATE jobs SET status = 'queued', attempts = 0, lease_owner = NULL, lease_until = NULL, error = NULL, finished_at = NULL, started_at = NULL, run_after = ?, updated_at = ? WHERE id = ? AND type = ? AND status = 'failed' AND error = ? AND result IS NULL AND NOT EXISTS (SELECT 1 FROM jobs WHERE type = ? AND payload = ? AND id <> ? AND status IN ('queued', 'running'))",
				[now, now, job.id, ONE_ACTIVE_TYPE, EXPIRED_ERROR, job.type, payload, job.id],
			),
		]);
		const after = await this.find(job.id);
		// `affectedRows() === 1` in v3: the row is the one this update wrote, which for this branch means
		// the attempt counter went back to zero. A row that was already queued by another path is not this
		// update's answer.
		return after !== null && after.status === "queued" && after.attempts === 0 && after.error === null
			? after
			: null;
	}

	/** `JobQueue::closeExpired()`: the lease ended and the upload is gone, so this attempt cannot finish. */
	async closeExpired(job: Job, error: string): Promise<Job | null> {
		const now = this.at(0);
		await this.sql.batch([
			statement(
				"UPDATE jobs SET status = 'failed', error = ?, lease_owner = NULL, lease_until = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND type = ? AND result IS NULL AND ((status = 'running' AND lease_until < ?) OR (status = 'failed' AND error = ?))",
				[error, now, now, job.id, ONE_ACTIVE_TYPE, now, EXPIRED_ERROR],
			),
		]);
		const after = await this.find(job.id);
		return after !== null && after.result === null ? after : null;
	}

	/** `JobQueue::resumeExpired()`: an expiry failure is not terminal while the upload is still in use. */
	async resumeExpired(job: Job): Promise<Job> {
		if (job.status !== "failed" || job.error !== EXPIRED_ERROR) {
			return job;
		}
		const now = this.at(0);
		const payload = encode(job.payload);
		await this.sql.batch([
			statement(
				"UPDATE jobs SET status = 'running', error = NULL, finished_at = NULL, updated_at = ? WHERE id = ? AND attempts = ? AND status = 'failed' AND error = ? AND result IS NULL AND NOT EXISTS (SELECT 1 FROM jobs WHERE type = ? AND payload = ? AND id <> ? AND status IN ('queued', 'running'))",
				[now, job.id, job.attempts, EXPIRED_ERROR, job.type, payload, job.id],
			),
		]);
		return (await this.find(job.id)) ?? job;
	}

	/**
	 * `JobQueue::claim()`: expired last attempts fail first, then the oldest due row is leased to
	 * `owner`. The blanket expiry `UPDATE` keeps `type <> ONE_ACTIVE_TYPE` (v3 `:266-268`): a restore row
	 * that died is never swept to `failed` here, because only recovery decides what happened to it.
	 */
	async claim(owner: string): Promise<Job | null> {
		const now = this.at(0);
		await this.sql.batch([
			statement(
				"UPDATE jobs SET status = 'failed', error = ?, lease_owner = NULL, lease_until = NULL, finished_at = ?, updated_at = ? WHERE status = 'running' AND lease_until < ? AND attempts >= max_attempts AND type <> ?",
				[EXPIRED_ERROR, now, now, now, ONE_ACTIVE_TYPE],
			),
		]);
		const rows = await this.sql.all(
			statement(
				`SELECT id FROM jobs WHERE (status = 'queued' AND run_after <= ?) OR (status = 'running' AND lease_until < ?) ORDER BY id LIMIT ${CANDIDATES}`,
				[now, now],
			),
		);
		for (const row of rows) {
			const job = await this.tryClaim(Number(row.id), owner);
			if (job !== null) {
				return job;
			}
		}
		return null;
	}

	/** `JobQueue::tryClaim()`: leases `id` to `owner` if it is due or its lease ran out with attempts left. */
	async tryClaim(id: number, owner: string): Promise<Job | null> {
		const now = this.at(0);
		await this.sql.batch([
			statement(
				"UPDATE jobs SET status = 'running', lease_owner = ?, lease_until = ?, attempts = attempts + 1, started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ? AND ((status = 'queued' AND run_after <= ?) OR (status = 'running' AND lease_until < ? AND attempts < max_attempts))",
				[owner, this.at(this.leaseSeconds), now, now, id, now, now],
			),
		]);
		const after = await this.find(id);
		return after !== null && after.status === "running" && after.leaseOwner === owner ? after : null;
	}

	/** `JobQueue::checkpoint()`: saves the checkpoint and renews the lease; false when the lease is gone. */
	async checkpoint(job: Job, state: Record<string, unknown>): Promise<boolean> {
		await this.sql.batch([
			statement(
				"UPDATE jobs SET checkpoint = ?, lease_until = ?, updated_at = ? WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempts = ?",
				[encode(state), this.at(this.leaseSeconds), this.at(0), job.id, String(job.leaseOwner), job.attempts],
			),
		]);
		const after = await this.find(job.id);
		return (
			after !== null &&
			after.leaseOwner === job.leaseOwner &&
			after.attempts === job.attempts &&
			same(after.checkpoint, state)
		);
	}

	/**
	 * `JobQueue::complete()`: records the result. When a later claim has already marked this attempt
	 * failed because the lease ended, that failure is replaced — the worker that finished has the result,
	 * and a failed row is not claimed again.
	 */
	async complete(job: Job, result: Record<string, unknown>): Promise<boolean> {
		const now = this.at(0);
		const encoded = encode(result);
		await this.sql.batch([
			statement(
				"UPDATE jobs SET status = 'done', result = ?, error = NULL, lease_owner = NULL, lease_until = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempts = ?",
				[encoded, now, now, job.id, String(job.leaseOwner), job.attempts],
			),
		]);
		let after = await this.find(job.id);
		if (
			after !== null &&
			after.status === "done" &&
			after.attempts === job.attempts &&
			same(after.result, result)
		) {
			return true;
		}
		await this.sql.batch([
			statement(
				"UPDATE jobs SET status = 'done', result = ?, error = NULL, lease_owner = NULL, lease_until = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND attempts = ? AND status = 'failed' AND error = ? AND result IS NULL",
				[encoded, now, now, job.id, job.attempts, EXPIRED_ERROR],
			),
		]);
		after = await this.find(job.id);
		return (
			after !== null &&
			after.status === "done" &&
			after.attempts === job.attempts &&
			same(after.result, result)
		);
	}

	/** `JobQueue::fail()`: back to the queue after a back-off when `retry` and attempts are left, else failed. */
	async fail(job: Job, error: string, retry: boolean): Promise<boolean> {
		const now = this.at(0);
		const again = retry && job.attempts < job.maxAttempts;
		const runAfter = this.at(RETRY_SECONDS * job.attempts);
		if (again) {
			await this.sql.batch([
				statement(
					"UPDATE jobs SET status = 'queued', error = ?, lease_owner = NULL, lease_until = NULL, run_after = ?, updated_at = ? WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempts = ?",
					[error, runAfter, now, job.id, String(job.leaseOwner), job.attempts],
				),
			]);
		} else {
			await this.sql.batch([
				statement(
					"UPDATE jobs SET status = 'failed', error = ?, lease_owner = NULL, lease_until = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempts = ?",
					[error, now, now, job.id, String(job.leaseOwner), job.attempts],
				),
			]);
		}
		const after = await this.find(job.id);
		if (after === null || after.attempts !== job.attempts) {
			return false;
		}
		return again
			? after.status === "queued" && after.error === error
			: after.status === "failed" && after.error === error;
	}

	/** `JobQueue::release()`: hands an interrupted job back, keeping its checkpoint and its attempt. */
	async release(job: Job): Promise<boolean> {
		await this.sql.batch([
			statement(
				"UPDATE jobs SET status = 'queued', attempts = attempts - 1, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempts = ?",
				[this.at(0), job.id, String(job.leaseOwner), job.attempts],
			),
		]);
		const after = await this.find(job.id);
		return after !== null && after.status === "queued" && after.attempts === job.attempts - 1;
	}

	/**
	 * `JobQueue::prune()`: deletes jobs that finished more than `days` ago; returns how many. v3 asked
	 * the driver; here the rows are counted before and after the delete. v3 has no caller for this and
	 * v4 adds none (D241) — it is ported because `JobQueueTest:250` pins it.
	 */
	async prune(days: number): Promise<number> {
		const before = this.at(-86_400 * days);
		const count = async (): Promise<number> => {
			const rows = await this.sql.all(
				statement("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('done', 'failed') AND finished_at < ?", [
					before,
				]),
			);
			return Number(rows[0]?.n ?? 0);
		};
		const total = await count();
		if (total === 0) {
			return 0;
		}
		await this.sql.batch([
			statement("DELETE FROM jobs WHERE status IN ('done', 'failed') AND finished_at < ?", [before]),
		]);
		return total - (await count());
	}

	/** `JobQueue::at()`: `gmdate('Y-m-d H:i:s', clock->unix() + $offset)`. */
	private at(offset: number): string {
		return utcNow(new Date((this.now() + offset) * 1000));
	}
}
