// Citations (D168/D172): every `modules/` and `tests/Modules` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// `RestoreFence` (plan §5 Phase 5 S3c) against `tests/Modules/Backup/RestoreFenceTest.php` — the two of
// its five methods that have a v4 subject, named after them, plus `release()`, which v3's file never
// demonstrates on its own because every path that reaches it has already proved the guard.
//
// The three that do not port, named rather than dropped:
//
//   `:134 testAClaimWaitsUntilTheOpenFenceTransactionCommits` and
//   `:184 testAClaimWaitsPastTheUsualSqliteTimeout` — both are about a *second connection* waiting on
//   a held row. v4's claim is one batch on a backend that serialises it (D1, the Installation object,
//   rqlite's `?transaction`), so there is nothing to wait for and no busy timeout to raise.
//   `:234 testAHeldBridgeWriteBlocksTheTakeoverAndKeepsExistingBytes` — a bridge, a link and a byte
//   comparison across a takeover; no v4 subject.
//
// `testSettingsAndUndoCheckTheFenceInsideTheCommit` is carried for its **first half**: a unit that
// writes settings and then appends the fence check is refused and commits nothing. v3's second half is
// the undo prune, and v4 has no undo module (P5's `Undo`); it is named here so nobody reads this case
// as covering it.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { RestoreFence } from "../../src/backup/restore-fence";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { GuardFailed, runUnit } from "../../src/db/guard";
import { runMigrations } from "../../src/db/migration-runner";
import { type Sql, statement } from "../../src/db/sql";

let n = 0;
const database = async (): Promise<Sql> => {
	n += 1;
	const sql = durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s3c-fence-${n}`)) as unknown as InstallationStub,
	);
	await runMigrations(sql);
	return sql;
};

/** `fn()`'s value, or what it threw. */
const attempt = async (fn: () => Promise<unknown>): Promise<unknown> => {
	try {
		return await fn();
	} catch (error) {
		return error;
	}
};

describe("RestoreFence", () => {
	/**
	 * `:46 testATransactionDoesNotCommitAfterTheFenceIsTaken` — a unit whose fence check finds another
	 * holder's token commits nothing, and the same unit with the current token commits.
	 */
	it("testATransactionDoesNotCommitAfterTheFenceIsTaken", async () => {
		const sql = await database();
		await sql.batch([statement("CREATE TABLE fence_probe (id INTEGER PRIMARY KEY)")]);
		await RestoreFence.claim(sql, "holder-a");
		await RestoreFence.claim(sql, "holder-b");
		const stale = await attempt(() =>
			runUnit(sql, [
				statement("INSERT INTO fence_probe (id) VALUES (7)"),
				...RestoreFence.rejectUnless("holder-a"),
			]),
		);
		expect(stale).toBeInstanceOf(GuardFailed);
		expect(await sql.all(statement("SELECT id FROM fence_probe"))).toStrictEqual([]);
		await runUnit(sql, [
			statement("INSERT INTO fence_probe (id) VALUES (7)"),
			...RestoreFence.rejectUnless("holder-b"),
		]);
		expect(await sql.all(statement("SELECT id FROM fence_probe"))).toStrictEqual([{ id: 7 }]);
	});

	/**
	 * `:73 testSettingsAndUndoCheckTheFenceInsideTheCommit`, first half: the check runs inside the
	 * writing unit, so a takeover leaves the settings row as it was. The undo half has no v4 subject.
	 */
	it("testSettingsAndUndoCheckTheFenceInsideTheCommit", async () => {
		const sql = await database();
		// A fresh install carries the seed stamp and nothing else; v3's case has a settings row to write.
		await sql.batch([statement("INSERT INTO app_settings (name, value) VALUES ('app_name', 'Apotheke')")]);
		await RestoreFence.claim(sql, "holder-a");
		await RestoreFence.claim(sql, "holder-b");
		const before = await sql.all(statement("SELECT name, value FROM app_settings ORDER BY name"));
		const stale = await attempt(() =>
			runUnit(sql, [
				statement("UPDATE app_settings SET value = 'Taken' WHERE name = 'app_name'"),
				...RestoreFence.rejectUnless("holder-a"),
			]),
		);
		expect(stale).toBeInstanceOf(GuardFailed);
		expect(await sql.all(statement("SELECT name, value FROM app_settings ORDER BY name"))).toStrictEqual(
			before,
		);
		await runUnit(sql, [
			statement("UPDATE app_settings SET value = 'Kept' WHERE name = 'app_name'"),
			...RestoreFence.rejectUnless("holder-b"),
		]);
		expect(await sql.all(statement("SELECT value FROM app_settings WHERE name = 'app_name'"))).toStrictEqual([
			{ value: "Kept" },
		]);
	});

	/** `release()`: after it, the old token's guard fails and nobody else's did. */
	it("release gives the fence up, and only its own", async () => {
		const sql = await database();
		await RestoreFence.claim(sql, "holder-a");
		await RestoreFence.release(sql, "holder-b"); // not b's row: a keeps it
		expect(
			(await sql.all(statement("SELECT sha256 FROM restore_marker WHERE run = 'fence'"))).map((r) =>
				String(r.sha256),
			),
		).toStrictEqual(["holder-a"]);
		await RestoreFence.release(sql, "holder-a");
		expect(await sql.all(statement("SELECT run FROM restore_marker WHERE run = 'fence'"))).toStrictEqual([]);
		expect(await attempt(() => runUnit(sql, [RestoreFence.guard("holder-a")]))).toBeInstanceOf(GuardFailed);
	});
});
