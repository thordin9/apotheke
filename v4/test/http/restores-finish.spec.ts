// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `POST /api/v1/restores/{id}/finish` (plan §5 Phase 5 S3b, D223): v3's answers, replayed against
// `test/fixtures/php-restore-finish.json` — captured from v3 itself by
// `v4/scripts/gen-restore-finish-fixture.sh`, which also carries the archives as base64.
//
// Each answer is compared **field for field**: the status, every header the fixture pins, and the body
// bytes. The upload's id is normalised in the fixture (`<id>`, `<warn>`, `<bad>`, `<mismatch>`,
// `<short>`, `<done>`) and replaced here with v4's own; `created_at` is **not** normalised away — the
// fixture holds `<datetime>` because the value is a clock reading, and this file asserts that v4
// answers the literal the archive carries (`fixture.clock`) *and* that the rest of the body matches.
//
// `confirm` is not replayed here: it is S4's and answers 202 (D228 — v4 has no synchronous confirm). Its
// captured 409 (`finish_after_confirm`) is reproduced by seeding the record's status, which is the state
// confirm leaves behind.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { manifestKey } from "../../src/backup/restores";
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
import fixture from "../fixtures/php-restore-finish.json";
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
	readonly response: {
		readonly status: number;
		readonly headers: Readonly<Record<string, string>>;
		readonly body?: string;
	};
}

const ANSWERS = fixture.answers as unknown as readonly Answer[];
const ZIPS = fixture.zips as unknown as Readonly<Record<string, string>>;

const captured = (name: string): Answer["response"] => {
	const answer = ANSWERS.find((step) => step.name === name);
	if (answer === undefined) {
		throw new Error(`no captured answer ${name}`);
	}
	return answer.response;
};

const zip = (name: string): Uint8Array => new Uint8Array(Buffer.from(ZIPS[name] as string, "base64"));

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p5-finish-api-${n}`)) as unknown as InstallationStub,
	);
};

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

/** One upload of one archive, chunk by chunk, as a client sends it. */
const upload = async (
	sql: Sql,
	cookie: string,
	csrf: string,
	bytes: Uint8Array,
	sha256?: string,
): Promise<string> => {
	const body =
		sha256 === undefined
			? JSON.stringify({ size: bytes.length })
			: JSON.stringify({ size: bytes.length, sha256 });
	const created = await send(sql, "POST", "/api/v1/restores", { cookie, csrf, body });
	expect(created.status).toBe(201);
	const id = (JSON.parse(created.text) as { id: string }).id;
	const chunkSize = 1_048_576;
	for (let at = 0, index = 0; at < bytes.length; at += chunkSize, index += 1) {
		const form = new FormData();
		form.set("chunk", new Blob([bytes.subarray(at, Math.min(at + chunkSize, bytes.length))]), "chunk.bin");
		const headers = new Headers({ cookie, origin: "http://localhost", "x-csrf-token": csrf });
		const request = new Request(`http://localhost/api/v1/restores/${id}/chunks/${index}`, {
			method: "POST",
			headers,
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
	}
	return id;
};

const clearBucket = async (): Promise<void> => {
	for (const object of (await env.BLOBS.list({ prefix: "installations/default/uploads/restore/" })).objects) {
		await env.BLOBS.delete(object.key);
	}
};

/** The body with v4's ids put back where the capture's were normalised. */
const shape = (text: string, ids: Readonly<Record<string, string>>): string =>
	text.replace(/<(id|warn|bad|mismatch|short|done)>/g, (whole, which: string) => ids[which] ?? whole);

const expectAnswer = (sent: Sent, name: string, ids: Readonly<Record<string, string>>): void => {
	const want = captured(name);
	expect(sent.status, name).toBe(want.status);
	for (const [header, value] of Object.entries(want.headers)) {
		expect(sent.headers.get(header), `${name}: ${header}`).toBe(shape(value, ids));
	}
	// `created_at` is the archive's own timestamp, and the fixture records it as `<datetime>` only
	// because the archive's is a clock reading. v4 reads it out of the zip, so it must be the literal.
	const body = shape(sent.text, ids).replace(/<datetime>/g, fixture.clock);
	expect(body, name).toBe(shape(want.body ?? "", ids).replace(/<datetime>/g, fixture.clock));
};

