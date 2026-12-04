// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the fixture is v3's own answer, dumped at `785fc514`.
//
// `GET|HEAD /settings/export.json` (plan §5 Phase 2 S2.1d-a, D310): v3's
// `ControlPanelController::export()` `:94-104` and the two route rows it names —
// `routes.generated.ts:55` (GET) and `:131` (HEAD), `permission: settings`, `filters: 0`.
//
// The oracle is `php-settings-import.json`'s `export` object: it was produced by v3's own
// `SettingsService::export()` over a settings table seeded with every one of the 64 keys, at the
// fixture's pinned clock. This file seeds those same rows and expects that exact document, so the
// body is compared as text — four-space indent and all — not as a parsed object.
//
// What is asserted, and why each case exists:
//
//   * `Content-Type`, `Cache-Control` and `Content-Disposition` byte for byte, the last one with the
//     date `Calendar::today()` `:42-45` answers for the pinned clock in the `timezone` setting's zone;
//   * the body: v3's four-space indent, the envelope's four keys in v3's order, `settings` in
//     definition order, a `/` in a URL left unescaped, and the four protected keys absent;
//   * a non-ASCII value left raw — `JSON_UNESCAPED_UNICODE`'s property, which the fixture's own
//     values do not carry, so it gets its own case;
//   * HEAD: every header equal to GET's by name and value, and a zero-length body (D285);
//   * the two rows proven off 501, and `POST settings/import` proven still on it (S2.1d-c);
//   * no `Set-Cookie` on the answer, and the GET 200 without a CSRF token: `sessioncsrf` is in the
//     chain (it is a global filter) and answers a safe method at once, which is v3's behaviour too;
//   * a signed-out request is the chain's 303, and a role without `settings` its 403 — the route is
//     not public, and the handler is never reached for either.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import fixture from "../fixtures/php-settings-import.json";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";
/** The session's CSRF token, so a write can pass `sessioncsrf` without a page to read it from. */
const CSRF = "0123456789abcdef".repeat(4);
/** The fixture's pinned instant, as `APOTHEKE_CLOCK` carries it — `Clock::now()`'s stored form. */
const CLOCK = "2026-01-02T10:00:00Z";

const CONFIG: RouterConfig = {
	publicUrl: "",
	https: false,
	hosted: false,
	maxUploadMb: 20,
	page: { ...TEST_PAGE, csrf: "", consent: false },
	login: TEST_LOGIN,
	signInEnabled: true,
	appClock: CLOCK,
};

const EXPORT = fixture.export as unknown as {
	readonly format: string;
	readonly version: number;
	readonly exported_at: string;
	readonly settings: Readonly<Record<string, SettingValue>>;
};
const OMITTED = fixture.export_omitted;
/**
 * D316: v3's literal body — `json_encode(PRETTY | UNESCAPED_SLASHES | UNESCAPED_UNICODE)` of the same
 * array, on the box that produced the fixture. The answer is compared to this text, so what is pinned
 * is PHP's encoder rather than `JSON.stringify()`'s agreement with it.
 */
const EXPORT_BODY = (fixture as unknown as { readonly export_body: string }).export_body;
/**
 * D308: where the two encoders part. `json` is PHP's `json_encode` (serialize_precision = -1), which
 * is what an exported body carries; `string` is its `(string)` cast (precision = 14), which is what a
 * label would carry. Neither boundary is `1e15`: `json_encode` agrees with `JSON.stringify()` at
 * `1e14` and parts at `1e21` (`1.0e+21` against `1e+21`), while the cast parts at `1e14`.
 */
