// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `/backup`'s four routes (plan §5 Phase 5 S6b.3, D275): `BackupController::index|upload|confirm|check`
// through the real filter chain, the page's own upload store and the page's own confirm path.
//
// The page's bytes are `test/html/backup.spec.ts`'s job (four captured documents, compared exactly).
// This file is about the four answers a fixture cannot hold: which sections a role gets, the upload's
// multipart round trip into S3a's store, the confirm's redirect (and the 202 a fetch gets — D275),
// and the check route's three statuses with no session started.
//
// The archives are `test/fixtures/php-restore-finish.json`'s, which are v3's own: `good` is a valid
// backup and `warn` one whose photo the archive does not carry.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { ROOT as UPLOAD_ROOT } from "../../src/backup/restores";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { INSTALLATION_ID } from "../../src/platform/blobs";
import { loadConfig } from "../../src/platform/config";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { newToken } from "../../src/session/csrf";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import zips from "../fixtures/php-restore-finish.json";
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

const archive = (name: "good" | "warn"): Uint8Array =>
	new Uint8Array(Buffer.from((zips.zips as unknown as Record<string, string>)[name] as string, "base64"));

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p5-backup-page-${n}`)) as unknown as InstallationStub,
	);
};

const seedUsers = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
		{ sql: "DELETE FROM settings" },
		{ sql: "DELETE FROM jobs" },
		{ sql: "DELETE FROM sqlite_sequence WHERE name IN ('users','roles','jobs')" },
		{
			sql: "INSERT INTO settings (name, value, updated_at) VALUES ('auth_enabled', 'true', '2026-01-01 00:00:00')",
		},
		{
			sql: "INSERT INTO settings (name, value, updated_at) VALUES ('timezone', '\"Europe/Athens\"', '2026-01-01 00:00:00')",
		},
		{
			sql: "INSERT INTO settings (name, value, updated_at) VALUES ('time_format', '\"H:i\"', '2026-01-01 00:00:00')",
		},
	]);
	const roles: ReadonlyArray<readonly [string, string, readonly string[]]> = [
		...ROLE_DEFAULTS,
		["desk", "Desk", ["view", "restore-only"]],
		["none", "None", []],
	];
	await sql.batch(
		roles.map(([key, name, perms]) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,?,'2026-01-01 00:00:00')",
			params: [key, name, permsJson(perms), ROLE_DEFAULTS.some(([k]) => k === key) ? 1 : 0],
		})),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch(
		[
			["admin", "admin"],
			["desk", "desk"],
			["vera", "viewer"],
			["nobody", "none"],
		].map(([name, role]) => ({
			sql: `INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
				VALUES (?,?,?,?,'active','2026-01-01 00:00:00',NULL,'')`,
			params: [name, String(name).trim().toLowerCase(), hash, role],
		})),
	);
};

interface Session {
	readonly cookie: string;
	readonly csrf: string;
}

const signedIn = async (sql: Sql, name: string): Promise<Session> => {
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
	const csrf = newToken();
	await writeSession(sql, {
		id: sid,
		values: { uid: Number(row.id), authEpoch: epoch, csrf, lastActivity: NOW, signedInAt: NOW },
		now: NOW,
		lifetimeSeconds: LIFETIME,
	});
	return { cookie: `${CONSENTED}; apothekesid=${sid}`, csrf };
};

interface Routed {
	readonly status: number;
	readonly headers: Headers;
	readonly text: string;
}

const send = async (
	sql: Sql,
	path: string,
	init: {
		readonly method?: string;
		readonly cookie?: string;
		readonly form?: FormData;
		readonly fields?: Readonly<Record<string, string>>;
		readonly config?: RouterConfig;
		readonly fetch?: boolean;
	} = {},
): Promise<Routed> => {
	const headers = new Headers();
	if (init.cookie !== undefined) {
		headers.set("cookie", init.cookie);
	}
	if (init.fetch === true) {
		headers.set("x-requested-with", "fetch");
	}
	let body: BodyInit | null = null;
	if (init.form !== undefined) {
		body = init.form;
	} else if (init.fields !== undefined) {
		headers.set("content-type", "application/x-www-form-urlencoded");
		body = new URLSearchParams(init.fields).toString();
	}
	const request = new Request(`http://localhost${path}`, {
		method: init.method ?? (body === null ? "GET" : "POST"),
		headers,
		body,
	});
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(request, init.config ?? CONFIG, session);
	await session.flush();
	return {
		status: routed.response.status,
		headers: routed.response.headers,
		text: new TextDecoder().decode(new Uint8Array(await routed.response.arrayBuffer())),
	};
};

