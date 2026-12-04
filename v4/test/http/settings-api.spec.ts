// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired; the answers are the ones
// `gen-api-fixture.sh` captured at `785fc514`.
//
// `GET /api/v1/settings` and the ten `GET /api/v1/settings/{section}` (plan §5 S2.1e): v3's
// `tests/Unit/Ci4ApiSettingsTest.php`, six methods and one provider, ported whole — the ledger row
// flips on this file. One method, one case, in v3's order:
//
//   :65  testSignedOutIs401AndAViewerIs403      → "refuses signed-out, a viewer and an editor"
//   :82  testEverySectionWithItsSchema          → "every section is exactly its keys and its schema"
//   :116 testOneSectionMatchesItsPartOfTheWhole → "one section is its part of the whole"
//   :128 sections()                             → the ten-section loop inside that case
//   :135 testTheTokenIsNeverReadBack            → "the autofill token is never read back"
//   :163 testIfNoneMatch                        → "If-None-Match decides a 304"
//   :181 testOtherSectionsAreNotFound           → "a section outside the ten is the API's 404"
//
// The oracle is `php-api.json`: `gen-api-fixture.sh` drives v3's own routes and stores eleven bodies,
// their ETag headers, one 304, one 404 and autofill's two token states. **The ETag is the strongest
// assertion in the file and the reason the bodies are compared as bytes**: `:79` hashes PHP's own
// `json_encode(..., JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)` of the answer without its
// `etag`, so a single byte — key order, an `(object)` cast, a unicode dash, a slash — moves the
// digest. Comparing a hash and the bytes together means neither can pass while the other is wrong.
//
// Two things the capture pins that a parsed comparison would miss, both asserted explicitly: the 304
// carries **no** `Content-Type` (v3's `show()` sets none), and `rules` for a key with no rules is `{}`
// rather than `[]` (`(object)$rules` `:72`).
//
// v3's `testTheTokenIsNeverReadBack` sets its token through the Control Panel's own POST. That page
// is Phase 4 in v4 (D391), so the token is stored through the service instead — `setAutofillToken()`,
// the same call that route makes — and every captured answer is then scanned for the token's value.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { API_SECTIONS } from "../../src/control-panel/settings-api";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { loadConfig } from "../../src/platform/config";
import { hashPassword } from "../../src/platform/passwords";
import { Secrets } from "../../src/platform/secrets";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { newToken } from "../../src/session/csrf";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import { openSettings } from "../../src/settings/service";
import fixture from "../fixtures/php-api.json";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";
/** The token this file stores: 1–512 printable ASCII, and it must never appear in an answer. */
const TOKEN = "s2-1e-never-read-back-token";

const CONFIG: RouterConfig = {
	publicUrl: "",
	https: false,
	hosted: false,
	maxUploadMb: 20,
	page: { ...TEST_PAGE, csrf: "", consent: false },
	login: TEST_LOGIN,
	signInEnabled: true,
};

interface Step {
	readonly name: string;
	readonly response: {
		readonly status: number;
		readonly headers: Readonly<Record<string, string>>;
		readonly body: string;
	};
}

const STEPS = new Map<string, Step>(
	(fixture.steps as unknown as readonly Step[]).map((step) => [step.name, step]),
);

/** One captured answer, by step name. A missing one is a fixture problem, not a test failure. */
const captured = (name: string): Step["response"] => {
	const step = STEPS.get(name);
	if (step === undefined) {
		throw new Error(`php-api.json carries no ${name} answer`);
	}
	return step.response;
};

/** The captured settings rows, exactly as v3 stored them (the JSON text of each value). */
const STORED: Readonly<Record<string, string>> = fixture.settings as unknown as Readonly<
	Record<string, string>
