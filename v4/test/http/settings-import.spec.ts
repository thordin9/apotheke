// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the pages are v3's own bytes, captured at `785fc514`.
//
// `/settings/data` and `POST /settings/import` (plan §5 Phase 2 S2.1d-c, D336): v3's
// `ControlPanelController::show()` `:41-46` and `import()` `:106-129`, over the page S2.1d-b ported
// and the service S2.1c ported.
//
// The oracle is `php-html.json`'s three pages for this slice — `settingsData`, `importOk` and
// `importRefused` — produced by `v4/scripts/gen-html-fixtures.sh` from the running app: signed in as
// the admin, consent given, `apotheke:seed`, and the import posted as the page's own form posts it
// (multipart, the session's token, the payload named in `imports`). The one normalisation is the CSRF
// token on both sides (`<csrf>` in the fixture, a known token here), which is why the pages can be
// compared as text.
//
// What each case exists for:
//
//   * the three pages byte for byte, headers included: 200 with its notes and toast, 422 with the
//     sentence in the error box, and the GET the import answers;
//   * the two ways a settings file arrives — the multipart `file` and the `json` form field — both
//     through `import()`, and both answering the same page;
//   * the 256 KiB cap at the DELIVERED length: one byte under is read, one byte over is v3's
//     sentence, on both paths;
//   * the security section (SEC-M1) exercised through HTTP three ways: the admin applies, a role
//     that may open the page but is not `admin` gets the key ignored, and the sign-in-off anonymous
//     admin applies it (D300) — never by calling `import()` directly;
//   * the write chain in front of the two rows this slice left on 501 (`POST settings/data` `:214`
//     and `POST settings/data/reset` `:215`, wired by S2.1d-d): no token is 419, with one is a
//     redirect, and `test/http/settings-sections.spec.ts` owns the twenty rows still unported.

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
import { IMPORT_MAX_BYTES } from "../../src/settings/service";
import fixture from "../fixtures/php-html.json";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";
/** The session's CSRF token: the one value the capture and this render both normalise. */
const CSRF = "0123456789abcdef".repeat(4);
const CLOCK = "2026-01-02T10:00:00Z";

interface CapturedPage {
	readonly contentType: string;
	readonly cacheControl: string;
	readonly pragma?: string;
	readonly expires?: string;
	readonly body: string;
}

const PAGES = fixture.pages as unknown as Readonly<Record<string, CapturedPage>>;
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, SettingValue>>;
const IMPORTS = fixture.imports as unknown as {
	readonly accepted: { readonly file: string; readonly body: string };
	readonly refused: { readonly file: string; readonly body: string };
};

/** The capture's shell, driven from the recorded settings — never from this box's config. */
const CONFIG: RouterConfig = {
	publicUrl: "",
	https: false,
	hosted: false,
	maxUploadMb: 20,
	page: {
		...TEST_PAGE,
		appName: String(SETTINGS.app_name ?? ""),
		tagline: String(SETTINGS.app_tagline ?? ""),
		theme: String(SETTINGS.theme_default ?? "auto"),
		accent: String(SETTINGS.accent ?? ""),
		csrf: "",
		consent: true,
	},
	login: TEST_LOGIN,
	signInEnabled: true,
	appClock: CLOCK,
};

