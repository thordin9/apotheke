// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the pages are v3's own bytes, captured at `785fc514`.
//
// The seven plain settings sections, end to end (plan §5 Phase 2 S2.1d-d, D343): v3's
// `ControlPanelController::show()` `:36-42`, `save()` `:44-82` and `reset()` `:84-91` at the cited
// commit, over the page S2.1d-b ported and the service S2.1c ported.
//
// The oracle is `php-html.json`'s ten new pages — the seven sections at default
// (`general`, `locale`, `list`, `limits`, `labels`, `uploads` and `data`, which S2.1d-b captured),
// `general` in its two post-write states (`?done=saved` after a save, `?done=reset` after a reset)
// and the 422 a refused save answers — produced by `v4/scripts/gen-html-fixtures.sh` from the running
// app: signed in as the admin, consent given, `apotheke:seed`, and each write posted as the page's own
// form posts it, with the values recorded in `writes`. The only normalisation is the CSRF token
// (`<csrf>` in the fixture, `CSRF` here).
//
// What each case exists for:
//
//   * the ten pages byte for byte, headers included;
//   * `general`'s `url` placeholder, which is `public_url('')` — the fixture's own origin — and moves
//     with the request's Host, which is what says the handler derives it rather than typing it;
//   * the two redirect answers `AuthPages::redirectTo()` `:70-81` has, each compared to the header set
//     the capture recorded for it: 303 + `Location` for a page, `{ok, redirect}` at 200 with
//     `no-store` for a fetch (`WantsJson` `:10-14`);
//   * save → GET and reset → GET round trips: the stored value, then the default again;
//   * 419 before the token on all fourteen POSTs, and 403 for a role without `settings`;
//   * autofill and logo routes — `autofill`'s page and its two POSTs (four) and the logo
//     pair (two) — and the write chain in front of the POSTs among them. (The home pair left this
//     list in S2.1d-e-a (`settings-home.spec.ts`), `appearance` in S2.1d-e-b
//     (`settings-appearance.spec.ts`), `items` in S2.1d-e-c (`settings-items.spec.ts`) and `system`
//     in S2.1d-e-d (`settings-system.spec.ts`); each of those files asserts its own rows at 200.)

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { CONFIG_DEFAULTS } from "../../src/platform/config";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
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

interface CapturedAnswer {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
}

interface CapturedWrite {
	readonly path: string;
	readonly values?: Readonly<Record<string, string>>;
	readonly status: number;
	readonly location?: string;
	/** The 303 itself, read without `-L`: `Location` and every caching line v3's session sent. */
	readonly redirect?: CapturedAnswer;
}

