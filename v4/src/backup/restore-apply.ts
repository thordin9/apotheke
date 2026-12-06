// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `Restorer`'s apply path (plan §5 Phase 5 S3d, D233) — `modules/Backup/Restorer.php:237-280`
// (`restore()`) and `:403-509` (`restoreLocked()`), with `restoreStaged()` `:1367-1421` and
// `logRestore()` `:535-561`. What this carries is the rows, the scan-driven apply and the cleanup of a
// failed restore; **the media half is S3e** and the settings half is named below.
//
// **The one path v4 has.** v3 has two row paths: one transaction (`restoreRows()` `:1308-1366`, with a
// PostgreSQL `LOCK TABLE` and a deadlock retry) and `RestoreStage` (`restoreStaged()`), which it picks
// when the database is batch-only. `Sql` is batch-only on every backend v4 ships and has no
// `begin()`/`commit()` (`src/db/sql.ts`), so `restoreRows()` has no v4 subject — the staged path is not
// a branch here, it is the restore. `restoreRows()`'s deadlock rules (`ATTEMPTS`, `CONFLICT_CODE`,
// `Restorer::CONFLICT`) and its `pgInsert()`/`pgConnection()`/`pg()`/`pgResult()` have no subject either:
// v4 has no PostgreSQL (§10), so `D1RestoreTest`'s PDO↔D1 parity comparison has no second backend (D235).
//
// **The fence, not the lock.** `restore()` takes `RestoreFence::claim()` for the whole run and gives it
// back in a `finally`, and the token is what `RestoreStage::swap()` checks as `fence` — so a restore whose
// fence was taken over commits nothing (S3c). v3's `lock()`/`openLock()`/`createLock()` (`:302-382`, 81
// lines of `flock` on `DATA_DIR/tmp/restore.lock`) have **no v4 subject** (D234): there is no shared data
// directory and no second process, and the serialiser is `RestoreStage::claim()`, ported in S3c. The
// property — one restore at a time per install — is unchanged; only its holder moved.
//
// **What is not carried, and why it is named rather than stubbed:**
//
//   * **the media** (`restorePhotos`, `restoreAttachments`, `restoreOriginals`, `linkOriginals`) is
//     `restore-media.ts` (S3e, D276) and runs here at v3's three points: photos → attachments →
//     originals **before** the rows (`:441-447`, inside the fence), and the camera-original link map
//     **after** the rows (`:471-472`). `photos` is now the count v3 returned — one per photo that passed
//     the JPEG check. What has no v4 subject is named in that file: no thumbnail is drawn (D276), so a
//     photo whose archive has no thumbnail is counted and reported once per restore; `overDecodeLimits()`
//     and the data directory's folders, modes, temp copies and links have nothing to guard or write.
//     The media are **required** of a caller (`RestoreDependencies.media`): a restore that silently
//     wrote no files would be D266's kind of default, so there is no "skip the media" branch.
//   * **the settings import** (`$this->settings->import(...)`) is carried since S3f. It was S3d's one
//     wall — `SettingsService` was Phase 1's and v4 had none — and S3d answered v3's *other* branch
//     (settings present and not permitted: v3's warning, word for word) plus a `LogicError` for a caller
//     that asked for them. `v4/src/settings/service.ts` has carried `import()` since S2.1d-d, so both
//     branches are v3's now: `Restorer` `:484-495` hands `import()` `{format:'apotheke-settings',
//     settings:$b['settings']}` with `maxBytes` null and the fence as its guard, turns each `errors`
//     entry into `Setting $k was not restored: $msg`, and carries `token_cleared` into the answer.
//     **Two things v3 does not do here, and v4 does not invent:** `ignored` (the keys nothing was done
//     with) is *not* surfaced by a restore — `Restorer` reads only `errors` and `token_cleared`; the
//     sentence "Ignored unknown or protected keys: …" belongs to `ControlPanelController::import()`
//     `:121-122`, a different caller. And the import is one `store()` — its own unit of work **after**
//     the rows' swap — carrying the fence's own `guard()` inside it, so a taken-over fence refuses the
//     settings write rather than committing half of one.
//   * **`undo_tokens`**: v4 has no undo module, so `$this->undo->prune(true, $owned)` has no subject.
//   * **`headroom()`/`fits()`** (`:895`, `:903-913`) guard v3's *transaction* path against PHP's memory
//     limit; there is no such limit in a Worker and no transaction to guard, so `fits()`'s `LengthException`
//     → `TOO_LARGE` arrives instead from `json-scan.ts`, where a value that cannot be built is refused
//     with v3's own sentence. The `507` has no hosted subject: `dbMaxBytes` is v3's `RESTORE_DB_MAX_MB`,
//     which v4 has no setting for, so the pre-flight runs only when a caller passes one.
//   * **`set_time_limit(300)`** and v3's temp copy of `backup.json`: `restore-open.ts` reads the upload
//     twice and writes no file (S3b), so `RestorerFatalCleanupTest:64` ("a fatal error while the backup is
//     read leaves no temp copy") has nothing to delete — there is no copy.
//
// **The cleanup.** v3 notes every file it creates and every folder it had to make, and removes them if
// the restore fails; with no media there is nothing to note, so what is left is the staged copies, which
// `RestoreStage::finish()` drops in a `finally` exactly as v3 does, and the fence, which is released in
// `restore()`'s `finally`. A restore that fails anywhere answers `FAILED` — "The backup could not be
// restored. Nothing was changed." — unless it failed with a `UserError` of its own, which is v3's rule.