/** The fixture stores the session's token as `<csrf>`; this render is given the token above. */
const expected = (name: string): string => {
	const page = PAGES[name];
	if (page === undefined) {
		throw new Error(`php-html.json carries no ${name} page`);
	}
	return page.body.split("<csrf>").join(CSRF);
};

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.1d-c-import-${n}`)) as unknown as InstallationStub,
	);
};

/** The capture's 60 settings, stored as v3 stores them, plus the four the export omits by design. */
const seedSettings = async (sql: Sql, extra: Readonly<Record<string, SettingValue>> = {}): Promise<void> => {
	const rows: Record<string, SettingValue> = {
		...SETTINGS,
		autofill_token: "",
		password_hash: "hash-stored-fixture",
		logo: "png",
		...extra,
	};
	await sql.batch([{ sql: "DELETE FROM settings" }]);
	await sql.batch(
		Object.entries(rows).map(([name, value]) => ({
			sql: "INSERT INTO settings (name, value, updated_at) VALUES (?,?, '2026-01-02 10:00:00')",
			params: [name, encodeSetting(value)],
		})),
	);
};

/**
 * Sign-in on, the built-in roles plus `manager` (a role that may open the page but is not `admin`),
 * an admin, the manager's own account, and `gus` (the `guest` role).
 */
const seedUsers = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
	]);
	await sql.batch(
		[
			...ROLE_DEFAULTS.map(([key, name, perms]) => ({ key, name, perms: permsJson(perms) })),
			{ key: "manager", name: "Manager", perms: permsJson(["settings", "view"]) },
		].map((role) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,0,'2026-01-01 00:00:00')",
			params: [role.key, role.name, role.perms],
		})),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch(
		[
			["admin", "admin"],
			["mia", "manager"],
			["gus", "guest"],
		].map(([name, role]) => ({
			sql: `INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
				VALUES (?,?,?,?,'active','2026-01-01 00:00:00',NULL,'')`,
			params: [name, String(name).trim().toLowerCase(), hash, role],
		})),
	);
};

/** The session rows and the cookie, signed in (`uid`) or a token-only session (`uid: null`). */
const sessionCookie = async (sql: Sql, name: string | null): Promise<string> => {
	let uid: number | null = null;
	let authEpoch = "";
	if (name !== null) {
		const rows = await sql.all({
			sql: "SELECT id, password_hash, session_epoch FROM users WHERE username_key = ?",
			params: [name],
		});
		const row = rows[0];
		if (row === undefined) {
			throw new Error(`no account ${name}`);
		}
		uid = Number(row.id);
		authEpoch = await sessionEpoch({
			id: uid,
			passwordHash: String(row.password_hash),
			sessionEpoch: String(row.session_epoch),
		});
	}
	const raw = crypto.getRandomValues(new Uint8Array(32));
	const sid = btoa(String.fromCharCode(...raw))
		.replace(/\+/g, "-")
		.replace(/\//g, ",")
		.replace(/=+$/, "");
	await writeSession(sql, {
		id: sid,
		values: { uid, authEpoch, csrf: CSRF, lastActivity: NOW, signedInAt: NOW },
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
}

const send = async (
	sql: Sql,
	path: string,
	init: {
		readonly cookie?: string;
		readonly method?: string;
		readonly headers?: Readonly<Record<string, string>>;
		readonly body?: BodyInit;
		readonly config?: RouterConfig;
	} = {},
): Promise<Routed> => {
	const headers = new Headers(init.headers ?? {});
	if (init.cookie !== undefined) {
		headers.set("cookie", init.cookie);
	}
	const request = new Request(`http://localhost${path}`, {
		method: init.method ?? "GET",
		headers,
		...(init.body === undefined ? {} : { body: init.body }),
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
	const body = new Uint8Array(await routed.response.arrayBuffer());
	return {
		status: routed.response.status,
		headers: routed.response.headers,
		body,
		text: new TextDecoder().decode(body),
	};
};

/** A multipart upload of `payload`, exactly as the page's form sends it: token and `file`. */
const upload = (payload: string, filename: string): BodyInit => {
	const form = new FormData();
	form.set("csrf", CSRF);
	form.set("file", new File([payload], filename, { type: "application/json" }));
	return form;
};

/** The `json` form field, v3's fallback at `:111`. */
const asField = (payload: string): BodyInit => {
	const form = new URLSearchParams();
	form.set("csrf", CSRF);
	form.set("json", payload);
	return form;
};

const FIELD_HEADERS = { "content-type": "application/x-www-form-urlencoded" };

/** A settings document carrying `settings`, padded with trailing whitespace to `bytes` bytes. */
const padded = (settings: Record<string, unknown>, bytes: number): string => {
	const base = JSON.stringify({ format: "apotheke-settings", version: 1, settings });
	if (base.length > bytes) {
		throw new Error("the payload is already longer than the padding target");
	}
	return base + " ".repeat(bytes - base.length);
};

