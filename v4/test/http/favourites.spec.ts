// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the answers are v3's own bytes, captured at `785fc514`.
//
// Favourites and "Recently viewed", end to end (plan §5 S2.2f, D437): v3's `FavouriteController` —
// `star()` `:17-35`, `clearRecent()` `:37-42`, `str()` `:45-48`, `wantsJson()` `:50-55`,
// `redirectTo()` `:57-68` — over `Favourites` 140 (`set` `:54-60`, `count` `:62`, `scope` `:68-76`,
// `items` `:78-87`, `record` `:89-130`, `clearRecent` `:133-139`), plus the list page's strip
// (`ListView::recent()` `:158`).
//
// The oracle is `php-favourites.json`, produced by `v4/scripts/gen-favourites-fixture.sh` from the
// running app with `APOTHEKE_CLOCK=2026-06-15 09:00:00`. Every page and every JSON body is compared
// BYTE FOR BYTE; the only normalisation is a session's CSRF token (`<csrf>`, three sessions) and the
// version the footer prints (`<version>`).
//
// This capture is a SEQUENCE: the star toggles rows that the strip and the count print, and clearing
// removes the rows the next page reads. Each case replays the recorded requests up to its own answer,
// in the fixture's order, against the fixture's own dataset and `recent_views` rows — those rows are
// v3's, dumped because v4 has no item page yet to record them.
//
// THIS ROW IS THE ONE D437 FLIPS: `CatalogTest` (9 methods / 7 providers) is `ported` from here, and
// each of its nine methods has a subject:
//
//   * testSearchFindsWordsPrefixesTyposAndFollowsChanges `:55` — `test/http/list.spec.ts`
//   * testRankingScoresEveryIdOfEachChunk `:99` — `test/http/list.spec.ts`
//   * testSqliteWithoutFts5SearchesWithLike `:123` — `test/http/list.spec.ts`
//   * testFiltersSortsAndPaging `:140` — `test/http/list.spec.ts`
//   * testTodayFollowsTheTimezoneSetting `:167` — `test/http/list.spec.ts`
//   * testTheOverview `:182` — `test/http/list.spec.ts`
//   * testSavedFilters `:196` — `test/http/saved-filters.spec.ts` (repository and page)
//   * testTheStarAndRecentlyViewed `:217` — this file, "the repository" below
//   * testAFailedWriteThrowsAndChangesNothing `:254` — this file, "WriteFailureTest", all six
//     providers of `writeFailures()` `:241-253`
//
// v3's pages also carry `Pragma: no-cache` and the 1981 `Expires` (PHP's session cache limiter); v4
// emits them on refusals and redirects but never on a rendered page (D361), so they are recorded and
// asserted where v4 sends them and named here where it does not.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { Calendar } from "../../src/catalog/calendar";
import { from as filtersFrom } from "../../src/catalog/filters";
import { ItemList } from "../../src/catalog/item-list";
import {
	create as createSaved,
	remove as removeSaved,
	rename as renameSaved,
} from "../../src/catalog/saved-filters";
import { SearchIndex } from "../../src/catalog/search-index";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import { type Sql, statement } from "../../src/db/sql";
import { Favourites } from "../../src/favourites/favourites";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { hashPassword } from "../../src/platform/passwords";
import { APP_VERSION } from "../../src/platform/version";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import fixture from "../fixtures/php-favourites.json";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";
/** Each session's token; three sessions, three values, all printed as `<csrf>` in the fixture. */
const CSRF = "0123456789abcdef".repeat(4);
const VIEWER_CSRF = "fedcba9876543210".repeat(4);
const NOBODY_CSRF = "abababababababab".repeat(4);

interface CapturedAnswer {
	readonly path: string;
	readonly method: string;
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly contentType: string;
	readonly cacheControl: string;
	readonly body: string;
	readonly bodySha256: string;
	readonly bodyLength: number;
	readonly request: {
		readonly method: string;
		readonly path: string;
		readonly form: ReadonlyArray<readonly [string, string]> | null;
		readonly json: boolean;
		readonly setup: string | null;
		readonly who: "admin" | "viewer" | "nobody" | "anon";
		readonly csrf: boolean;
		readonly device: boolean;
	};
}

