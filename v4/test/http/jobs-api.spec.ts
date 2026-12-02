// Citations (D168/D172): every `modules/`, `tests/` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `GET /api/v1/jobs/{id}` (plan §5 Phase 5 S6a, D241): v3's
// `modules/Auth/Controllers/Api/JobsController.php:20-32`, driven through the real chain.
//
// The oracle is a capture, not a reading: `php-jobs.json` was answered by v3 itself on the bulk binary
// (`v4/scripts/gen-jobs-fixture.sh`) for every state this route has — a `queued` row, a `done` row with
// progress and a result, a `failed` row, a type absent from `Services::jobPermissions()`, a missing id,
// a stranger with the permission, and a role without it — and the replay case below compares status,
// content type and body text as they came. Job ids are deterministic on a fresh install, so nothing in
// the fixture is normalised and the bodies are compared byte for byte.
//
// The five 404s are one answer, which is the rule `:86` and the `:45` half of v3's test exist for:
// a missing row, a type with no permission listed, a role that lacks the type's permission, an actor
// who is neither the starter nor an admin, and **the starter whose own role lacks it** (captured as
// `viewer_own`: being the job's starter is not enough) — all answer `404 not_found` "Job not found.".
//
// What each captured v3 method covers here, and what it cannot:
//   * `tests/Unit/Ci4ApiJobsTest.php:45` (`testACommitRunsAsAJobAndOnlyItsStarterOrAnAdminSeesIt`) —
//     the *visibility* half is carried: the starter reads its own row, an admin reads any row that has
//     a permission, another `import` user and a viewer get the same 404, a guest 401. The commit route
//     that would *start* the job is S5's (there is no `POST /api/v1/imports/{id}/commit` in v4), so the
//     row is seeded the way `JobQueue::enqueue()` leaves it rather than by running an import.
//   * `:86` (`…ATypeWithoutAPermissionIsNeverShownAndErrorsStayGeneric`) — carried whole: the
//     `backup.restore` row 404s for an admin, and the `failed` row's `status`/`error` and its key order
//     (`id, type, status, progress, result, error`) are v3's.
//   * `:102` and `:123` — **no v4 subject**: both are about the `/api/v1/imports/{id}` routes
//     (unknown-id answers, the permission and CSRF on `commit`), which S5 ports with the CSV flow.
//   * `tests/Unit/Ci4ApiRestoreJobTest.php:42` (`testConfirmReturnsTheJobAndASecondConfirmDoesNotRestoreAgain`)
//     — carried: the job is confirmed through the route, the alarm runs it, this GET shows it `done`
//     with `{done:1,total:1}` and `result.restored`, and a second confirm keeps the outcome instead of
//     restoring again.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { type Sql, statement } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { INSTALLATION_ID } from "../../src/platform/blobs";
import { loadConfig } from "../../src/platform/config";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { newToken } from "../../src/session/csrf";
import { openSession } from "../../src/session/request";
import fixture from "../fixtures/php-jobs.json";
import restoreFixture from "../fixtures/php-restore-finish.json";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";

const CONFIG: RouterConfig = {
	publicUrl: "",
	https: false,
	hosted: false,
	maxUploadMb: 20,
	page: { ...TEST_PAGE, csrf: "", consent: false },
	login: TEST_LOGIN,
	signInEnabled: true,
	restoreChunkKb: loadConfig({}).uploads.restoreChunkKb,
	restoreMaxMb: loadConfig({}).uploads.restoreMaxMb,
	restoreMaxUploads: loadConfig({}).uploads.restoreMaxUploads,
};

interface Answer {
	readonly name: string;
	readonly request: { readonly method: string; readonly path: string };
	readonly response: {
		readonly status: number;
		readonly headers: Record<string, string>;
		readonly body?: string;
	};
}