describe("GET /settings/data", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		admin = await sessionCookie(sql, "admin");
	});

	it("answers v3's page, byte for byte, with v3's headers", async () => {
		const out = await send(sql, "/settings/data", { cookie: admin });
		expect(out.status).toBe(200);
		expect(out.text).toBe(expected("settingsData"));
		expect(out.headers.get("content-type")).toBe("text/html; charset=UTF-8");
		expect(out.headers.get("cache-control")).toBe("no-store");
	});

	it("answers HEAD with the GET's headers and no body", async () => {
		const get = await send(sql, "/settings/data", { cookie: admin });
		const head = await send(sql, "/settings/data", { cookie: admin, method: "HEAD" });
		expect(head.status).toBe(200);
		expect([...head.headers].sort()).toEqual([...get.headers].sort());
		expect(head.body.byteLength).toBe(0);
		expect(get.body.byteLength).toBeGreaterThan(0);
	});
});

describe("POST /settings/import", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		admin = await sessionCookie(sql, "admin");
	});

	const stored = async (name: string): Promise<string | null> => {
		const rows = await sql.all({ sql: "SELECT value FROM settings WHERE name = ?", params: [name] });
		const row = rows[0];
		return row === undefined ? null : String(row.value);
	};

	it("answers v3's accepted page: the toast, the notes, and the page as the request's bytes", async () => {
		const out = await send(sql, "/settings/import", {
			cookie: admin,
			method: "POST",
			body: upload(IMPORTS.accepted.body, IMPORTS.accepted.file),
		});
		expect(out.status).toBe(200);
		expect(out.text).toBe(expected("importOk"));
		// The page `AuthPages::page()` copies the session's cache limiter line on a POST (`show()`
		// passes `no-store`, `import()` does not): the fixture records all three from v3.
		expect(out.headers.get("content-type")).toBe(PAGES.importOk?.contentType);
		expect(out.headers.get("cache-control")).toBe(PAGES.importOk?.cacheControl);
		expect(out.text).toContain('<div class="toast" role="status">Imported 1 setting</div>');
		expect(out.text).toContain(
			"<span>Skipped session_days: Stay signed in for (days): enter a whole number.</span>",
		);
		expect(out.text).toContain(
			"<span>Ignored unknown or protected keys: not_a_setting, password_hash</span>",
		);
		// What was written, and what was not: the valid key, not the invalid one, not the unknown one.
		expect(await stored("app_name")).toBe('"Apotheke"');
		expect(await stored("session_days")).toBe("30");
		expect(await stored("not_a_setting")).toBeNull();
	});

	it("takes the `json` form field when no file arrives, and answers the same page", async () => {
		const out = await send(sql, "/settings/import", {
			cookie: admin,
			method: "POST",
			headers: FIELD_HEADERS,
			body: asField(IMPORTS.accepted.body),
		});
		expect(out.status).toBe(200);
		expect(out.text).toBe(expected("importOk"));
	});

	it("answers v3's 422 page and writes nothing when the file is not an Apotheke settings file", async () => {
		const before = await stored("app_name");
		const out = await send(sql, "/settings/import", {
			cookie: admin,
			method: "POST",
			body: upload(IMPORTS.refused.body, IMPORTS.refused.file),
		});
		expect(out.status).toBe(422);
		expect(out.text).toBe(expected("importRefused"));
		expect(out.headers.get("cache-control")).toBe(PAGES.importRefused?.cacheControl);
		expect(out.text).toContain(
			'<div class="err" role="alert" id="set-errors">Please check the highlighted field. That is not an Apotheke settings file.</div>',
		);
		expect(await stored("app_name")).toBe(before);
	});

	it("reads a file exactly at the cap and refuses one byte over, on both paths", async () => {
		// `IMPORT_MAX_BYTES` is v3's `:40`; `import()` refuses `byteLength(json) > max` (`:414-416`).
		expect(IMPORT_MAX_BYTES).toBe(256 * 1024);
		const at = padded({ app_name: "Apotheke" }, IMPORT_MAX_BYTES);
		const over = `${at} `;
		expect(new TextEncoder().encode(at).byteLength).toBe(IMPORT_MAX_BYTES);
		expect(new TextEncoder().encode(over).byteLength).toBe(IMPORT_MAX_BYTES + 1);

		const read = await send(sql, "/settings/import", {
			cookie: admin,
			method: "POST",
			headers: FIELD_HEADERS,
			body: asField(at),
		});
		expect(read.status).toBe(200);

		const refused = await send(sql, "/settings/import", {
			cookie: admin,
			method: "POST",
			headers: FIELD_HEADERS,
			body: asField(over),
		});
		expect(refused.status).toBe(422);
		expect(refused.text).toContain("That settings file is too large.");

		// The upload path is the same check: the delivered byte length, not the file's name or type.
		const fileRefused = await send(sql, "/settings/import", {
			cookie: admin,
			method: "POST",
			body: upload(over, "too-large.json"),
		});
		expect(fileRefused.status).toBe(422);
		expect(fileRefused.text).toContain("That settings file is too large.");
	});

	it("applies the security section for the admin, ignores it for a role that is not admin", async () => {
		const payload = JSON.stringify({ format: "apotheke-settings", settings: { session_days: 45 } });
		const asAdmin = await send(sql, "/settings/import", {
			cookie: admin,
			method: "POST",
			body: upload(payload, "security.json"),
		});
		expect(asAdmin.status).toBe(200);
		expect(await stored("session_days")).toBe("45");

		await seedSettings(sql);
		const manager = await sessionCookie(sql, "mia");
		const asManager = await send(sql, "/settings/import", {
			cookie: manager,
			method: "POST",
			body: upload(payload, "security.json"),
		});
		expect(asManager.status).toBe(200);
		expect(asManager.text).toContain("<span>Ignored unknown or protected keys: session_days</span>");
		expect(asManager.text).toContain('<div class="toast" role="status">Imported 0 settings</div>');
		expect(await stored("session_days")).toBe("30");
	});

	it("applies the security section for the sign-in-off anonymous admin (D300)", async () => {
		// Sign-in off resolves `CurrentUser` as `role: admin, anon: false, guest: true` — which admits.
		const off: RouterConfig = { ...CONFIG, signInEnabled: false };
		const tokenOnly = await sessionCookie(sql, null);
		const payload = JSON.stringify({ format: "apotheke-settings", settings: { session_days: 45 } });
		const out = await send(sql, "/settings/import", {
			cookie: tokenOnly,
			method: "POST",
			config: off,
			body: upload(payload, "security.json"),
		});
		expect(out.status).toBe(200);
		expect(out.text).toContain('<div class="toast" role="status">Imported 1 setting</div>');
		expect(await stored("session_days")).toBe("45");
	});

	it("prints the token-cleared note when the import moves the service address", async () => {
		await seedSettings(sql, { autofill_token: "tok_stored_fixture", autofill_url: "" });
		const payload = JSON.stringify({
			format: "apotheke-settings",
			settings: { autofill_url: "https://ai.example.com" },
		});
		const out = await send(sql, "/settings/import", {
			cookie: admin,
			method: "POST",
			body: upload(payload, "moved.json"),
		});
		expect(out.status).toBe(200);
		expect(out.text).toContain(
			"<span>The AI autofill token was cleared because the service address changed: enter it again under AI autofill.</span>",
		);
		expect(await stored("autofill_token")).toBe('""');
	});
});

