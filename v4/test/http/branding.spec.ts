// Citations (D168/D172): every `modules/`, `tests/`, `app/Config` and `docs/api` path below is read
// at `5d65939e^`, the last commit before the PHP app was retired.
//
// `GET /api/v1/branding` (plan §5 Phase 2, D181): v3's answers, replayed against v4.
//
// Two oracles, neither typed here:
//
//   * `PublicBase::absolute()`'s eight data rows are `PublicBaseTest::testAbsoluteUsesTheOriginOfTheBase`'s
//     own table (`tests/Modules/Core/PublicBaseTest.php:34-42`), verbatim. D181 dropped that row's file
//     and moved its absolute-URL half to the endpoint that calls the function, which is this one — so
//     the rows are asserted here, method for method, and the endpoint's URL assertions ride on them.
//   * what the sign-in page shows: `tests/Unit/Ci4ApiUsersTest.php:207-250` asserts the same name,
//     accent and absolute icon URLs on `/login`, and that `PUBLIC_URL` wins over the request's host
//     while a forwarded host counts for nothing. Those assertions are this file's, against v4's page.
//
// The contract is `docs/api/openapi.yaml`'s `Branding` schema: seven keys, `additionalProperties:
// false`, in the document's order — name, tagline, accent, theme_default, logo_url, favicon_url,
// touch_icon_url. The body is compared as bytes, so a reordered key fails.
//
// The `?v=` cache buster in the three URLs is the bundle's own hash (`AssetUrl::url()`), so the
// expected body is built with the same `assetUrl()` the page uses, and a second case pins the shape
// `?v=[0-9a-f]{8}` — `test/html/account.spec.ts` normalises the same value for the same reason.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { assetUrl } from "../../src/assets/bundle";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import type { Sql } from "../../src/db/sql";
import { absolute } from "../../src/http/public-base";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import type { AppConfig } from "../../src/platform/config";
import { openSession } from "../../src/session/request";
import { readPageData } from "../../src/settings";
import { TEST_LOGIN } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;

/** The app's configuration as `loadConfig()` builds it. A password keeps `/login` a page, not a 302. */
const APP: AppConfig = {
	hosted: false,
	appPassword: "test password",
	publicUrl: "",
	currency: "EUR",
	timezone: "UTC",
	pageSize: 60,
	expirySoonDays: 30,
	// A fresh install seeds the sixteen starter locations and categories (S2.1d-h); this config is
	// only read by the page under test, so the flag is stated rather than exercised here.
	seedDefaults: true,
	consentRequired: true,
	uploads: {
		maxMb: 20,
		fullMax: 1600,
		thumbMax: 480,
		restoreKeepBackups: 5,
		restoreChunkKb: 8192,
		restoreMaxMb: 520,
		restoreMaxUploads: 8,
	},
};

/* ------------------------------------------------------------------------------------------------ *
 * `PublicBase::absolute()`: `PublicBaseTest::absolutes()`, row for row.
 * ---------------------------------------------------------------------------------------------- */

const ABSOLUTES: ReadonlyArray<readonly [name: string, base: string, path: string, want: string]> = [
	[
		"https, default port",
		"https://pantry.example/",
		"/brand/logo.svg?v=1",
		"https://pantry.example/brand/logo.svg?v=1",
	],
	["explicit default port", "https://pantry.example:443", "/a.png", "https://pantry.example/a.png"],
	[
		"other port",
		"http://127.0.0.1:8080/",
		"/assets/icon.svg?v=2",
		"http://127.0.0.1:8080/assets/icon.svg?v=2",
	],
	["base with a path: origin only", "https://pantry.example/app/", "/a.png", "https://pantry.example/a.png"],
	["IPv6", "http://[::1]:8080/", "/a.png", "http://[::1]:8080/a.png"],
	["already absolute", "https://pantry.example/", "https://cdn.example/a.png", "https://cdn.example/a.png"],
	[
		"protocol-relative is left alone",
		"https://pantry.example/",
		"//cdn.example/a.png",
		"//cdn.example/a.png",
	],
	["no usable base", "", "/a.png", "/a.png"],
];

describe("PublicBase::absolute()", () => {
	for (const [name, base, path, want] of ABSOLUTES) {
		it(`${name}: ${JSON.stringify(base)} + ${JSON.stringify(path)}`, () => {
			expect(absolute(base, path)).toBe(want);
		});
	}

	it("keeps a scheme's own default port out of the answer, and another scheme's in", () => {
		// The one row v3's table does not carry: its DEFAULT_PORTS map is per scheme, not "443 only".
		expect(absolute("http://pantry.example:80", "/a.png")).toBe("http://pantry.example/a.png");
		expect(absolute("http://pantry.example:443", "/a.png")).toBe("http://pantry.example:443/a.png");
	});
});

