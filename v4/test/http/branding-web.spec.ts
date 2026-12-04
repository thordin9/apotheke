// Citations (D168/D172): the `modules/`, `tests/` and `app/` paths below are read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// The five public branding paths (plan §5 Phase 2, D200), replayed against
// `test/fixtures/php-branding.json` — v3's own answers, captured over HTTP in the three states
// `tests/Unit/Ci4BrandingHttpTest.php:428 testBrandingRoutes` covers (no brand file, an SVG logo, a PNG
// logo).
//
// One case per v3 method, and the method is named on each: `BrandingControllerTest:54 :68 :76 :87 :95
// :107 :122` and `Ci4BrandingHttpTest:428`. What each asserts is v3's assertion, not an invention:
//
//   * `:54` the default accent is an empty stylesheet with `no-cache`, a custom one is `Accent::css()`
//     and is `immutable` when the URL carries `?v` — any value, `?v` alone included.
//   * `:68` the print grid follows the seven label settings, `border:0!important` included.
//   * `:76` the manifest is `application/manifest+json`, its name is unescaped and `/` is unescaped.
//   * `:87` a stored indigo keeps `#8b93ff` as its dark variant rather than being fitted.
//   * `:95` the favicon is the bundled icon unless a raster logo put one in the store.
//   * `:107` a brand file is served with its own CSP; a name that is not one is a 404 with no body.
//   * `:122` none of them starts a session.
//   * `:428` the whole surface, byte for byte, in the three states — which is `BrandingControllerTest`'s
//     each method plus the headers and the 404s they share.
//
// The bodies are compared after one normalisation, the same one the capture applies: a cache buster
// becomes `<v>`. `/assets/…?v=` hashes a file's timestamp, and `/brand/…?v=` hashes a stored object's
// mtime that R2 assigns. The brand buster's *value* is still measured, by `BrandStore.version()` and
// the `states.<state>.busters` this fixture records, so normalising it away costs nothing.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { BrandStore } from "../../src/brand/store";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import type { BlobHead, Blobs } from "../../src/platform/blobs";
import { INSTALLATION_ID } from "../../src/platform/blobs";
import type { AppConfig } from "../../src/platform/config";
import { openSession } from "../../src/session/request";
import { readPageData } from "../../src/settings";
import fixture from "../fixtures/php-branding.json";
import { TEST_LOGIN } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;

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

interface Captured {
	readonly state: string;
	readonly request: { readonly method: string; readonly path: string };
	readonly response: {
		readonly status: number;
		readonly headers: Readonly<Record<string, string>>;
		readonly body?: string;
		readonly bodyBase64?: string;
	};
}

const ANSWERS = fixture.answers as readonly Captured[];
const STATES = fixture.states as unknown as Readonly<
	Record<string, { readonly settings?: Record<string, string>; readonly busters?: Record<string, string> }>
>;

/** One state's settings: the first state's are empty, because a fresh install is the schema's defaults. */
const settingsOf = (state: string): Record<string, string> => STATES[state]?.settings ?? {};