>;

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p2-settings-api-${n}`)) as unknown as InstallationStub,
	);
};

/** The fixture's roles and accounts: an admin, a viewer, an editor, and a role holding only `settings`. */
const ROLES: ReadonlyArray<readonly [key: string, name: string, perms: readonly string[]]> = [
	...ROLE_DEFAULTS.map(([key, name, perms]) => [key, name, perms] as const),
	["helpdesk", "Help desk", ["view", "users"]],
	["settler", "Settings only", ["view", "settings"]],
];

const ACCOUNTS: ReadonlyArray<readonly [name: string, role: string]> = [
	["admin", "admin"],
	["vera", "viewer"],
	["Ed", "editor"],
	["sam", "settler"],
];

const seed = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
		{ sql: "DELETE FROM settings" },
		{ sql: "DELETE FROM sqlite_sequence WHERE name IN ('users','roles')" },
	]);
	// The captured rows, verbatim: v3's own JSON text per value, which is what `decodeSetting()` reads.
	await sql.batch(
		Object.entries(STORED).map(([name, value]) => ({
			sql: "INSERT INTO settings (name, value, updated_at) VALUES (?,?, '2026-01-01 00:00:00')",
			params: [name, value],
		})),
	);
	await sql.batch(
		ROLES.map(([key, name, perms]) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,0,'2026-01-01 00:00:00')",
			params: [key, name, permsJson(perms)],
		})),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch(
		ACCOUNTS.map(([name, role]) => ({
			sql: `INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
				VALUES (?,?,?,?,'active','2026-01-01 00:00:00',NULL,'')`,
			params: [name, name.trim().toLowerCase(), hash, role],
		})),
	);
};

/** The service the handlers build, for the one write this file needs: storing the token. */
const service = (sql: Sql) =>
	openSettings({
		sql,
		config: loadConfig(env),
		roles: Object.fromEntries(ROLES.map(([key, name]) => [key, name])),
		now: "2026-01-01 00:00:00",
		secrets: Secrets.create(env.APP_KEY),
		actor: null,
	});

const idOf = async (sql: Sql, name: string): Promise<number> => {
	const rows = await sql.all({
		sql: "SELECT id FROM users WHERE username_key = ?",
		params: [name.trim().toLowerCase()],
	});
	return Number(rows[0]?.id ?? 0);
};

const signedIn = async (sql: Sql, name: string): Promise<string> => {
	const id = await idOf(sql, name);
	const rows = await sql.all({
		sql: "SELECT id, password_hash, session_epoch FROM users WHERE id = ?",
		params: [id],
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
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	const sid = btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, ",")
		.replace(/=+$/, "");
	await writeSession(sql, {
		id: sid,
		values: { uid: id, authEpoch: epoch, csrf: newToken(), lastActivity: NOW, signedInAt: NOW },
		now: NOW,
		lifetimeSeconds: LIFETIME,
	});
	return `${CONSENTED}; apothekesid=${sid}`;
};

interface Answer {
	readonly status: number;
	readonly headers: Headers;
	readonly body: string;
}

/** One request through the real session load, chain, handler and flush. */
const send = async (
	sql: Sql,
	path: string,
	init: { readonly cookie?: string; readonly method?: string; readonly ifNoneMatch?: string } = {},
): Promise<Answer> => {
	const headers = new Headers();
	if (init.cookie !== undefined) {
		headers.set("cookie", init.cookie);
	}
	if (init.ifNoneMatch !== undefined) {
		headers.set("if-none-match", init.ifNoneMatch);
	}
	const request = new Request(`http://localhost${path}`, { method: init.method ?? "GET", headers });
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
		headers: routed.response.headers,
		body: await routed.response.text(),
	};
};

/** `ApiResponse::problem()`'s body, key for key, as users-api.spec.ts builds it. */
const problemBody = (status: number, detail: string, code: string): string =>
	JSON.stringify({
		type: "about:blank",
		title: status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : "Not Found",
		status,
		detail,
		code,
	});

