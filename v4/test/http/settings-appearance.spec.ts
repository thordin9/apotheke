// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the pages are v3's own bytes, captured at `785fc514`.
//
// The appearance section, end to end (plan §5 Phase 2 S2.1d-e-b, D364): v3's `save()` `:44-82` and
// `reset()` `:84-91` over `sectionPage()` `:40-46`, whose `appearance` branch `:49-53` is the only one
// that fills `$extra`. The page is the one section that prints a part above its form
// (`appearanceExtra()` `:177-190`, the logo card) and a part inside it (`accentPreview()` `:155-174`,
// after the accent field, `:84`).
//
// The oracle is `php-html.json`'s `settingsAppearance` (at default) and `settingsAppearanceSaved` (the
// page `?done=saved` answers after a save of `#ffe600`), both produced by
// `v4/scripts/gen-html-fixtures.sh` from the running app — signed in as the admin, consent given, the
// save posted as the page's own form posts it, with the three values recorded in
// `writes.appearance`. The only normalisation is the CSRF token (`<csrf>` in the fixture, `CSRF`
// here).
//
// What each case exists for:
//
//   * the two pages byte for byte, and `HEAD` with the GET's headers and no body;
//   * the card: the current logo's URL and its sentence, the upload form's four attributes, and the
//     `#logo-reset` form's *absence* at default — the branch no capture can reach while
//     `POST /settings/logo` answers 501, asserted from `ControlPanelView.php:183` rather than faked;
//   * the preview: ten presets in `Accent::PRESETS`' order, the selected one, both contrast panes and
//     their ratios, and the warning list that is `hidden` at default and printed for `#ffe600`;
//   * the save, the fetch arm and the reset, including the reset's brand-store half: a blob installed
//     directly is gone afterwards and `/brand/logo.svg` answers 404;
//   * 419 before the token on both POSTs, 403 for a role without `settings`, and the six rows this
//     slice leaves on 501 by name (fourteen before `items` landed in S2.1d-e-c).
//
// One divergence is named rather than asserted away (D361): v3's session cache limiter sends
// `Pragma: no-cache` and the 1981 `Expires` on these pages, and v4's `html()` emits neither anywhere.
// The fixture records both (§`PICKED`); the cases below assert what this Worker sends and say which
// page's headers that is not equal to.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { warnings } from "../../src/brand/accent";
import { TOASTS } from "../../src/control-panel/toasts";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { INSTALLATION_ID } from "../../src/platform/blobs";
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
/** The accent the capture's second page was rendered with: `writes.appearance.values.accent`. */
const SAVED_ACCENT = "#FFE600";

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

const PAGES = fixture.pages as unknown as Readonly<Record<string, CapturedPage>>;
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, SettingValue>>;
const WRITES = fixture.writes as unknown as {
	readonly appearance: {
		readonly path: string;
		readonly values: Readonly<Record<string, string>>;
		readonly status: number;
		readonly location: string;
		readonly redirect: CapturedAnswer;
	};
};
/** The origin the capture was served on. */
const BASE = (fixture.environment as unknown as { readonly publicBase: string }).publicBase;

/** The capture's shell, driven from the recorded settings — never from this box's config. */
const configWith = (accent: string): RouterConfig => ({
	publicUrl: "",
	https: false,
	hosted: false,
	maxUploadMb: 20,
	page: {
		...TEST_PAGE,
		appName: String(SETTINGS.app_name ?? ""),
		tagline: String(SETTINGS.app_tagline ?? ""),
		theme: String(SETTINGS.theme_default ?? "auto"),
		accent,
		csrf: "",
		consent: true,
	},
	login: TEST_LOGIN,
	signInEnabled: true,
	appClock: CLOCK,
});

/** The default accent's page, and the one the accent save left behind. */
const CONFIG = configWith(String(SETTINGS.accent ?? ""));
const SAVED_CONFIG = configWith(SAVED_ACCENT);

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
		env.INSTALLATION.get(
			env.INSTALLATION.idFromName(`s2.1d-e-b-appearance-${n}`),
		) as unknown as InstallationStub,
	);
};