/* ------------------------------------------------------------------------------------------------ *
 * The endpoint
 * ---------------------------------------------------------------------------------------------- */

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p2-branding-${n}`)) as unknown as InstallationStub,
	);
};

/** One settings row, the way `SettingsService::save()` writes it: the JSON encoding of the value. */
const setSetting = async (sql: Sql, name: string, value: string): Promise<void> => {
	await sql.batch([
		{
			sql:
				"INSERT INTO settings (name, value, updated_at) VALUES (?, ?, '2026-01-01 00:00:00')\n" +
				"\t\t\t ON CONFLICT(name) DO UPDATE SET value = excluded.value",
			params: [name, JSON.stringify(value)],
		},
	]);
};

/** The router's configuration, read the way `index.ts` reads it: one settings query. */
const configFor = async (sql: Sql, publicUrl = ""): Promise<RouterConfig> => {
	const data = await readPageData(sql, { ...APP, publicUrl }, "/api/v1/branding");
	return {
		publicUrl,
		https: publicUrl.toLowerCase().startsWith("https://"),
		hosted: false,
		maxUploadMb: APP.uploads.maxMb,
		page: data.page,
		login: TEST_LOGIN,
		signInEnabled: data.signInEnabled,
	};
};

interface Answer {
	readonly status: number;
	readonly headers: Headers;
	readonly body: string;
}

/** One request through the real session load, chain, handler and flush, then the cookie lines. */
const send = async (
	sql: Sql,
	path: string,
	init: { readonly headers?: Record<string, string>; readonly publicUrl?: string } = {},
): Promise<Answer> => {
	const request = new Request(`http://localhost${path}`, { headers: init.headers ?? {} });
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(request, await configFor(sql, init.publicUrl ?? ""), session);
	await session.flush();
	const headers = new Headers(routed.response.headers);
	for (const line of session.cookieLines()) {
		headers.append("set-cookie", line);
	}
	return { status: routed.response.status, headers, body: await routed.response.text() };
};

/** The seven keys of `docs/api/openapi.yaml`'s `Branding`, in the document's order. */
const KEYS = ["name", "tagline", "accent", "theme_default", "logo_url", "favicon_url", "touch_icon_url"];

/** v3's three icon URLs on one origin, with the bundle's own cache busters. */
const urlsOn = (origin: string): Record<string, string> => ({
	logo_url: `${origin}${assetUrl("icon.svg")}`,
	favicon_url: `${origin}${assetUrl("favicon.svg")}`,
	touch_icon_url: `${origin}${assetUrl("apple-touch-icon.png")}`,
});

