// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `RestoreStage` (plan §5 Phase 5 S3c) — `modules/Backup/RestoreStage.php`, the restore on a
// batch-only database. The backup's rows go into staging copies first, in many small batches, and one
// batch then swaps them in. Only that swap changes a live table, so the restore is all or nothing even
// though it is staged in parts:
//
//   begin()   drop any leftover copies and create an empty copy of each carried table (PREFIX + table);
//   stage()   a table's rows, at most CHUNK_BYTES of JSON and CHUNK_ROWS rows per statement, each one
//             bind (`json_each`), so no statement has more than one parameter;
//   swap()    one batch: deferred foreign keys, a guard per copy that it holds every row staged, the
//             live tables emptied (children first) and filled from the copies (parents first), the
//             sequences moved past the restored ids, and the restore_marker row of this run;
//   drop()    remove the copies (after the swap, or the leftovers of a stopped restore).
//
// A restore stopped before the swap changed nothing (its copies are leftovers); one stopped after it is
// applied, and `applied()` says so from its run id (L-1700, L-1707, L-1708, L-1712, L-1713, N-1704,
// N-1710, N-1711).
//
// **What carries over unchanged and why it is not optional.** v4 is SQLite-only (§10) and every backend
// it ships is batch-only, so this is not a "hosted" branch beside a streaming one — it is the only
// restore there is. The dialect and connection branches of v3's file have no v4 subject and are named
// rather than stubbed:
//
//   * `liveBytes()`'s PostgreSQL query and its `pragma_page_count()` branch (a connection has pages;
//     `Sql` has no connection and no `PRAGMA` settings, `v4/test/sqlite.spec.ts` fact 5). What runs is
//     v3's third branch, the bytes of every value in the database's own tables.
//   * `stage()`'s `json_populate_recordset` and `swap()`'s `setval(pg_get_serial_sequence(…))`, and
//     `seq()`'s `-age(xmin)` order: PostgreSQL only. `sqlite_sequence` and `rowid` are carried, and
//     the SQLite half of v3's own test assertions is the half asserted here.
//   * the `?Closure $now` test seam is carried as `now?: () => number` (Unix seconds), the same way
//     `RestoreUploads` takes its clock; without it, the time is the database's (`datetime('now', ?)`),
//     so two instances agree (N-1711).
//   * `WriteFailed` with `BatchExecutor::GUARD_FAILED` is `GuardFailed` (`src/db/guard.ts`): the guard
//     is still `INSERT INTO uow_guard (ok) SELECT NULL WHERE …`, the engine still refuses it, and the
//     unit still rolls back whole — what changed is who recognises the failure.
//
// **One encoding delta, measured rather than assumed.** `stage()` measures a row's JSON with
// `JSON.stringify`, which leaves non-ASCII as UTF-8 and does not escape `/`; PHP's
// `JSON_UNESCAPED_UNICODE|UNESCAPED_SLASHES` does the same, but PHP's *escaping* of a non-ASCII byte
// would have been six bytes where v4 sends two. So for a row of non-ASCII notes v4's chunk counts
// fewer bytes and packs more rows per statement than v3 would have. The rule (a byte cap and a row
// cap, whichever bites first) is v3's; only the ruler is v4's JSON. It is invisible to every answer and
// is named so nobody reads a chunk count as a fixture.

import { UserError } from "../auth/users";
import { GuardFailed, guard, runUnit } from "../db/guard";
import { type Sql, type Statement, statement } from "../db/sql";
import { TABLES } from "./dump";
import { RestoreFence } from "./restore-fence";
import { FAILED } from "./zip-read";

/** Staging copies: no carried, CI4-only or SQLite/D1 reserved table starts with it. */
export const PREFIX = "apotheke_stage_";

/** JSON per staged insert, one bind (D1 allows 2 MB per value; a larger row goes alone). */
export const CHUNK_BYTES = 512 * 1024;

/** D1: the largest string, BLOB or row (2,000,000 bytes); one staged row larger than that cannot be bound. */
export const MAX_VALUE_BYTES = 2_000_000;

/**
 * One batch: the bridge's `/batch` and the Installation object's `transactionSync` set no statement
 * count or body size of their own, and D1 limits each statement, not the batch. These caps keep the
 * swap, which must be one batch, well inside the 30 s statement time and the request body.
 */
export const MAX_BATCH_STATEMENTS = 500;

export const MAX_BATCH_BYTES = 4 * 1024 * 1024;

export const ROW_TOO_LARGE =
	"A row in this backup is too large for the hosted database. Nothing was changed.";

