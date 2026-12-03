// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `SettingsRepository`'s write half (plan §5 Phase 2 S2.1, D267) against
// `tests/Modules/Settings/SettingsWriteFailureTest.php` — one case for the one method that has a v4
// subject, plus the rules `replace()`/`rewrite()` carry that v3's file never demonstrates on its own.
//
//   `:40 testAFailedStatementRollsBackAndThrows` — carried twice, once per failure class its data
//   provider names (`:27` the delete, `:28` the insert): two rows are written, the second statement
//   fails, neither stays, and the same write succeeds once the failure is removed.
//
//   `:55 testAFailedCommitThrows` — **no subject**. It `markTestSkipped`s unless pgsql is a driver
//   (`:57`), because a deferred constraint surfaces only at COMMIT; v4 never speaks Postgres (§10),
//   and `Sql.batch()` has no separate commit to fail.
//
// The cases below are named after the v3 method where one exists, and after the v3 line where the
// rule is a line inside `SettingsRepository.php` rather than a test of its own.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { UserError } from "../../src/auth/users";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { GuardFailed, guard } from "../../src/db/guard";
import { runMigrations } from "../../src/db/migration-runner";
import { type Sql, statement } from "../../src/db/sql";
import { LeaseDenied } from "../../src/platform/lease";
import { replace, rewrite, rows, SAVE_FAILED } from "../../src/settings-write";

const NOW = "2026-01-02 00:00:00";

let n = 0;
const database = async (): Promise<Sql> => {
	n += 1;
	const sql = durableObjectSql(
		env.INSTALLATION.get(
			env.INSTALLATION.idFromName(`s2.1-settings-write-${n}`),
		) as unknown as InstallationStub,
	);
	await runMigrations(sql);
	return sql;
};

/**
 * The boot's seed phase has already written every default row by the time a `Sql` exists (the
 * Installation object seeds inside `blockConcurrencyWhile`, `src/installation.ts:69`), so a
 * case sets the rows it cares about rather than inserting them.
 */
const seed = async (sql: Sql, map: Readonly<Record<string, string>>): Promise<void> => {
	const statements = Object.entries(map).map(([name, value]) =>
		statement(
			"INSERT INTO settings (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
			[name, value, NOW],
		),
	);
	await sql.batch(statements);
};

/** The post-condition every case reads: the table as it is, by name (D26 — never a statement's count). */
const readback = async (sql: Sql): Promise<Record<string, string>> => {
	const read = await sql.all(statement("SELECT name, value FROM settings ORDER BY name"));
	const out: Record<string, string> = {};
	for (const row of read) out[String(row.name)] = String(row.value);
	return out;
};

/** `fn()`'s value, or what it threw. */
const attempt = async (fn: () => Promise<unknown>): Promise<unknown> => {
	try {
		return await fn();
	} catch (error) {
		return error;
	}
};

/** `SettingsWriteFailureTest::failOn()` `:90-99`, the SQLite branch: a trigger that aborts a row. */
const failOn = async (sql: Sql, name: string, when: string, only?: string): Promise<void> => {
	const guard = only === undefined ? "" : ` WHEN NEW.name = '${only}'`;
	await sql.batch([
		statement(
			`CREATE TRIGGER ${name} ${when} ON settings FOR EACH ROW${guard} BEGIN SELECT RAISE(ABORT, 'test failure'); END`,
		),
	]);
};