describe("GET /api/v1/branding", () => {
	let sql: Sql;

	beforeEach(() => {
		sql = fresh();
	});

	it("answers v3's seven keys, in the document's order, on the request's own origin", async () => {
		const answer = await send(sql, "/api/v1/branding");
		expect(answer.status).toBe(200);
		expect(answer.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(answer.headers.get("cache-control")).toBe("no-store");
		expect(answer.body).toBe(
			JSON.stringify({
				name: "Apotheke",
				tagline: "the storehouse for your stuff",
				accent: "#5b3b8e",
				theme_default: "auto",
				...urlsOn("http://localhost"),
			}),
		);
		expect(Object.keys(JSON.parse(answer.body) as Record<string, unknown>)).toEqual(KEYS);
	});

	it("makes every icon URL absolute, with a cache buster", async () => {
		const body = JSON.parse((await send(sql, "/api/v1/branding")).body) as Record<string, string>;
		expect(body.logo_url).toMatch(/^http:\/\/localhost\/assets\/icon\.svg\?v=[0-9a-f]{8}$/);
		expect(body.favicon_url).toMatch(/^http:\/\/localhost\/assets\/favicon\.svg\?v=[0-9a-f]{8}$/);
		expect(body.touch_icon_url).toMatch(/^http:\/\/localhost\/assets\/apple-touch-icon\.png\?v=[0-9a-f]{8}$/);
	});

	it("is public: no session, no cookie, whatever the request carries", async () => {
		// v3: "no session for a public read". Consent present, so a write *would* have started one.
		const answer = await send(sql, "/api/v1/branding", { headers: { cookie: "apotheke_consent=v1" } });
		expect(answer.status).toBe(200);
		expect(answer.headers.getSetCookie()).toEqual([]);
		const sessions = await sql.all({ sql: "SELECT COUNT(*) AS n FROM sessions" });
		expect(sessions[0]?.n).toBe(0);
	});

	it("follows the settings: the name, the accent and the theme are the rows", async () => {
		await setSetting(sql, "app_name", "Pantry");
		await setSetting(sql, "app_tagline", "everything in its place");
		await setSetting(sql, "accent", "#336699");
		await setSetting(sql, "theme_default", "dark");
		const body = JSON.parse((await send(sql, "/api/v1/branding")).body) as Record<string, unknown>;
		expect([body.name, body.tagline, body.accent, body.theme_default]).toEqual([
			"Pantry",
			"everything in its place",
			"#336699",
			"dark",
		]);
	});

	it("falls back to the schema's default for a row that is not there", async () => {
		// `SettingsService::get()` answers the schema's own default; v3's row is written by the
		// migration, so only a hand-deleted row reaches this branch.
		await sql.batch([{ sql: "DELETE FROM settings WHERE name = 'app_name'" }]);
		const body = JSON.parse((await send(sql, "/api/v1/branding")).body) as Record<string, unknown>;
		expect(body.name).toBe("Apotheke");
	});

	it("uses the stored public_url row as the base, whatever host the request came in on", async () => {
		// v3's first two rows: the setting wins, trailing slash or not, and `X-Forwarded-Host` is not
		// the base. `hostcheck` judges the request's own Host against `PUBLIC_URL`, not the row, so the
		// request may arrive on localhost and still be branded for the shelf.
		await setSetting(sql, "public_url", "https://shelf.example:8443/");
		const answer = await send(sql, "/api/v1/branding", { headers: { "x-forwarded-host": "other.example" } });
		expect(answer.status).toBe(200);
		const body = JSON.parse(answer.body) as Record<string, string>;
		expect(Object.fromEntries(KEYS.slice(4).map((key) => [key, body[key]]))).toEqual(
			urlsOn("https://shelf.example:8443"),
		);
		expect(answer.body).not.toContain("other.example");
	});

	it("uses PUBLIC_URL when there is no public_url row at all", async () => {
		// `cfg:public_url` is the row's *default*, so a missing row is the environment — v3's
		// `$settings->get('public_url')` never sees an absent row in an installed app, but the
		// migration's own default is this branch.
		await sql.batch([{ sql: "DELETE FROM settings WHERE name = 'public_url'" }]);
		const answer = await send(sql, "/api/v1/branding", {
			publicUrl: "https://pantry.example",
			headers: { host: "pantry.example" },
		});
		expect(answer.status).toBe(200);
		const body = JSON.parse(answer.body) as Record<string, string>;
		expect(Object.fromEntries(KEYS.slice(4).map((key) => [key, body[key]]))).toEqual(
			urlsOn("https://pantry.example"),
		);
	});

	it("takes an emptied public_url row as this request's address, not as PUBLIC_URL", async () => {
		// The field's own help: "Empty = the address you are using right now". The row is there and
		// empty, which is not the same state as a missing row, and PUBLIC_URL does not come back in.
		await setSetting(sql, "public_url", "");
		const body = JSON.parse(
			(await send(sql, "/api/v1/branding", { publicUrl: "https://pantry.example" })).body,
		) as Record<string, string>;
		expect(body.logo_url).toBe(`http://localhost${assetUrl("icon.svg")}`);
	});

	it("falls back to the request's own Host, with its port, when no base is configured", async () => {
		const body = JSON.parse(
			(await send(sql, "/api/v1/branding", { headers: { host: "127.0.0.1:8080" } })).body,
		) as Record<string, string>;
		expect(body.logo_url).toBe(`http://127.0.0.1:8080${assetUrl("icon.svg")}`);
	});

	it("takes the scheme from a trusted proxy's forwarded value", async () => {
		// `trust_proxy` is a `flag`, so the row is JSON `true` — what a save writes.
		await sql.batch([
			{
				sql:
					"INSERT INTO settings (name, value, updated_at) VALUES ('trust_proxy', 'true', '2026-01-01 00:00:00')\n" +
					"\t\t\t ON CONFLICT(name) DO UPDATE SET value = excluded.value",
			},
		]);
		const body = JSON.parse(
			(await send(sql, "/api/v1/branding", { headers: { "x-forwarded-proto": "https, http" } })).body,
		) as Record<string, string>;
		expect(body.logo_url).toBe(`https://localhost${assetUrl("icon.svg")}`);
	});

	it("ignores a forwarded scheme when trust_proxy is off", async () => {
		const body = JSON.parse(
			(await send(sql, "/api/v1/branding", { headers: { "x-forwarded-proto": "https" } })).body,
		) as Record<string, string>;
		expect(body.logo_url).toBe(`http://localhost${assetUrl("icon.svg")}`);
	});

	it("shows the same name and icon paths on /login", async () => {
		// `Ci4ApiUsersTest`: the sign-in page shows the same name, and each absolute icon URL's path
		// is a link in the page's head.
		const branding = JSON.parse((await send(sql, "/api/v1/branding")).body) as Record<string, string>;
		const login = await send(sql, "/login");
		expect(login.status).toBe(200);
		expect(login.body).toContain("Apotheke, the storehouse for your stuff");
		for (const key of ["logo_url", "favicon_url", "touch_icon_url"]) {
			const path = (branding[key] ?? "").slice("http://localhost".length);
			expect(path).not.toBe("");
			expect(login.body).toContain(`"${path}"`);
		}
	});
});
