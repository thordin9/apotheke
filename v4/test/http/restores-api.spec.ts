// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The four restore-upload routes (plan §5 Phase 5 S3a, D218): v3's answers, replayed against
// `test/fixtures/php-restores.json` — captured over HTTP from a migrated and seeded install by
// `v4/scripts/gen-restores-fixture.sh`, which also pins the chunk size (8 MiB) with the server's own
// ini so the fixture does not record this box's `php.ini`.
//
// The answers are compared **field for field**: the status, every header the fixture pins, and the body
// bytes — so a key added to the view, a key renamed, a sentence changed or a `Content-Type` dropped
// each fails here. The answers are replayed in the order the capture drove them, because three of them
// depend on the upload the earlier ones made; the upload's id is v4's own (the capture's was
// normalised), so `<id>` and `<short>` are replaced as the run makes them.
//
// `POST …/finish` is not here: it is S3b's, and `test/http/restores-finish.spec.ts` replays its own
// capture against it. `POST …/confirm` still answers 501 (S4, D228), which is why `router.spec.ts`'s sweep
// sees that one route refuse rather than answer.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { loadConfig } from "../../src/platform/config";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { newToken } from "../../src/session/csrf";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import fixture from "../fixtures/php-restores.json";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";

/** `MAX_UPLOAD_MB=20` and the three restore defaults: the numbers the capture pinned. */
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
	readonly state: string;
	readonly request: {
		readonly method: string;
		readonly path: string;
		readonly multipart?: { readonly field: string; readonly bytes: string };
	};
	readonly response: {
		readonly status: number;
		readonly headers: Readonly<Record<string, string>>;
		readonly body?: string;
	};
}

const ANSWERS = fixture.answers as unknown as readonly Answer[];

/** The JSON bodies the capture sent, by answer name — a replayed request is the captured one. */
const BODIES: Readonly<Record<string, string>> = {
	create_guest: '{"size":4}',
	create_notJson: '{"size":',
	create_noSize: "{}",
	create_badSha: '{"size":4,"sha256":"ABC"}',
	create_tooBig: '{"size":545259521}',
	create_noCsrf: '{"size":4}',
	create_ok: '{"size":4}',
	create_short: '{"size":10}',
	create_viewer: '{"size":4}',
};

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p5-restores-api-${n}`)) as unknown as InstallationStub,
	);
};

/** Sign-in on, the built-in roles, an admin, and `viewer` — which may not restore. */
const seedUsers = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
		{ sql: "DELETE FROM settings" },
		{ sql: "DELETE FROM sqlite_sequence WHERE name IN ('users','roles')" },
		{
			sql: "INSERT INTO settings (name, value, updated_at) VALUES ('auth_enabled', 'true', '2026-01-01 00:00:00')",
		},
	]);
	await sql.batch(
		ROLE_DEFAULTS.map(([key, name, perms]) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,?,'2026-01-01 00:00:00')",
			params: [key, name, permsJson(perms), 1],
		})),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch(
		[
			["admin", "admin"],
			["viewer", "viewer"],
		].map(([name, role]) => ({
			sql: `INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
				VALUES (?,?,?,?,'active','2026-01-01 00:00:00',NULL,'')`,
			params: [name, String(name).trim().toLowerCase(), hash, role],
		})),
	);
};

/** A session row for `name`, and the cookie that carries it. */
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

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

/** `hash('sha256', $text)`, hex — the owner key's second half. */
const sha256Hex = async (text: string): Promise<string> => {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
	return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
};

interface Sent {
	readonly status: number;
	readonly headers: Headers;
	readonly text: string;
}

/** One request through the real session load, chain and handler, as `index.ts` drives them. */
const send = async (
	sql: Sql,
	request: Answer["request"],
	init: { readonly cookie?: string; readonly csrf?: string; readonly body?: string } = {},
): Promise<Sent> => {
	const headers = new Headers();
	if (init.cookie !== undefined) {
		headers.set("cookie", init.cookie);
	}
	let body: BodyInit | undefined;
	if (request.multipart !== undefined) {
		const form = new FormData();
		form.set(request.multipart.field, new Blob([bytesOf(request.multipart.bytes)]), "chunk.bin");
		body = form;
	} else if (init.body !== undefined) {
		body = init.body;
		headers.set("content-type", "application/json");
	}
	// `apicsrf` guards every state-changing verb, DELETE included: the capture sent the token and the
	// origin on the DELETE too, and a request without them is v3's 403 on both runtimes.
	if (request.method !== "GET") {
		headers.set("origin", "http://localhost");
		if (init.csrf !== undefined) {
			headers.set("x-csrf-token", init.csrf);
		}
	}
	const built = new Request(`http://localhost${request.path}`, {
		method: request.method,
		headers,
		...(body === undefined ? {} : { body }),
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

/** Every object the store keeps with this suite's installation, deleted: the bucket outlives a test. */
const clearBucket = async (): Promise<void> => {
	for (const object of (await env.BLOBS.list({ prefix: "installations/default/uploads/restore/" })).objects) {
		await env.BLOBS.delete(object.key);
	}
};

