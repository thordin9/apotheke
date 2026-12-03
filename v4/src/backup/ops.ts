// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The ops backup lease (plan §5 Phase 5 S6b.2, D270): v3's `modules/Backup/OpsBackups.php` (149 lines)
// — one stored backup per lifecycle job, and the `settings` row that says who is making it.
//
// The job's record is one settings row, `ops_backup_job:<id>`, outside the Control Panel's keys (never
// exported or backed up): `{"state":"running","since":…,"token":…}` while the backup is made, then
// `{"state":"done","id":…}`. A claim older than `STALE_SECONDS` (a request that died) may be taken over,
// and so that a takeover never overlaps a backup still running, that backup checks before each part
// and before its manifest that it is within `GUARD_SECONDS` of the age and still holds the claim;
// otherwise it stops and keeps nothing. A backup stored after its claim was lost is deleted again.
//
// What is **not** ported, named rather than faked (D270): `OpsBackupEndpoint`, `Filters/OpsBackupFilter`
// and `Core/Security/OpsSignature`. §5's Phase 6 says the `Ops` entrypoint calls object methods
// directly, with no `ops.internal` signature — v3 has the endpoint and the HMAC only because its app sat
// behind an edge Worker. `OpsBackupHttpTest` is dropped with that as its note. Also absent, as PHP knobs
// with no v4 subject: `@ignore_user_abort` and `set_time_limit` (a Worker is one request, and there is
// no client to hang up on it), and `units->run(..., $name)`'s third argument — v3's per-key advisory
// lock, where v4's unit is one `batch()` and the guard in it is the whole serialisation (§10.2, D228).
//
// **The claim is not built on `SettingsRepository::rewrite()`** (D268): v3's claim and settle call
// `units->run('settings', …)` directly with `$uow->assert(..., $busy)` and `$uow->write(..., 1, $busy)`,
// where `$busy` is a 409. v4's spelling of that conditional write is a guard statement
// (`src/db/guard.ts`), so each of the two units is `guard(…)` then the insert/update, run through
// `runUnit` — and because `changes` is null on the Installation object (D26), the post-condition is a
// **readback** of the row, not a statement result.
//
// The running backup's two checks (`$proceed`, `:86-96`) ride `StoredBackups::store()`'s `proceed`
// callback, which `stored.ts` runs before every part and once before the manifest — exactly where v3
// calls it (D270 corrected D259's opposite sentence). It is async here, where v3's closure was not,
// because the claim check is a read.

import { GuardFailed, guard, runUnit } from "../db/guard";
import { type Sql, type Statement, statement } from "../db/sql";
import type { Clock } from "../platform/clock";
import { type BackupManifest, KIND_EXPORT, type StoredBackups } from "./stored";

/** `OpsBackups::SETTING_PREFIX`: the one settings row a job owns, outside the Control Panel's keys. */
export const SETTING_PREFIX = "ops_backup_job:";

/** `OpsBackups::STALE_SECONDS`: a claim older than this was left by a request that died. */
export const STALE_SECONDS = 7200;

/** `OpsBackups::GUARD_SECONDS`: a backup stops when its claim is this close to `STALE_SECONDS` old. */
export const GUARD_SECONDS = 600;

/** `OpsBackups::JOB_ID`: 1–64 of `[A-Za-z0-9_-]`, and nothing else. PHP's `/D` is JS's `$` without `m`. */
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * `modules/Backup/OpsBackupError.php` (14 lines): a refusal with a machine code and its HTTP status.
 * `message` is the code and `cause` is the failure behind it, as PHP's `RuntimeException` carries its
 * `previous`.
 */
export class OpsBackupError extends Error {
	constructor(
		readonly errorCode: string,
		readonly status: number,
		cause?: unknown,
	) {
		super(errorCode, cause === undefined ? undefined : { cause });
		this.name = "OpsBackupError";
	}
}

/** `validJobId()` `:52`. */
export const validJobId = (id: unknown): id is string => typeof id === "string" && JOB_ID.test(id);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** `json_decode($row, true)` with v3's `is_array()` guard: anything else is no state at all. */
const stateOf = (text: string | null): Record<string, unknown> | null => {
	if (text === null) {
		return null;
	}
	try {
		const decoded: unknown = JSON.parse(text);
		return isRecord(decoded) ? decoded : null;
	} catch {
		return null;
	}
};