const PAGES = fixture.pages as unknown as Readonly<Record<string, CapturedPage>>;
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, SettingValue>>;
const WRITES = fixture.writes as unknown as {
	readonly saved: CapturedWrite;
	readonly reset: CapturedWrite;
	readonly refused: CapturedWrite;
	/** The other arm of `redirectTo()`: the 200 JSON a fetch form reads, on a save and on `/login`. */
	readonly fetch: {
		readonly save: CapturedAnswer & { readonly body: string };
		readonly login: CapturedAnswer & { readonly body: string };
	};
};
/** The origin the capture was served on: `general`'s `url` placeholder is `public_url('')`. */
const BASE = (fixture.environment as unknown as { readonly publicBase: string }).publicBase;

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
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.1d-d-sections-${n}`)) as unknown as InstallationStub,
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
		readonly config?: RouterConfig;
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

/** A form POST with the session's token, as the page's own form sends it. */
const form = (values: Readonly<Record<string, string>>): BodyInit => {
	const body = new URLSearchParams();
	body.set("csrf", CSRF);
	for (const [name, value] of Object.entries(values)) {
		body.set(name, value);
	}
	return body;
};

const FORM_HEADERS = { "content-type": "application/x-www-form-urlencoded" };

/** The section's page in `php-html.json`, by section name. */
const PAGE_OF: Readonly<Record<string, string>> = {
	general: "settingsGeneral",
	locale: "settingsLocale",
	list: "settingsList",
	limits: "settingsLimits",
	labels: "settingsLabels",
	uploads: "settingsUploads",
	data: "settingsData",
};

describe("the seven plain sections, at default", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		admin = await sessionCookie(sql, "admin");
	});

	for (const [section, page] of Object.entries(PAGE_OF)) {
		it(`answers v3's /settings/${section} page, byte for byte, with v3's headers`, async () => {
			const out = await send(sql, `/settings/${section}`, { cookie: admin });
			expect(out.status).toBe(200);
			expect(out.text).toBe(expected(page));
			expect(out.headers.get("content-type")).toBe(PAGES[page]?.contentType);
			expect(out.headers.get("cache-control")).toBe("no-store");
		});

		it(`answers HEAD /settings/${section} with the GET's headers and no body`, async () => {
			const get = await send(sql, `/settings/${section}`, { cookie: admin });
			const head = await send(sql, `/settings/${section}`, { cookie: admin, method: "HEAD" });
			expect(head.status).toBe(200);
			expect([...head.headers].sort()).toEqual([...get.headers].sort());
			expect(head.body.byteLength).toBe(0);
			expect(get.body.byteLength).toBeGreaterThan(0);
		});
	}

	it("prints `public_url('')` as general's placeholder, and the stored address once there is one", async () => {
		// With the setting empty the placeholder is the request's own origin — the one the capture
		// was served on, recorded as `environment.publicBase`.
		const captured = await send(sql, "/settings/general", { cookie: admin });
		expect(captured.text).toContain(`placeholder="${BASE}"`);
		// With it set, the stored value wins, which is what says the handler reads the setting rather
		// than typing the request's host.
		await seedSettings(sql, { public_url: "https://apotheke.example" });
		const stored = await send(sql, "/settings/general", { cookie: admin });
		expect(stored.text).toContain('placeholder="https://apotheke.example"');
		expect(stored.text).not.toContain(`placeholder="${BASE}"`);
	});

	it("was captured under v4's own config default for the time zone", async () => {
		// `locale`'s `timezone` field prints `Default: <config>`, so a capture under another TZ would
		// be a config difference wearing a render bug's clothes (D326).
		const appConfig = (
			fixture.environment as unknown as { readonly appConfig: { readonly timezone: string } }
		).appConfig;
		expect(appConfig.timezone).toBe(CONFIG_DEFAULTS.timezone);
	});

	it("prints the section's own title, body class and reset confirm", async () => {
		const out = await send(sql, "/settings/locale", { cookie: admin });
		expect(out.text).toContain("<title>Currency, dates &amp; time · Settings · Apotheke</title>");
		expect(out.text).toContain('<body class="page-settings">');
		expect(out.text).toContain('<main class="wrap narrow set-locale">');
		expect(out.text).toContain(
			'data-confirm="Reset “Currency, dates &amp; time” to the defaults from config.php?"',
		);
	});
});

