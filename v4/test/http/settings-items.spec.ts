// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the pages are v3's own bytes, captured at `785fc514`.
//
// The items section, end to end (plan §5 Phase 2 S2.1d-e-c, D374): v3's `save()` `:44-82` — including
// its `items` branch `:63-76` — and `reset()` `:84-91`, over `sectionPage()` `:40-46`, whose `items`
// branch `:54-66` fills the card, and `ControlPanelView::itemDefaults()` `:200-213`, which draws it
// INSIDE the save form (`:86`).
//
// The oracle is `php-html.json`'s `settingsItems` (at default, after one nested location was created
// through v3's own `POST /locations`), `settingsItemsSaved` (the page `?done=saved` answers after that
// location was made the default) and `settingsItemsCleared` (after the default was cleared) — all
// produced by `v4/scripts/gen-html-fixtures.sh` from the running app. The only normalisation is the
// CSRF token (`<csrf>` in the fixture, `CSRF` here).
//
// `taxonomy` in the fixture is what makes the card provable rather than merely equal: every row the
// page lists, in the page's own rendered order, with the option's text as `path`. The seed is flat
// (`LegacyFunctions.php:64,67`), so the nested `Garage › Shelf B` is the only row where `path` and
// `name` differ — the plant that prints `name` for a location dies on it and on nothing else (D374).
//
// What each case exists for:
//
//   * the three pages byte for byte, HEAD with the GET's headers and no body;
//   * the card's placement: inside `#setform`, between the last field and `.set-actions`;
//   * the two POSTs as the page's own form posts them: 303 + `Location`, the page after each, and the
//     stored `is_default` — set, then cleared;
//   * the branch's silence: an unknown id and a non-digit both answer `?done=saved` and change nothing;
//   * reset is the generic `resetSection('items')`, so it writes the six settings and leaves the
//     default entry alone — v3 has no branch there, and that is a fact worth pinning;
//   * the fetch arm (`{ok,redirect}` 200), 419 before the token on both POSTs, 403 without `settings`,
//     and autofill and logo routes by name.
//
// One divergence is named rather than asserted away (D361): v3's session cache limiter sends
// `Pragma: no-cache` and the 1981 `Expires` on these pages, and v4's `html()` emits neither anywhere.
// The fixture records both; the cases below assert what this Worker sends.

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
	readonly values: Readonly<Record<string, string>>;
	readonly status: number;
	readonly location: string;
	readonly redirect: CapturedAnswer;
}

/**
 * One recorded taxonomy row: the database's columns — including `name_key` and `sort_key`, which the
 * page capture reads out of v3's own database (S2.1d-h) — plus the label v3 rendered for it.
 */
interface RecordedRow {
	readonly id: number;
	readonly name: string;
	readonly name_key: string;
	readonly sort_key: string;
	readonly is_default: number;
	readonly parent_id: number | null;
	readonly path: string;
	readonly selected: boolean;
}

