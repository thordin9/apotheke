// Citations (D168/D172): every `modules/` and `tests/Modules` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// The ops backup lease (plan §5 Phase 5 S6b.2, D270): v3's `modules/Backup/OpsBackups.php` (149
// lines) and its test `tests/Modules/Backup/OpsBackupsTest.php` (12 methods, 7 providers). The object
// is `src/backup/ops.ts`; the writers it drives (`stored.ts`, `create.ts`, `zip.ts`) are S2's and
// S6b.1's and are not changed here.
//
// One case per carried method, named after it. The five the anchor ruled **no subject**, and why:
//
//   :327 testParallelRequestsOnPostgresMakeOneBackup  Postgres-only (§10, D243): v4 never speaks it,
//        and the property it pins — two claims for one job, one backup — is `:187` here, where the
//        guard is the serialisation the advisory lock was.
//   :369 testTheEndpointAnswersASignedRequestWithTheBackupFields  }
//   :395 testTheEndpointRefusesARequestWithoutAValidSignature     }  D270: `OpsBackupEndpoint`,
//   :425 testTheEndpointIsNotThereForAPublicHost…                 }  `OpsBackupFilter` and
//   :448 testTheSignatureMatchesTheVectorTheEdgeChecks            }  `OpsSignature` have no v4
//        subject — §5's Phase 6 has the `Ops` entrypoint call object methods directly.
//
// And three things inside carried methods that are v3's but have no v4 subject, named at the case that
// would otherwise assert them:
//
//   * `settings()->export()` not naming `ops_backup_job:` (`:203`) — `SettingsService::export()` is
//     S2.1c; the property is `SETTING_PREFIX` sitting outside `CONTROL_PANEL_KEYS`-style enumeration,
//     and nothing enumerates yet.
//   * v3's `units->run(..., $name)` third argument, the per-key advisory lock — v4's unit is one
//     `batch()`, whose guard is the whole serialisation (§10.2, D228).
//   * `@ignore_user_abort` and `set_time_limit` — PHP knobs; a Worker request has neither.
//
// The clock is a mutable stub rather than `APOTHEKE_CLOCK`: the deadline and the stale window are
// read *between* the claim and the parts, and one pinned instant cannot be two (D258's lesson).

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Backups, ORIGINALS_PREFIX } from "../../src/backup/create";
import {
	GUARD_SECONDS,
	OpsBackupError,
	OpsBackups,
	SETTING_PREFIX,
	STALE_SECONDS,
	validJobId,
} from "../../src/backup/ops";
import { KIND_EXPORT, KIND_PRE_RESTORE, manifestKey, PREFIX, StoredBackups } from "../../src/backup/stored";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import type { Sql, Statement } from "../../src/db/sql";
import { type Blobs, prefixed, R2Blobs } from "../../src/platform/blobs";
import { type Clock, formatUtc } from "../../src/platform/clock";
import { loadConfig } from "../../src/platform/config";

const CONFIG = loadConfig({ CURRENCY: "EUR", TZ: "Europe/Athens" });
const START = "2026-06-01T10:00:00Z";

/* ------------------------------------------------------------------------------------------------
 * The world: one installation, one bucket prefix, a mutable clock, and the pieces `OpsBackups` drives.
 * ---------------------------------------------------------------------------------------------- */

let n = 0;