describe("POST /api/v1/restores and its three follow-ups", () => {
	let sql: Sql;
	let admin = "";
	let adminCsrf = "";
	let viewer = "";
	let viewerCsrf = "";

	beforeEach(async () => {
		sql = fresh();
		await seedUsers(sql);
		await clearBucket();
		// The token each client sends is the session's own: a client reads it from its last state
		// answer, and here it is read the same way that answer carries it.
		adminCsrf = newToken();
		viewerCsrf = newToken();
		admin = await signedIn(sql, "admin", adminCsrf);
		viewer = await signedIn(sql, "viewer", viewerCsrf);
	});

	it("replays every captured answer byte for byte", async () => {
		const made: Record<string, string> = {};
		for (const step of ANSWERS) {
			const path = step.request.path.replace(/<(id|short)>/g, (_whole, which: string) => made[which] ?? "");
			// `create_guest` is nobody; `create_viewer` is the account that may not restore; everything
			// else is the admin. `create_noCsrf` is the one write that sends no token.
			const guest = step.name === "create_guest";
			const who = step.name === "create_viewer" ? "viewer" : "admin";
			const csrf =
				guest || step.name === "create_noCsrf" ? undefined : who === "viewer" ? viewerCsrf : adminCsrf;
			// The guest's request carries the consent cookie and no session, exactly as the capture sent
			// it — without consent the filter answers 403 before the permission filter is reached.
			const cookie = guest ? CONSENTED : who === "viewer" ? viewer : admin;
			const sent = await send(
				sql,
				{ ...step.request, path },
				{
					...(cookie === undefined ? {} : { cookie }),
					...(csrf === undefined ? {} : { csrf }),
					...(BODIES[step.name] === undefined ? {} : { body: BODIES[step.name] as string }),
				},
			);

			const where = `${step.name} (${step.request.method} ${path})`;
			expect(sent.status, where).toBe(step.response.status);
			// A start answers the id it made, and the capture normalised it: keep it here, so the
			// `Location` this answer carries and every later path can put it back.
			if (step.name === "create_ok") {
				made.id = (JSON.parse(sent.text) as { id: string }).id;
			}
			if (step.name === "create_short") {
				made.short = (JSON.parse(sent.text) as { id: string }).id;
			}
			for (const [name, value] of Object.entries(step.response.headers)) {
				expect(sent.headers.get(name), `${where}: ${name}`).toBe(
					value.replace(/<(id|short)>/g, (_whole, which: string) => made[which] ?? ""),
				);
			}
			// The body is compared as the fixture has it, with v4's own ids put back where the capture's
			// were normalised; nothing else is allowed to differ.
			const expected = (step.response.body ?? "").replace(
				/<(id|short)>/g,
				(_whole, which: string) => made[which] ?? "",
			);
			expect(sent.text, where).toBe(expected);
		}
	});

	it("the manifest names the account by its identity, not its id (:391 at the API)", async () => {
		// v3's owner key is `user:<id>:<sha256 of created_at>` (`Services::restoreOwner()`), and this is
		// where v4 computes it — the store's own case (`test/backup/restores-upload.spec.ts:391`) hands
		// the keys in, so without this the key would be right in the store and wrong in the app.
		const sent = await send(
			sql,
			{ method: "POST", path: "/api/v1/restores" },
			{ cookie: admin, csrf: adminCsrf, body: '{"size":4}' },
		);
		expect(sent.status).toBe(201);
		const id = (JSON.parse(sent.text) as { id: string }).id;
		const stored = await env.BLOBS.get(`installations/default/uploads/restore/${id}/manifest.json`);
		expect(stored).not.toBeNull();
		const manifest = JSON.parse(await (stored as R2ObjectBody).text()) as { owner: string };
		// The row's `created_at` is the one `seedUsers` wrote, and the sha256 is of that string.
		expect(manifest.owner).toBe(`user:1:${await sha256Hex("2026-01-01 00:00:00")}`);
	});

	it("a finished upload answers next_chunk null and the outcome it kept (:524's record)", async () => {
		// No capture reaches this: only `confirm()` writes a `restored` record, and that is S3c's. The
		// rule is v3's `view()` (`RestoresController.php:229-233`): `next_chunk` is null unless the
		// upload is still `uploading`, and `result` appears when the manifest carries one. The record is
		// seeded as v3 writes it, exactly like `:524`'s three.
		const [id] = ["a".repeat(32)];
		await env.BLOBS.put(
			`installations/default/uploads/restore/${id}/manifest.json`,
			JSON.stringify({
				owner: `user:1:${await sha256Hex("2026-01-01 00:00:00")}`,
				size: 4,
				sha256: null,
				chunk_size: 8_388_608,
				received: 4,
				next: 1,
				status: "restored",
				result: { tables: {}, photos: 0, warnings: [], token_cleared: false },
			}),
		);
		const sent = await send(sql, { method: "GET", path: `/api/v1/restores/${id}` }, { cookie: admin });
		expect(sent.status).toBe(200);
		expect(JSON.parse(sent.text)).toEqual({
			id,
			status: "restored",
			size: 4,
			chunk_size: 8_388_608,
			received: 4,
			next_chunk: null,
			idle_seconds: 3600,
			result: { tables: {}, photos: 0, warnings: [], token_cleared: false },
		});
	});

	it("an account deleted after it signed in is refused as a guest", async () => {
		// v3 `RestoreUploadsTest:476` (N-1642), which is about the owner key: the row is gone, so the
		// key is null and the start is 403 rather than an upload under a key nothing can open.
		await sql.batch([{ sql: "DELETE FROM users WHERE username_key = 'admin'" }]);
		const sent = await send(
			sql,
			{ method: "POST", path: "/api/v1/restores" },
			{ cookie: admin, csrf: adminCsrf, body: '{"size":4}' },
		);
		// The session's account is gone, so `resolveActor` resolves nobody and the permission filter
		// answers first: v3's own 401 for "sign in", not a 403 with an upload behind it.
		expect(sent.status).toBe(401);
		expect(sent.text).toBe(
			'{"type":"about:blank","title":"Unauthorized","status":401,"detail":"Sign in first.","code":"auth.required"}',
		);
		expect((await env.BLOBS.list({ prefix: "installations/default/uploads/restore/" })).objects).toEqual([]);
	});
});