/** Soft row cap per staged insert (N-1759): keeps a wide table's chunk under D1's 30 s request limit. */
export const CHUNK_ROWS = 1000;

/**
 * Per-table byte caps under `CHUNK_BYTES` for tables whose rows are wide (N-1759: items was the
 * tightest real-D1 stage margin). A missing key uses `CHUNK_BYTES`.
 */
export const CHUNK_BYTES_FOR: Readonly<Record<string, number>> = {
	items: 256 * 1024,
};

export const UNKNOWN_COLUMN =
	"The backup names a column the table does not have, or one column twice. Nothing was changed.";

export const TOO_LARGE =
	"This backup does not fit next to the current data within the database size limit. Nothing was changed.";

/** `Restorer::BUSY` — the sentence a takeover answers; S3d's `Restorer` reuses this constant. */
export const BUSY = "Another restore is running. Try again when it has finished.";

/** The run of the lock row in `restore_marker` (a run id is 32 hex digits, never this). */
export const LOCK = "lock";

/** Seconds the lock is held without a staged chunk (each chunk renews it; a crash frees it after this). */
export const LEASE = 120;

/** The runs `restore_marker` keeps (L-1707). */
export const KEEP = 20;

/** `outcome()`: the run's swap committed and is the last one. */
export const APPLIED = "applied";

/** `outcome()`: the run's swap committed, and a later restore has been swapped in since. */
export const REPLACED = "replaced";

/** `outcome()`: the run was never swapped in. */
export const NONE = "none";

/**
 * PHP's `LogicException`, as an error type: a misuse of this class — a table that is not carried, a
 * column name that is not a plain name, a row that is not one value per column. Nothing is refused by
 * a *user* here, so nothing is a `UserError`: the caller that meets one has a bug, and v3 said so with
 * a class the API never catches.
 */
export class LogicError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LogicError";
	}
}

/** What `swap()` needs to know about one staged table (v3's `array{columns,rows}`). */
export interface StagedTable {
	readonly columns: readonly string[];
	readonly rows: number;
}

/** A row as the backup's JSON carries it: one plain value per column. */
export type StagedRow = readonly unknown[];

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

/** `RestoreStage::copy()`: the staging copy's name. */
export const copy = (table: string): string => PREFIX + tableName(table);

/** `RestoreStage::table()`: a carried table, or a bug. */
const tableName = (table: string): string => {
	if (!TABLES.includes(table)) {
		throw new LogicError("Only carried tables are staged.");
	}
	return table;
};

/** `RestoreStage::column()`: a plain name, or a bug. */
const columnName = (column: string): string => {
	if (!/^[a-z_][a-z0-9_]{0,62}$/.test(column)) {
		throw new LogicError("A staged column name must be a plain name.");
	}
	return column;
};

/** `RestoreStage::values()`: a boolean as 1 or 0; an array or object is not a plain value. */
const values = (row: StagedRow): unknown[] => {
	const out: unknown[] = [];
	for (const value of row) {
		if (
			value !== null &&
			typeof value !== "string" &&
			typeof value !== "number" &&
			typeof value !== "boolean"
		) {
			throw new UserError(FAILED, 422);
		}
		out.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
	}
	return out;
};

/** `RestoreStage::json()`: one row's JSON, or `FAILED` for a value that will not encode. */
const json = (row: readonly unknown[]): string => {
	try {
		return JSON.stringify(row);
	} catch {
		throw new UserError(FAILED, 422);
	}
};

export class RestoreStage {
	private readonly token: string;

	/** @param now the time (a test seam, Unix seconds; absent: the database's clock) */
	constructor(
		private readonly sql: Sql,
		private readonly now?: () => number,
	) {
		const raw = crypto.getRandomValues(new Uint8Array(16));
		this.token = [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
	}

	/**
	 * Refuse before anything is staged when the copies would not fit: the live data and the copies are
	 * both there until the swap, which replaces the live rows by as many again, so the peak is
	 * max(live, staged) + staged. `limit` 0 is no limit.
	 */
	static preflight(live: number, staged: number, limit: number): void {
		if (limit > 0 && Math.max(live, staged) + staged > limit) {
			throw new UserError(TOO_LARGE, 413);
		}
	}

	/**
	 * The database's size as a batch-only database can see it: the bytes of every value in its own
	 * tables (v3's `valueBytes()`, its only branch with a v4 subject).
	 */
	async liveBytes(): Promise<number> {
		const columns = new Map<string, string[]>();
		const rows = await this.sql.all(
			statement(
				"SELECT m.name AS t, p.name AS c FROM sqlite_master m JOIN pragma_table_info(m.name) p" +
					" WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite!_%' ESCAPE '!'" +
					" AND m.name NOT LIKE '!_cf!_%' ESCAPE '!' AND m.name NOT LIKE '!_!_%' ESCAPE '!'",
			),
		);
		for (const row of rows) {
			const table = String(row.t);
			const column = String(row.c);
			if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(table) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(column)) {
				const list = columns.get(table) ?? [];
				list.push(`COALESCE(LENGTH(CAST("${column}" AS BLOB)), 0)`);
				columns.set(table, list);
			}
		}
		if (columns.size === 0) {
			return 0;
		}
		const sums = [...columns].map(
			([table, list]) => `(SELECT COALESCE(SUM(${list.join(" + ")}), 0) FROM "${table}")`,
		);
		const total = await this.sql.all(statement(`SELECT ${sums.join(" + ")} AS n`));
		return Number(total[0]?.n ?? 0);
	}