import { UserError } from "../auth/users";
import type { Sql } from "../db/sql";
import { statement, utcNow } from "../db/sql";
import { strip } from "../log/redact";
import { LeaseDenied } from "../platform/lease";
import { openSettings, type SettingsDeps } from "../settings/service";
import { TABLES } from "./dump";
import { walkTableRows } from "./json-scan";
import { RestoreFence } from "./restore-fence";
import {
	type CreatedMedia,
	discard,
	linkOriginals,
	type MediaStores,
	restoreAttachments,
	restoreOriginals,
	restorePhotos,
	thumbsNotDrawn,
} from "./restore-media";
import { type OpenDependencies, type Opened, openArchive } from "./restore-open";
import { BUSY, LogicError, RestoreStage, type StagedTable } from "./restore-stage";
import { FAILED, ZipReader, type ZipSource } from "./zip-read";

/** `Restorer::CATALOG` and `::RESTORED_ACTION`: the activity row of a restore. */
export const CATALOG = "Whole catalog";
export const RESTORED_ACTION = "catalog_restored";

/** `Restorer`'s settings warning (`:470`), for a backup that carries settings the caller may not restore. */
export const SETTINGS_NOT_PERMITTED =
	"The settings were not restored: that needs the permission to change settings.";

export interface RestoreDependencies extends OpenDependencies {
	readonly sql: Sql;
	/** `Clock::now()`; absent: the wall clock. */
	readonly now?: () => Date;
	/** v3's `$this->log`: one line per failed restore. Absent: `console.error`, redacted. */
	readonly log?: (line: string) => void;
	/**
	 * v3's `$this->data` and `$this->originals`: the stores the media half writes. Required — see the
	 * header — because a restore that quietly wrote no files is a silent default, not a shape.
	 */
	readonly media: MediaStores;
	/**
	 * v3's `$this->settings`: `openSettings()`'s dependencies less the `sql` this restore already
	 * holds, built when — and only when — the archive carries settings this restore may import (the
	 * roles it needs are a query). `actor` answers v3's own question: the sign-in section's keys are
	 * ignored for anyone who is not an admin (SEC-M1), and on the queued path the actor is `null` —
	 * v3's command line, where a worker has no session, `CurrentUser` answers nobody and the same keys
	 * are ignored. Required rather than defaulted: a caller that forgets it cannot import settings.
	 */
	readonly settings: () => Promise<Omit<SettingsDeps, "sql">>;
}