const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p5-ops-${n}`)) as unknown as InstallationStub,
	);
};

interface Mutable extends Clock {
	set(iso: string): void;
}

const mutableClock = (iso: string): Mutable => {
	let at = new Date(iso);
	return {
		now: () => new Date(at.getTime()),
		stamp: () => formatUtc(at),
		set: (next: string) => {
			at = new Date(next);
		},
	};
};

/** `new R2Blobs(..., prefix)` with one member replaced: the hook each takeover case needs. */
interface BlobsHooks {
	/** Called after `put()` stores a key whose suffix is this, once. */
	readonly after?: string;
	readonly afterPut?: () => Promise<void> | void;
	/** Called before each `put()`: throwing here is a store that cannot write. */
	readonly before?: (key: string) => Promise<void> | void;
	readonly seen?: string[];
}

const watchedBlobs = (inner: R2Blobs, hooks: BlobsHooks): Blobs => {
	let fired = false;
	return {
		get: (key) => inner.get(key),
		head: (key) => inner.head(key),
		list: (prefix) => inner.list(prefix),
		delete: (key) => inner.delete(key),
		putIf: (key, body, etag, options) => inner.putIf(key, body, etag, options),
		put: async (key, body, options) => {
			await hooks.before?.(key);
			await inner.put(key, body, options);
			hooks.seen?.push(key);
			if (!fired && hooks.after !== undefined && key.endsWith(`/${hooks.after}`)) {
				fired = true;
				await hooks.afterPut?.();
			}
		},
	};
};

/**
 * `Sql` with a hook on the first read that is not the lease's own row read — i.e. the first read
 * inside the backup. v3 wired this through `StoredBackups`' per-table callback; v4's `create()` has no
 * such seam, so the hook sits where the backup's first read is, which is the same moment: after the
 * claim, before any part.
 */
const watchedSql = (inner: Sql, then: () => Promise<void> | void): Sql => {
	let fired = false;
	return {
		all: async (statement: Statement) => {
			const rows = await inner.all(statement);
			if (!fired && !statement.sql.startsWith("SELECT value FROM settings")) {
				fired = true;
				await then();
			}
			return rows;
		},
		batch: (statements) => inner.batch(statements),
	};
};

interface World {
	readonly sql: Sql;
	readonly blobs: R2Blobs;
	readonly clock: Mutable;
	readonly store: StoredBackups;
	readonly ops: OpsBackups;
}

const world = async (
	options: { keep?: number; sql?: (inner: Sql) => Sql; blobs?: (inner: R2Blobs) => Blobs } = {},
): Promise<World> => {
	n += 1;
	const base = fresh();
	// The writer reads through the same wrapper the lease does: the hook has to see the backup's reads.
	const sql = options.sql?.(base) ?? base;
	const blobs = new R2Blobs(env.BLOBS, `ops-${n}`);
	const clock = mutableClock(START);
	const writer = new Backups({
		sql,
		blobs,
		originals: prefixed(blobs, ORIGINALS_PREFIX),
		config: CONFIG,
		clock,
		driver: "sqlite",
	});
	const store = new StoredBackups(options.blobs?.(blobs) ?? blobs, options.keep ?? 5, { writer, clock });
	return { sql: base, blobs, clock, store, ops: new OpsBackups(sql, store, clock) };
};

/** One item, so a backup has something to carry. */
const seedItem = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{
			sql: "INSERT INTO items (name, quantity, created_at, updated_at) VALUES ('Lamp', 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00')",
		},
	]);
};

const record = async (sql: Sql, job: string): Promise<string | null> => {
	const rows = await sql.all({
		sql: "SELECT value FROM settings WHERE name = ?",
		params: [SETTING_PREFIX + job],
	});
	const value = rows[0]?.value;
	return typeof value === "string" ? value : null;
};

const stateOf = async (sql: Sql, job: string): Promise<Record<string, unknown> | null> => {
	const text = await record(sql, job);
	return text === null ? null : (JSON.parse(text) as Record<string, unknown>);
};

/** Every key under `backups/` in this test's prefix, relative and sorted. */
const backupKeys = async (blobs: R2Blobs): Promise<string[]> => {
	const keys = await blobs.list(PREFIX);
	return keys.sort();
};

/** Another request takes the job's claim over, as it would after `STALE_SECONDS`. */
const takeOver = async (sql: Sql, job: string): Promise<void> => {
	const since = Math.floor(new Date(START).getTime() / 1000);
	await sql.batch([
		{
			sql: "UPDATE settings SET value = ? WHERE name = ?",
			params: [JSON.stringify({ state: "running", since, token: "other" }), SETTING_PREFIX + job],
		},
	]);
};

const refused = async (run: () => Promise<unknown>, code: string, status: number): Promise<void> => {
	const error = await run().then(
		() => null,
		(caught: unknown) => caught,
	);
	expect(error, `not refused: ${code}`).toBeInstanceOf(OpsBackupError);
	expect([(error as OpsBackupError).errorCode, (error as OpsBackupError).status]).toEqual([code, status]);
};

describe("OpsBackups", () => {
	it("testOneBackupPerJob", async () => {
		const w = await world();
		await seedItem(w.sql);

		const first = await w.ops.forJob("job-1");
		expect(first.created).toBe(true);
		expect([first.backup.kind, first.backup.by]).toEqual([KIND_EXPORT, "job:job-1"]);
		expect(first.backup.size).toBeGreaterThan(0);

		const again = await w.ops.forJob("job-1");
		expect(again.created).toBe(false);
		expect(again.backup).toEqual(first.backup);
		expect((await w.store.all()).map((m) => m.id)).toEqual([first.backup.id]);
		expect(await stateOf(w.sql, "job-1")).toEqual({ state: "done", id: first.backup.id });

		const other = await w.ops.forJob("job-2");
		expect(other.created).toBe(true);
		expect(await w.store.all()).toHaveLength(2);
	});

	it("testAJobAlreadyRunningIsInProgressUntilItIsStale", async () => {
		const w = await world();
		const since = Math.floor(new Date(START).getTime() / 1000);
		await w.sql.batch([
			{
				sql: "INSERT INTO settings (name, value, updated_at) VALUES (?, ?, '2026-06-01 10:00:00')",
				params: [SETTING_PREFIX + "job-1", JSON.stringify({ state: "running", since, token: "other" })],
			},
		]);

		w.clock.set("2026-06-01T11:59:59Z"); // 7,199 s old: still running
		await refused(() => w.ops.forJob("job-1"), "backup_in_progress", 409);
		expect(await w.store.all()).toEqual([]);
		expect((await stateOf(w.sql, "job-1"))?.token).toBe("other");

		w.clock.set("2026-06-01T12:00:00Z"); // exactly STALE_SECONDS: taken over
		const taken = await w.ops.forJob("job-1");
		expect(taken.created).toBe(true);
		expect((await stateOf(w.sql, "job-1"))?.state).toBe("done");
	});

	it("testAFailedBackupLeavesNothingAndCanBeRetried", async () => {
		// v3 blocked the data directory with a file; here the bucket refuses the first write and then
		// works, so the retry is the same job in the same world.
		let failures = 1;
		const w = await world({
			blobs: (inner) =>
				watchedBlobs(inner, {
					before: (key) => {
						if (failures > 0 && key.startsWith(PREFIX)) {
							failures -= 1;
							throw new Error("the bucket refused the write");
						}
					},
				}),
		});
		await seedItem(w.sql);

		await refused(() => w.ops.forJob("job-1"), "backup_failed", 500);
		expect(await record(w.sql, "job-1")).toBeNull();
		expect(await w.store.all()).toEqual([]);
		expect(await backupKeys(w.blobs)).toEqual([]);

		expect((await w.ops.forJob("job-1")).created).toBe(true);
		expect(await w.store.all()).toHaveLength(1);
	});

	it("testARemovedBackupIsGoneAndExportsAreNotPruned", async () => {
		const w = await world({ keep: 1 });
		await seedItem(w.sql);
		const exported = (await w.ops.forJob("job-1")).backup;

		// `keep 1` prunes the older pre-restore backup, never the export.
		await w.store.store(KIND_PRE_RESTORE, null);
		await w.store.store(KIND_PRE_RESTORE, null);
		const kinds = (await w.store.all()).map((m) => m.kind).sort();
		expect(kinds).toEqual([KIND_EXPORT, KIND_PRE_RESTORE]);

		expect((await w.ops.forJob("job-1")).created).toBe(false);

		// The manifest removed: the job's record names a backup that is no longer there.
		await w.blobs.delete(manifestKey(exported.id));
		await refused(() => w.ops.forJob("job-1"), "backup_gone", 410);
		await refused(() => w.ops.forJob("bad id"), "bad_request", 400);
	});

	it("testABackupStopsAtItsDeadline", async () => {
		expect(STALE_SECONDS - GUARD_SECONDS).toBe(7200 - 600);

		for (const [job, at] of [
			["job-late", "2026-06-01T11:50:00Z"],
			["job-in-time", "2026-06-01T11:49:59Z"],
		] as const) {
			let w: World;
			w = await world({ sql: (inner) => watchedSql(inner, () => w.clock.set(at)) });
			await seedItem(w.sql);
			if (job === "job-late") {
				await refused(() => w.ops.forJob(job), "backup_failed", 500);
				expect(await record(w.sql, job)).toBeNull();
				expect(await w.store.all()).toEqual([]);
				expect(await backupKeys(w.blobs)).toEqual([]);
			} else {
				expect((await w.ops.forJob(job)).created).toBe(true);
				expect(await w.store.all()).toHaveLength(1);
			}
		}
	});

	it("testATakenOverBackupStopsBeforeItWrites", async () => {
		let taken = false;
		const seen: string[] = [];
		let w: World;
		w = await world({
			blobs: (inner) => watchedBlobs(inner, { seen }),
			sql: (inner) =>
				watchedSql(inner, async () => {
					if (!taken) {
						taken = true;
						await takeOver(w.sql, "job-1");
					}
				}),
		});
		await seedItem(w.sql);

		await refused(() => w.ops.forJob("job-1"), "backup_in_progress", 409);
		expect(taken).toBe(true);
		expect(seen.filter((key) => key.startsWith(PREFIX))).toEqual([]);
		expect((await stateOf(w.sql, "job-1"))?.token).toBe("other");
		expect(await w.store.all()).toEqual([]);
		expect(await backupKeys(w.blobs)).toEqual([]);
	});

	it("testATakenOverBackupKeepsNoManifest", async () => {
		// Taken over after the last part and before the manifest: the manifest is never written and the
		// parts go. Taken over after the manifest, before the job is recorded: that backup is deleted.
		for (const after of ["part-00001", "manifest.json"]) {
			const seen: string[] = [];
			let w: World;
			w = await world({
				blobs: (inner) =>
					watchedBlobs(inner, {
						after,
						seen,
						afterPut: () => takeOver(w.sql, `job-${after === "part-00001" ? "parts" : "manifest"}`),
					}),
			});
			const job = after === "part-00001" ? "job-parts" : "job-manifest";
			await seedItem(w.sql);

			await refused(() => w.ops.forJob(job), "backup_in_progress", 409);
			expect((await stateOf(w.sql, job))?.token, after).toBe("other");
			expect(await w.store.all(), after).toEqual([]);
			expect(await backupKeys(w.blobs), `${after}: no part or manifest left`).toEqual([]);
			const manifests = seen.filter((key) => key.endsWith("/manifest.json"));
			expect(manifests, `${after}: the manifest is written only while the claim is held`).toHaveLength(
				after === "manifest.json" ? 1 : 0,
			);
		}
	});

	it("a claim that lands between the read and the unit is refused by the guard", async () => {
		const w = await world({
			sql: (inner) => {
				let first = true;
				return {
					all: (statement) => inner.all(statement),
					batch: async (statements) => {
						if (first) {
							first = false;
							// Another request claims the job in its own unit, before this one's lands.
							await inner.batch([
								{
									sql: "INSERT INTO settings (name, value, updated_at) VALUES (?, ?, '2026-06-01 10:00:00')",
									params: [
										SETTING_PREFIX + "job-1",
										JSON.stringify({ state: "running", since: 1, token: "other" }),
									],
								},
							]);
						}
						return inner.batch(statements);
					},
				};
			},
		});
		await seedItem(w.sql);

		await refused(() => w.ops.forJob("job-1"), "backup_in_progress", 409);
		expect((await stateOf(w.sql, "job-1"))?.token).toBe("other");
		expect(await w.store.all()).toEqual([]);
	});

	it("a claim that lands between the unit and the readback is refused by the readback", async () => {
		const w = await world({
			sql: (inner) => {
				let first = true;
				return {
					all: (statement) => inner.all(statement),
					batch: async (statements) => {
						const out = await inner.batch(statements);
						if (first) {
							first = false;
							await inner.batch([
								{
									sql: "UPDATE settings SET value = ? WHERE name = ?",
									params: [
										JSON.stringify({ state: "running", since: 1, token: "other" }),
										SETTING_PREFIX + "job-1",
									],
								},
							]);
						}
						return out;
					},
				};
			},
		});
		await seedItem(w.sql);

		await refused(() => w.ops.forJob("job-1"), "backup_in_progress", 409);
		expect((await stateOf(w.sql, "job-1"))?.token).toBe("other");
		expect(await w.store.all()).toEqual([]);
	});

	it("validJobId is v3's alphabet and length", () => {
		for (const ok of ["job-1", "A", "_", "a".repeat(64), "Job_9-z"]) {
			expect(validJobId(ok), ok).toBe(true);
		}
		for (const bad of ["", "a".repeat(65), "job 1", "../x", "job/1", "job.1", "job\n", 7, null]) {
			expect(validJobId(bad), String(bad)).toBe(false);
		}
	});
});
