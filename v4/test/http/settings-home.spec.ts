// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the page is v3's own bytes, captured at `785fc514`.
//
// The settings index (plan §5 Phase 2 S2.1d-e-a, D358): v3's `ControlPanelController::index()`
// `:31-34` and `ControlPanelView::home()` `:30-47`, through the router — `GET settings`
// (`routes.generated.ts:54`) and `HEAD settings` (`:130`).
//
// The oracle is `php-html.json`'s `settingsHome`, produced by `v4/scripts/gen-html-fixtures.sh` from
// the running app: signed in as the admin, consent given, `apotheke:seed`, on the recorded origin.
// A sixteenth page, captured first among the signed-in ones, so it is the seeded state and the POSTs
// the script makes afterwards cannot reach it. The only normalisation is the CSRF token (`<csrf>` in
// the fixture, `CSRF` here).
//
// What each case exists for:
//
//   * the whole document byte for byte, headers included — and HEAD carrying the GET's headers with
//     no body;
//   * the page's own shape, so a failure says what broke rather than printing a diff: the title
//     `Settings · <app_name>`, the body class, the back link to `/` (not `/settings`), the hint's
//     `/settings/system` link, and twelve `a.setlink` in `SECTIONS` order with the id, the icon, the
//     `<b>` label and the `<small>` blurb — `security` included, because its route is live;
//   * no toast: `index()` passes `null`, so no `?done=` value can reach this page and the slot must
//     not render;
//   * 403 for a role without `settings`, before any handler;
//   * the eighteen rows this slice leaves on 501 — the four sections whose page needs a reader v4
//     does not have (sixteen) and the logo pair (two) — each named, each `route.not_implemented`,
//     with the write chain's 419 in front of the ten POSTs among them.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import type { Sql } from "../../src/db/sql";
import { e } from "../../src/html/escape";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import { SECTIONS } from "../../src/settings/definitions";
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
	// `php-html.json` records every page's two session-limiter headers (D361); the settings pages
	// carry both, which is what the assertions below now compare (S1.9).
	readonly pragma?: string;
	readonly expires?: string;
	readonly body: string;
}

const PAGES = fixture.pages as unknown as Readonly<Record<string, CapturedPage>>;
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, SettingValue>>;
const PAGE = PAGES.settingsHome;
if (PAGE === undefined) {
	throw new Error("php-html.json carries no settingsHome page");
}

/** The origin the capture was served on, recorded in the fixture rather than assumed here. */
const BASE = (fixture.environment as unknown as { readonly publicBase: string }).publicBase;