describe("POST /api/v1/restores/{id}/finish", () => {
	let sql: Sql;
	let admin = "";
	let adminCsrf = "";
	let viewer = "";
	let viewerCsrf = "";

	beforeEach(async () => {
		sql = fresh();
		await seedUsers(sql);
		await clearBucket();
		adminCsrf = newToken();
		viewerCsrf = newToken();
		admin = await signedIn(sql, "admin", adminCsrf);
		viewer = await signedIn(sql, "viewer", viewerCsrf);
	});

	it("a signed-out request is the chain's own 401 (finish_guest)", async () => {
		const sent = await send(sql, "POST", "/api/v1/restores/00000000000000000000000000000000/finish", {
			cookie: CONSENTED,
		});
		expectAnswer(sent, "finish_guest", {});
	});

	it("the dry run answers v3's body, the archive's own created_at included (finish_ok)", async () => {
		const id = await upload(sql, admin, adminCsrf, zip("good"));
		const sent = await send(sql, "POST", `/api/v1/restores/${id}/finish`, { cookie: admin, csrf: adminCsrf });
		expectAnswer(sent, "finish_ok", { id });
		// And the upload is left `ready`, which is what the body's `status` says.
		const shown = await send(sql, "GET", `/api/v1/restores/${id}`, { cookie: admin });
		expect((JSON.parse(shown.text) as { status: string }).status).toBe("ready");
	});

	it("a photo and an attachment the archive does not carry are warnings (finish_warn)", async () => {
		const id = await upload(sql, admin, adminCsrf, zip("warn"));
		const sent = await send(sql, "POST", `/api/v1/restores/${id}/finish`, { cookie: admin, csrf: adminCsrf });
		expectAnswer(sent, "finish_warn", { warn: id });
	});

	it("an entry the backup never writes is a 422 on the field backup, and the upload is gone (finish_badname)", async () => {
		const id = await upload(sql, admin, adminCsrf, zip("badname"));
		const sent = await send(sql, "POST", `/api/v1/restores/${id}/finish`, { cookie: admin, csrf: adminCsrf });
		expectAnswer(sent, "finish_badname", { bad: id });
		const body = JSON.parse(sent.text) as { errors: Record<string, string> };
		expect(Object.keys(body.errors)).toEqual(["backup"]);
		const gone = await send(sql, "GET", `/api/v1/restores/${id}`, { cookie: admin });
		expectAnswer(gone, "show_badname", { bad: id });
	});

	it("a digest that does not match is 422 on upload, and the upload is gone (finish_mismatch)", async () => {
		const id = await upload(sql, admin, adminCsrf, zip("good"), "0".repeat(64));
		const sent = await send(sql, "POST", `/api/v1/restores/${id}/finish`, { cookie: admin, csrf: adminCsrf });
		expectAnswer(sent, "finish_mismatch", { mismatch: id });
		const body = JSON.parse(sent.text) as { errors: Record<string, string> };
		expect(Object.keys(body.errors)).toEqual(["backup"]);
		const gone = await send(sql, "GET", `/api/v1/restores/${id}`, { cookie: admin });
		expectAnswer(gone, "show_mismatch", { mismatch: id });
	});

	it("an upload that never finished is 409, and the record stays (finish_incomplete)", async () => {
		const created = await send(sql, "POST", "/api/v1/restores", {
			cookie: admin,
			csrf: adminCsrf,
			body: JSON.stringify({ size: 10 }),
		});
		const id = (JSON.parse(created.text) as { id: string }).id;
		const sent = await send(sql, "POST", `/api/v1/restores/${id}/finish`, { cookie: admin, csrf: adminCsrf });
		expectAnswer(sent, "finish_incomplete", { short: id });
		const shown = await send(sql, "GET", `/api/v1/restores/${id}`, { cookie: admin });
		expect(shown.status).toBe(200);
	});

	it("a record this account already confirmed is 409 (finish_after_confirm)", async () => {
		const id = await upload(sql, admin, adminCsrf, zip("good"));
		const first = await send(sql, "POST", `/api/v1/restores/${id}/finish`, {
			cookie: admin,
			csrf: adminCsrf,
		});
		expect(first.status).toBe(200);
		// The state `confirm` leaves behind, written where confirm would write it: S3c owns the route,
		// not the manifest's vocabulary.
		const object = await env.BLOBS.get(`installations/default/${manifestKey(id)}`);
		if (object === null) {
			throw new Error("no manifest");
		}
		const manifest = JSON.parse(new TextDecoder().decode(await object.arrayBuffer())) as Record<
			string,
			unknown
		>;
		manifest.status = "restored";
		await env.BLOBS.put(`installations/default/${manifestKey(id)}`, JSON.stringify(manifest));
		const sent = await send(sql, "POST", `/api/v1/restores/${id}/finish`, { cookie: admin, csrf: adminCsrf });
		expectAnswer(sent, "finish_after_confirm", { done: id });
	});

	it("a role without restore is refused by the permission filter (finish_viewer)", async () => {
		const id = await upload(sql, admin, adminCsrf, zip("good"));
		const sent = await send(sql, "POST", `/api/v1/restores/${id}/finish`, {
			cookie: viewer,
			csrf: viewerCsrf,
		});
		expectAnswer(sent, "finish_viewer", { done: id });
	});

	it("an id that is not this account's is 404 before the archive is read", async () => {
		const sent = await send(sql, "POST", "/api/v1/restores/00000000000000000000000000000000/finish", {
			cookie: admin,
			csrf: adminCsrf,
		});
		expect(sent.status).toBe(404);
		expect(JSON.parse(sent.text)).toEqual({
			type: "about:blank",
			title: "Not Found",
			status: 404,
			detail: "Restore upload not found.",
			code: "not_found",
		});
	});
});