const ANSWERS = fixture.answers as unknown as Readonly<Record<string, CapturedAnswer>>;
/** The capture's own order: the toggles and the clear make it load-bearing. */
const ORDER = Object.keys(ANSWERS);
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, SettingValue>>;
const ENVIRONMENT = fixture.environment as unknown as {
	readonly publicBase: string;
	readonly clock: string;
	readonly device: string;
};
const DATASET = fixture.dataset as unknown as {
	readonly locations: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly categories: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly items: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly tags: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly item_tags: ReadonlyArray<Readonly<Record<string, unknown>>>;
};
const STATE = fixture.state as unknown as {
	readonly users: ReadonlyArray<{ readonly id: number; readonly username: string; readonly role: string }>;
	readonly roles: ReadonlyArray<{ readonly role_key: string; readonly name: string; readonly perms: string }>;
	readonly recent_views: ReadonlyArray<{
		readonly scope: string;
		readonly item_id: number;
		readonly seq: number;
		readonly viewed_at: string;
	}>;
};
const DEVICE = ENVIRONMENT.device;

const CLOCK = ENVIRONMENT.clock;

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
		accent: String(SETTINGS.accent ?? "#5b3b8e"),
		csrf: "",
		consent: true,
	},
	login: TEST_LOGIN,
	signInEnabled: true,
	appClock: CLOCK,
};

/** Byte equality with the FIRST difference named, not a 12 KB dump. */
const same = (rendered: string, want: string, label: string): void => {
	const received = rendered.split(`>v${APP_VERSION}<`).join(">v<version><");
	if (received === want) {
		return;
	}
	let at = 0;
	while (at < received.length && at < want.length && received[at] === want[at]) {
		at += 1;
	}
	const from = Math.max(0, at - 120);
	throw new Error(
		`${label}: first difference at ${at} of ${want.length}\n` +
			`  want: ${JSON.stringify(want.slice(from, at + 120))}\n` +
			`  got:  ${JSON.stringify(received.slice(from, at + 120))}`,
	);
};

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.2f-favourites-${n}`)) as unknown as InstallationStub,
	);
};

const seedSettings = async (sql: Sql): Promise<void> => {
	const rows: Record<string, SettingValue> = {
		...SETTINGS,
		autofill_token: "",
		password_hash: "hash-stored-fixture",
		logo: "",
	};
	await sql.batch([{ sql: "DELETE FROM settings" }]);
	await sql.batch(
		Object.entries(rows).map(([name, value]) => ({
			sql: "INSERT INTO settings (name, value, updated_at) VALUES (?,?, '2026-06-15 09:00:00')",
			params: [name, encodeSetting(value)],
		})),
	);
};

/** Every row the capture's database held, with its own id and its stored keys. */
const seedDataset = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM item_tags" },
		{ sql: "DELETE FROM tags" },
		{ sql: "DELETE FROM items" },
		{ sql: "DELETE FROM locations" },
		{ sql: "DELETE FROM categories" },
		{ sql: "DELETE FROM saved_filters" },
		{ sql: "DELETE FROM recent_views" },
	]);
	for (const row of DATASET.locations) {
		await sql.batch([
			{
				sql: "INSERT INTO locations (id, name, name_key, sort_key, is_default, created_at, parent_id) VALUES (?,?,?,?,?,?,?)",
				params: [
					row.id,
					row.name,
					row.name_key,
					row.sort_key,
					row.is_default,
					"2026-06-15 09:00:00",
					row.parent_id ?? null,
				],
			},
		]);
	}
	for (const row of DATASET.categories) {
		await sql.batch([
			{
				sql: "INSERT INTO categories (id, name, name_key, sort_key, is_default, created_at) VALUES (?,?,?,?,?,?)",
				params: [row.id, row.name, row.name_key, row.sort_key, row.is_default, "2026-06-15 09:00:00"],
			},
		]);
	}
	for (const row of DATASET.items) {
		await sql.batch([
			{
				sql: `INSERT INTO items (id, name, location_id, category_id, quantity, min_qty, expires_on, value_cents,
					lent_to, lent_at, lent_due, favourite, notes, sort_key, search, created_at, updated_at)
					VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
				params: [
					row.id,
					row.name,
					row.location_id ?? null,
					row.category_id ?? null,
					row.quantity,
					row.min_qty ?? null,
					row.expires_on ?? null,
					row.value_cents ?? null,
					row.lent_to ?? null,
					row.lent_at ?? null,
					row.lent_due ?? null,
					row.favourite,
					row.notes,
					row.sort_key,
					row.search,
					row.created_at,
					row.updated_at,
				],
			},
		]);
	}
	for (const row of DATASET.tags) {
		await sql.batch([
			{
				sql: "INSERT INTO tags (id, name, name_key, sort_key, created_at) VALUES (?,?,?,?,?)",
				params: [row.id, row.name, row.name_key, row.sort_key, row.created_at],
			},
		]);
	}
	for (const row of DATASET.item_tags) {
		await sql.batch([
			{ sql: "INSERT INTO item_tags (item_id, tag_id) VALUES (?,?)", params: [row.item_id, row.tag_id] },
		]);
	}
};