describe("the rows around the import", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		admin = await sessionCookie(sql, "admin");
	});

	it("answers the page, and both of the section's POSTs since S2.1d-d", async () => {
		expect((await send(sql, "/settings/data", { cookie: admin })).status).toBe(200);
		// S2.1d-d wired the section's write family: a save and a reset are 303s to their own
		// `?done=` page, not 501. `test/http/settings-sections.spec.ts` proves both end to end.
		for (const path of ["/settings/data", "/settings/data/reset"]) {
			const out = await send(sql, path, {
				cookie: admin,
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded", "x-csrf-token": CSRF },
				body: new URLSearchParams(),
			});
			expect(out.status, `POST ${path}`).toBe(303);
			expect(out.headers.get("location")).toMatch(/^\/settings\/data(\/reset)?\?done=/);
		}
	});

	it("puts the write chain in front of both: no token is 419, not 501", async () => {
		for (const path of ["/settings/data", "/settings/data/reset"]) {
			const out = await send(sql, path, { cookie: admin, method: "POST" });
			expect(out.status, `POST ${path}`).toBe(419);
		}
	});

	it("refuses the page to a role without `settings` before any handler is reached", async () => {
		const gus = await sessionCookie(sql, "gus");
		expect((await send(sql, "/settings/data", { cookie: gus })).status).toBe(403);
		const anon = await send(sql, "/settings/data");
		expect(anon.status).toBe(303);
		expect(anon.headers.get("location")).toBe("/login");
	});
});