	/**
	 * The bytes `stage()` would write for `rows` (its JSON), for the pre-flight. `columns` is v3's
	 * signature kept whole: only its PostgreSQL branch read it (`json_populate_recordset` wants an
	 * object, not an array), so on the only dialect v4 has it is not needed.
	 */
	async bytes(
		_columns: readonly string[],
		rows: Iterable<StagedRow> | AsyncIterable<StagedRow>,
	): Promise<number> {
		let n = 0;
		for await (const row of rows) {
			n += byteLength(json(values(row))) + 1;
		}
		return n;
	}

	/**
	 * Take the lock (409 while another staged restore holds it), drop any leftover copies and create an
	 * empty copy of each table.
	 */
	async begin(tables: readonly string[]): Promise<void> {
		const create = tables.map((t) =>
			statement(`CREATE TABLE ${copy(t)} AS SELECT * FROM ${tableName(t)} WHERE 1 = 0`),
		);
		await this.claim();
		await runUnit(this.sql, [this.held(), ...drops(), ...create]);
	}

	/** Take the lock row, or renew it; another holder's that has not expired: 409 (`Restorer::BUSY`). */
	async claim(): Promise<void> {
		const now = this.at(0);
		const until = this.at(LEASE);
		try {
			await runUnit(this.sql, [
				statement(`DELETE FROM restore_marker WHERE run = ? AND (applied_at < ${now.sql} OR sha256 = ?)`, [
					LOCK,
					...now.params,
					this.token,
				]),
				statement(
					`INSERT INTO restore_marker (run, sha256, applied_at) SELECT ?, ?, ${until.sql} WHERE NOT EXISTS (SELECT 1 FROM restore_marker WHERE run = ?)`,
					[LOCK, this.token, ...until.params, LOCK],
				),
				this.held(),
			]);
		} catch (error) {
			// The guard is what refuses a live holder: the DELETE keeps their row, the INSERT inserts
			// nothing, and `held()` then finds no row of ours. v3 caught any `WriteFailed` here.
			if (error instanceof GuardFailed) {
				throw new UserError(BUSY, 409);
			}
			throw error;
		}
	}

	/** Give the lock up (only this stage's own). */
	async release(): Promise<void> {
		await runUnit(this.sql, [
			statement("DELETE FROM restore_marker WHERE run = ? AND sha256 = ?", [LOCK, this.token]),
		]);
	}

	/** Drop the copies, then give the lock up. */
	async finish(): Promise<void> {
		try {
			await this.drop();
		} finally {
			await this.release();
		}
	}

	/**
	 * N-1705: drop a stopped restore's leftover copies, unless a staged restore holds the lock. True
	 * when none are left. N-1710: read first, so it writes only when there are copies or a stale lock.
	 */
	async sweep(): Promise<boolean> {
		const now = this.at(0);
		const lock = await this.sql.all(
			statement(
				`SELECT CASE WHEN applied_at < ${now.sql} THEN 1 ELSE 0 END AS stale FROM restore_marker WHERE run = ?`,
				[...now.params, LOCK],
			),
		);
		if (lock.length > 0 && Number(lock[0]?.stale) === 0) {
			return false;
		}
		const copies = await this.sql.all(
			statement(
				"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name LIKE 'apotheke!_stage!_%' ESCAPE '!'",
			),
		);
		if (lock.length === 0 && copies.length === 0) {
			return true;
		}
		try {
			await this.claim();
		} catch (error) {
			if (error instanceof UserError) {
				return false;
			}
			throw error;
		}
		await this.finish();
		return true;
	}