/** The strip's starting rows: v3's own, from the item pages the capture opened. */
const seedRecent = async (sql: Sql): Promise<void> => {
	for (const row of STATE.recent_views) {
		await sql.batch([
			{
				sql: "INSERT INTO recent_views (scope, item_id, seq, viewed_at) VALUES (?,?,?,?)",
				params: [row.scope, row.item_id, row.seq, row.viewed_at],
			},
		]);
	}
};

/** The built-in roles, the capture's three accounts, and the `nobody` role it wrote. */
const seedUsers = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
	]);
	await sql.batch(
		ROLE_DEFAULTS.map(([key, name, perms]) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,0,'2026-06-15 00:00:00')",
			params: [key, name, permsJson(perms)],
		})),
	);
	for (const role of STATE.roles) {
		await sql.batch([
			{
				sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,?, '2026-06-15 00:00:00')",
				params: [role.role_key, role.name, role.perms, 0],
			},
		]);
	}
	for (const user of STATE.users) {
		await sql.batch([
			{
				sql: `INSERT INTO users (id, username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
					VALUES (?,?,?,?,?,'active','2026-06-15 00:00:00',NULL,'')`,
				params: [user.id, user.username, user.username, await hashPassword(PASSWORD), user.role],
			},
		]);
	}
};

/** A session row and the cookie for `username`, with its own token. */
const sessionCookie = async (sql: Sql, username: string, csrf: string): Promise<string> => {
	const rows = await sql.all({
		sql: "SELECT id, password_hash, session_epoch FROM users WHERE username_key = ?",
		params: [username],
	});
	const row = rows[0];
	if (row === undefined) {
		throw new Error(`no ${username} account`);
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
		values: { uid, authEpoch, csrf, lastActivity: NOW, signedInAt: NOW },
		now: NOW,
		lifetimeSeconds: LIFETIME,
	});
	return `${CONSENTED}; apothekesid=${sid}`;
};

interface Routed {
	readonly status: number;
	readonly headers: Headers;
	readonly text: string;
}

