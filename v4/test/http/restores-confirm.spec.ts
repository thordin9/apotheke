// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `POST /api/v1/restores/{id}/confirm` (plan §5 Phase 5 S4, D228/D232/D240/D241), v3's
// `RestoresController::confirm()`/`queued()`/`accepted()` ported, driven through the real chain.
//
// Seven cases:
//   * the 202, `Location: /api/v1/jobs/<id>` and `Job::view()`'s six fields — the header is minted here
//     and answered by S6a's own spec (D241);
//   * a second confirm of the same upload answers the same job, not a second one (v3's `queued()`);
//   * `{"confirm": true}` is required: anything else is v3's 422 with the sentence on `errors.upload`;
//   * a `failed` record answers 422 with the kept message on `errors.upload` — **D232's coercion**, which
//     belongs to `answer()` and not to the store (the store throws a code-0 `UserError`);
//   * a chain refusal (401 for a guest, 403 for a viewer without `restore`) is the chain's, not this
//     route's;
//   * the alarm: `runDurableObjectAlarm()` on the installation's object runs the queued job to `done`,
//     which is the only proof the trigger is wired.
//
// The upload is a real one: created and chunked through the routes, `finish`ed with a real archive from
// `php-restore-finish.json`, so what the job restores is v3's own writer's output.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { manifestKey, RestoreUploads } from "../../src/backup/restores";
import { D1Sql } from "../../src/db/d1";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { type Sql, statement } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { JobQueue, view } from "../../src/jobs/queue";
import { payload as jobPayload, ONCE, TYPE } from "../../src/jobs/restore-confirm";
import { INSTALLATION_ID, R2Blobs } from "../../src/platform/blobs";
import { loadConfig } from "../../src/platform/config";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { newToken } from "../../src/session/csrf";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import fixture from "../fixtures/php-restore-finish.json";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";
const ZIPS = fixture.zips as unknown as Readonly<Record<string, string>>;
const zip = (name: string): Uint8Array => new Uint8Array(Buffer.from(ZIPS[name] as string, "base64"));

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

let n = 0;
const fresh = (): Sql => {
	if (env.DB_DRIVER === "d1") {
		return new D1Sql(env.DB);
	}
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s4-confirm-api-${n}`)) as unknown as InstallationStub,
	);
};

const seedUsers = async (sql: Sql): Promise<void> => {
	await sql.batch([
		statement("DELETE FROM users"),
		statement("DELETE FROM roles"),
		statement("DELETE FROM sessions"),
		statement("DELETE FROM settings"),
		statement("DELETE FROM sqlite_sequence WHERE name IN ('users','roles')"),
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
			["viewer", "viewer"],
		].map(([name, role]) =>
			statement(
				`INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
				 VALUES (?,?,?,?,'active','2026-01-01 00:00:00',NULL,'')`,
				[name, String(name).trim().toLowerCase(), hash, role],
			),
		),
	);
};

const signedIn = async (sql: Sql, name: string, csrf: string): Promise<string> => {
	const rows = await sql.all({
		sql: "SELECT id, password_hash, session_epoch FROM users WHERE username_key = ?",
		params: [name],
	});
	const row = rows[0];
	if (row === undefined) {
		throw new Error(`no account ${name}`);
	}
	const epoch = await sessionEpoch({
		id: Number(row.id),
		passwordHash: String(row.password_hash),
		sessionEpoch: String(row.session_epoch),
	});
	const raw = crypto.getRandomValues(new Uint8Array(32));
	const sid = btoa(String.fromCharCode(...raw))
		.replace(/\+/g, "-")
		.replace(/\//g, ",")
		.replace(/=+$/, "");
	await writeSession(sql, {
		id: sid,
		values: { uid: Number(row.id), authEpoch: epoch, csrf, lastActivity: NOW, signedInAt: NOW },
		now: NOW,
		lifetimeSeconds: LIFETIME,
	});
	return `${CONSENTED}; apothekesid=${sid}`;
};

interface Sent {
	readonly status: number;
	readonly headers: Headers;
	readonly text: string;
}

const send = async (
	sql: Sql,
	method: string,
	path: string,
	init: { readonly cookie?: string; readonly csrf?: string; readonly body?: string } = {},
): Promise<Sent> => {
	const headers = new Headers();
	if (init.cookie !== undefined) {
		headers.set("cookie", init.cookie);
	}
	if (init.body !== undefined) {
		headers.set("content-type", "application/json");
	}
	if (method !== "GET") {
		headers.set("origin", "http://localhost");
		if (init.csrf !== undefined) {
			headers.set("x-csrf-token", init.csrf);
		}
	}
	const built = new Request(`http://localhost${path}`, {
		method,
		headers,
		...(init.body === undefined ? {} : { body: init.body }),
	});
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
		headers: routed.response.headers,
		text: await routed.response.text(),
	};
};