const FLOATS = (
	fixture as unknown as {
		readonly floats: readonly { readonly value: number; readonly json: string; readonly string: string }[];
	}
).floats;

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.1d-export-${n}`)) as unknown as InstallationStub,
	);
};

/** v3's export rows, stored JSON-encoded as v3 stores them, plus the four it omits. */
const seedSettings = async (sql: Sql, extra: Readonly<Record<string, SettingValue>> = {}): Promise<void> => {
	const rows: Record<string, SettingValue> = { ...EXPORT.settings, ...extra };
	// The omitted rows exist too: their absence from the answer must be `isProtected()`'s doing.
	rows.autofill_token = "tok_stored_fixture";
	rows.password_hash = "hash-stored-fixture";
	rows.logo = "png";
	rows.auth_enabled = true;
	await sql.batch([{ sql: "DELETE FROM settings" }]);
	await sql.batch(
		Object.entries(rows).map(([name, value]) => ({
			sql: "INSERT INTO settings (name, value, updated_at) VALUES (?,?, '2026-01-02 10:00:00')",
			params: [name, encodeSetting(value)],
		})),
	);
};

/** Sign-in on, the built-in roles, an admin (which has `settings`) and `gus` (the `guest` role). */
const seedUsers = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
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
			["gus", "guest"],
		].map(([name, role]) => ({
			sql: `INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
				VALUES (?,?,?,?,'active','2026-01-01 00:00:00',NULL,'')`,
			params: [name, String(name).trim().toLowerCase(), hash, role],
		})),
	);
};

const signedIn = async (sql: Sql, name: string): Promise<string> => {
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
		values: { uid: Number(row.id), authEpoch: epoch, csrf: CSRF, lastActivity: NOW, signedInAt: NOW },
		now: NOW,
		lifetimeSeconds: LIFETIME,
	});
	return `${CONSENTED}; apothekesid=${sid}`;
};

interface Routed {
	readonly status: number;
	readonly headers: Headers;
	readonly body: Uint8Array;
	readonly text: string;
	readonly trace: readonly string[];
}

const send = async (
	sql: Sql,
	path: string,
	init: {
		readonly cookie?: string;
		readonly method?: string;
		readonly headers?: Readonly<Record<string, string>>;
		readonly config?: RouterConfig;
	} = {},
): Promise<Routed> => {
	const headers = new Headers(init.headers ?? {});
	if (init.cookie !== undefined) {
		headers.set("cookie", init.cookie);
	}
	const request = new Request(`http://localhost${path}`, { method: init.method ?? "GET", headers });
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(request, init.config ?? CONFIG, session);
	await session.flush();
	const body = new Uint8Array(await routed.response.arrayBuffer());
	return {
		status: routed.response.status,
		headers: routed.response.headers,
		body,
		text: new TextDecoder().decode(body),
		trace: routed.trace,
	};
};

const HEADERS = (headers: Headers): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const [name, value] of headers) {
		out[name] = value;
	}
	return out;
};

