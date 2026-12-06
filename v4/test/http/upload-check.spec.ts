// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `/upload/check` (plan §5 Phase 7 P7.3, D547/D548): `UploadCheckController::check()` `:29-60`.
//
// Every answer here is compared with `test/fixtures/php-upload-check.json`, which
// `scripts/gen-upload-check-fixture.sh` captured over HTTP from a migrated and seeded v3 — status,
// the header map the fixture keeps, whether a `Set-Cookie` was sent, and the body. Nothing is
// asserted by shape: the /api refusals carry v3's own sentence, and the 204 carries no body and no
// `Content-Type` at all.
//
// The `api*` answers show why the forwarded path decides the header set: the request's own path is
// `/upload/check` (the page set's route), and v3 answers problem+json with `ApiSecurityPolicy`'s
// headers because `X-Forwarded-Uri` names an /api path.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { newToken } from "../../src/session/csrf";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import fixtureJson from "../fixtures/php-upload-check.json";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";

type Answer = {
	readonly status: number;
	readonly setCookie: boolean;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: string;
};

const fixture = fixtureJson as unknown as {
	readonly answers: Readonly<Record<string, Answer>>;
};

const CONFIG: RouterConfig = {
	publicUrl: "",
	https: false,
	hosted: false,
	maxUploadMb: 20,
	page: { ...TEST_PAGE, csrf: "", consent: false },
	login: TEST_LOGIN,
	signInEnabled: true,
};

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p7-upload-check-${n}`)) as unknown as InstallationStub,
	);
};

/** One admin and one viewer, the two roles the fixture asked v3 from (admin has `backup`, viewer not). */
const seed = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
		{ sql: "DELETE FROM settings" },
		{
			sql: "INSERT INTO settings (name, value, updated_at) VALUES ('auth_enabled', 'true', '2026-01-01 00:00:00')",
		},
	]);
	await sql.batch(
		ROLE_DEFAULTS.map(([key, name, perms]) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,1,'2026-01-01 00:00:00')",
			params: [key, name, permsJson(perms)],
		})),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch(
		[
			["admin", "admin"],
			["gus", "viewer"],
		].map(([name, role]) => ({
			sql: "INSERT INTO users (username, username_key, password_hash, role, status, created_at, session_epoch) VALUES (?,?,?,?,'active','2026-01-01 00:00:00','')",
			params: [name, name, hash, role],
		})),
	);
};

const signedIn = async (sql: Sql, name: string): Promise<{ cookie: string }> => {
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
		values: { uid: Number(row.id), authEpoch: epoch, csrf: newToken(), lastActivity: NOW, signedInAt: NOW },
		now: NOW,
		lifetimeSeconds: LIFETIME,
	});
	return { cookie: `${CONSENTED}; apothekesid=${sid}` };
};

const ask = async (
	sql: Sql,
	init: { readonly cookie?: string; readonly headers?: Readonly<Record<string, string>> } = {},
): Promise<Answer> => {
	const headers = new Headers({ ...(init.headers ?? {}) });
	if (init.cookie !== undefined) {
		headers.set("cookie", init.cookie);
	}
	const request = new Request("http://localhost/upload/check", { headers });
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(request, CONFIG, session);
	await session.flush();
	const kept: Record<string, string> = {};
	routed.response.headers.forEach((value, name) => {
		kept[name.toLowerCase()] = value;
	});
	return {
		status: routed.response.status,
		setCookie: routed.response.headers.get("set-cookie") !== null || session.cookieLines().length > 0,
		headers: kept,
		body: await routed.response.text(),
	};
};

/** The fixture's answer, with its status/headers/body — one oracle for both sides. */
const expectAnswer = (got: Answer, want: Answer): void => {
	expect(got.status).toBe(want.status);
	expect(got.headers).toEqual(want.headers);
	expect(got.setCookie).toBe(want.setCookie);
	expect(got.body).toBe(want.body);
};

describe("/upload/check", () => {
	let sql: Sql;

	beforeEach(async () => {
		sql = fresh();
		await seed(sql);
	});

	it("answers v3's three gate outcomes: 401 only for nobody, 204 for any signed-in role", async () => {
		expectAnswer(await ask(sql), fixture.answers.signedOut as Answer);
		const admin = await signedIn(sql, "admin");
		expectAnswer(await ask(sql, { cookie: admin.cookie }), fixture.answers.signedIn as Answer);
		// A viewer has no `backup` permission, and v3 still answers 204: the upload itself is the
		// target route's business.
		const gus = await signedIn(sql, "gus");
		expectAnswer(await ask(sql, { cookie: gus.cookie }), fixture.answers.signedInViewer as Answer);
	});

	it("refuses under /api with the API's problem+json, keyed on X-Apotheke-Body-Length", async () => {
		const forwarded = (length?: string): Record<string, string> => ({
			"x-forwarded-uri": "/api/v1/imports",
			...(length === undefined ? {} : { "x-apotheke-body-length": length }),
		});
		expectAnswer(
			await ask(sql, {
				headers: {
					"x-forwarded-uri": "/api/v1/imports/1/preview?part=1",
					"x-apotheke-body-length": "100000",
				},
			}),
			fixture.answers.apiTooLarge as Answer,
		);
		// 65536 is at the bound, not over it: 401, not 413.
		expectAnswer(await ask(sql, { headers: forwarded("65536") }), fixture.answers.apiAtLimit as Answer);
		expectAnswer(await ask(sql, { headers: forwarded("65537") }), fixture.answers.apiOverByLimit as Answer);
		expectAnswer(await ask(sql, { headers: forwarded() }), fixture.answers.apiNoLength as Answer);
		expectAnswer(await ask(sql, { headers: forwarded("1e5") }), fixture.answers.apiNotDecimal as Answer);
	});

	it("answers 204 before the /api branch, and asks nothing about a length off /api", async () => {
		const admin = await signedIn(sql, "admin");
		expectAnswer(
			await ask(sql, {
				cookie: admin.cookie,
				headers: { "x-forwarded-uri": "/api/v1/imports", "x-apotheke-body-length": "100000" },
			}),
			fixture.answers.apiSignedIn as Answer,
		);
		expectAnswer(
			await ask(sql, { headers: { "x-apotheke-body-length": "100000" } }),
			fixture.answers.pageTooLarge as Answer,
		);
	});

	it("starts no session, whatever the outcome", async () => {
		// The captured answers all carry no `Set-Cookie`, and the case above compares that field; this
		// one states it where a reader looks for it.
		for (const name of ["signedOut", "apiTooLarge", "apiNoLength"]) {
			expect((fixture.answers[name] as Answer).setCookie).toBe(false);
		}
		expect((await ask(sql)).setCookie).toBe(false);
	});
});