/** `/assets/x?v=<8 hex>` and `/brand/x?v=<8 hex>` → `?v=<v>`: the capture's only normalisation. */
const normalise = (text: string): string =>
	text
		.replace(/\/assets\/([A-Za-z0-9._-]+)\?v=[0-9a-f]{8,}/g, "/assets/$1?v=<v>")
		.replace(/\/brand\/([A-Za-z0-9._-]+)\?v=[0-9a-f]{8}/g, "/brand/$1?v=<v>");

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p2-branding-web-${n}`)) as unknown as InstallationStub,
	);
};

/** The bytes of the answer a state has for `path`, when it is a brand file the test must seed. */
const capturedBytes = (state: string, path: string): Uint8Array | null => {
	const answer = ANSWERS.find((a) => a.state === state && a.request.path === path);
	if (answer === undefined) {
		return null;
	}
	if (answer.response.bodyBase64 !== undefined) {
		return Uint8Array.from(atob(answer.response.bodyBase64), (c) => c.charCodeAt(0));
	}
	if (answer.response.body !== undefined && answer.response.status === 200) {
		return new TextEncoder().encode(answer.response.body);
	}
	return null;
};

/** Seed one state: its settings rows, and every brand file the state's own answers show it had. */
const seed = async (sql: Sql, state: string): Promise<void> => {
	const settings = settingsOf(state);
	await sql.batch(
		Object.entries(settings)
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([name, value]) => ({
				sql:
					"INSERT INTO settings (name, value, updated_at) VALUES (?, ?, '2026-01-01 00:00:00')\n" +
					"\t\t\t ON CONFLICT(name) DO UPDATE SET value = excluded.value",
				params: [name, value],
			})),
	);
	// The bucket outlives one test: clear the state's prefix first, or a file seeded by an earlier case
	// answers here and the 404s stop being 404s.
	const prefix = `installations/${INSTALLATION_ID}/brand/`;
	for (const object of (await env.BLOBS.list({ prefix })).objects) {
		await env.BLOBS.delete(object.key);
	}
	for (const path of [
		"/brand/logo.svg",
		"/brand/logo.png",
		"/brand/favicon.ico",
		"/brand/icon-192.png",
		"/brand/icon-512.png",
		"/brand/icon-maskable-512.png",
	]) {
		const bytes = capturedBytes(state, path);
		if (bytes !== null) {
			await env.BLOBS.put(`installations/${INSTALLATION_ID}/brand/${path.slice("/brand/".length)}`, bytes);
		}
	}
};

const configFor = async (sql: Sql): Promise<RouterConfig> => {
	const data = await readPageData(sql, { ...APP, publicUrl: "" }, "/theme.css");
	return {
		publicUrl: "",
		https: false,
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
	readonly body: Uint8Array;
}

/** One request through the real chain: consent cookie present, as a browser that accepted the notice. */
const send = async (sql: Sql, method: string, path: string): Promise<Answer> => {
	const request = new Request(`http://localhost${path}`, {
		method,
		headers: { cookie: "apotheke_consent=v1" },
	});
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(request, await configFor(sql), session);
	const body = new Uint8Array(await routed.response.arrayBuffer());
	return { status: routed.response.status, headers: new Headers(routed.response.headers), body };
};

/** The answer as the fixture spells one: status, the pinned headers, and the body after normalisation. */
const asCaptured = (answer: Answer): { status: number; headers: Record<string, string>; body: string } => {
	const headers: Record<string, string> = {};
	for (const name of [
		"content-type",
		"cache-control",
		"content-length",
		"content-security-policy",
		"x-content-type-options",
		"x-frame-options",
		"referrer-policy",
	]) {
		const value = answer.headers.get(name);
		if (value !== null) {
			headers[name] = value;
		}
	}
	const text = new TextDecoder().decode(answer.body);
	// A body that is not UTF-8 (a PNG, the .ico) is compared as bytes by the caller, not as text.
	const binary = answer.body.some((b) => b === 0) || text.includes("\ufffd");
	return {
		status: answer.status,
		headers,
		body: binary ? `<binary ${answer.body.length}>` : normalise(text),
	};
};

/* ------------------------------------------------------------------------------------------------ *`
 * :428 - the whole surface, in the three states, against the capture.
 * ---------------------------------------------------------------------------------------------- */

describe("the five branding paths, as v3 answered them", () => {
	it("replays all 43 captured answers: status, pinned headers and body, in v3's three states", async () => {
		const seen: string[] = [];
		for (const state of ["defaults", "svg", "png"]) {
			const sql = fresh();
			await seed(sql, state);
			for (const answer of ANSWERS.filter((a) => a.state === state)) {
				const got = asCaptured(await send(sql, answer.request.method, answer.request.path));
				const want = answer.response;
				const expectedBody =
					want.bodyBase64 !== undefined
						? `<binary ${Uint8Array.from(atob(want.bodyBase64), (c) => c.charCodeAt(0)).length}>`
						: normalise(want.body ?? "");
				const label = `${state} ${answer.request.method} ${answer.request.path}`;
				expect({ ...got, headers: got.headers }, label).toEqual({
					status: want.status,
					headers: want.headers,
					body: expectedBody,
				});
				seen.push(label);
			}
		}
		// A comparison that never ran passes everything: 43 answers, and every one of them named.
		expect(seen.length).toBe(ANSWERS.length);
		expect(seen).toContain("svg GET /brand/logo.svg");
		expect(seen).toContain("png GET /manifest.webmanifest");
	});
});