	/**
	 * Stage `rows` (each one value per column, in `columns`' order) into `table`'s copy; answers the
	 * rows staged. `beat` runs before each statement, as v3's `$beat` did.
	 */
	async stage(
		table: string,
		columns: readonly string[],
		rows: Iterable<StagedRow> | AsyncIterable<StagedRow>,
		beat?: () => void,
	): Promise<number> {
		const target = copy(table);
		// v3's order, and it decides which refusal a case sees: `column()` (a name that is not a plain
		// name) runs before `checkColumns()` (a name the live table does not have). Both are bugs rather
		// than refusals, but they are two different errors and v3's case asserts which.
		const cols = columns.map(columnName).join(", ");
		await this.checkColumns(table, columns);
		const select = columns.map((_, i) => `value ->> ${i}`).join(", ");
		const insert = `INSERT INTO ${target} (${cols}) SELECT ${select} FROM json_each(?)`;
		const maxBytes = CHUNK_BYTES_FOR[table] ?? CHUNK_BYTES;
		let n = 0;
		let chunk: string[] = [];
		let size = 0;
		for await (const row of rows) {
			if (row.length !== columns.length) {
				throw new LogicError("A staged row must have one value per column.");
			}
			const text = json(values(row));
			if (byteLength(text) + 2 > MAX_VALUE_BYTES) {
				throw new UserError(ROW_TOO_LARGE, 422);
			}
			if (chunk.length > 0 && (size + byteLength(text) + 1 > maxBytes || chunk.length >= CHUNK_ROWS)) {
				beat?.();
				await this.insert(insert, chunk);
				chunk = [];
				size = 0;
			}
			chunk.push(text);
			size += byteLength(text) + 1;
			n += 1;
		}
		if (chunk.length > 0) {
			beat?.();
			await this.insert(insert, chunk);
		}
		return n;
	}

	/** N-1704: every column one the live table has, and none twice (SQLite alone would take `id, id`). */
	private async checkColumns(table: string, columns: readonly string[]): Promise<void> {
		const live = await this.sql.all(statement("SELECT name FROM pragma_table_info(?)", [tableName(table)]));
		const names = live.map((r) => String(r.name));
		const unique = new Set(columns);
		if (columns.length === 0 || unique.size !== columns.length || columns.some((c) => !names.includes(c))) {
			throw new UserError(UNKNOWN_COLUMN, 422);
		}
	}

	/** One chunk of JSON rows, while the lock is held, which it renews. */
	private async insert(sql: string, chunk: readonly string[]): Promise<void> {
		const until = this.at(LEASE);
		await runUnit(this.sql, [
			this.held(),
			statement(sql, [`[${chunk.join(",")}]`]),
			statement(`UPDATE restore_marker SET applied_at = ${until.sql} WHERE run = ? AND sha256 = ?`, [
				...until.params,
				LOCK,
				this.token,
			]),
		]);
	}

	/**
	 * Swap the copies in, as one batch, and mark run `run` applied (at the database's time).
	 *
	 * @param tables every carried table that exists, in `TABLES` order: all are emptied
	 * @param staged per staged table: its columns and row count
	 * @param withId the tables with an id column (their sequences move past the restored ids)
	 */
	async swap(
		tables: readonly string[],
		staged: Readonly<Record<string, StagedTable>>,
		withId: readonly string[],
		run: string,
		sha256: string,
		fence?: string | null,
	): Promise<void> {
		if (run === LOCK) {
			throw new LogicError("A run id is not the lock.");
		}
		const s: Statement[] = [statement("PRAGMA defer_foreign_keys = ON"), this.held()];
		if (fence !== undefined && fence !== null) {
			s.push(RestoreFence.guard(fence));
		}
		for (const [t, plan] of Object.entries(staged)) {
			s.push(guard(`(SELECT COUNT(*) FROM ${copy(t)}) <> ?`, [plan.rows]));
		}
		for (const t of [...tables].reverse()) {
			s.push(statement(`DELETE FROM ${tableName(t)}`));
		}
		for (const t of tables) {
			const plan = staged[t];
			if (plan !== undefined) {
				const cols = plan.columns.map(columnName).join(", ");
				s.push(statement(`INSERT INTO ${tableName(t)} (${cols}) SELECT ${cols} FROM ${copy(t)}`));
			}
		}
		for (const t of tables.filter((name) => withId.includes(name))) {
			// as Restorer::advanceSequences(): past the highest id and, for items, past every id in the history
			const max =
				`SELECT MAX(id) AS m FROM ${t}` +
				(t === "items" && tables.includes("activity")
					? " UNION ALL SELECT MAX(item_id) AS m FROM activity"
					: "");
			s.push(statement("DELETE FROM sqlite_sequence WHERE name = ?", [t]));
			// text, as legacy binds it: v3's own comment, and measured here — `typeof(seq)` reads
			// `text` afterwards and the next id is still one past the maximum.
			s.push(
				statement(
					`INSERT INTO sqlite_sequence (name, seq) SELECT ?, CAST(COALESCE(MAX(m), 0) AS TEXT) FROM (${max}) x`,
					[t],
				),
			);
		}
		// L-1707: the last KEEP runs are kept, this one included (L-1713: newest by rowid)
		s.push(
			statement(
				`DELETE FROM restore_marker WHERE run <> ? AND run NOT IN (SELECT run FROM (SELECT run FROM restore_marker WHERE run <> ? ORDER BY rowid DESC LIMIT ${KEEP - 1}) k)`,
				[LOCK, LOCK],
			),
		);
		const now = this.at(0);
		s.push(
			statement(`INSERT INTO restore_marker (run, sha256, applied_at) VALUES (?, ?, ${now.sql})`, [
				run,
				sha256,
				...now.params,
			]),
		);
		RestoreStage.oneBatch(s);
		await runUnit(this.sql, s);
	}