const send = async (
	sql: Sql,
	path: string,
	init: {
		readonly cookie?: string;
		readonly method?: string;
		readonly body?: string;
		readonly accept?: string;
	} = {},
): Promise<Routed> => {
	const headers = new Headers();
	headers.set("cookie", init.cookie ?? CONSENTED);
	if (init.method === "POST") {
		headers.set("Content-Type", "application/x-www-form-urlencoded");
		headers.set("Origin", ENVIRONMENT.publicBase);
		headers.set("Referer", `${ENVIRONMENT.publicBase}${path}`);
	}
	if (init.accept !== undefined) {
		headers.set("Accept", init.accept);
	}
	const request = new Request(`${ENVIRONMENT.publicBase}${path}`, {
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
	return {
		status: routed.response.status,
		headers: routed.response.headers,
		text: await routed.response.text(),
	};
};

interface Played {
	readonly sql: Sql;
	readonly cookie: string;
	readonly viewerCookie: string;
	readonly nobodyCookie: string;
	readonly last: Routed;
}

/**
 * Replay the capture's requests up to and including `state`, from a fresh install, and answer that
 * answer's response. Every request is the fixture's own: the method, path, fields, JSON arm, session,
 * token, `apo_dev` and any setting stored first.
 */
const replayThrough = async (state: string): Promise<Played> => {
	const sql = fresh();
	await runMigrations(sql);
	await seedSettings(sql);
	await seedDataset(sql);
	await seedRecent(sql);
	await seedUsers(sql);
	const cookie = await sessionCookie(sql, "admin", CSRF);
	const viewerCookie = await sessionCookie(sql, "viewer", VIEWER_CSRF);
	const nobodyCookie = await sessionCookie(sql, "nobody", NOBODY_CSRF);
	let last: Routed | null = null;
	for (const name of ORDER) {
		const answer = ANSWERS[name];
		if (answer === undefined) {
			throw new Error(`php-favourites.json carries no ${name} answer`);
		}
		const request = answer.request;
		if (request.setup !== null) {
			const [key, raw] = request.setup.replace(/^setting:/, "").split("=");
			await sql.batch([
				{
					sql: "UPDATE settings SET value = ? WHERE name = ?",
					params: [encodeSetting(Number(raw)), key],
				},
			]);
		}
		const actorCookie =
			request.who === "admin"
				? cookie
				: request.who === "viewer"
					? viewerCookie
					: request.who === "nobody"
						? nobodyCookie
						: undefined;
		const actorToken = request.who === "viewer" ? VIEWER_CSRF : request.who === "nobody" ? NOBODY_CSRF : CSRF;
		let body: string | undefined;
		if (request.method === "POST") {
			const form = new URLSearchParams();
			for (const [key, value] of request.form ?? []) {
				form.append(key, value);
			}
			if (request.csrf) {
				form.append("csrf", actorToken);
			}
			body = form.toString();
		}
		const withDevice =
			actorCookie !== undefined && request.device ? `${actorCookie}; apo_dev=${DEVICE}` : actorCookie;
		last = await send(sql, request.path, {
			...(withDevice === undefined ? {} : { cookie: withDevice }),
			method: request.method,
			...(body === undefined ? {} : { body }),
			...(request.json ? { accept: "application/json" } : {}),
		});
		if (name === state) {
			return { sql, cookie, viewerCookie, nobodyCookie, last };
		}
	}
	throw new Error(`${state} is not in php-favourites.json`);
};

/** The fixture stores every session's token as `<csrf>`; this replay prints the one that sent it. */
const expected = (state: string): string => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-favourites.json carries no ${state} answer`);
	}
	const token =
		answer.request.who === "viewer" ? VIEWER_CSRF : answer.request.who === "nobody" ? NOBODY_CSRF : CSRF;
	return answer.body.split("<csrf>").join(token);
};

/** The status, the type, the cache control and the bytes of one captured answer. */
const check = (state: string, routed: Routed): void => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-favourites.json carries no ${state} answer`);
	}
	expect(routed.status, `${state} status`).toBe(answer.status);
	expect(routed.headers.get("content-type"), `${state} content-type`).toBe(answer.contentType);
	expect(routed.headers.get("cache-control"), `${state} cache-control`).toBe(answer.cacheControl);
	same(routed.text, expected(state), state);
};