const ANSWERS = fixture.answers as unknown as readonly Answer[];

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s6a-jobs-api-${n}`)) as unknown as InstallationStub,
	);
};

const seed = async (sql: Sql): Promise<void> => {
	await sql.batch([
		statement("DELETE FROM users"),
		statement("DELETE FROM roles"),
		statement("DELETE FROM sessions"),
		statement("DELETE FROM settings"),
		statement("DELETE FROM jobs"),
		statement("DELETE FROM sqlite_sequence WHERE name IN ('users','roles','jobs')"),
		statement(
			"INSERT INTO settings (name, value, updated_at) VALUES ('auth_enabled', 'true', '2026-01-01 00:00:00')",
		),
	]);
	await sql.batch(
		ROLE_DEFAULTS.map(([key, name, perms]) =>
			statement(
				"INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,?,'2026-01-01 00:00:00')",
				[key, name, permsJson(perms), 1],
			),
		),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch(
		[
			["admin", "admin"],
			["ed", "editor"],
			["eli", "editor"],
			["vera", "viewer"],
		].map(([name, role]) =>
			statement(
				`INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
				 VALUES (?,?,?,?,'active','2026-01-01 00:00:00',NULL,'')`,
				[name, String(name).trim().toLowerCase(), hash, role],
			),
		),
	);
};

/** The five rows `php-jobs.json` was answered from, in the capture's order, so ids match. */
const seedJobs = async (sql: Sql): Promise<void> => {
	const row = (
		type: string,
		status: string,
		actor: string,
		payload: string,
		extra: {
			checkpoint?: string;
			result?: string;
			error?: string;
			attempts?: number;
			maxAttempts?: number;
			finished?: string;
		} = {},
	) =>
		statement(
			`INSERT INTO jobs (type, status, payload, checkpoint, result, error, attempts, max_attempts, actor,
				run_after, created_at, updated_at, started_at, finished_at)
			 VALUES (?,?,?,?,?,?,?,?,?,'2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00',?)`,
			[
				type,
				status,
				payload,
				extra.checkpoint ?? null,
				extra.result ?? null,
				extra.error ?? null,
				extra.attempts ?? 0,
				extra.maxAttempts ?? 3,
				actor,
				extra.finished ?? null,
			],
		);
	await sql.batch([
		row("import.commit", "queued", "ed", '{"import_id":1}', { maxAttempts: 1 }),
		row("import.commit", "done", "ed", '{"import_id":2}', {
			checkpoint: '{"done":3,"total":3}',
			result:
				'{"created":2,"updated":0,"unchanged":0,"skipped":1,"made":{"location":["Shed","Garage"],"category":[],"tag":[]}}',
			attempts: 1,
			finished: "2026-01-01 00:00:30",
		}),
		row("import.commit", "failed", "admin", '{"import_id":3}', {
			error: "The job stopped on an internal error. The server log has the details.",
			attempts: 3,
			finished: "2026-01-01 00:00:30",
		}),
		row("backup.restore", "failed", "admin", "{}", {
			error: "The job stopped on an internal error. The server log has the details.",
			attempts: 3,
			finished: "2026-01-01 00:00:30",
		}),
		row("import.commit", "failed", "vera", '{"import_id":4}', {
			error: "The job stopped on an internal error. The server log has the details.",
			attempts: 3,
			finished: "2026-01-01 00:00:30",
		}),
		row(
			"restore.confirm",
			"queued",
			"admin",
			'{"upload":"0123456789abcdef0123456789abcdef","owner":"local","settings":false}',
			{ maxAttempts: 1 },
		),
	]);
};

const signedIn = async (sql: Sql, name: string, csrf: string): Promise<string> => {
	const rows = await sql.all({
		sql: "SELECT id FROM users WHERE username_key = ?",
		params: [name],
	});
	const row = rows[0];
	if (row === undefined) {
		throw new Error(`no account ${name}`);
	}
	const raw = crypto.getRandomValues(new Uint8Array(32));
	const sid = btoa(String.fromCharCode(...raw))
		.replace(/\+/g, "-")
		.replace(/\//g, ",")
		.replace(/=+$/, "");
	const { writeSession } = await import("../../src/session/store");
	const { sessionEpoch } = await import("../../src/session/epoch");
	const account = await sql.all({
		sql: "SELECT password_hash, session_epoch FROM users WHERE id = ?",
		params: [Number(row.id)],
	});
	const mine = account[0];
	await writeSession(sql, {
		id: sid,
		values: {
			uid: Number(row.id),
			authEpoch: await sessionEpoch({
				id: Number(row.id),
				passwordHash: String(mine?.password_hash),
				sessionEpoch: String(mine?.session_epoch),
			}),
			csrf,
			lastActivity: NOW,
			signedInAt: NOW,
		},
		now: NOW,
		lifetimeSeconds: LIFETIME,
	});
	return `${CONSENTED}; apothekesid=${sid}`;
};

interface Sent {
	readonly status: number;
	readonly contentType: string;
	readonly text: string;
	readonly headers?: Headers;
}

const send = async (sql: Sql, method: string, path: string, cookie?: string): Promise<Sent> => {
	const headers = new Headers();
	if (cookie !== undefined) {
		headers.set("cookie", cookie);
	}
	const built = new Request(`http://localhost${path}`, { method, headers });
	const session = await openSession({
		sql,
		request: built,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(built, CONFIG, session);
	await session.flush();
	return {
		status: routed.response.status,
		contentType: routed.response.headers.get("content-type") ?? "",
		text: await routed.response.text(),
	};
};

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** A JSON write through the chain, as a client sends one: origin and CSRF token included. */
const sendJson = async (
	sql: Sql,
	method: string,
	path: string,
	cookie: string,
	csrf: string,
	body: unknown,
): Promise<Sent> => {
	const request = new Request(`http://localhost${path}`, {
		method,
		headers: new Headers({
			cookie,
			origin: "http://localhost",
			"content-type": "application/json",
			"x-csrf-token": csrf,
		}),
		body: JSON.stringify(body),
	});
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(request, CONFIG, session);
	await session.flush();
	return {
		status: routed.response.status,
		contentType: routed.response.headers.get("content-type") ?? "",
		text: await routed.response.text(),
		headers: routed.response.headers,
	} as Sent;
};

/** One chunk as multipart, which is the only shape `POST …/chunks/{n}` accepts. */
const sendChunk = async (
	sql: Sql,
	id: string,
	bytes: Uint8Array,
	cookie: string,
	csrf: string,
): Promise<void> => {
	const form = new FormData();
	form.set("chunk", new Blob([bytes]), "chunk.bin");
	const request = new Request(`http://localhost/api/v1/restores/${id}/chunks/0`, {
		method: "POST",
		headers: new Headers({ cookie, origin: "http://localhost", "x-csrf-token": csrf }),
		body: form,
	});
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(request, CONFIG, session);
	await session.flush();
	expect(routed.response.status).toBe(200);
};

describe("GET /api/v1/jobs/{id}", () => {
	let sql: Sql;
	const csrf = newToken();

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seed(sql);
		await seedJobs(sql);
	});

	it("replays every answer v3 gave, byte for byte (`php-jobs.json`)", async () => {
		const seats: Record<string, string> = {
			guest_job: "",
			admin_queued: await signedIn(sql, "admin", csrf),
			admin_done: await signedIn(sql, "admin", csrf),
			admin_failed: await signedIn(sql, "admin", csrf),
			admin_noPermission: await signedIn(sql, "admin", csrf),
			admin_restoreQueued: await signedIn(sql, "admin", csrf),
			admin_unknown: await signedIn(sql, "admin", csrf),
			starter_own: await signedIn(sql, "ed", csrf),
			starter_other: await signedIn(sql, "ed", csrf),
			other_importUser: await signedIn(sql, "eli", csrf),
			viewer_noPermission: await signedIn(sql, "vera", csrf),
			viewer_restore: await signedIn(sql, "vera", csrf),
			viewer_own: await signedIn(sql, "vera", csrf),
		};
		for (const captured of ANSWERS) {
			const cookie = seats[captured.name] ?? "";
			const sent = await send(
				sql,
				captured.request.method,
				captured.request.path,
				cookie === "" ? undefined : cookie,
			);
			expect(sent.status, captured.name).toBe(captured.response.status);
			expect(sent.contentType, captured.name).toBe(captured.response.headers["content-type"]);
			expect(sent.text, captured.name).toBe(captured.response.body ?? "");
		}
	});

	it("Ci4ApiJobsTest:45 — only the starter or an admin is shown a job, and a guest is not signed in", async () => {
		const ed = await signedIn(sql, "ed", csrf);
		const admin = await signedIn(sql, "admin", csrf);
		const eli = await signedIn(sql, "eli", csrf);
		const vera = await signedIn(sql, "vera", csrf);

		expect((await send(sql, "GET", "/api/v1/jobs/1", ed)).status).toBe(200);
		expect((await send(sql, "GET", "/api/v1/jobs/1", admin)).status).toBe(200);
		// Another editor holds `import` and still sees nothing: not its starter, not an admin.
		expect((await send(sql, "GET", "/api/v1/jobs/1", eli)).status).toBe(404);
		// A viewer lacks the type's permission before the starter rule is reached — and the *starter*
		// who lacks it is refused too (job 5 is vera's own row, captured as `viewer_own`).
		expect((await send(sql, "GET", "/api/v1/jobs/1", vera)).status).toBe(404);
		expect((await send(sql, "GET", "/api/v1/jobs/5", vera)).status).toBe(404);
		expect((await send(sql, "GET", "/api/v1/jobs/1")).status).toBe(401);
	});

	it("Ci4ApiJobsTest:86 — a type without a permission is never shown, and errors stay generic", async () => {
		const admin = await signedIn(sql, "admin", csrf);
		const other = await send(sql, "GET", "/api/v1/jobs/4", admin);
		expect(other.status).toBe(404);
		expect(JSON.parse(other.text)).toEqual({
			type: "about:blank",
			title: "Not Found",
			status: 404,
			detail: "Job not found.",
			code: "not_found",
		});

		const failed = await send(sql, "GET", "/api/v1/jobs/3", admin);
		const body = JSON.parse(failed.text) as Record<string, unknown>;
		expect([body.status, body.error]).toEqual([
			"failed",
			"The job stopped on an internal error. The server log has the details.",
		]);
		expect(Object.keys(body)).toEqual(["id", "type", "status", "progress", "result", "error"]);
	});

	it("reconciles the row before it answers: a view is never served from a raw row", async () => {
		// A `running` restore row whose manifest is gone is v3's `closeExpired(NOT_FOUND)`: the GET
		// repairs it rather than showing a status nothing will ever finish.
		await sql.batch([
			statement("DELETE FROM jobs"),
			statement("DELETE FROM sqlite_sequence WHERE name = 'jobs'"),
			statement(
				`INSERT INTO jobs (type, status, payload, attempts, max_attempts, actor, lease_owner, lease_until,
					run_after, created_at, updated_at, started_at)
				 VALUES ('restore.confirm','running','{"upload":"0123456789abcdef0123456789abcdef","owner":"local","settings":false}',1,1,'admin','gone',?,'2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00')`,
				["2000-01-01 00:00:00"],
			),
		]);
		const admin = await signedIn(sql, "admin", csrf);
		const shown = await send(sql, "GET", "/api/v1/jobs/1", admin);
		expect(shown.status).toBe(200);
		expect((JSON.parse(shown.text) as { status: string }).status).toBe("failed");
	});
});