/** The fixture stores the session's token as `<csrf>`; this render is given the token above. */
const expected = PAGE.body.split("<csrf>").join(CSRF);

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

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.1d-e-a-home-${n}`)) as unknown as InstallationStub,
	);
};

/** The capture's 60 settings, stored as v3 stores them, plus the four the export omits by design. */
const seedSettings = async (sql: Sql): Promise<void> => {
	const rows: Record<string, SettingValue> = {
		...SETTINGS,
		autofill_token: "",
		password_hash: "hash-stored-fixture",
		logo: "png",
	};
	await sql.batch([{ sql: "DELETE FROM settings" }]);
	await sql.batch(
		Object.entries(rows).map(([name, value]) => ({
			sql: "INSERT INTO settings (name, value, updated_at) VALUES (?,?, '2026-01-02 10:00:00')",
			params: [name, encodeSetting(value)],
		})),
	);
};

/** Sign-in on, the built-in roles, an admin and `gus` (the `guest` role, without `settings`). */
const seedUsers = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
	]);
	await sql.batch(
		ROLE_DEFAULTS.map(([key, name, perms]) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,0,'2026-01-01 00:00:00')",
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

/** The session row and the cookie, signed in as `name`. */
const sessionCookie = async (sql: Sql, name: string): Promise<string> => {
	const rows = await sql.all({
		sql: "SELECT id, password_hash, session_epoch FROM users WHERE username_key = ?",
		params: [name],
	});
	const row = rows[0];
	if (row === undefined) {
		throw new Error(`no account ${name}`);
	}
	const uid = Number(row.id);
	const authEpoch = await sessionEpoch({
		id: uid,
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
	} = {},
): Promise<Routed> => {
	const headers = new Headers(init.headers ?? {});
	if (init.cookie !== undefined) {
		headers.set("cookie", init.cookie);
	}
	const request = new Request(`${BASE}${path}`, {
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
	const routed = await routeRequest(request, CONFIG, session);
	await session.flush();
	const body = new Uint8Array(await routed.response.arrayBuffer());
	return {
		status: routed.response.status,
		headers: routed.response.headers,
		body,
		text: new TextDecoder().decode(body),
	};
};

const FORM_HEADERS = { "content-type": "application/x-www-form-urlencoded" };

describe("the settings index", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		admin = await sessionCookie(sql, "admin");
	});

	it("answers v3's /settings page, byte for byte, with v3's headers", async () => {
		const out = await send(sql, "/settings", { cookie: admin });
		expect(out.status).toBe(200);
		expect(out.text).toBe(expected);
		expect(out.headers.get("content-type")).toBe(PAGE.contentType);
		expect(out.headers.get("cache-control")).toBe("no-store");
		// D361's divergence, paid at S1.9: the capture has `Pragma` and the 1981 `Expires` on this
		// page (D338's "three settings captures" count was wrong — thirteen pages carry them), and
		// the router's `sessionLimiter()` answers with them now.
		expect(out.headers.get("pragma")).toBe(PAGES.settingsHome?.pragma);
		expect(out.headers.get("expires")).toBe(PAGES.settingsHome?.expires);
	});

	it("answers HEAD /settings with the GET's headers and no body", async () => {
		const get = await send(sql, "/settings", { cookie: admin });
		const head = await send(sql, "/settings", { cookie: admin, method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.body.byteLength).toBe(0);
		expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"));
		expect(head.headers.get("cache-control")).toBe(get.headers.get("cache-control"));
	});

	it("renders the shell the bound describes, and names each part", async () => {
		const { text } = await send(sql, "/settings", { cookie: admin });
		expect(text).toContain(`<title>Settings · ${String(SETTINGS.app_name ?? "")}</title>`);
		expect(text).toContain('<body class="page-settings">');
		// `simpleHeader('Settings', '/')`: back is the home page, not `/settings`.
		expect(text).toContain('<a class="btn btn-ghost btn-round" href="/" aria-label="Back">');
		expect(text).toContain('<h1 class="title-sm">Settings</h1>');
		expect(text).toContain('<main class="wrap narrow">');
		// `:36-37`: the hint, its newline and its four-space indent, and the link it carries.
		expect(text).toContain(
			'  <p class="hint">Everything here is stored in the database and applies right away. Database and storage paths come from\n    <code>config.php</code> or environment variables and are shown read-only under <a href="/settings/system">System</a>.</p>',
		);
		expect(text).toContain('<nav class="setlist" id="setlist" aria-label="Settings sections">');
	});

	it("prints the twelve links in SECTIONS' order, each with its id, icon, label and blurb", async () => {
		const { text } = await send(sql, "/settings", { cookie: admin });
		expect(SECTIONS.length).toBe(12);
		const positions = SECTIONS.map(([key, label, blurb]) => {
			const link = `<a class="setlink" href="/settings/${key}" id="sl-${key}">`;
			const at = text.indexOf(link);
			expect(at, `${key} is missing`).toBeGreaterThan(-1);
			// The icon, then `<b>` label and `<small>` blurb — the order v3's `:40` prints them.
			const row = text.slice(at, text.indexOf("</a>", at));
			// The link, then the icon, then `<span><b>` label `</b><small>` blurb — v3's `:40`.
			expect(row.slice(link.length)).toMatch(/^<svg /);
			// Both are escaped by `Page::e()`: `locale`'s label carries a `&`.
			expect(row).toContain(`<span><b>${e(label)}</b><small>${e(blurb)}</small></span>`);
			return at;
		});
		// In v3's order, and all twelve present: the offsets rise.
		for (let i = 1; i < positions.length; i += 1) {
			expect(positions[i] as number).toBeGreaterThan(positions[i - 1] as number);
		}
		// `security` is among them: its link is a live route, unlike the four the next case pins.
		expect(text).toContain('id="sl-security"');
	});

	it("prints no toast: index() passes null, so ?done= cannot reach this page", async () => {
		const plain = await send(sql, "/settings", { cookie: admin });
		expect(plain.text).not.toContain('class="toast"');
		// Even asked with one, because the handler is `home(null)` and not `home(TOASTS[...])`.
		// (The document is not identical to the capture here: `?done=` reaches the shell's
		// `back` field through `requestUri`, which is why this asserts the absence of the slot and
		// not byte equality.)
		const asked = await send(sql, "/settings?done=saved", { cookie: admin });
		expect(asked.status).toBe(200);
		expect(asked.text).not.toContain('class="toast"');
		expect(asked.text).not.toContain("Settings saved");
	});

	it("refuses a role without `settings` before any handler is reached", async () => {
		const gus = await sessionCookie(sql, "gus");
		expect((await send(sql, "/settings", { cookie: gus })).status).toBe(403);
		expect((await send(sql, "/settings", { cookie: gus, method: "HEAD" })).status).toBe(403);
	});
});

describe("the eighteen rows this slice leaves on 501", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		admin = await sessionCookie(sql, "admin");
	});

	/**
	 * What is left: `autofill`'s page and its two POSTs (a reader and an outbound call v4 does not
	 * have) and the logo pair. `appearance` left this list in S2.1d-e-b, `items` in e-c and `system`
	 * in e-d (D387) — each answers at 200 now, and its own spec asserts the page.
	 */
	const UNPORTED_GET = ["/settings/autofill"];
	const SETTINGS_POST = [
		"/settings/autofill",
		"/settings/autofill/reset",
		"/settings/logo",
		"/settings/logo/reset",
	];

	it("counts them: one GET|HEAD pair and four POSTs — six rows", async () => {
		expect(UNPORTED_GET.length * 2 + SETTINGS_POST.length).toBe(6);
	});

	it("checks the logo handlers and the remaining autofill fallback", async () => {
		for (const path of UNPORTED_GET) {
			const get = await send(sql, path, { cookie: admin });
			expect(get.status, `GET ${path}`).toBe(501);
			expect((JSON.parse(get.text) as { code: string }).code).toBe("route.not_implemented");
			// A HEAD carries the GET's status and headers with the body dropped.
			const head = await send(sql, path, { cookie: admin, method: "HEAD" });
			expect(head.status, `HEAD ${path}`).toBe(501);
			expect(head.body.byteLength).toBe(0);
		}
		for (const path of SETTINGS_POST) {
			const out = await send(sql, path, {
				cookie: admin,
				method: "POST",
				headers: { ...FORM_HEADERS, "x-csrf-token": CSRF },
				body: "",
			});
			if (path.startsWith("/settings/logo")) {
				expect(out.status, path).toBe(path.endsWith("/reset") ? 303 : 422);
				continue;
			}
			expect(out.status, `POST ${path}`).toBe(501);
			expect((JSON.parse(out.text) as { code: string }).code).toBe("route.not_implemented");
		}
	});

	it("puts the write chain in front of the POSTs among them: no token is 419, not 501", async () => {
		for (const path of SETTINGS_POST) {
			const out = await send(sql, path, { cookie: admin, method: "POST", headers: FORM_HEADERS, body: "" });
			expect(out.status, `POST ${path}`).toBe(419);
		}
	});
});