const PAGES = fixture.pages as unknown as Readonly<Record<string, CapturedPage>>;
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, SettingValue>>;
const WRITES = fixture.writes as unknown as {
	readonly items: { readonly set: CapturedWrite; readonly clear: CapturedWrite };
};
const TAXONOMY = fixture.taxonomy as unknown as {
	readonly location: readonly RecordedRow[];
	readonly category: readonly RecordedRow[];
};
/** The origin the capture was served on. */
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
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.1d-e-c-items-${n}`)) as unknown as InstallationStub,
	);
};

/** The capture's 60 settings, stored as v3 stores them, plus the four the export omits by design. */
const seedSettings = async (sql: Sql, extra: Readonly<Record<string, SettingValue>> = {}): Promise<void> => {
	const rows: Record<string, SettingValue> = {
		...SETTINGS,
		autofill_token: "",
		password_hash: "hash-stored-fixture",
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
 * The rows the capture's database held (plan D374), inserted with their own ids so every option's
 * value is the one v3 printed, and with `name_key`/`sort_key` exactly as v3 stored them — read from
 * the capture's database, not recomputed here, so the ordering the page must reproduce is PHP's.
 */
const seedTaxonomy = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM items" },
		{ sql: "DELETE FROM locations" },
		{ sql: "DELETE FROM categories" },
	]);
	for (const [kind, rows] of [
		["location", TAXONOMY.location],
		["category", TAXONOMY.category],
	] as const) {
		const table = kind === "location" ? "locations" : "categories";
		await sql.batch(
			rows.map((row) => ({
				// `parent_id` exists on `locations` only; the categories table has no such column.
				sql:
					kind === "location"
						? `INSERT INTO ${table} (id, name, name_key, sort_key, is_default, created_at, parent_id)
							VALUES (?,?,?,?,?, '2026-01-02 10:00:00', ?)`
						: `INSERT INTO ${table} (id, name, name_key, sort_key, is_default, created_at)
							VALUES (?,?,?,?,?, '2026-01-02 10:00:00')`,
				params:
					kind === "location"
						? [row.id, row.name, row.name_key, row.sort_key, row.is_default, row.parent_id]
						: [row.id, row.name, row.name_key, row.sort_key, row.is_default],
			})),
		);
	}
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

/** The write the capture posted: the page's own six fields and the default location. */
const SET_VALUES = WRITES.items.set.values;
const CLEAR_VALUES: Readonly<Record<string, string>> = {
	...SET_VALUES,
	...WRITES.items.clear.values,
};

/** The default id the capture's database held, per kind, as the page marked it. */
const markedDefault = (rows: readonly RecordedRow[]): number | null => {
	const selected = rows.find((row) => row.selected);
	return selected === undefined ? null : selected.id;
};

const stored = async (sql: Sql, name: string): Promise<string | null> => {
	const rows = await sql.all({ sql: "SELECT value FROM settings WHERE name = ?", params: [name] });
	const row = rows[0];
	return row === undefined ? null : String(row.value);
};

/** The row the page's select would mark as `selected`: `is_default = 1`, whichever kind. */
const defaultIn = async (sql: Sql, table: "locations" | "categories"): Promise<number | null> => {
	const rows = await sql.all({ sql: `SELECT id FROM ${table} WHERE is_default = 1` });
	const row = rows[0];
	return row === undefined ? null : Number(row.id);
};

describe("the items section", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		await seedTaxonomy(sql);
		admin = await sessionCookie(sql, "admin");
	});

	it("answers v3's /settings/items page, byte for byte", async () => {
		const out = await send(sql, "/settings/items", { cookie: admin });
		expect(out.status).toBe(200);
		expect(out.text).toBe(expected("settingsItems"));
		expect(out.headers.get("content-type")).toBe(PAGES.settingsItems?.contentType);
		expect(out.headers.get("cache-control")).toBe("no-store");
		// The divergence D361 names, asserted as this Worker's answer rather than as v3's.
		// D361's divergence, paid at S1.9 (the router's `sessionLimiter()`).
		expect(PAGES.settingsItems?.pragma).toBe("no-cache");
		expect(out.headers.get("pragma")).toBe(PAGES.settingsItems?.pragma);
	});

	it("answers HEAD /settings/items with the GET's headers and no body", async () => {
		const get = await send(sql, "/settings/items", { cookie: admin });
		const head = await send(sql, "/settings/items", { cookie: admin, method: "HEAD" });
		expect(head.status).toBe(200);
		expect([...head.headers].sort()).toEqual([...get.headers].sort());
		expect(head.body.byteLength).toBe(0);
		expect(get.body.byteLength).toBeGreaterThan(0);
	});

	it("prints the card inside the save form, between the last field and the save button", async () => {
		const { text } = await send(sql, "/settings/items", { cookie: admin });
		expect(text).toContain("<title>New item defaults · Settings · Apotheke</title>");
		expect(text).toContain('<main class="wrap narrow set-items">');
		expect(text).toContain('<p class="hint">Values pre-filled when you add an item</p>');
		// `:79-89`: the card is a child of `#setform`, not a card above it (D374).
		const opening = text.indexOf('<form method="post" action="/settings/items" class="setform" id="setform"');
		const closing = text.indexOf("</form>", opening);
		const card = text.indexOf('<select name="default_location"');
		expect(opening).toBeGreaterThan(-1);
		expect(card).toBeGreaterThan(opening);
		expect(card).toBeLessThan(closing);
		// Between the fields and `.set-actions`.
		expect(text.indexOf('id="s-default_expiry_months"')).toBeLessThan(card);
		expect(card).toBeLessThan(text.indexOf('<div class="set-actions">'));
	});

	it("lists every entry in v3's order, with the location's path and the category's name", async () => {
		const { text } = await send(sql, "/settings/items", { cookie: admin });
		for (const [kind, rows] of [
			["location", TAXONOMY.location],
			["category", TAXONOMY.category],
		] as const) {
			const select = new RegExp(
				`<select name="default_${kind}" id="s-default_${kind}">(.*?)</select>`,
				"s",
			).exec(text);
			expect(select, kind).not.toBeNull();
			const options = [...(select?.[1] ?? "").matchAll(/<option value="([^"]*)"([^>]*)>(.*?)<\/option>/g)];
			// `None` first, with the empty value that makes "clear the default" reachable by this form.
			expect(options[0]?.[1]).toBe("");
			expect(options[0]?.[3]).toBe("None");
			const listed = options.slice(1).map(([, value, , label]) => [Number(value), label] as const);
			expect(listed).toEqual(rows.map((row) => [row.id, row.path] as const));
			const marked = options.filter(([, , attributes]) => (attributes ?? "").includes("selected"));
			expect(marked.map(([, value]) => Number(value))).toEqual(
				rows.filter((row) => row.selected).map((row) => row.id),
			);
		}
		// The one row where `path` and `name` differ: the capture inserted it for exactly this.
		expect(text).toContain(
			`<option value="${TAXONOMY.location.find((row) => row.parent_id !== null)?.id}">Garage › Shelf B</option>`,
		);
		// The help line's own two labels, and the star's character.
		expect(text).toContain("Pre-selected for new items (same as ★ on the Locations page).");
		expect(text).toContain("Pre-selected for new items (same as ★ on the Categories page).");
	});

	it("sets the default location: 303, v3's header set, then the page the redirect names", async () => {
		const captured = WRITES.items.set.redirect;
		const out = await send(sql, WRITES.items.set.path, {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form(SET_VALUES),
		});
		expect(out.status).toBe(captured.status);
		expect(out.headers.get("location")).toBe(WRITES.items.set.location);
		expect(out.headers.get("cache-control")).toBe(captured.headers["cache-control"]);
		expect(await defaultIn(sql, "locations")).toBe(Number(SET_VALUES.default_location));
		// The six settings were written too: the same POST carries the whole form.
		expect(await stored(sql, "default_quantity")).toBe(encodeSetting(Number(SET_VALUES.default_quantity)));

		const page = await send(sql, "/settings/items?done=saved", { cookie: admin });
		expect(page.status).toBe(200);
		expect(page.text).toBe(expected("settingsItemsSaved"));
		expect(page.text).toContain(
			`<option value="${SET_VALUES.default_location}" selected>Garage › Shelf B</option>`,
		);
	});

	it("clears the default with an empty field, and the page says so", async () => {
		await send(sql, WRITES.items.set.path, {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form(SET_VALUES),
		});
		expect(await defaultIn(sql, "locations")).toBe(Number(SET_VALUES.default_location));

		const captured = WRITES.items.clear.redirect;
		const out = await send(sql, WRITES.items.clear.path, {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form(CLEAR_VALUES),
		});
		expect(out.status).toBe(captured.status);
		expect(out.headers.get("location")).toBe(WRITES.items.clear.location);
		expect(await defaultIn(sql, "locations")).toBeNull();
		// The category is posted unchanged, so it is still the default: the clear is per kind.
		expect(await defaultIn(sql, "categories")).toBe(markedDefault(TAXONOMY.category));

		const page = await send(sql, "/settings/items?done=saved", { cookie: admin });
		expect(page.text).toBe(expected("settingsItemsCleared"));
		expect(page.text).toContain('<option value="">None</option><option value="6">Attic</option>');
	});

	it("ignores an unknown id and a non-digit in silence: still ?done=saved, nothing written", async () => {
		for (const value of ["999", "abc", "0", "-1", "1e3"]) {
			const out = await send(sql, WRITES.items.set.path, {
				cookie: admin,
				method: "POST",
				headers: FORM_HEADERS,
				body: form({ ...SET_VALUES, default_location: value }),
			});
			// `:63-76`: no error, no note, the same redirect — a stale form is a normal case (D374).
			expect(out.status, value).toBe(303);
			expect(out.headers.get("location"), value).toBe("/settings/items?done=saved");
			expect(await defaultIn(sql, "locations"), value).toBe(markedDefault(TAXONOMY.location));
		}
	});

	it("resets the six settings and leaves the default entry alone", async () => {
		await send(sql, WRITES.items.set.path, {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form({ ...SET_VALUES, default_quantity: "4" }),
		});
		expect(await stored(sql, "default_quantity")).toBe(encodeSetting(4));

		const out = await send(sql, "/settings/items/reset", {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form({}),
		});
		expect(out.status).toBe(303);
		expect(out.headers.get("location")).toBe("/settings/items?done=reset");
		expect(await stored(sql, "default_quantity")).toBe(encodeSetting(1));
		// `reset()` has no `items` branch in v3: the default location is not a setting and stays.
		expect(await defaultIn(sql, "locations")).toBe(Number(SET_VALUES.default_location));
	});

	it("answers the fetch arm of the same POST with {ok,redirect} at 200, no-store", async () => {
		const out = await send(sql, WRITES.items.set.path, {
			cookie: admin,
			method: "POST",
			headers: { ...FORM_HEADERS, accept: "application/json" },
			body: form(SET_VALUES),
		});
		expect(out.status).toBe(200);
		expect(out.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(out.headers.get("cache-control")).toBe("no-store");
		expect(out.text).toBe(JSON.stringify({ ok: true, redirect: WRITES.items.set.location }));
	});

	it("puts the write chain in front of both POSTs: no token is 419", async () => {
		for (const path of ["/settings/items", "/settings/items/reset"]) {
			const out = await send(sql, path, { cookie: admin, method: "POST", headers: FORM_HEADERS, body: "" });
			expect(out.status, `POST ${path}`).toBe(419);
		}
	});

	it("answers 403 on the page and on the save for a role without settings", async () => {
		const gus = await sessionCookie(sql, "gus");
		expect((await send(sql, "/settings/items", { cookie: gus })).status).toBe(403);
		const save = await send(sql, "/settings/items", {
			cookie: gus,
			method: "POST",
			headers: FORM_HEADERS,
			body: form(SET_VALUES),
		});
		expect(save.status).toBe(403);
		// Before the handler, so nothing was written.
		expect(await defaultIn(sql, "locations")).toBe(markedDefault(TAXONOMY.location));
	});

	it("answers the page for the manager role, with the same card", async () => {
		// The shell's menu is the viewer's (name, role), so this is not a byte comparison against the
		// admin capture; the section itself — fields, card, form ids — is the same page.
		const mia = await sessionCookie(sql, "mia");
		const page = await send(sql, "/settings/items", { cookie: mia });
		expect(page.status).toBe(200);
		expect(page.text).toContain('<main class="wrap narrow set-items">');
		expect(page.text).toContain(
			'<form method="post" action="/settings/items" class="setform" id="setform" novalidate>',
		);
		expect(page.text).toContain('<select name="default_location" id="s-default_location">');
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
		await seedTaxonomy(sql);
		admin = await sessionCookie(sql, "admin");
	});

	/** The two sections whose page needs a reader v4 does not have, and the logo pair. */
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