describe("Ci4ApiRestoreJobTest:42 — the confirm's job, read back", () => {
	let sql: Sql;
	const csrf = newToken();

	beforeEach(async () => {
		// `wake()` alarms the *installation's* object (`INSTALLATION_ID`), so this case's database has to
		// be the one that object owns — otherwise the alarm fires somewhere the rows are not.
		sql = durableObjectSql(
			env.INSTALLATION.get(env.INSTALLATION.idFromName(INSTALLATION_ID)) as unknown as InstallationStub,
		);
		await runMigrations(sql);
		await seed(sql);
		for (const object of (
			await env.BLOBS.list({ prefix: `installations/${INSTALLATION_ID}/uploads/restore/` })
		).objects) {
			await env.BLOBS.delete(object.key);
		}
	});

	it("testConfirmReturnsTheJobAndASecondConfirmDoesNotRestoreAgain", async () => {
		// An editor, not an admin: `ed` holds `restore` but not `settings`, so the confirm asks for the
		// rows only and the backup's settings take S3d's warning instead of S3f's refusal (D238).
		const admin = await signedIn(sql, "ed", csrf);
		const zips = restoreFixture.zips as unknown as Readonly<Record<string, string>>;
		const zip = new Uint8Array(Buffer.from(zips.good as string, "base64"));
		expect(zip.length).toBeGreaterThan(0);

		const created = await sendJson(sql, "POST", "/api/v1/restores", admin, csrf, {
			size: zip.length,
			sha256: await sha256Hex(zip),
		});
		expect(created.status).toBe(201);
		const id = (JSON.parse(created.text) as { id: string }).id;
		await sendChunk(sql, id, zip, admin, csrf);
		const dry = await sendJson(sql, "POST", `/api/v1/restores/${id}/finish`, admin, csrf, {});
		expect(dry.status).toBe(200);

		const confirm = await sendJson(sql, "POST", `/api/v1/restores/${id}/confirm`, admin, csrf, {
			confirm: true,
		});
		expect(confirm.status).toBe(202);
		const job = JSON.parse(confirm.text) as { id: number; type: string; status: string };
		expect([job.type, job.status]).toEqual(["restore.confirm", "queued"]);
		expect(confirm.headers?.get("location")).toBe(`/api/v1/jobs/${job.id}`);

		const stub = env.INSTALLATION.get(env.INSTALLATION.idFromName(INSTALLATION_ID));
		// An alarm in the future, so `runDurableObjectAlarm()` drives this run rather than racing a due one.
		await runInDurableObject(
			stub,
			async (_instance: unknown, state: { storage: { setAlarm: (at: number) => Promise<void> } }) => {
				await state.storage.setAlarm(Date.now() + 3_600_000);
			},
		);
		expect(await runDurableObjectAlarm(stub)).toBe(true);

		const seen = await send(sql, "GET", `/api/v1/jobs/${job.id}`, admin);
		expect(seen.status).toBe(200);
		const body = JSON.parse(seen.text) as Record<string, unknown>;
		expect(body.status).toBe("done");
		expect(body.progress).toEqual({ done: 1, total: 1 });
		expect((body.result as { restored: boolean }).restored).toBe(true);
		expect(body.error).toBeNull();

		const again = await sendJson(sql, "POST", `/api/v1/restores/${id}/confirm`, admin, csrf, {
			confirm: true,
		});
		expect(again.status).toBe(200);
		expect((JSON.parse(again.text) as { restored: boolean }).restored).toBe(true);
		const count = await sql.all({ sql: "SELECT COUNT(*) AS n FROM jobs WHERE type = 'restore.confirm'" });
		expect(Number(count[0]?.n)).toBe(1);
	});
});