const upload = async (sql: Sql, cookie: string, csrf: string, bytes: Uint8Array): Promise<string> => {
	const created = await send(sql, "POST", "/api/v1/restores", {
		cookie,
		csrf,
		body: JSON.stringify({ size: bytes.length }),
	});
	expect(created.status).toBe(201);
	const id = (JSON.parse(created.text) as { id: string }).id;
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
	const finished = await send(sql, "POST", `/api/v1/restores/${id}/finish`, { cookie, csrf });
	expect(finished.status).toBe(200);
	return id;
};

const clearBucket = async (prefix = INSTALLATION_ID): Promise<void> => {
	for (const object of (await env.BLOBS.list({ prefix: `installations/${prefix}/uploads/restore/` }))
		.objects) {
		await env.BLOBS.delete(object.key);
	}
};

describe("POST /api/v1/restores/{id}/confirm", () => {
	let sql: Sql;
	let admin = "";
	let adminCsrf = "";
	let viewer = "";
	let viewerCsrf = "";

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await clearBucket();
		adminCsrf = newToken();
		viewerCsrf = newToken();
		admin = await signedIn(sql, "admin", adminCsrf);
		viewer = await signedIn(sql, "viewer", viewerCsrf);
	});

	it("answers 202 with Location and Job::view()'s six fields", async () => {
		const id = await upload(sql, admin, adminCsrf, zip("good"));
		const sent = await send(sql, "POST", `/api/v1/restores/${id}/confirm`, {
			cookie: admin,
			csrf: adminCsrf,
			body: JSON.stringify({ confirm: true }),
		});
		expect(sent.status).toBe(202);
		const body = JSON.parse(sent.text) as Record<string, unknown>;
		expect(Object.keys(body)).toEqual(["id", "type", "status", "progress", "result", "error"]);
		expect(body.id).toBe(1);
		expect(body.type).toBe(TYPE);
		expect(body.status).toBe("queued");
		expect(body.progress).toBeNull();
		expect(body.result).toBeNull();
		expect(body.error).toBeNull();
		expect(sent.headers.get("Location")).toBe("/api/v1/jobs/1");
		expect(sent.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
		expect(sent.headers.get("Cache-Control")).toBe("no-store");
		// The row is real, and the view is the row's (`Job::view()`), not a literal built by the route.
		const row = await new JobQueue(sql).find(1);
		expect(row === null ? null : view(row)).toEqual(body);
		// The request enqueued a real row (`queued` above), and the job it minted is the one the queue
		// holds. The alarm itself is the next case's subject: it fires on its own clock, so asserting on
		// its timestamp here would be asserting on the runner's timing, not on this route.
	});

	it("a second confirm answers the same job, not a second one", async () => {
		const id = await upload(sql, admin, adminCsrf, zip("good"));
		const first = await send(sql, "POST", `/api/v1/restores/${id}/confirm`, {
			cookie: admin,
			csrf: adminCsrf,
			body: JSON.stringify({ confirm: true }),
		});
		const second = await send(sql, "POST", `/api/v1/restores/${id}/confirm`, {
			cookie: admin,
			csrf: adminCsrf,
			body: JSON.stringify({ confirm: true }),
		});
		expect(second.status).toBe(202);
		expect((JSON.parse(second.text) as { id: number }).id).toBe(
			(JSON.parse(first.text) as { id: number }).id,
		);
		expect(Number((await sql.all(statement("SELECT COUNT(*) AS n FROM jobs")))[0]?.n)).toBe(1);
	});

	it('without {"confirm": true} the answer is v3\'s 422 on errors.upload', async () => {
		const id = await upload(sql, admin, adminCsrf, zip("good"));
		const sent = await send(sql, "POST", `/api/v1/restores/${id}/confirm`, {
			cookie: admin,
			csrf: adminCsrf,
			body: JSON.stringify({}),
		});
		expect(sent.status).toBe(422);
		const body = JSON.parse(sent.text) as { errors: Record<string, string> };
		expect(Object.keys(body.errors)).toEqual(["upload"]);
		expect(body.errors.upload).toBe(
			'Set "confirm": true to replace the whole catalog, for everyone, with this backup.',
		);
		expect(Number((await sql.all(statement("SELECT COUNT(*) AS n FROM jobs")))[0]?.n)).toBe(0);
	});

	it("a failed record is 422 with its kept sentence on errors.upload (D232)", async () => {
		const id = await upload(sql, admin, adminCsrf, zip("good"));
		// The state a failed restore leaves behind: the manifest's own owner, kept, at `failed` with the
		// sentence it stored. The store throws a code-0 `UserError` for it; the 422 is `answer()`'s (D232).
		const key = `installations/${INSTALLATION_ID}/${manifestKey(id)}`;
		const raw = await env.BLOBS.get(key);
		const stored = JSON.parse(new TextDecoder().decode((await raw?.arrayBuffer()) as ArrayBuffer)) as Record<
			string,
			unknown
		>;
		await env.BLOBS.put(
			key,
			JSON.stringify({ ...stored, status: "failed", result: { error: "The backup could not be restored." } }),
		);
		const sent = await send(sql, "POST", `/api/v1/restores/${id}/confirm`, {
			cookie: admin,
			csrf: adminCsrf,
			body: JSON.stringify({ confirm: true }),
		});
		expect(sent.status).toBe(422);
		const body = JSON.parse(sent.text) as { status: number; code: string; errors: Record<string, string> };
		expect(body.status).toBe(422);
		expect(body.code).toBe("validation.failed");
		expect(body.errors).toEqual({ upload: "The backup could not be restored." });
	});

	it("a guest is the chain's 401 and a viewer without restore is the chain's 403", async () => {
		const id = "0".repeat(32);
		const guest = await send(sql, "POST", `/api/v1/restores/${id}/confirm`, { cookie: CONSENTED });
		expect(guest.status).toBe(401);
		const denied = await send(sql, "POST", `/api/v1/restores/${id}/confirm`, {
			cookie: viewer,
			csrf: viewerCsrf,
			body: JSON.stringify({ confirm: true }),
		});
		expect(denied.status).toBe(403);
		expect((JSON.parse(denied.text) as { code: string }).code).toBe("permission.denied");
	});

	it("the alarm runs the queued job to done", async () => {
		// The alarm is the installation's object, and under DB_DRIVER=sqlite that object owns the database;
		// so the row and the upload are seeded where the alarm will look — the same object, the default
		// bucket prefix (`src/jobs/trigger.ts`).
		n += 1;
		const name = `s4-alarm-${n}`;
		const stub = env.INSTALLATION.get(env.INSTALLATION.idFromName(name));
		const alarmSql = env.DB_DRIVER === "d1" ? sql : durableObjectSql(stub as unknown as InstallationStub);
		await runMigrations(alarmSql);
		await clearBucket();
		const store = new RestoreUploads(new R2Blobs(env.BLOBS, INSTALLATION_ID), {
			chunkBytes: 1_048_576,
			maxBytes: 20 * 1_048_576,
			maxOpen: 8,
			owner: async () => "local",
		});
		const bytes = zip("good");
		const [id] = await store.create(bytes.length, null);
		await store.append(id, 0, bytes, bytes.length);
		await store.finish(id, async () => []);
		const queue = new JobQueue(alarmSql);
		await queue.enqueue(TYPE, jobPayload(id, "local", false), "ada", ONCE);
		// An alarm in the future, so `runDurableObjectAlarm()` drives this run rather than racing a due one.
		await runInDurableObject(stub, async (_instance, state) => {
			await state.storage.setAlarm(Date.now() + 3_600_000);
		});
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		const row = await queue.find(1);
		expect(row?.status).toBe("done");
		expect(row?.checkpoint).toEqual({ done: 1, total: 1 });
		expect((await store.get(id)).status).toBe("restored");
		const items = await alarmSql.all(statement("SELECT name FROM items ORDER BY name"));
		expect(items.map((entry) => String(entry.name))).toEqual(["Mug", "Stove", "Tent"]);
	});
});