export interface RestoreOptions {
	/** v3's `$settings`: may the backup's settings be restored? (`false` is v3's permission warning) */
	readonly settings: boolean;
	/** v3's `$run`: the upload's id, which `restore_marker` marks. Absent: random, as v3's command line. */
	readonly run?: string;
	/** v3's `$by`: the account it runs for, for the activity row. `null`: the command line, no row. */
	readonly by?: string | null;
	/** The archive's sha256, which `restore_marker` keeps for this run. */
	readonly sha256: string;
	/** v3's `RESTORE_DB_MAX_MB` in bytes; 0 or absent: no limit (`Restorer`'s `dbMaxBytes`). */
	readonly dbMaxBytes?: number;
}

/** `Restorer::restore()`'s answer. */
export interface RestoreResult {
	readonly tables: Readonly<Record<string, number>>;
	readonly photos: number;
	readonly warnings: readonly string[];
	readonly token_cleared: boolean;
}

/** 32 lowercase hex, v3's `bin2hex(random_bytes(16))`. */
const newToken = (): string => {
	const raw = crypto.getRandomValues(new Uint8Array(16));
	return [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
};

/** Where a failure happened, for the one log line (`$this->step`). */
interface Step {
	step: string;
}

/**
 * `Restorer::restore()` (`:237`): the fence, the locked restore, and the fence given back. `run` is the
 * id the swap is marked with; the upload's own lease (`?LeaseHold $upload`) has no v4 subject — the
 * upload is held by `RestoreUploads.confirm()` for the whole call, which is where v3 renewed it.
 */
export const restore = async (
	source: ZipSource,
	deps: RestoreDependencies,
	options: RestoreOptions,
): Promise<RestoreResult> => {
	const run = options.run ?? newToken();
	const fence = newToken();
	await RestoreFence.claim(deps.sql, fence);
	try {
		return await restoreLocked(source, deps, options, run, fence);
	} finally {
		await RestoreFence.release(deps.sql, fence);
	}
};

/**
 * `Restorer::restoreLocked()` (`:403`): read the archive, swap the rows in, then the steps after them —
 * the settings warning, the activity row — and v3's one failure rule.
 */
const restoreLocked = async (
	source: ZipSource,
	deps: RestoreDependencies,
	options: RestoreOptions,
	run: string,
	fence: string,
): Promise<RestoreResult> => {
	const at: Step = { step: "reading the backup" };
	try {
		// `inspect()`: the archive, `backup.json`, and the warnings — the same call `finish` makes. The
		// archive is opened once and `backup.json` is read twice: the scan, then the rows (D223's rule,
		// which is why v4 keeps no copy of the entry).
		const zip = await ZipReader.open(source);
		const opened = await openArchive(zip, { known: deps.known, columns: deps.columns });
		const warnings = [...opened.warnings];
		// Files this restore creates (removed again if it fails) and the camera-original links it will
		// write (`$created`/`$links`, `:412-413`).
		const created: CreatedMedia[] = [];
		let written = 0;
		const links = new Map<string, string>();
		const fenceNow = async (): Promise<void> => {
			const rows = await deps.sql.all(
				statement("SELECT 1 AS ok FROM restore_marker WHERE run = 'fence' AND sha256 = ?", [fence]),
			);
			if (rows.length === 0) {
				throw new LeaseDenied("The lease is held.");
			}
		};
		const media = { ...deps.media, fence: fenceNow };
		try {
			// `:441-447`, in this order, inside the fence: the files go in before the rows that name them.
			await fenceNow();
			at.step = "photos";
			const restored = await restorePhotos(zip, opened.photoFiles, media, warnings, created);
			written = restored.written;
			if (restored.notDrawn > 0) {
				warnings.push(thumbsNotDrawn(restored.notDrawn));
			}
			at.step = "attachments";
			await restoreAttachments(zip, opened.attachmentFiles, media, warnings, created);
			at.step = "camera originals";
			await restoreOriginals(zip, opened.photoFiles, media, warnings, created, links);
			at.step = "rows";
			await restoreStaged(zip, deps, options, opened, run, fence, at);
		} catch (error) {
			// `:460-461`: what this restore wrote goes again, under the fence it still holds.
			await discard(created, fenceNow);
			throw error;
		}
		// `:471-472`: one last fence, then the links — after the rows, so the pointer is only written for
		// a restore that committed, and **outside** the discard above, as v3's `linkOriginals()` is.
		await fenceNow();
		await linkOriginals(links, media, warnings);
		// `:484-495`: `is_array($b['settings']) && !$settings` is v3's warning; otherwise the import, whose
		// `errors` become warnings and whose `token_cleared` is this answer's. The fence is re-read before
		// the unit (`$this->fence()` `:486`) and asserted inside it (`$owned`), so a takeover between the
		// two refuses the write instead of committing half of one.
		let cleared = false;
		if (opened.hasSettings) {
			if (!options.settings) {
				warnings.push(SETTINGS_NOT_PERMITTED);
			} else {
				await fenceNow();
				at.step = "settings";
				const result = await openSettings({ ...(await deps.settings()), sql: deps.sql }).import(
					JSON.stringify({ format: "apotheke-settings", settings: opened.settings }),
					null,
					() => RestoreFence.guard(fence),
				);
				for (const [key, message] of Object.entries(result.errors)) {
					warnings.push(`Setting ${key} was not restored: ${message}`);
				}
				cleared = result.token_cleared;
			}
		}
		await logRestore(deps, options.by ?? null, opened.tables);
		return { tables: opened.tables, photos: written, warnings, token_cleared: cleared };
	} catch (error) {
		// v3's `restore()` `:264-266`: a lost lease is `BUSY` 409, not `FAILED`.
		const out =
			error instanceof LeaseDenied
				? new UserError(BUSY, 409)
				: error instanceof UserError
					? error
					: new UserError(FAILED, 422);
		if (out.message === FAILED) {
			logFailure(deps, at.step, error);
		}
		throw out;
	}
};

/**
 * `Restorer::restoreStaged()` (`:1367`): measured against the limit when one is given, staged under the
 * stage's lock, swapped in as one batch marked `run`, and the copies dropped however it ends.
 */
const restoreStaged = async (
	zip: ZipReader,
	deps: RestoreDependencies,
	options: RestoreOptions,
	opened: Opened,
	run: string,
	fence: string,
	at: Step,
): Promise<void> => {
	const tables = await existingTables(deps.sql);
	// v3: `$offsets[$t] >= 0 && isset($columns[$t])` — a table the document carries, with its columns.
	const restored = tables.filter((table) => opened.columns.has(table));
	const clock = deps.now;
	const stage = new RestoreStage(
		deps.sql,
		clock === undefined ? undefined : () => Math.floor(clock().getTime() / 1000),
	);
	try {
		// `RESTORE_DB_MAX_MB` (N-1703): the copies and the live rows are both there until the swap, so the
		// peak is max(live, staged) + staged. Measured from the document before anything is staged, and
		// skipped entirely when no limit is given — which is every v4 install until a caller passes one.
		const limit = options.dbMaxBytes ?? 0;
		if (limit > 0) {
			let bytes = 0;
			await walkTableRows(rowsOf(zip), { tables }, async (table, part) => {
				if (restored.includes(table)) {
					bytes += await stage.bytes(part.columns, part.rows);
				}
			});
			at.step = "size check";
			RestoreStage.preflight(await stage.liveBytes(), bytes, limit);
		}
		at.step = "staging copies";
		await stage.begin(restored);
		const staged: Record<string, StagedTable> = {};
		await walkTableRows(rowsOf(zip), { tables }, async (table, part) => {
			if (!restored.includes(table)) {
				return;
			}
			at.step = `staging ${table}`;
			staged[table] = {
				columns: part.columns,
				rows: await stage.stage(table, part.columns, part.rows),
			};
		});
		if (Object.keys(staged).length !== restored.length) {
			// The document was read twice over the same bytes, so this cannot happen; it is a bug, not a
			// refusal, because a table the walk missed would be emptied by the swap without being refilled.
			throw new LogicError("A restored table was not staged.");
		}
		const withId: string[] = [];
		for (const table of tables) {
			if ((await deps.columns(table)).includes("id")) {
				withId.push(table);
			}
		}
		at.step = "swap";
		await stage.swap(tables, staged, withId, run, options.sha256, fence);
	} finally {
		try {
			await stage.finish();
		} catch {
			// the sweep drops the copies, and the lock expires (`RestoreStage::LEASE`)
		}
	}
};

/** `Backups::tables()` filtered by `tableExists()`: the carried tables this database has. */
const existingTables = async (sql: Sql): Promise<string[]> => {
	const rows = await sql.all(
		statement("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!'"),
	);
	const have = new Set(rows.map((row) => String(row.name)));
	return TABLES.filter((table) => have.has(table));
};

/**
 * `backup.json` as the walker takes it: the entry's bytes, decompressed and crc-checked by
 * `zip-read.ts`. A fresh generator per pass, because the restore reads it twice.
 */
const rowsOf = (zip: ZipReader): AsyncIterable<Uint8Array> => {
	const entry = zip.entry("backup.json");
	if (entry === undefined) {
		// `ZipReader.open()` refused an archive without it; this is the type narrowing.
		throw new UserError("This is not an Apotheke backup (backup.json is missing).", 422);
	}
	return zip.entryBytes(entry);
};

/**
 * `Restorer::logRestore()` (`:535`): the activity row of a restore that went in for an account — after the
 * swap, because the history is one of the replaced tables. Best effort: the restore stands without it.
 */
const logRestore = async (
	deps: RestoreDependencies,
	by: string | null,
	tables: Readonly<Record<string, number>>,
): Promise<void> => {
	if (by === null) {
		return;
	}
	try {
		const exists = await deps.sql.all(
			statement("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'activity'"),
		);
		if (exists.length === 0) {
			return;
		}
		const details = JSON.stringify({ items: Number(tables.items ?? 0) });
		await deps.sql.batch([
			statement(
				"INSERT INTO activity (item_id, item_name, action, details, created_at, actor) VALUES (NULL, ?, ?, ?, ?, ?)",
				[CATALOG, RESTORED_ACTION, details, utcNow(deps.now?.() ?? new Date()), by],
			),
		]);
	} catch {
		// The catalog is already replaced; a missing history row does not undo that.
	}
};

/**
 * `Restorer::logFailure()` (`:510`): one line for a restore that failed — its step, and the class of each
 * cause. v3 also kept a driver's own diagnostic when it matched a fixed shape (`SQLITE_…`, `Error: …`);
 * v4 keeps **class names only**, so no driver text can reach the log whatever backend is behind `Sql`.
 */
const logFailure = (deps: RestoreDependencies, step: string, error: unknown): void => {
	const causes: string[] = [];
	let cursor: unknown = error;
	while (cursor instanceof Error && causes.length < 4) {
		causes.push(cursor.constructor.name);
		cursor = cursor.cause;
	}
	const line = `[apotheke] restore failed at ${step}${causes.length === 0 ? "" : `: ${causes.join(" <- ")}`}`;
	if (deps.log === undefined) {
		console.error(strip(line));
		return;
	}
	try {
		deps.log(line);
	} catch {
		// Best effort: a log that cannot be written does not change the restore's answer.
	}
};