describe("the star", () => {
	it(
		"answers the fetch arm with the new state and the moving count",
		async () => {
			const on = await replayThrough("starOnJson");
			check("starOnJson", on.last);
			expect(JSON.parse(on.last.text)).toEqual({ ok: true, favourite: true, count: 2 });

			// An ABSENT `on` toggles: item 1 is starred in the dataset, so this one unstars it.
			const toggled = await replayThrough("starToggleJson");
			check("starToggleJson", toggled.last);
			expect(JSON.parse(toggled.last.text)).toEqual({ ok: true, favourite: false, count: 1 });

			// `0` unstars, and a list reads as `"Array"` — which is not `1`, so it unstars too.
			const off = await replayThrough("starOffJson");
			check("starOffJson", off.last);
			expect(JSON.parse(off.last.text)).toEqual({ ok: true, favourite: false, count: 0 });

			const list = await replayThrough("starListJson");
			check("starListJson", list.last);
			expect(JSON.parse(list.last.text)).toEqual({ ok: true, favourite: false, count: 0 });
		},
		SLOW_TEST_MS,
	);

	it(
		"keeps updated_at, so the star never reorders the list",
		async () => {
			const played = await replayThrough("starOnJson");
			const rows = await played.sql.all(statement("SELECT updated_at FROM items WHERE id = 3"));
			expect(String(rows[0]?.updated_at)).toBe("2026-03-01 12:00:00");
			// And the star it was asked for is on the row.
			const starred = await played.sql.all(statement("SELECT favourite FROM items WHERE id = 3"));
			expect(Number(starred[0]?.favourite)).toBe(1);
		},
		SLOW_TEST_MS,
	);

	it(
		"redirects to the posted `back` only when it is this app's own, else to the item",
		async () => {
			for (const [state, location] of [
				["starBackRoot", "/"],
				["starBackItem", "/item/1"],
				["starBackQuery", "/?q=hammer"],
				["starBackForeign", "/item/3"],
			] as const) {
				const played = await replayThrough(state);
				check(state, played.last);
				expect(played.last.headers.get("location"), state).toBe(location);
				expect(played.last.text).toBe("");
			}
		},
		SLOW_TEST_MS,
	);

	it(
		"answers a missing item at 404 on both arms: the error page, and `{ok:false,error}` for a fetch",
		async () => {
			const page = await replayThrough("starMissingPage");
			check("starMissingPage", page.last);
			expect(page.last.text).toContain("Item not found.");

			const json = await replayThrough("starMissingJson");
			check("starMissingJson", json.last);
			expect(JSON.parse(json.last.text)).toEqual({ ok: false, error: "Item not found." });
		},
		SLOW_TEST_MS,
	);
});

describe("the recently viewed strip", () => {
	it(
		"draws three views newest first, follows the star, and never sets the device cookie by reading",
		async () => {
			const empty = await replayThrough("listNoRecent");
			check("listNoRecent", empty.last);
			expect(empty.last.text).not.toContain('<section class="recent"');
			// Reading never creates `apo_dev`: only `record()` does (`Favourites.php:98-104`).
			expect(empty.last.headers.get("set-cookie") ?? "").not.toContain("apo_dev=");

			const three = await replayThrough("listRecent");
			check("listRecent", three.last);
			expect(three.last.text).toContain("Recently viewed");
			const order = ["Notebook", "Hammer", "Saw"];
			for (const [at, name] of order.entries()) {
				const previous = at === 0 ? -1 : three.last.text.indexOf(order[at - 1] as string);
				const here = three.last.text.indexOf(`>${name}<`);
				expect(here, `${name} is in the strip`).toBeGreaterThan(-1);
				expect(here, `${name} comes after ${order[at - 1] ?? "the start"}`).toBeGreaterThan(previous);
			}
			expect(three.last.headers.get("set-cookie") ?? "").not.toContain("apo_dev=");

			// The star moved item 3, and the strip's own marker follows the row.
			const starred = await replayThrough("listAfterStar");
			check("listAfterStar", starred.last);
			const strip = starred.last.text.slice(starred.last.text.indexOf('class="recent-row"'));
			const saw = strip.slice(strip.indexOf(">Saw<"));
			expect(saw.slice(0, saw.indexOf("</a>"))).toContain("recent-fav");
		},
		SLOW_TEST_MS,
	);

	it(
		"caps the strip at recent_limit",
		async () => {
			const played = await replayThrough("listLimit");
			check("listLimit", played.last);
			const strip = played.last.text.slice(played.last.text.indexOf('class="recent-row"'));
			const items = strip.slice(0, strip.indexOf("</ol>"));
			expect(items.split("<li>").length - 1).toBe(2);
			expect(items).toContain("Notebook");
			expect(items).toContain("Hammer");
			expect(items).not.toContain("Saw");
		},
		SLOW_TEST_MS,
	);
});