/** The capture's 60 settings, stored as v3 stores them, plus the four the export omits by design. */
const seedSettings = async (sql: Sql, extra: Readonly<Record<string, SettingValue>> = {}): Promise<void> => {
	const rows: Record<string, SettingValue> = {
		...SETTINGS,
		autofill_token: "",
		password_hash: "hash-stored-fixture",
		// The capture was taken on an install with no logo, which is why the card says "The default
		// Apotheke logo." and no `#logo-reset` prints.
		logo: "",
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

/** The three fields the page's form posts, as the capture posted them. */
const SAVED_VALUES = WRITES.appearance.values;

const stored = async (sql: Sql, name: string): Promise<string | null> => {
	const rows = await sql.all({ sql: "SELECT value FROM settings WHERE name = ?", params: [name] });
	const row = rows[0];
	return row === undefined ? null : String(row.value);
};

/** The bucket outlives one test: an earlier case's brand file would answer here. */
const clearBrand = async (): Promise<void> => {
	const prefix = `installations/${INSTALLATION_ID}/brand/`;
	for (const object of (await env.BLOBS.list({ prefix })).objects) {
		await env.BLOBS.delete(object.key);
	}
};

describe("the appearance section", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		await clearBrand();
		admin = await sessionCookie(sql, "admin");
	});

	it("answers v3's /settings/appearance page, byte for byte", async () => {
		const out = await send(sql, "/settings/appearance", { cookie: admin });
		expect(out.status).toBe(200);
		expect(out.text).toBe(expected("settingsAppearance"));
		expect(out.headers.get("content-type")).toBe(PAGES.settingsAppearance?.contentType);
		expect(out.headers.get("cache-control")).toBe("no-store");
		// D361's divergence, paid at S1.9: the capture records `Pragma: no-cache` and the 1981
		// `Expires` on this page, and the router's `sessionLimiter()` now sends them, so this
		// compares rather than pinning the gap.
		expect(PAGES.settingsAppearance?.pragma).toBe("no-cache");
		expect(out.headers.get("pragma")).toBe(PAGES.settingsAppearance?.pragma);
	});

	it("answers HEAD /settings/appearance with the GET's headers and no body", async () => {
		const get = await send(sql, "/settings/appearance", { cookie: admin });
		const head = await send(sql, "/settings/appearance", { cookie: admin, method: "HEAD" });
		expect(head.status).toBe(200);
		expect([...head.headers].sort()).toEqual([...get.headers].sort());
		expect(head.body.byteLength).toBe(0);
		expect(get.body.byteLength).toBeGreaterThan(0);
	});

	it("draws the logo card, the ten presets and the two panes, with the reset form absent", async () => {
		const { text } = await send(sql, "/settings/appearance", { cookie: admin });
		expect(text).toContain("<title>Appearance · Settings · Apotheke</title>");
		expect(text).toContain('<main class="wrap narrow set-appearance">');
		expect(text).toContain('<section class="set-card" id="logo-card"><h2 class="set-h">Logo</h2>');
		expect(text).toContain('alt="Current logo" id="logo-current"');
		// The bundled icon: no logo is stored, so `Branding::logoUrl()` answers the asset.
		expect(text).toMatch(/<img src="\/assets\/icon\.svg\?v=[0-9a-f]{8}" width="64"/);
		expect(text).toContain("<span>The default Apotheke logo.</span>");
		expect(text).toContain('enctype="multipart/form-data" class="logo-form" id="logo-form"');
		expect(text).toContain('accept=".svg,image/svg+xml,image/png,image/jpeg,image/webp" required></label>');
		expect(text).toContain('id="logo-upload"');
		// `:183`: the reset form prints only when the *setting* names a logo, and none is stored.
		expect(text).not.toContain('id="logo-reset"');
		expect(text).not.toContain('action="/settings/logo/reset"');
		// `Accent::PRESETS`, in order, `sw-<n>` being the index; the default is the selected one.
		expect(text.match(/class="preset sw-\d+( on)?"/g)?.length).toBe(10);
		expect(text).toContain('class="preset sw-0 on" data-accent="#5b3b8e" aria-label="Plum (default)"');
		expect(text).toContain('data-accent="#475569" aria-label="Slate"');
		// The two panes, with `number_format(contrast, 2)` and the AA verdict.
		expect(text).toContain('<span class="pv-ratio" data-mode="light">7.77:1 ✓ AA</span>');
		expect(text).toContain('<span class="pv-ratio" data-mode="dark">6.22:1 ✓ AA</span>');
		// At default neither mode had to be adjusted, so the list is empty and `hidden`.
		expect(text).toContain('<ul class="accent-warn" id="accent-warn" hidden></ul>');
	});

	it("draws the card's reset form for a stored logo, the branch no capture reaches", async () => {
		// `ControlPanelView.php:183`: the branch is keyed on the setting, not on the store, so a
		// `logo` row of `svg` prints it. `POST /settings/logo` answers 501 (S2.1d-f), so no page the
		// capture script can take reaches this line; this case is the source's shape, named as such.
		await seedSettings(sql, { logo: "svg" });
		const { text } = await send(sql, "/settings/appearance", { cookie: admin });
		expect(text).toContain("<span>Your SVG logo (also used as the favicon).</span>");
		expect(text).toContain(
			'<form method="post" action="/settings/logo/reset" data-confirm="Go back to the default Apotheke logo?">',
		);
		expect(text).toContain('id="logo-reset"');
		// The setting names a logo the store does not hold, which is v3's fallback rather than an error.
		expect(text).toMatch(/<img src="\/assets\/icon\.svg\?v=[0-9a-f]{8}" width="64"/);
	});

	it("marks a preset's swatch case-insensitively, as strcasecmp does", async () => {
		// `accentPreview()` `:163`: `strcasecmp($c, $hex) === 0`, and the case matters because the
		// schema upper-cases every non-default colour (`SettingsSchema::validate()`'s colour
		// normaliser) while `Accent::PRESETS`' keys are lower — Teal is `#0f766e` there and `#0F766E`
		// once stored. Two colours escape this: Plum is normalised back to `#5b3b8e` and the retired
		// Indigo keeps 2.6.x's `#4f46e5`, which is why the byte-compared page cannot show the rule —
		// both of its sides are lower case.
		await seedSettings(sql, { accent: "#0F766E" });
		const { text } = await send(sql, "/settings/appearance", { cookie: admin });
		expect(text).toContain('class="preset sw-4 on" data-accent="#0f766e" aria-label="Teal"');
		expect(text.match(/class="preset sw-\d+ on"/g)?.length).toBe(1);
	});

	it("answers the ?done=saved page byte for byte after a non-default accent", async () => {
		await seedSettings(sql, { accent: SAVED_ACCENT });
		const out = await send(sql, "/settings/appearance?done=saved", { cookie: admin, config: SAVED_CONFIG });
		expect(out.status).toBe(200);
		expect(out.text).toBe(expected("settingsAppearanceSaved"));
		// The warning the save made visible: one sentence, escaped, with the ratio and the shade used.
		expect(out.text).toContain(
			"<li>#FFE600 is 1.15:1 on the light background (WCAG AA needs 4.5:1) – Light mode uses #7a6e00 instead.</li>",
		);
		expect(out.text).toContain('<div class="toast" role="status">Settings saved</div>');
	});

	it("saves the accent, redirecting to ?done=saved, and the page then carries it", async () => {
		const out = await send(sql, "/settings/appearance", {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form(SAVED_VALUES),
		});
		expect(out.status).toBe(303);
		expect(out.headers.get("location")).toBe(WRITES.appearance.location);
		// The 303's header set is the capture's, `Location` included; `date`/`set-cookie` are the two
		// the fixture does not keep.
		expect(out.headers.get("cache-control")).toBe(WRITES.appearance.redirect.headers["cache-control"]);
		expect(out.headers.get("content-type")).toBe(WRITES.appearance.redirect.headers["content-type"]);
		// The colour is stored in the schema's own case, which is what the next page prints.
		expect(await stored(sql, "accent")).toBe(encodeSetting(SAVED_ACCENT));
		const page = await send(sql, "/settings/appearance", { cookie: admin, config: SAVED_CONFIG });
		expect(page.text).toContain('name="accent" id="s-accent" value="#FFE600"');
		expect(page.text).toContain('<ul class="accent-warn" id="accent-warn"><li>');
	});

	it("answers a fetch form with {ok, redirect} at 200 and no-store, not a 303", async () => {
		const out = await send(sql, "/settings/appearance", {
			cookie: admin,
			method: "POST",
			headers: { ...FORM_HEADERS, accept: "application/json" },
			body: form(SAVED_VALUES),
		});
		expect(out.status).toBe(200);
		expect(out.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(out.headers.get("cache-control")).toBe("no-store");
		expect(JSON.parse(out.text)).toEqual({ ok: true, redirect: "/settings/appearance?done=saved" });
	});

	it("resets the section and clears the stored logo the reset is for", async () => {
		await seedSettings(sql, { accent: SAVED_ACCENT, logo: "svg" });
		await env.BLOBS.put(
			`installations/${INSTALLATION_ID}/brand/logo.svg`,
			new TextEncoder().encode("<svg/>"),
		);
		const before = await send(sql, "/settings/appearance", { cookie: admin, config: SAVED_CONFIG });
		expect(before.text).toMatch(/<img src="\/brand\/logo\.svg\?v=[0-9a-f]{8}" width="64"/);
		expect((await send(sql, "/brand/logo.svg")).status).toBe(200);

		const out = await send(sql, "/settings/appearance/reset", {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form({}),
		});
		expect(out.status).toBe(303);
		expect(out.headers.get("location")).toBe("/settings/appearance?done=reset");
		// `:360-364`: the row is empty and every brand file is gone, so the card and `/brand/` agree.
		expect(await stored(sql, "logo")).toBe('""');
		expect((await send(sql, "/brand/logo.svg")).status).toBe(404);
		const after = await send(sql, "/settings/appearance?done=reset", { cookie: admin });
		expect(after.text).toMatch(/<img src="\/assets\/icon\.svg\?v=[0-9a-f]{8}" width="64"/);
		expect(after.text).toContain('<ul class="accent-warn" id="accent-warn" hidden></ul>');
		expect(await stored(sql, "accent")).toBe(encodeSetting(String(SETTINGS.accent)));
	});

	it("puts the write chain in front of both POSTs: no token is 419", async () => {
		for (const path of ["/settings/appearance", "/settings/appearance/reset"]) {
			const out = await send(sql, path, { cookie: admin, method: "POST", headers: FORM_HEADERS, body: "" });
			expect(out.status, `POST ${path}`).toBe(419);
		}
	});

	it("answers 403 on the page and on the save for a role without settings", async () => {
		const gus = await sessionCookie(sql, "gus");
		const page = await send(sql, "/settings/appearance", { cookie: gus });
		expect(page.status).toBe(403);
		const save = await send(sql, "/settings/appearance", {
			cookie: gus,
			method: "POST",
			headers: FORM_HEADERS,
			body: form(SAVED_VALUES),
		});
		expect(save.status).toBe(403);
		// Before the handler, so nothing was written.
		expect(await stored(sql, "accent")).toBe(encodeSetting(String(SETTINGS.accent)));
	});
});