describe("GET /settings/export.json", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		admin = await signedIn(sql, "admin");
	});

	it("answers v3's three headers and no session write", async () => {
		const { status, headers, trace } = await send(sql, "/settings/export.json", { cookie: admin });
		expect(status).toBe(200);
		expect(headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(headers.get("cache-control")).toBe("no-store");
		expect(headers.get("content-disposition")).toBe(
			'attachment; filename="apotheke-settings-2026-01-02.json"',
		);
		// `sessioncsrf` runs (it is a global filter) and answers a safe method at once; the answer
		// opens no session, so no cookie comes back.
		expect(trace).toContain("sessioncsrf");
		expect(headers.get("set-cookie")).toBeNull();
	});

	it("takes the filename's date from the `timezone` setting, not UTC", async () => {
		// 23:30 UTC on the 1st is 01:30 on the 2nd in Europe/Athens (the fixture's setting), so a
		// filename read off UTC would say the 1st.
		const late = { ...CONFIG, appClock: "2026-01-01T23:30:00Z" };
		const { headers } = await send(sql, "/settings/export.json", { cookie: admin, config: late });
		expect(headers.get("content-disposition")).toBe(
			'attachment; filename="apotheke-settings-2026-01-02.json"',
		);
	});

	it("answers v3's document byte for byte: indent, order, protected keys absent", async () => {
		const { text } = await send(sql, "/settings/export.json", { cookie: admin });
		// The whole document, as text: `JSON_PRETTY_PRINT | UNESCAPED_SLASHES | UNESCAPED_UNICODE`'s
		// four-space output for v3's own answer.
		expect(text).toBe(EXPORT_BODY);
		// And v3's text is what JS would have produced for these 60 values: the assumption D316 named
		// is now a measured fact rather than one the comparison relies on silently.
		expect(EXPORT_BODY).toBe(JSON.stringify(EXPORT, null, 4));
		// The envelope's keys in v3's order, `settings` last.
		expect(Object.keys(JSON.parse(text) as object)).toEqual(["format", "version", "exported_at", "settings"]);
		// A `/` in a URL value, left unescaped.
		expect(text).toContain('\n        "public_url": "http://192.0.2.10:8080",');
		expect(text).not.toContain("\\/");
		// The four protected rows were in the table and are absent from the answer.
		for (const key of OMITTED) {
			expect(text).not.toContain(`"${key}":`);
		}
	});

	it("records where PHP's encoders and JSON.stringify part, so the export's boundary is known", () => {
		expect(FLOATS).toHaveLength(4);
		const [agrees, castParts, jsonParts, ordinary] = FLOATS;
		// 1e13: both agree with JS.
		expect(agrees?.json).toBe(JSON.stringify(agrees?.value));
		expect(agrees?.string).toBe(JSON.stringify(agrees?.value));
		// 1e14: the cast departs (`1.0E+14`), the JSON encoder does not — D308 measured the cast.
		expect(castParts?.string).not.toBe(JSON.stringify(castParts?.value));
		expect(castParts?.json).toBe(JSON.stringify(castParts?.value));
		// 1e21: the JSON encoder departs too, in the exponent's spelling.
		expect(jsonParts?.json).not.toBe(JSON.stringify(jsonParts?.value));
		expect(jsonParts?.json).toBe("1.0e+21");
		expect(JSON.stringify(jsonParts?.value)).toBe("1e+21");
		// An ordinary 15-significant-digit value: the cast rounds it, the JSON encoder does not.
		expect(ordinary?.string).toBe("12345678901235");
		expect(ordinary?.json).toBe(JSON.stringify(ordinary?.value));
	});

	it("leaves a non-ASCII value raw (JSON_UNESCAPED_UNICODE)", async () => {
		await seedSettings(sql, { app_name: "Αποθήκη" });
		const { text } = await send(sql, "/settings/export.json", { cookie: admin });
		expect(text).toContain('\n        "app_name": "Αποθήκη",');
		expect(text).not.toContain("\\u");
	});

	it("is the chain's 303 for a signed-out request and 403 for a role without `settings`", async () => {
		const out = await send(sql, "/settings/export.json");
		expect(out.status).toBe(303);
		expect(out.headers.get("location")).toBe("/login");
		const refusal = await send(sql, "/settings/export.json", { cookie: await signedIn(sql, "gus") });
		expect(refusal.status).toBe(403);
	});
});

describe("HEAD /settings/export.json", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		admin = await signedIn(sql, "admin");
	});

	it("answers the GET's headers, byte for byte, with no body", async () => {
		const get = await send(sql, "/settings/export.json", { cookie: admin });
		const head = await send(sql, "/settings/export.json", { cookie: admin, method: "HEAD" });
		expect(head.status).toBe(200);
		expect(HEADERS(head.headers)).toEqual(HEADERS(get.headers));
		expect(head.body.byteLength).toBe(0);
		expect(get.body.byteLength).toBeGreaterThan(0);
	});
});

describe("the rows around the export", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		admin = await signedIn(sql, "admin");
	});

	it("answers 200 on the two export rows and on the page they belong to", async () => {
		expect((await send(sql, "/settings/export.json", { cookie: admin })).status).toBe(200);
		expect((await send(sql, "/settings/export.json", { cookie: admin, method: "HEAD" })).status).toBe(200);
		// S2.1d-c wired the page and the import, and S2.1d-d the section's write family; this file
		// only needs the page to answer, and the write chain's 419s below are its share of the proof.
		expect((await send(sql, "/settings/data", { cookie: admin })).status).toBe(200);
	});

	it("puts the write chain in front of every POST row: no token is 419, not 501", async () => {
		for (const path of ["/settings/data", "/settings/data/reset", "/settings/import"]) {
			const noToken = await send(sql, path, { cookie: admin, method: "POST" });
			expect(noToken.status, `POST ${path}`).toBe(419);
		}
	});

	it("refuses the data rows to a role without `settings` before the handler is reached", async () => {
		// `gus` holds the `guest` role: the permission filter answers 403, so no handler is reached.
		const refusal = await send(sql, "/settings/data", { cookie: await signedIn(sql, "gus") });
		expect(refusal.status).toBe(403);
	});
});