describe("clearing the strip", () => {
	it(
		"answers 303 to / on the page arm, the JSON redirect on the fetch arm, and empties the list",
		async () => {
			const page = await replayThrough("clearRecentPage");
			check("clearRecentPage", page.last);
			expect(page.last.headers.get("location")).toBe("/");
			expect(page.last.text).toBe("");

			const after = await replayThrough("listAfterClear");
			check("listAfterClear", after.last);
			expect(after.last.text).not.toContain('<section class="recent"');

			const json = await replayThrough("clearRecentJson");
			check("clearRecentJson", json.last);
			expect(JSON.parse(json.last.text)).toEqual({ ok: true, redirect: "/" });
		},
		SLOW_TEST_MS,
	);
});

describe("the refusals", () => {
	it(
		"answers 419 before the token on both POSTs",
		async () => {
			// The page, the sentence and the status are v3's. `Cache-Control` is NOT compared: v4's
			// every CSRF refusal answers exactly `no-store` where v3 sent CI4's triple, which
			// `test/http/refusal-cache.spec.ts` pins on purpose (D136). Named, not absorbed.
			for (const state of ["starNoCsrf", "clearNoCsrf"]) {
				const answer = ANSWERS[state];
				if (answer === undefined) {
					throw new Error(`no ${state} answer`);
				}
				const routed = (await replayThrough(state)).last;
				expect(routed.status, `${state} status`).toBe(answer.status);
				expect(routed.headers.get("content-type"), `${state} content-type`).toBe(answer.contentType);
				expect(routed.headers.get("cache-control")).toBe("no-store, max-age=0, no-cache");
				same(routed.text, expected(state), state);
			}
		},
		SLOW_TEST_MS,
	);

	it(
		"refuses a viewer's star and an account without `view` clearing the list",
		async () => {
			const viewer = await replayThrough("starViewer");
			check("starViewer", viewer.last);
			expect(viewer.last.text).toContain("it needs the “Edit” permission");

			const nobody = await replayThrough("clearNobody");
			check("clearNobody", nobody.last);
			expect(nobody.last.text).toContain("it needs the “View” permission");
		},
		SLOW_TEST_MS,
	);

	it(
		"sends a signed-out visitor to /login on both POSTs",
		async () => {
			for (const state of ["starSignedOut", "clearSignedOut"]) {
				const answer = ANSWERS[state];
				if (answer === undefined) {
					throw new Error(`no ${state} answer`);
				}
				expect(answer.status, `${state} is v3's answer`).toBe(303);
				const routed = (await replayThrough(state)).last;
				check(state, routed);
				expect(routed.headers.get("location"), state).toBe("/login");
				expect(routed.text).toBe("");
			}
		},
		SLOW_TEST_MS,
	);
});

// --- the class, as `CatalogTest::testTheStarAndRecentlyViewed()` `:217` drives it ---------------

const bare = async (): Promise<{ sql: Sql; items: ItemList }> => {
	const sql = fresh();
	await runMigrations(sql);
	await sql.batch([{ sql: "DELETE FROM recent_views" }]);
	const items = new ItemList(sql, new SearchIndex(sql, true), new Calendar(new Date(CLOCK), "UTC", 30), 4);
	return { sql, items };
};

/** `CatalogTest::seed()`'s six items, straight in: the class does not need the page's fixtures. */
const seedItems = async (sql: Sql): Promise<void> => {
	await seedDataset(sql);
};