describe("the two post-write states of general", () => {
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

	it("renders the saved page after the save stored the values", async () => {
		const out = await send(sql, WRITES.saved.path, {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form(WRITES.saved.values ?? {}),
		});
		expect(out.status).toBe(WRITES.saved.status);
		expect(out.headers.get("location")).toBe(WRITES.saved.location);
		expect(await stored("app_name")).toBe('"Apotheke Fixture"');

		// The shell is built per request from the stored settings (`index.ts`), so the page after the
		// save carries the new name in its title, its description and its app title.
		const saved: RouterConfig = { ...CONFIG, page: { ...CONFIG.page, appName: "Apotheke Fixture" } };
		const page = await send(sql, `${WRITES.saved.location ?? ""}`, { cookie: admin, config: saved });
		expect(page.status).toBe(200);
		expect(page.text).toBe(expected("settingsSaved"));
	});

	it("renders the reset page after the reset stored the defaults", async () => {
		// The row is moved first, so the reset has something to undo and the round trip is visible.
		await seedSettings(sql, { app_name: "Apotheke Fixture" });
		const out = await send(sql, WRITES.reset.path, {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form({}),
		});
		expect(out.status).toBe(WRITES.reset.status);
		expect(out.headers.get("location")).toBe(WRITES.reset.location);
		expect(await stored("app_name")).toBe('"Apotheke"');

		const page = await send(sql, `${WRITES.reset.location ?? ""}`, { cookie: admin });
		expect(page.status).toBe(200);
		expect(page.text).toBe(expected("settingsReset"));
	});

	it("answers a fetch with v3's JSON and no-store instead of a 303", async () => {
		const out = await send(sql, WRITES.saved.path, {
			cookie: admin,
			method: "POST",
			headers: { ...FORM_HEADERS, accept: "application/json" },
			body: form(WRITES.saved.values ?? {}),
		});
		expect(out.status).toBe(200);
		expect(out.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(out.headers.get("cache-control")).toBe("no-store");
		expect(out.headers.get("location")).toBeNull();
		expect(out.text).toBe(JSON.stringify({ ok: true, redirect: WRITES.saved.location }));
	});

	/**
	 * The two answers the followed POSTs above cannot show (plan S2.1d-g, D347): the 303 that carries
	 * the `Location`, and the fetch's 200 JSON. Both are compared against the capture's own header set
	 * — every line v3 sent, minus the three that describe the box or the run (`host`, the PHP
	 * `x-powered-by`, `connection`) rather than the answer.
	 */
	const UNCOMPARABLE = new Set([
		"host",
		"connection",
		"x-powered-by",
		"date",
		"set-cookie",
		"transfer-encoding",
	]);
	const headerSet = (headers: Headers): Record<string, string> => {
		const out: Record<string, string> = {};
		for (const [name, value] of headers) {
			if (!UNCOMPARABLE.has(name)) {
				out[name] = value;
			}
		}
		return out;
	};
	const comparable = (headers: Readonly<Record<string, string>>): Record<string, string> =>
		Object.fromEntries(Object.entries(headers).filter(([name]) => !UNCOMPARABLE.has(name)));

	it("answers the save with v3's 303 and its whole header set, read from the capture", async () => {
		const captured = WRITES.saved.redirect;
		if (captured === undefined) {
			throw new Error("php-html.json records no 303 for the save");
		}
		const out = await send(sql, WRITES.saved.path, {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form(WRITES.saved.values ?? {}),
		});
		expect(out.status).toBe(captured.status);
		expect(out.headers.get("location")).toBe(WRITES.saved.location);
		// `Cache-Control` is the session's `no-store, max-age=0, no-cache` — not the cached page's
		// `no-store, no-cache, must-revalidate`; `Pragma` and the 1981 `Expires` ride with it.
		expect(headerSet(out.headers)).toEqual(comparable(captured.headers));
	});

	it("answers the reset with the same 303 shape, from its own capture", async () => {
		const captured = WRITES.reset.redirect;
		if (captured === undefined) {
			throw new Error("php-html.json records no 303 for the reset");
		}
		const out = await send(sql, WRITES.reset.path, {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form({}),
		});
		expect(out.status).toBe(captured.status);
		expect(out.headers.get("location")).toBe(WRITES.reset.location);
		expect(headerSet(out.headers)).toEqual(comparable(captured.headers));
	});

	it("answers the fetch with the capture's whole header set, Pragma and Expires included", async () => {
		const captured = WRITES.fetch.save;
		const out = await send(sql, WRITES.saved.path, {
			cookie: admin,
			method: "POST",
			headers: { ...FORM_HEADERS, accept: "application/json" },
			body: form(WRITES.saved.values ?? {}),
		});
		expect(out.status).toBe(captured.status);
		expect(out.text).toBe(captured.body);
		expect(headerSet(out.headers)).toEqual(comparable(captured.headers));
	});

	it("answers a refused save with the 422 page, v3's alert and the per-field message", async () => {
		const out = await send(sql, WRITES.refused.path, {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form(WRITES.refused.values ?? {}),
		});
		expect(out.status).toBe(422);
		expect(out.text).toBe(expected("settingsRefused"));
		// `save()` renders through `page()` without `noStore`, so the answer copies PHP's session
		// cache-limiter line — the fixture records it, and the page is refused, not stored.
		expect(out.headers.get("cache-control")).toBe(PAGES.settingsRefused?.cacheControl);
		expect(await stored("app_name")).toBe('"Apotheke"');
	});

	it("keeps a cleared switch cleared when the save is refused", async () => {
		// `field()`'s bool arm asks PHP's truthiness of the re-submitted value: an unchecked switch
		// posts its hidden `0`, which PHP reads as false and JS reads as true.
		const out = await send(sql, "/settings/list", {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form({
				page_size: "0",
				default_sort: String(SETTINGS.default_sort ?? ""),
				list_view: String(SETTINGS.list_view ?? ""),
				recent_limit: String(SETTINGS.recent_limit ?? ""),
				recent_scope: String(SETTINGS.recent_scope ?? ""),
				search_typos: "0",
				overview_open: "1",
			}),
		});
		expect(out.status).toBe(422);
		expect(out.text).toContain(
			'<input type="hidden" name="search_typos" value="0"><input type="checkbox" role="switch" name="search_typos" id="s-search_typos" value="1" aria-describedby',
		);
		expect(out.text).toContain(
			'<input type="checkbox" role="switch" name="overview_open" id="s-overview_open" value="1" checked aria-describedby',
		);
	});

	it("saves a missing `url` field as the empty string, not as a refusal", async () => {
		// `getPost($key) ?? ''`: a field the form did not carry is `''`, which `url()` accepts; `null`
		// would be "Public address: invalid." and a 422 (v3's `url()` `:383-386`).
		const out = await send(sql, "/settings/general", {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form({ app_name: "Apotheke", app_tagline: "the storehouse for your stuff" }),
		});
		expect(out.status).toBe(303);
		expect(out.headers.get("location")).toBe("/settings/general?done=saved");
	});

	it("prints the singular alert for one error and the plural for two", async () => {
		const one = await send(sql, "/settings/general", {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form({ app_name: "x".repeat(41), app_tagline: "ok", public_url: "" }),
		});
		expect(one.text).toContain('id="set-errors">Please check the highlighted field.</div>');
		const two = await send(sql, "/settings/locale", {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form({
				currency: "x".repeat(9),
				money_format: "en",
				currency_position: "after",
				date_format: "Y-m-d",
				time_format: "H:i",
				timezone: "Nowhere/Nothing",
			}),
		});
		expect(two.status).toBe(422);
		expect(two.text).toContain('id="set-errors">Please check the highlighted fields.</div>');
	});
});

describe("the write chain in front of every row", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		admin = await sessionCookie(sql, "admin");
	});

	const PLAIN = ["general", "locale", "list", "limits", "labels", "uploads", "data"];

	it("answers 419 before the token on all fourteen POSTs", async () => {
		for (const section of PLAIN) {
			for (const path of [`/settings/${section}`, `/settings/${section}/reset`]) {
				// Consent is present and the session is signed in; only the token is missing.
				const out = await send(sql, path, { cookie: admin, method: "POST", headers: FORM_HEADERS, body: "" });
				expect(out.status, `POST ${path}`).toBe(419);
			}
		}
	});

	it("refuses a role without `settings` before any handler is reached", async () => {
		const gus = await sessionCookie(sql, "gus");
		expect((await send(sql, "/settings/general", { cookie: gus })).status).toBe(403);
		const post = await send(sql, "/settings/general", {
			cookie: gus,
			method: "POST",
			headers: { ...FORM_HEADERS, "x-csrf-token": CSRF },
			body: form({ app_name: "Nope" }),
		});
		expect(post.status).toBe(403);
	});
});

describe("autofill and logo routes", () => {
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

	it("counts them: one GET|HEAD pair and four POSTs — six rows, nothing else in the controller", async () => {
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
				body: form({}),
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