/** `bin2hex(random_bytes($n))`. */
const randomHex = (n: number): string => {
	const bytes = crypto.getRandomValues(new Uint8Array(n));
	return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** What `forJob()` answers: the backup, and whether this call made it. */
export interface OpsBackup {
	readonly backup: BackupManifest;
	readonly created: boolean;
}

/**
 * v3's `OpsBackups`: the lease over one settings row, and the backup it guards.
 *
 * The store is given, not built: `StoredBackups::store()` is the writer, and this class is the thing
 * that decides whether it may run.
 */
export class OpsBackups {
	constructor(
		private readonly sql: Sql,
		private readonly stored: StoredBackups,
		private readonly clock: Clock,
	) {}

	/** Seconds since the epoch — `$this->clock->unix()`, which v4's `Clock` does not carry. */
	private unix(): number {
		return Math.floor(this.clock.now().getTime() / 1000);
	}

	/**
	 * The backup of job `jobId`, made now if there is none yet (`:63-112`).
	 *
	 * Throws `OpsBackupError`: `bad_request` 400, `backup_in_progress` 409, `backup_gone` 410,
	 * `backup_failed` 500.
	 */
	async forJob(jobId: string): Promise<OpsBackup> {
		if (!validJobId(jobId)) {
			throw new OpsBackupError("bad_request", 400);
		}
		const name = SETTING_PREFIX + jobId;
		const row = await this.row(name);
		const state = stateOf(row);
		if (state !== null && state.state === "done" && typeof state.id === "string") {
			const backup = await this.stored.get(state.id);
			if (backup === null) {
				// The job's record names a backup that is no longer stored: gone, not remade.
				throw new OpsBackupError("backup_gone", 410);
			}
			return { backup, created: false };
		}
		if (
			row !== null &&
			state !== null &&
			state.state === "running" &&
			typeof state.since === "number" &&
			Number.isInteger(state.since) &&
			this.unix() - state.since < STALE_SECONDS
		) {
			throw new OpsBackupError("backup_in_progress", 409);
		}
		const since = this.unix();
		const claim = JSON.stringify({ state: "running", since, token: randomHex(8) });
		await this.claim(name, row, claim);
		const deadline = since + STALE_SECONDS - GUARD_SECONDS;
		// `$proceed` `:86-96`: the deadline first, then whether the claim is still ours.
		const proceed = async (): Promise<void> => {
			if (this.unix() >= deadline) {
				throw new OpsBackupError("backup_failed", 500);
			}
			if ((await this.row(name)) !== claim) {
				throw new OpsBackupError("backup_in_progress", 409);
			}
		};
		let backup: BackupManifest;
		try {
			backup = await this.stored.store(KIND_EXPORT, `job:${jobId}`, proceed);
		} catch (error) {
			// The claim goes first, then the failure: a failed attempt leaves no record and no backup.
			await this.settle(name, claim, null);
			// v3 reads `$e->getPrevious()` — the store wraps its cause, and so does `BackupFailed`.
			const lost = error instanceof Error ? error.cause : undefined;
			if (lost instanceof OpsBackupError && lost.status === 409) {
				throw lost;
			}
			throw new OpsBackupError("backup_failed", 500, error);
		}
		try {
			await this.settle(name, claim, JSON.stringify({ state: "done", id: backup.id }));
		} catch (error) {
			if (error instanceof OpsBackupError) {
				// The claim went to another request meanwhile: its backup counts, so this one is dropped.
				await this.stored.discard(backup.id);
				throw error;
			}
			throw error;
		}
		return { backup, created: true };
	}

	/**
	 * Take the job's row (`:115-127`): insert it when there was none, or replace the stale claim read as
	 * `old`. One unit: the guard first, then the write, then a readback (D26).
	 */
	private async claim(name: string, old: string | null, claim: string): Promise<void> {
		const now = this.clock.stamp();
		const statements: Statement[] =
			old === null
				? [
						// `$uow->assert('NOT EXISTS (SELECT 1 FROM settings WHERE name = ?)', …, $busy)`:
						// the complaint is a row already there, so `guard()` aborts when one is.
						guard("EXISTS (SELECT 1 FROM settings WHERE name = ?)", [name]),
						statement("INSERT INTO settings (name, value, updated_at) VALUES (?, ?, ?)", [name, claim, now]),
					]
				: [
						// `$uow->write('UPDATE … WHERE name = ? AND value = ?', …, 1, $busy)`: the same rule,
						// read as "there is no row with the name and the value we saw".
						guard("NOT EXISTS (SELECT 1 FROM settings WHERE name = ? AND value = ?)", [name, old]),
						statement("UPDATE settings SET value = ?, updated_at = ? WHERE name = ? AND value = ?", [
							claim,
							now,
							name,
							old,
						]),
					];
		await this.unit(statements);
		if ((await this.row(name)) !== claim) {
			// The guard passed and the unit committed, yet the row is not ours: another writer landed
			// between the two. v3's `minRows 1` would have seen it in the same statement; v4 cannot,
			// so it is seen here (D26's rule: read the state back).
			throw new OpsBackupError("backup_in_progress", 409);
		}
	}

	/**
	 * Record the finished backup (`done`), or drop the claim after a failure (`done` null) — only while
	 * it is ours (`:130-141`).
	 */
	private async settle(name: string, claim: string, done: string | null): Promise<void> {
		const now = this.clock.stamp();
		if (done === null) {
			// v3's `write()` here has no minimum, so a claim already taken over is simply not deleted.
			await this.unit([statement("DELETE FROM settings WHERE name = ? AND value = ?", [name, claim])]);
			return;
		}
		await this.unit([
			guard("NOT EXISTS (SELECT 1 FROM settings WHERE name = ? AND value = ?)", [name, claim]),
			statement("UPDATE settings SET value = ?, updated_at = ? WHERE name = ? AND value = ?", [
				done,
				now,
				name,
				claim,
			]),
		]);
		if ((await this.row(name)) !== done) {
			throw new OpsBackupError("backup_in_progress", 409);
		}
	}

	/** One guarded unit, with the guard's refusal read as v3's `$busy` (a 409, not a 500). */
	private async unit(statements: readonly Statement[]): Promise<void> {
		try {
			await runUnit(this.sql, statements);
		} catch (error) {
			if (error instanceof GuardFailed) {
				throw new OpsBackupError("backup_in_progress", 409, error);
			}
			throw error;
		}
	}

	/** `row()` `:143-148`: the job's settings value, or null. */
	private async row(name: string): Promise<string | null> {
		const rows = await this.sql.all({ sql: "SELECT value FROM settings WHERE name = ?", params: [name] });
		const value = rows[0]?.value;
		return typeof value === "string" ? value : null;
	}
}