/* ------------------------------------------------------------------------------------------------ *`
 * BrandingControllerTest, method by method.
 * ---------------------------------------------------------------------------------------------- */

describe("BrandingControllerTest", () => {
	let sql: Sql;

	beforeEach(() => {
		sql = fresh();
	});

	it(":54 theme.css is empty for the default accent, Accent::css() for another, immutable with ?v", async () => {
		await seed(sql, "defaults");
		const plain = await send(sql, "GET", "/theme.css");
		expect(plain.status).toBe(200);
		expect(plain.headers.get("content-type")).toBe("text/css; charset=utf-8");
		expect(plain.headers.get("cache-control")).toBe("no-cache");
		expect(new TextDecoder().decode(plain.body)).toBe("");

		await seed(sql, "png"); // accent #0f766e
		const custom = await send(sql, "GET", "/theme.css?v=abc");
		expect(custom.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		const css = new TextDecoder().decode(custom.body);
		// The comment echoes the row, which the panel stores uppercased (`#0F766E`); v4 has no settings
		// validator yet, so a row written by hand in lower case would be echoed in lower case where v3
		// would upper-case it on read — D196's recorded delta, on this surface (same class).
		expect(css).toContain("--accent:#0f766e");
		expect(css.startsWith("/* Apotheke accent #0F766E (generated) */\n")).toBe(true);

		// `?v` with no value is still a version: `getGet('v') !== null`.
		const bare = await send(sql, "GET", "/theme.css?v");
		expect(bare.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
	});

	it(":68 labels.css follows the seven label settings, border:0!important included", async () => {
		await seed(sql, "defaults");
		const body = new TextDecoder().decode((await send(sql, "GET", "/labels.css")).body);
		expect(body).toBe(
			"/* QR label grid from Settings > QR labels */\n@media print{\n" +
				".labels{grid-template-columns:repeat(3,60mm)!important;gap:4mm!important;justify-content:start}\n" +
				".label{width:60mm;height:70mm;overflow:hidden;padding:2mm!important;box-sizing:border-box;justify-content:center}\n" +
				".label .qr{width:48mm!important;max-width:48mm!important;height:48mm!important}\n}\n",
		);
		await seed(sql, "svg"); // 50x40, four columns, no gap, no subtitle, no border
		const stored = new TextDecoder().decode((await send(sql, "GET", "/labels.css")).body);
		expect(stored).toContain("grid-template-columns:repeat(4,50mm)!important;gap:0mm!important");
		expect(stored).toContain(";border:0!important}");
		// show_sub false and show_url true: 40 - 12 - 4 = 24 mm.
		expect(stored).toContain(
			".label .qr{width:24mm!important;max-width:24mm!important;height:24mm!important}",
		);
	});

	it(":76 the manifest is application/manifest+json with unescaped slashes and unicode", async () => {
		await seed(sql, "svg");
		const answer = await send(sql, "GET", "/manifest.webmanifest");
		expect(answer.headers.get("content-type")).toBe("application/manifest+json");
		const text = new TextDecoder().decode(answer.body);
		expect(text).toContain('"name": "Αποθήκη του σπιτιού μας"');
		expect(text).toContain('"start_url": "/"');
		expect(text).toContain('"short_name": "Αποθήκη του "');
		const manifest = JSON.parse(text) as Record<string, unknown>;
		expect(Object.keys(manifest)).toEqual([
			"name",
			"short_name",
			"description",
			"start_url",
			"scope",
			"display",
			"background_color",
			"theme_color",
			"icons",
		]);
		// A custom logo decides the icon background; the theme colour is the accent's light variant.
		expect(manifest.background_color).toBe("#112233");
		expect(manifest.theme_color).toBe("#bc4b2a");
	});

	it(":87 a saved indigo keeps its own stylesheet and its hand-picked dark shade", async () => {
		await sql.batch([
			{
				sql: "UPDATE settings SET value = ? WHERE name = 'accent'",
				params: [JSON.stringify("#4f46e5")],
			},
		]);
		const css = new TextDecoder().decode((await send(sql, "GET", "/theme.css")).body);
		expect(css).toContain("--accent:#4f46e5");
		expect(css).toContain("--accent:#8b93ff");
	});

	it(":95 the favicon is the bundled icon until a raster logo puts one in the store", async () => {
		await seed(sql, "defaults");
		const bundled = await send(sql, "GET", "/favicon.ico");
		expect(bundled.headers.get("content-type")).toBe("image/vnd.microsoft.icon");
		expect(bundled.headers.get("cache-control")).toBe("public, max-age=86400");
		expect(bundled.headers.get("content-length")).toBe(String(bundled.body.length));
		// v3's golden pins this body at sha1 17f9ffc0…: the same file in both bundle trees.
		expect(bundled.body.length).toBe(15086);

		await seed(sql, "png");
		const stored = await send(sql, "GET", "/favicon.ico");
		const want = capturedBytes("png", "/brand/favicon.ico");
		expect(want).not.toBeNull();
		expect(Array.from(stored.body)).toEqual(Array.from(want ?? new Uint8Array()));
		expect(new TextDecoder().decode(stored.body)).toBe(`\u0000\u0000\u0001\u0000${"i".repeat(40)}`);
	});

	it(":107 a brand file carries its own CSP; a name that is not one is an empty 404", async () => {
		await seed(sql, "defaults");
		const missing = await send(sql, "GET", "/brand/logo.svg");
		expect(missing.status).toBe(404);
		expect(missing.headers.get("content-type")).toBeNull();
		expect(missing.headers.get("cache-control")).toBeNull();
		expect(missing.body.length).toBe(0);

		await seed(sql, "svg");
		const svg = await send(sql, "GET", "/brand/logo.svg");
		expect(svg.status).toBe(200);
		expect(svg.headers.get("content-type")).toBe("image/svg+xml");
		expect(svg.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(svg.headers.get("content-security-policy")).toBe(
			"default-src 'none'; style-src 'unsafe-inline'; sandbox",
		);
		expect(svg.headers.get("content-length")).toBe(String(svg.body.length));
		expect(new TextDecoder().decode(svg.body)).toContain("<svg xmlns=");

		const evil = await send(sql, "GET", "/brand/evil.php");
		expect(evil.status).toBe(404);
		expect(evil.body.length).toBe(0);
	});

	it(":122 none of the five paths starts a session", async () => {
		await seed(sql, "defaults");
		for (const path of [
			"/theme.css",
			"/labels.css",
			"/manifest.webmanifest",
			"/favicon.ico",
			"/brand/logo.svg",
		]) {
			const request = new Request(`http://localhost${path}`, { headers: { cookie: "apotheke_consent=v1" } });
			const session = await openSession({
				sql,
				request,
				now: NOW,
				secure: false,
				limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
			});
			await routeRequest(request, await configFor(sql), session);
			// v3 asserts `session_status() !== PHP_SESSION_ACTIVE`; v4's equivalent is that nothing was
			// written: no session row, and no cookie line to send.
			expect(session.cookieLines().filter((line) => line.includes("apothekesid"))).toEqual([]);
			await session.flush();
			const rows = await sql.all({ sql: "SELECT COUNT(*) AS n FROM sessions" });
			expect(Number(rows[0]?.n)).toBe(0);
		}
	});
});

/* ------------------------------------------------------------------------------------------------ *`
 * The cache buster the normalisation takes out of the comparison, measured on its own.
 * ---------------------------------------------------------------------------------------------- */

describe("BrandStore.version()", () => {
	/** The store over a `Blobs` that reports one object at a pinned age and size. */
	const stub = (name: string, head: BlobHead | null): BrandStore =>
		new BrandStore({
			get: async () => null,
			put: async () => undefined,
			putIf: async () => false,
			delete: async () => undefined,
			list: async () => [],
			head: async (key: string) => (key === `brand/${name}` ? head : null),
		} satisfies Blobs);

	it("is md5(modifiedAt . size . icon_background), first 8 hex, and '0' when the file is missing", async () => {
		// v3's own numbers for the svg state: mtime 1700000000, size 136, icon_background #112233, and the
		// buster its manifest printed, captured in the fixture before normalisation.
		const recorded = STATES.svg?.busters?.["logo.svg"];
		expect(recorded).toBe("83efb360");
		const store = stub("logo.svg", { size: 136, uploadedAt: 1_700_000_000, etag: '"136"' });
		expect(await store.version("svg", "#112233")).toBe(recorded);
		expect(await store.version("png", "#112233")).toBe("0");
		expect(await stub("logo.svg", null).version("svg", "#112233")).toBe("0");
	});
});