/** The upload's hidden token, which is S3a's id (D275). */
const uploadId = (html: string): string => /name="token" value="([a-f0-9]{32})"/.exec(html)?.[1] ?? "";

/** The store writes under the installation prefix `R2Blobs` applies; the bucket outlives one test. */
const clearUploads = async (): Promise<void> => {
	const listed = await env.BLOBS.list({ prefix: `installations/${INSTALLATION_ID}/${UPLOAD_ROOT}` });
	for (const object of listed.objects) {
		await env.BLOBS.delete(object.key);
	}
};

describe("/backup's four routes", () => {
	let sql: Sql;

	beforeEach(async () => {
		sql = fresh();
		await seedUsers(sql);
		await clearUploads();
	});

	it("gives each role the sections its permission names", async () => {
		const admin = await signedIn(sql, "admin");
		const full = await send(sql, "/backup", { cookie: admin.cookie });
		expect(full.status).toBe(200);
		expect(full.headers.get("cache-control")).toBe("no-store");
		expect(full.text).toContain('id="backup-dl"');
		expect(full.text).toContain('id="restore-form"');

		// `desk`: `view` and `restore-only` — the restore form, no download.
		const desk = await signedIn(sql, "desk");
		const restoreOnly = await send(sql, "/backup", { cookie: desk.cookie });
		expect(restoreOnly.status).toBe(200);
		expect(restoreOnly.text).not.toContain('id="backup-dl"');
		expect(restoreOnly.text).toContain('id="restore-form"');

		// `vera` (viewer): `backup`, no `restore` — the download, no form.
		const vera = await signedIn(sql, "vera");
		const backupOnly = await send(sql, "/backup", { cookie: vera.cookie });
		expect(backupOnly.status).toBe(200);
		expect(backupOnly.text).toContain('id="backup-dl"');
		expect(backupOnly.text).not.toContain('id="restore-form"');
	});

	it("answers HEAD /backup with the GET's headers and no body", async () => {
		// Measured on the bulk binary, `curl -I` beside `curl`: HEAD is 200, 0 body bytes, and every
		// header identical to GET's — neither carries a `Content-Length`. v3's route is
		// `match(['GET','HEAD'], 'backup', …)` (`app/Config/Routes.php:185`), so the handler runs and
		// the server drops the body; v4's router strips it for every HEAD route (`router.ts:288-296`).
		const admin = await signedIn(sql, "admin");
		const get = await send(sql, "/backup", { cookie: admin.cookie });
		const head = await send(sql, "/backup", { cookie: admin.cookie, method: "HEAD" });
		expect(get.status).toBe(200);
		expect(head.status).toBe(200);
		expect(head.text).toBe("");
		for (const [name, value] of get.headers) {
			expect(head.headers.get(name), name).toBe(value);
		}
	});

	it("refuses the page to a role with neither permission (the filter's 403)", async () => {
		const nobody = await signedIn(sql, "nobody");
		const answer = await send(sql, "/backup", { cookie: nobody.cookie });
		expect(answer.status).toBe(403);
	});

	it("answers the two toasts `?restored=` asks for", async () => {
		const admin = await signedIn(sql, "admin");
		const plain = await send(sql, "/backup?restored=1", { cookie: admin.cookie });
		expect(plain.text).toContain('<div class="toast" role="status">Backup restored</div>');
		const cleared = await send(sql, "/backup?restored=token-cleared", { cookie: admin.cookie });
		expect(cleared.text).toContain("The AI autofill token was cleared because the service address changed");
	});

	it("asks for a file when the upload carries none, with the session's caching header", async () => {
		const admin = await signedIn(sql, "admin");
		const answer = await send(sql, "/backup/restore", {
			cookie: admin.cookie,
			fields: { csrf: admin.csrf },
		});
		expect(answer.status).toBe(422);
		expect(answer.headers.get("cache-control")).toBe("no-store, no-cache, must-revalidate");
		expect(answer.text).toContain("Choose a backup file.");
	});

	it("takes the multipart upload through the API's store and shows the dry run", async () => {
		const admin = await signedIn(sql, "admin");
		const form = new FormData();
		form.set("csrf", admin.csrf);
		form.set("backup", new File([archive("warn")], "backup.zip", { type: "application/zip" }));
		const answer = await send(sql, "/backup/restore", { cookie: admin.cookie, form });
		expect(answer.status).toBe(200);
		expect(answer.headers.get("cache-control")).toBe("no-store");
		expect(answer.text).toContain("Restore this backup?");
		expect(answer.text).toContain("This replaces the whole catalog");
		expect(answer.text).toMatch(/name="token" value="[a-f0-9]{32}"/);
		expect(answer.text).toContain("Download a backup");
	});

	it("re-asks with v3's sentence when the box is not ticked", async () => {
		const admin = await signedIn(sql, "admin");
		const form = new FormData();
		form.set("csrf", admin.csrf);
		form.set("backup", new File([archive("good")], "backup.zip", { type: "application/zip" }));
		const preview = await send(sql, "/backup/restore", { cookie: admin.cookie, form });
		const id = uploadId(preview.text);
		expect(id).not.toBe("");

		const again = await send(sql, "/backup/restore/confirm", {
			cookie: admin.cookie,
			fields: { csrf: admin.csrf, token: id },
		});
		expect(again.status).toBe(422);
		expect(again.text).toContain(
			"Tick the box to confirm that the whole catalog will be replaced for everyone.",
		);
		expect(again.text).toContain("Restore this backup?");
	});

	it("answers 410 with v3's sentence for an upload that is not there", async () => {
		const admin = await signedIn(sql, "admin");
		const answer = await send(sql, "/backup/restore/confirm", {
			cookie: admin.cookie,
			fields: { csrf: admin.csrf, token: "a".repeat(32) },
		});
		expect(answer.status).toBe(410);
		expect(answer.headers.get("cache-control")).toBe("no-store, no-cache, must-revalidate");
		expect(answer.text).toContain("That restore has expired. Please choose the backup file again.");
	});

	it("queues the restore on confirm: a 303 to the job, and a 202 for a fetch", async () => {
		const admin = await signedIn(sql, "admin");
		const form = new FormData();
		form.set("csrf", admin.csrf);
		form.set("backup", new File([archive("good")], "backup.zip", { type: "application/zip" }));
		const preview = await send(sql, "/backup/restore", { cookie: admin.cookie, form });
		const id = uploadId(preview.text);

		const answer = await send(sql, "/backup/restore/confirm", {
			cookie: admin.cookie,
			fields: { csrf: admin.csrf, token: id, confirm: "1" },
		});
		expect(answer.status).toBe(303);
		const location = answer.headers.get("location") ?? "";
		expect(location).toMatch(/^\/backup\?job=[0-9]+$/);
		const jobId = Number(location.replace("/backup?job=", ""));
		const rows = await sql.all({ sql: "SELECT id, type, status FROM jobs WHERE id = ?", params: [jobId] });
		expect(rows.length).toBe(1);
		expect(rows[0]?.type).toBe("restore.confirm");

		// The same decision for a fetch: the API's 202 and `Location` (D275).
		const form2 = new FormData();
		form2.set("csrf", admin.csrf);
		form2.set("backup", new File([archive("good")], "backup.zip", { type: "application/zip" }));
		const second = await send(sql, "/backup/restore", { cookie: admin.cookie, form: form2 });
		const secondId = uploadId(second.text);
		const fetched = await send(sql, "/backup/restore/confirm", {
			cookie: admin.cookie,
			fields: { csrf: admin.csrf, token: secondId, confirm: "1" },
			fetch: true,
		});
		expect(fetched.status).toBe(202);
		expect(fetched.headers.get("location")).toMatch(/^\/api\/v1\/jobs\/[0-9]+$/);
	});

	it("follows a done job from `?job=` to the toast", async () => {
		const admin = await signedIn(sql, "admin");
		await sql.batch([
			{
				sql: "INSERT INTO jobs (type, payload, status, attempts, max_attempts, actor, run_after, created_at, updated_at, finished_at) VALUES ('restore.confirm','{}','done',1,3,'admin','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00')",
			},
		]);
		const rows = await sql.all({ sql: "SELECT id FROM jobs ORDER BY id DESC LIMIT 1" });
		const answer = await send(sql, `/backup?job=${String(rows[0]?.id)}`, { cookie: admin.cookie });
		expect(answer.status).toBe(303);
		expect(answer.headers.get("location")).toBe("/backup?restored=1");
	});

	it("answers the check route 204, 401 and 403 and starts no session", async () => {
		const anon = await send(sql, "/backup/restore/check");
		expect(anon.status).toBe(401);
		expect(anon.headers.get("cache-control")).toBe("no-store");
		expect(anon.headers.get("set-cookie")).toBeNull();

		const vera = await signedIn(sql, "vera");
		const refused = await send(sql, "/backup/restore/check", { cookie: vera.cookie });
		expect(refused.status).toBe(403);

		const admin = await signedIn(sql, "admin");
		const ok = await send(sql, "/backup/restore/check", { cookie: admin.cookie });
		expect(ok.status).toBe(204);
		expect(ok.text).toBe("");
	});
});