describe("SettingsRepository's write half (SettingsWriteFailureTest ported)", () => {
	/**
	 * `:40` with the provider's first class (`:27`, the delete): the first statement of the unit fails,
	 * so nothing lands — and the same write works once the failure is gone.
	 */
	it("testAFailedStatementRollsBackAndThrows (the delete)", async () => {
		const sql = await database();
		await replace(sql, { app_name: '"Before"', accent: '"#111111"' }, "2026-01-01 00:00:00");
		const before = await readback(sql);
		await failOn(sql, "fail_the_delete", "BEFORE DELETE");
		const failed = await attempt(() => replace(sql, { accent: '"#222222"', app_name: '"After"' }, NOW));
		expect(failed).toBeInstanceOf(Error);
		expect((failed as Error).message).toBe(SAVE_FAILED);
		expect(await readback(sql)).toStrictEqual(before);
		await sql.batch([statement("DROP TRIGGER fail_the_delete")]);
		await replace(sql, { app_name: '"After"' }, NOW);
		expect((await readback(sql)).app_name).toBe('"After"');
	});

	/**
	 * `:40` with the provider's second class (`:28`, the insert), and v3's own emphasis ("the first
	 * statement may pass, the second fails"): `accent` is deleted and written, then `app_name`'s insert
	 * aborts — so three statements succeeded before the fourth failed, and none of them may stay.
	 */
	it("testAFailedStatementRollsBackAndThrows (the insert)", async () => {
		const sql = await database();
		await replace(sql, { app_name: '"Before"', accent: '"#111111"' }, "2026-01-01 00:00:00");
		const before = await readback(sql);
		await failOn(sql, "fail_the_insert", "BEFORE INSERT", "app_name");
		const failed = await attempt(() => replace(sql, { accent: '"#222222"', app_name: '"After"' }, NOW));
		expect((failed as Error).message).toBe(SAVE_FAILED);
		expect(await readback(sql)).toStrictEqual(before);
		await sql.batch([statement("DROP TRIGGER fail_the_insert")]);
		await replace(sql, { app_name: '"After"' }, NOW);
		expect((await readback(sql)).app_name).toBe('"After"');
	});

	/**
	 * `:83` — an empty map is not a unit of work at all. Proved with triggers that abort *any* write:
	 * a `replace({})` that sent even one statement would throw.
	 */
	it("an empty map writes nothing at all", async () => {
		const sql = await database();
		await seed(sql, { app_name: '"Before"' });
		const before = await readback(sql);
		await failOn(sql, "fail_the_delete", "BEFORE DELETE");
		await failOn(sql, "fail_the_insert", "BEFORE INSERT");
		await expect(replace(sql, {}, NOW)).resolves.toBeUndefined();
		await expect(rewrite(sql, () => ({}), NOW)).resolves.toBeUndefined();
		expect(await readback(sql)).toStrictEqual(before);
		// `:83` returns *before* the unit of work, so the guard does not run either: a `replace()` with
		// nothing to write must not take a lease, raise a refusal, or touch the table.
		await expect(
			replace(sql, {}, NOW, () => {
				throw new LeaseDenied("The lease is held.");
			}),
		).resolves.toBeUndefined();
	});

	/**
	 * `:104` — the plan is given `rows(true)`: the rows as they are when the unit starts, so a value
	 * changed out of band between the caller's own read and the write is seen.
	 */
	it("the plan reads the rows fresh, out of band changes included", async () => {
		const sql = await database();
		await seed(sql, { app_name: '"A"' });
		// The caller's copy, taken before the change below.
		const stale = await rows(sql);
		await sql.batch([statement("UPDATE settings SET value = ? WHERE name = 'app_name'", ['"B"'])]);
		let seen: string | undefined;
		await rewrite(
			sql,
			(current) => {
				seen = current.app_name;
				return {};
			},
			NOW,
		);
		expect(stale.app_name).toBe('"A"');
		expect(seen).toBe('"B"');
	});

	/**
	 * `:101-103` — the guard runs before any write, so a guard that refuses leaves every row as it was.
	 * The write it guards is otherwise valid: without the guard the same call lands.
	 */
	it("a throwing guard leaves every row untouched", async () => {
		const sql = await database();
		await seed(sql, { app_name: '"Before"' });
		const before = await readback(sql);
		const refused = await attempt(() =>
			replace(sql, { app_name: '"After"' }, NOW, () => {
				throw new LeaseDenied("The lease is held.");
			}),
		);
		expect(refused).toBeInstanceOf(LeaseDenied);
		expect(await readback(sql)).toStrictEqual(before);
		await replace(sql, { app_name: '"After"' }, NOW);
		expect((await readback(sql)).app_name).toBe('"After"');
	});

	/** `:109` — a `UserError` from the plan keeps its message and its status. */
	it("a UserError from the plan propagates unchanged", async () => {
		const sql = await database();
		await seed(sql, { app_name: '"Before"' });
		const before = await readback(sql);
		const refused = await attempt(() =>
			rewrite(
				sql,
				() => {
					throw new UserError("That value is not allowed.", 422);
				},
				NOW,
			),
		);
		expect(refused).toBeInstanceOf(UserError);
		expect((refused as UserError).message).toBe("That value is not allowed.");
		expect((refused as UserError).status).toBe(422);
		expect(await readback(sql)).toStrictEqual(before);
	});

	/** `:111-113` — anything else is v3's one sentence, with the driver's text kept as the cause. */
	it("any other failure becomes v3's sentence", async () => {
		const sql = await database();
		await seed(sql, { app_name: '"Before"' });
		const before = await readback(sql);
		await failOn(sql, "fail_the_insert", "BEFORE INSERT");
		const failed = await attempt(() => replace(sql, { app_name: '"After"' }, NOW));
		expect(failed).toBeInstanceOf(Error);
		expect((failed as Error).message).toBe(SAVE_FAILED);
		expect((failed as Error).cause).toBeInstanceOf(Error);
		expect(((failed as Error).cause as Error).message).toContain("test failure");
		expect(await readback(sql)).toStrictEqual(before);
	});

	/**
	 * `:105-106` — delete then insert, per key, not `INSERT OR REPLACE`. The delete is observed by a
	 * probe table the trigger writes to, and the result is exactly one row per name: a stale row with a
	 * different value cannot survive, and no second row can exist.
	 */
	it("each name is deleted and inserted, leaving exactly one row", async () => {
		const sql = await database();
		await seed(sql, { app_name: '"Old"' });
		await sql.batch([
			statement("CREATE TABLE del_probe (name TEXT NOT NULL)"),
			statement(
				"CREATE TRIGGER probe_delete AFTER DELETE ON settings FOR EACH ROW BEGIN INSERT INTO del_probe (name) VALUES (OLD.name); END",
			),
		]);
		await replace(sql, { app_name: '"New"' }, NOW);
		const probed = await sql.all(statement("SELECT name FROM del_probe ORDER BY name"));
		expect(probed.map((row) => String(row.name))).toStrictEqual(["app_name"]);
		const counted = await sql.all(statement("SELECT COUNT(*) AS n FROM settings WHERE name = 'app_name'"));
		expect(Number(counted[0]?.n)).toBe(1);
		expect((await readback(sql)).app_name).toBe('"New"');
	});

	/**
	 * The delta this port carries (named in `src/settings-write.ts`): a guard that must be atomic with
	 * the write returns a statement, and its refusal is `GuardFailed` — the shape S6b.2's lease claim
	 * needs, since a `changes`-based conditional write has no v4 subject (D26).
	 */
	it("a statement guard runs before the writes, and its refusal is not the settings sentence", async () => {
		const sql = await database();
		await seed(sql, { app_name: '"Before"' });
		const before = await readback(sql);
		// The complaint is true of the row as the unit *starts*: it is only false once the delete and
		// insert have run, so a guard appended after them would not refuse at all.
		const refused = await attempt(() =>
			replace(sql, { app_name: '"After"' }, NOW, () =>
				guard("EXISTS (SELECT 1 FROM settings WHERE name = ? AND value = ?)", ["app_name", '"Before"']),
			),
		);
		expect(refused).toBeInstanceOf(GuardFailed);
		expect(await readback(sql)).toStrictEqual(before);
		// The same call with a guard that finds nothing lands, so the refusal is the guard's.
		await replace(sql, { app_name: '"After"' }, NOW, () =>
			guard("EXISTS (SELECT 1 FROM settings WHERE name = ? AND value = ?)", ["app_name", '"Gone"']),
		);
		expect((await readback(sql)).app_name).toBe('"After"');
	});

	/** `:48` and `:168-181` — a read that finds no table is an empty map, never an error. */
	it("rows() answers an empty map when the table is missing", async () => {
		const sql = await database();
		await sql.batch([statement("DROP TABLE settings")]);
		await expect(rows(sql)).resolves.toStrictEqual({});
	});
});