	/**
	 * The swap is one batch or nothing: refused **before** it is sent when it would not fit
	 * (`MAX_BATCH_STATEMENTS`, `MAX_BATCH_BYTES` of SQL and bound values). It holds a few statements per
	 * table, so it always fits — a `LogicError`, because a swap that does not fit is a bug in this
	 * class, not something a caller can fix.
	 */
	static oneBatch(statements: readonly Statement[]): void {
		let bytes = 0;
		for (const entry of statements) {
			bytes += byteLength(entry.sql);
			for (const param of entry.params ?? []) {
				bytes += byteLength(String(param));
			}
		}
		if (statements.length > MAX_BATCH_STATEMENTS || bytes > MAX_BATCH_BYTES) {
			throw new LogicError("The restore swap does not fit in one batch.");
		}
	}

	/** Whether the swap of run `run` committed (it is the last one marked). */
	async applied(run: string): Promise<boolean> {
		if (run === LOCK) {
			return false;
		}
		return (
			(await this.sql.all(statement("SELECT 1 AS ok FROM restore_marker WHERE run = ?", [run]))).length > 0
		);
	}

	/**
	 * L-1707: what became of run `run`: `APPLIED` (the last swap), `REPLACED` (swapped in, then another
	 * restore after it, by rowid), `NONE` (never swapped in), or null when that cannot be known (older
	 * than KEEP runs).
	 */
	async outcome(run: string): Promise<string | null> {
		const rows = await this.sql.all(
			statement("SELECT run, rowid AS seq FROM restore_marker WHERE run <> ?", [LOCK]),
		);
		const mine = rows.filter((r) => String(r.run) === run);
		if (run === LOCK || mine.length === 0) {
			return run !== LOCK && rows.length >= KEEP ? null : NONE;
		}
		const own = Number(mine[0]?.seq);
		for (const row of rows) {
			if (String(row.run) !== run && Number(row.seq) > own) {
				return REPLACED;
			}
		}
		return APPLIED;
	}

	/** Drop every staging copy there may be (by name: nothing is read first), while the lock is held. */
	async drop(): Promise<void> {
		await runUnit(this.sql, [this.held(), ...drops()]);
	}

	/** The guard that this stage holds the lock. */
	private held(): Statement {
		return guard("NOT EXISTS (SELECT 1 FROM restore_marker WHERE run = ? AND sha256 = ?)", [
			LOCK,
			this.token,
		]);
	}

	/**
	 * The time `seconds` from now, as `restore_marker` keeps it (UTC text, so it compares in order): SQL
	 * and its binds, on the database's clock (N-1711; D1 has `datetime()` too) unless a test clock is
	 * given.
	 */
	private at(seconds: number): { sql: string; params: readonly unknown[] } {
		if (this.now !== undefined) {
			const at = new Date((this.now() + seconds) * 1000);
			return { sql: "?", params: [at.toISOString().slice(0, 19).replace("T", " ")] };
		}
		return { sql: "datetime('now', ?)", params: [`${seconds >= 0 ? "+" : ""}${seconds} seconds`] };
	}
}

/** `RestoreStage::drops()`: every copy there could be, by name. */
const drops = (): Statement[] => TABLES.map((t) => statement(`DROP TABLE IF EXISTS ${copy(t)}`));