describe("GET /api/v1/settings and its ten sections", () => {
	let sql: Sql;

	beforeEach(async () => {
		sql = fresh();
		await seed(sql);
	});

	it("refuses signed-out, a viewer and an editor", async () => {
		// v3 `:65`: 401 before anything is read, and 403 for a role without `settings`, each with the
		// API's own problem body and no value from the section it refused.
		const anon = await send(sql, "/api/v1/settings");
		expect([anon.status, anon.body]).toEqual([401, problemBody(401, "Sign in first.", "auth.required")]);
		const anonSection = await send(sql, "/api/v1/settings/general");
		expect([anonSection.status, anonSection.body]).toEqual([
			401,
			problemBody(401, "Sign in first.", "auth.required"),
		]);

		for (const [who, roleName] of [
			["vera", "Viewer"],
			["Ed", "Editor"],
		] as const) {
			const cookie = await signedIn(sql, who);
			const detail = `Your role (${roleName}) does not allow this \u2013 it needs the \u201cSettings\u201d permission. Ask an admin.`;
			for (const path of ["/api/v1/settings", "/api/v1/settings/autofill"]) {
				const answer = await send(sql, path, { cookie });
				expect([path, answer.status, answer.body]).toEqual([
					path,
					403,
					problemBody(403, detail, "permission.denied"),
				]);
				expect(answer.headers.get("cache-control")).toBe("no-store");
				expect(answer.body).not.toContain("autofill_url");
			}
		}

		// v3 `:86`: a role holding only `settings` reads the whole answer. v4 answered 501 here until
		// this slice, which `users-api.spec.ts` recorded — that case changes in the same commit.
		const sam = await send(sql, "/api/v1/settings", { cookie: await signedIn(sql, "sam") });
		expect(sam.status).toBe(200);
	});

	it("every section is exactly its keys and its schema", async () => {
		// v3 `:82`. The body is v3's own bytes, and the ETag is a hash of them: neither can pass while
		// the other is wrong.
		const admin = await signedIn(sql, "admin");
		const answer = await send(sql, "/api/v1/settings", { cookie: admin });
		const expected = captured("settings_index");
		expect(answer.status).toBe(200);
		expect(answer.body).toBe(expected.body);
		expect(answer.headers.get("content-type")).toBe(expected.headers["content-type"]);
		expect(answer.headers.get("cache-control")).toBe("no-store");
		// `index()` sets no `ETag` header in v3 (`:25-28`), only the sections carry theirs.
		expect(answer.headers.get("etag")).toBeNull();

		const sections = JSON.parse(answer.body).sections as Array<Record<string, unknown>>;
		expect(sections.map((section) => section.section)).toEqual(API_SECTIONS);
		for (const section of sections) {
			expect(String(section.etag)).toMatch(/^"[a-f0-9]{64}"$/);
			expect(Object.keys(section)).toEqual(
				section.section === "autofill"
					? ["section", "title", "description", "values", "fields", "token_set", "etag"]
					: ["section", "title", "description", "values", "fields", "etag"],
			);
			const values = section.values as Record<string, unknown>;
			const fields = section.fields as Array<Record<string, unknown>>;
			expect(Object.keys(values)).toEqual(fields.map((field) => field.key));
			expect(Object.keys(fields[0] ?? {})).toEqual(["key", "label", "type", "default", "help", "rules"]);
		}
		// A key with rules, and a key without: `(object)$rules` `:72` — never `[]` for the empty one.
		const general = sections[0] as { readonly fields: readonly Record<string, unknown>[] };
		expect(general.fields[0]?.rules).toEqual({ max: 40, required: true });
		const appearance = sections[1] as { readonly values: Record<string, unknown> };
		expect("logo" in appearance.values).toBe(false);
		const accent = sections[1]?.fields as Array<Record<string, unknown>>;
		expect(accent[0]?.rules).toEqual({});
		expect(expected.body).toContain('"rules":{}');
	});

	it("one section is its part of the whole", async () => {
		// v3 `:116` and its `sections()` provider `:128`: each of the ten, byte for byte, against the
		// answer the capture took from that same route, with its own ETag in the body and the header.
		const admin = await signedIn(sql, "admin");
		const whole = JSON.parse((await send(sql, "/api/v1/settings", { cookie: admin })).body).sections as Array<
			Record<string, unknown>
		>;
		for (const [at, section] of API_SECTIONS.entries()) {
			const answer = await send(sql, `/api/v1/settings/${section}`, { cookie: admin });
			const expected = captured(`settings_${section}`);
			expect([section, answer.status]).toEqual([section, 200]);
			expect(answer.body).toBe(expected.body);
			expect(answer.headers.get("etag")).toBe(expected.headers.etag);
			expect(answer.headers.get("content-type")).toBe(expected.headers["content-type"]);
			expect(answer.headers.get("cache-control")).toBe("no-store");
			const body = JSON.parse(answer.body);
			expect(body.etag).toBe(expected.headers.etag);
			// the whole answer's section is this answer, ETag included
			expect(whole[at]).toEqual(body);
		}
	});

	it("the autofill token is never read back", async () => {
		// v3 `:135`: `token_set` is the only trace of it, and it moves when a token is stored.
		const admin = await signedIn(sql, "admin");
		const before = await send(sql, "/api/v1/settings/autofill", { cookie: admin });
		expect(before.body).toBe(captured("settings_autofill").body);
		expect(JSON.parse(before.body).token_set).toBe(false);

		await service(sql).setAutofillToken(TOKEN);
		const after = await send(sql, "/api/v1/settings/autofill", { cookie: admin });
		expect(after.body).toBe(captured("settings_autofillToken").body);
		expect(JSON.parse(after.body).token_set).toBe(true);
		expect(after.headers.get("etag")).toBe(captured("settings_autofillToken").headers.etag);
		expect(after.headers.get("etag")).not.toBe(before.headers.get("etag"));

		// Another token of the same length is still just "set": the ETag does not move, and the value
		// is in no answer at all.
		await service(sql).setAutofillToken(`${TOKEN}-other`);
		const changed = await send(sql, "/api/v1/settings/autofill", { cookie: admin });
		expect(changed.headers.get("etag")).toBe(after.headers.get("etag"));
		const paths = ["/api/v1/settings", ...API_SECTIONS.map((section) => `/api/v1/settings/${section}`)];
		for (const path of paths) {
			const body = (await send(sql, path, { cookie: admin })).body;
			expect([path, body.includes(TOKEN)]).toEqual([path, false]);
			expect([path, body.includes("autofill_token")]).toEqual([path, false]);
			expect([path, body.includes("password_hash")]).toEqual([path, false]);
		}
		// And cleared, it is the captured answer with no token again.
		await service(sql).clearAutofillToken();
		const cleared = await send(sql, "/api/v1/settings/autofill", { cookie: admin });
		expect(cleared.body).toBe(captured("settings_autofillCleared").body);
		expect(JSON.parse(cleared.body).token_set).toBe(false);
	});

	it("If-None-Match decides a 304", async () => {
		// v3 `:163`: the exact tag, a comma list, the weak form and `*` all answer 304 — with the same
		// ETag, `no-store`, no `Content-Type` and no body. A stale tag and another section's tag are 200.
		const admin = await signedIn(sql, "admin");
		const answer = await send(sql, "/api/v1/settings/labels", { cookie: admin });
		const etag = answer.headers.get("etag") ?? "";
		expect(etag).toBe(captured("settings_labels").headers.etag);

		// The captured 304 is `general`'s — the same tag the capture sent back.
		const expected = captured("settings_notModified");
		expect(expected.status).toBe(304);
		expect(expected.headers.etag).toBe(captured("settings_general").headers.etag);
		const general = await send(sql, "/api/v1/settings/general", {
			cookie: admin,
			ifNoneMatch: expected.headers.etag ?? "",
		});
		expect([general.status, general.body]).toEqual([304, ""]);
		expect(general.headers.get("etag")).toBe(expected.headers.etag);
		expect(general.headers.get("cache-control")).toBe("no-store");
		// v3's 304 carries no `Content-Type` at all — measured, not inferred. This assertion pins v4's
		// answer to the capture's, but it cannot discriminate on this runtime: a `Content-Type` planted
		// on the 304 does not survive to the response (workerd drops it), so it is a statement about the
		// answer, not a guard. The guard is the 304 itself — dropping the branch turns this case red.
		expect(general.headers.get("content-type")).toBeNull();
		expect(expected.headers["content-type"]).toBeUndefined();

		const notModified = await send(sql, "/api/v1/settings/labels", { cookie: admin, ifNoneMatch: etag });
		expect([notModified.status, notModified.body]).toEqual([304, ""]);
		expect(notModified.headers.get("etag")).toBe(etag);

		for (const header of ["*", `"other", W/${etag}`, `W/${etag}`]) {
			const listed = await send(sql, "/api/v1/settings/labels", { cookie: admin, ifNoneMatch: header });
			expect([header, listed.status]).toEqual([header, 304]);
		}
		const stale = await send(sql, "/api/v1/settings/labels", {
			cookie: admin,
			ifNoneMatch: `"${"0".repeat(64)}"`,
		});
		expect(stale.status).toBe(200);
		const other = await send(sql, "/api/v1/settings/general", { cookie: admin, ifNoneMatch: etag });
		expect(other.status).toBe(200);
	});

	it("a section outside the ten is the API's 404", async () => {
		// v3 `:181`: no route, so the API's own catch-all answers — the body is the problem document,
		// not a bare 404.
		const admin = await signedIn(sql, "admin");
		for (const section of ["security", "system", "nope", "general/extra"]) {
			const answer = await send(sql, `/api/v1/settings/${section}`, { cookie: admin });
			expect([section, answer.status]).toEqual([section, 404]);
			expect(answer.body).toBe(captured("settings_unknown").body);
			expect(answer.headers.get("content-type")).toBe("application/problem+json");
		}
	});
});