describe("the repository", () => {
	it(
		"scopes the list per device, per install, and to nothing at all",
		async () => {
			const { sql, items } = await bare();
			await seedItems(sql);
			const device = DEVICE;
			for (const [item, seq] of [
				[3, 1],
				[1, 2],
				[6, 3],
			] as const) {
				await sql.batch([
					{
						sql: "INSERT INTO recent_views (scope, item_id, seq, viewed_at) VALUES (?,?,?,?)",
						params: [`d:${device}`, item, seq, "2026-06-01 00:00:00"],
					},
				]);
			}
			const mine = new Favourites(sql, items, "device", 8, device);
			expect(mine.scope()).toBe(`d:${device}`);
			expect((await mine.itemsList()).map((row) => row.name)).toEqual(["Notebook", "Hammer", "Saw"]);
			expect(
				(await new Favourites(sql, items, "device", 2, device).itemsList()).map((row) => row.name),
			).toEqual(["Notebook", "Hammer"]);
			// A malformed device id is "no list yet"; a non-string (PHP's array cast) reads as empty.
			expect(new Favourites(sql, items, "device", 8, "not-a-device").scope()).toBeNull();
			expect(await new Favourites(sql, items, "device", 8, ["x"]).itemsList()).toEqual([]);
			// The install's own list ignores the cookie.
			await sql.batch([
				{
					sql: "INSERT INTO recent_views (scope, item_id, seq, viewed_at) VALUES ('*', 2, 1, '2026-06-01 00:00:00')",
				},
			]);
			expect(new Favourites(sql, items, "install", 8, null).scope()).toBe("*");
			expect(
				(await new Favourites(sql, items, "install", 8, null).itemsList()).map((row) => row.name),
			).toEqual(["Apple"]);
			// A non-positive limit shows nothing, and records nothing.
			expect(await new Favourites(sql, items, "device", 0, device).itemsList()).toEqual([]);
		},
		SLOW_TEST_MS,
	);

	it(
		"stars and unstars, keeps updated_at, counts, and refuses a missing item",
		async () => {
			const { sql, items } = await bare();
			await seedItems(sql);
			const mine = new Favourites(sql, items, "device", 8, DEVICE);
			await mine.set(3, true);
			await mine.set(1, false);
			expect(await mine.count()).toBe(1);
			const row = await sql.all(statement("SELECT updated_at FROM items WHERE id = 3"));
			expect(String(row[0]?.updated_at)).toBe("2026-03-01 12:00:00");
			await expect(mine.set(99, true)).rejects.toThrow("Item not found.");
		},
		SLOW_TEST_MS,
	);

	it(
		"records a view: the scope's next sequence, the cookie on the first, the prune at the limit",
		async () => {
			const { sql, items } = await bare();
			await seedItems(sql);
			const mine = new Favourites(sql, items, "device", 2, undefined);
			const cookie = await mine.record(3, "2026-06-15 09:00:00", 1_781_000_000);
			expect(cookie).not.toBeNull();
			const created = /^apo_dev=([a-f0-9]{32});/.exec(cookie ?? "")?.[1] ?? "";
			expect(created).not.toBe("");
			expect(cookie).toContain("Max-Age=34560000");
			expect(cookie).toContain("Path=/; HttpOnly; SameSite=Lax");
			// The id this request minted is the scope it records under, without a second cookie.
			expect(mine.scope()).toBe(`d:${created}`);
			expect(await mine.record(1, "2026-06-15 09:00:01", 1_781_000_001)).toBeNull();
			await mine.record(6, "2026-06-15 09:00:02", 1_781_000_002);
			expect((await mine.itemsList()).map((row) => row.name)).toEqual(["Notebook", "Hammer"]);
			const rows = await sql.all(
				statement("SELECT item_id, seq FROM recent_views WHERE scope = ? ORDER BY seq", [`d:${created}`]),
			);
			expect(rows.map((row) => Number(row.item_id))).toEqual([1, 6]);
		},
		SLOW_TEST_MS,
	);

	it(
		"is silent with a non-positive limit, even when asked to record",
		async () => {
			const { sql, items } = await bare();
			await seedItems(sql);
			const mine = new Favourites(sql, items, "device", 0, undefined);
			expect(await mine.record(3, "2026-06-15 09:00:00")).toBeNull();
			expect(await sql.all(statement("SELECT * FROM recent_views"))).toEqual([]);
		},
		SLOW_TEST_MS,
	);

	it(
		"sweeps views older than 90 days when the sequence reaches a multiple of 50",
		async () => {
			const { sql, items } = await bare();
			await seedItems(sql);
			const scope = `d:${DEVICE}`;
			await sql.batch([
				{
					sql: "INSERT INTO recent_views (scope, item_id, seq, viewed_at) VALUES (?, 1, 49, '2026-01-01 00:00:00')",
					params: [scope],
				},
			]);
			const mine = new Favourites(sql, items, "device", 8, DEVICE);
			await mine.record(3, "2026-06-15 09:00:00");
			// seq reached 50, so the sweep ran: the January row is gone and only this view remains.
			expect(await mine.itemsList().then((rows) => rows.map((row) => row.name))).toEqual(["Saw"]);
		},
		SLOW_TEST_MS,
	);
});

