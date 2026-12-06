// Citations (D168/D172): every `modules/` and `app/Config` path below is read at `5d65939e^`, the last
// commit before the PHP app was retired.
//
// Whose authority a queued restore imports the archive's settings with (plan §5 Phase 6 `S3f-a`, D529).
// v3 answered this **by backend**: `RestoreConfirmJob`'s docblock says *a PDO database still confirms
// inside the request*, so on self-host the restore ran synchronously in the admin's own session and
// `Services::settings()` was that admin — the sign-in section's keys (SEC-M1) were imported. The D1 CLI
// job (`spark jobs:work`) had no session, so it answered nobody and those keys stayed as the install had
// them. v4 is the queue on every backend, so the runtime path must not inherit the hosted answer.
//
// **The three cases go through the production wiring, not a hand-built restore**: `confirmDeps(wiring)`
// and `runnerFor(wiring, …)` are what `Installation::alarm()` runs (`src/installation.ts:137`), so the
// actor resolution under test is the one a real job gets — read from the `jobs` row's `actor` when the
// job runs, against the account's role as it is then. A hand-built `ConfirmDependencies` would test the
// resolution in isolation and leave the wiring's own line unmeasured.
//
// Every case asserts a **non-security** setting too (`app_name`): it proves the import ran, so a case
// where the sign-in keys stay is measuring the narrowing and not an import that never happened.

import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import { type Sql, statement } from "../../src/db/sql";
import { JobQueue } from "../../src/jobs/queue";
import { ONCE, payload, TYPE } from "../../src/jobs/restore-confirm";
import { confirmDeps, runnerFor, uploadsFor, type Wiring } from "../../src/jobs/trigger";
import { type Blobs, INSTALLATION_ID, R2Blobs } from "../../src/platform/blobs";
import { loadConfig } from "../../src/platform/config";
import fixture from "../fixtures/php-restore-finish.json";

const ZIPS = fixture.zips as unknown as Readonly<Record<string, string>>;
const bytesOf = (name: string): Uint8Array => new Uint8Array(Buffer.from(ZIPS[name] as string, "base64"));

let n = 0;

/** A database, a bucket, and the wiring both the alarm and the request path build (`trigger.ts`). */
const installation = async (): Promise<{ wiring: Wiring; sql: Sql }> => {
	n += 1;
	const sql = durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s3f-a-actor-${n}`)) as unknown as InstallationStub,
	);
	await runMigrations(sql);
	const blobs: Blobs = new R2Blobs(env.BLOBS, `${INSTALLATION_ID}-s3f-a-actor-${n}`);
	return { wiring: { sql, blobs, config: loadConfig(env) }, sql };
};

/** An account: the requester the job row names. */
const account = async (sql: Sql, name: string, role: string): Promise<void> => {
	await sql.batch([
		statement(
			"INSERT INTO users (username, username_key, password_hash, role, status, created_at, session_epoch) VALUES (?,?,'x',?,'active','2026-01-01 00:00:00','e')",
			[name, name.toLowerCase(), role],
		),
	]);
};

/** The install's own settings rows, which the archive's values must (or must not) replace. */
const seed = async (sql: Sql, values: Record<string, SettingValue>): Promise<void> => {
	await sql.batch(
		Object.entries(values).map(([name, value]) =>
			statement(
				"INSERT INTO settings (name, value, updated_at) VALUES (?, ?, '2026-12-06 03:00:00') ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
				[name, encodeSetting(value)],
			),
		),
	);
};

const stored = async (sql: Sql, name: string): Promise<unknown> => {
	const rows = await sql.all(statement("SELECT value FROM settings WHERE name = ?", [name]));
	return rows[0]?.value;
};

/** A ready upload of the fixture's `good` archive in the wiring's own store, and its id. */
const ready = async (wiring: Wiring): Promise<string> => {
	// The owner key a request's session would have produced; the job's payload carries it back.
	const uploads = uploadsFor(wiring).asOwner("local");
	const bytes = bytesOf("good");
	const [id] = await uploads.create(bytes.length, null);
	await uploads.append(id, 0, bytes, bytes.length);
	await uploads.finish(id, async () => []);
	return id;
};

/** Enqueue a confirm for `id` as `who`, then run it the way the alarm does. */
const run = async (wiring: Wiring, id: string, who: string) => {
	const queue = new JobQueue(wiring.sql);
	await queue.enqueue(TYPE, payload(id, "local", true), who, ONCE);
	const runner = runnerFor(wiring, "alarm:test", confirmDeps(wiring));
	return runner.runOnce();
};

it("an admin's queued restore imports the archive's sign-in settings and completes (S3f-a)", async () => {
	const { wiring, sql } = await installation();
	await account(sql, "ada", "admin");
	// The install says one thing, the archive another: `auth_guest_disabled` and `session_days` are
	// sign-in keys, `app_name` is not — so each pair below is distinguishable from a copy of the other.
	await seed(sql, { app_name: "This install", auth_guest_disabled: false, session_days: 7 });
	const job = await run(wiring, await ready(wiring), "ada");
	expect(job?.status).toBe("done");
	expect(await stored(sql, "app_name")).toBe(encodeSetting("Apotheke"));
	// v3's self-host answer: the requester is an admin now, so the sign-in section is theirs to restore.
	expect(await stored(sql, "auth_guest_disabled")).toBe(encodeSetting(true));
	expect(await stored(sql, "session_days")).toBe(encodeSetting(30));
});

it("a requester demoted between enqueue and run leaves the sign-in settings", async () => {
	const { wiring, sql } = await installation();
	await account(sql, "ada", "admin");
	await seed(sql, { app_name: "This install", auth_guest_disabled: false, session_days: 7 });
	const id = await ready(wiring);
	// The role is read when the job runs, not from the row that was enqueued: no snapshot travels.
	await sql.batch([statement("UPDATE users SET role = 'editor' WHERE username = 'ada'")]);
	const job = await run(wiring, id, "ada");
	expect(job?.status).toBe("done");
	// The import ran — the other settings are the archive's — and the sign-in keys are not.
	expect(await stored(sql, "app_name")).toBe(encodeSetting("Apotheke"));
	expect(await stored(sql, "auth_guest_disabled")).toBe(encodeSetting(false));
	expect(await stored(sql, "session_days")).toBe(encodeSetting(7));
});

it("a requester whose account no longer exists leaves the sign-in settings", async () => {
	const { wiring, sql } = await installation();
	await seed(sql, { app_name: "This install", auth_guest_disabled: false, session_days: 7 });
	const job = await run(wiring, await ready(wiring), "gone");
	expect(job?.status).toBe("done");
	expect(await stored(sql, "app_name")).toBe(encodeSetting("Apotheke"));
	expect(await stored(sql, "auth_guest_disabled")).toBe(encodeSetting(false));
	expect(await stored(sql, "session_days")).toBe(encodeSetting(7));
});