describe("the toast table this page reads", () => {
	it("carries SecurityController::TOASTS' nineteen entries, `saved` unfullstopped", () => {
		expect(Object.keys(TOASTS).length).toBe(19);
		expect(TOASTS.saved).toBe("Settings saved");
		expect(TOASTS["saved-token-cleared"]).toBe(
			"Settings saved. The token was cleared because the service address changed: enter it again.",
		);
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

	it("counts them: one GET|HEAD pair and four POSTs — six rows, nothing else in the controller", () => {
		expect(UNPORTED_GET.length * 2 + SETTINGS_POST.length).toBe(6);
	});

	it("checks the logo handlers and the remaining autofill fallback", async () => {
		for (const path of UNPORTED_GET) {
			const get = await send(sql, path, { cookie: admin });
			expect(get.status, `GET ${path}`).toBe(501);
			expect((JSON.parse(get.text) as { code: string }).code).toBe("route.not_implemented");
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

describe("the accent maths the preview prints", () => {
	it("has nothing to warn about at the default and one sentence for a colour that fails AA", () => {
		expect(warnings("#5b3b8e")).toEqual([]);
		expect(warnings("#ffe600")).toEqual([
			"#FFE600 is 1.15:1 on the light background (WCAG AA needs 4.5:1) – Light mode uses #7a6e00 instead.",
		]);
	});
});