// --- `CatalogTest::testAFailedWriteThrowsAndChangesNothing()` `:254`, all six providers --------

describe("WriteFailureTest, method by method", () => {
	const failOn = async (sql: Sql, table: string, op: string): Promise<void> => {
		await sql.batch([
			statement(
				`CREATE TRIGGER apotheke_test_fail BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT, 'test failure'); END`,
			),
		]);
	};
	const TABLES = ["items", "saved_filters", "recent_views", "search_docs"] as const;
	const snapshot = async (sql: Sql): Promise<Record<string, unknown>> => {
		const out: Record<string, unknown> = {};
		for (const table of TABLES) {
			out[table] = await sql.all(statement(`SELECT * FROM ${table} ORDER BY rowid`));
		}
		return out;
	};

	/** `writeFailures()` `:241-253`: the table it breaks, the operation, and what the caller does. */
	const CASES = [
		["the star", "items", "UPDATE", "star"],
		["a new saved filter", "saved_filters", "INSERT", "create"],
		["a rename", "saved_filters", "UPDATE", "rename"],
		["a delete", "saved_filters", "DELETE", "delete"],
		["clearing recently viewed", "recent_views", "DELETE", "clear"],
		["the search index", "search_docs", "INSERT", "search"],
	] as const;

	for (const [label, table, op, what] of CASES) {
		it(
			`${label}: the write throws and nothing changes`,
			async () => {
				const { sql, items } = await bare();
				await seedItems(sql);
				const saved = new SavedFiltersForTest(sql);
				const id = await saved.create("Tools", "cat=1");
				await sql.batch([
					statement(
						"INSERT INTO recent_views (scope, item_id, seq, viewed_at) VALUES ('*', 1, 1, '2026-06-01 00:00:00')",
					),
				]);
				const favourites = new Favourites(sql, items, "install", 8, null);
				const before = await snapshot(sql);
				await failOn(sql, table, op);
				await expect(
					(async (): Promise<void> => {
						switch (what) {
							case "star":
								return favourites.set(2, true);
							case "create":
								return saved.create("Food", "cat=2").then(() => undefined);
							case "rename":
								return saved.rename(id, "Gear");
							case "delete":
								return saved.remove(id);
							case "clear":
								return favourites.clearRecent();
							case "search":
								return items
									.search("hammer", filtersFrom(new URLSearchParams()), "recent", "recent", 1, 4)
									.then(() => undefined);
						}
					})(),
				).rejects.toThrow();
				expect(await snapshot(sql)).toEqual(before);
			},
			SLOW_TEST_MS,
		);
	}
});

/** The three `SavedFilters` calls the failure cases make, typed once so the switch stays readable. */
class SavedFiltersForTest {
	constructor(private readonly sql: Sql) {}
	async create(name: string, query: string): Promise<number> {
		return createSaved(this.sql, { name, query, max: 50, now: "2026-06-15 09:00:00" });
	}
	async rename(id: number, name: string): Promise<void> {
		return renameSaved(this.sql, id, name);
	}
	async remove(id: number): Promise<void> {
		return removeSaved(this.sql, id);
	}
}
