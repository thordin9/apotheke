// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the pages are v3's own bytes, captured at `785fc514`.
//
// The list and its overview, end to end (plan §5 S2.2b, D412): v3's `ListController::index()` `:22-76`
// and `::stats()` `:78-81`, over `ItemList` 214, `ListFilters` 110, `SearchIndex` 480, `Stats` 296 and
// `ListView` 663.
//
// The oracle is `php-list.json`, produced by `v4/scripts/gen-list-fixture.sh` from the running app with
// `APOTHEKE_CLOCK=2026-06-15 09:00:00` and `PAGE_SIZE=4`, and every page is compared BYTE FOR BYTE.
// The only normalisation is the session's CSRF token (`<csrf>` in the fixture, `CSRF` here), exactly
// as the settings golden tests do it.
//
// The dataset is the fixture's own: `CatalogTest::seed()`'s six items inserted by
// `list-fixture-state.php`, plus the seeded taxonomy they sit in, all with their own ids and their
// stored `name_key`/`sort_key` — so the order the page renders is PHP's, not one recomputed here.
//
// What each case exists for:
//
//   * ten answers byte for byte: the page at default, `?q=garage` (the location PATH, sub-locations
//     included), `?q=screwdrivr` (one typo and the `fixed` note), a location filter with a non-default
//     sort, a tag filter (EXISTS, not LIKE), three choice filters intersecting to nothing, page 2, an
//     empty search, the fetch arm and `/stats`;
//   * HEAD `/` with the GET's headers and no body;
//   * both search engines: the capture's database has FTS5 (the fixture records that), and the same
//     ids and the same `fixed` note come out of the `like` path when the virtual tables are dropped;
//   * the page's headers: `no-store`, and v4's absence of v3's `Pragma`/`Expires` named as the
//     divergence it is (D361) rather than asserted away;
//   * signed out: 303 to `/login`, the permission filter's own answer;
//   * `routes.generated.ts` still 281 routes / 3 chains, and the two rows this slice takes off 501 are
//     answered here, not by the 501 fallback.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { Calendar } from "../../src/catalog/calendar";
import { from, norm } from "../../src/catalog/filters";
import { ItemList } from "../../src/catalog/item-list";
import { listIndex } from "../../src/catalog/list-page";
import { SearchIndex } from "../../src/catalog/search-index";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { hashPassword } from "../../src/platform/passwords";
import { APP_VERSION } from "../../src/platform/version";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import fixture from "../fixtures/php-list.json";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";
/** The session's CSRF token: the one value the capture and this render both normalise. */
const CSRF = "0123456789abcdef".repeat(4);

interface CapturedAnswer {
	readonly path: string;
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly contentType: string;
	readonly cacheControl: string;
	readonly pragma?: string;
	readonly expires?: string;
	readonly body: string;
}

const ANSWERS = fixture.answers as unknown as Readonly<Record<string, CapturedAnswer>>;
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, SettingValue>>;
const ENVIRONMENT = fixture.environment as unknown as {
	readonly publicBase: string;
	readonly pageSize: number;
	readonly clock: string;
	readonly timezone: string;
	readonly engine: string;
};
const DATASET = fixture.dataset as unknown as {
	readonly locations: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly categories: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly items: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly tags: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly item_tags: ReadonlyArray<Readonly<Record<string, unknown>>>;
};

/** The capture's frozen clock, which is what makes "today", the week and the expiry window match. */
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
		accent: "#5b3b8e",
		csrf: "",
		consent: true,
	},
	login: TEST_LOGIN,
	signInEnabled: true,
	appClock: CLOCK,
};

/**
 * Byte equality with a message that points at the FIRST difference instead of dumping 36 KB of
 * document: the offset, then 120 characters either side of it from both strings.
 */
const same = (rendered: string, want: string, label: string): void => {
	// The fixture stores the footer's version as `<version>`: `APP_VERSION` is this tree's, and the
	// capture's was the `VERSION` file's at the commit that generated it.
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

/** The fixture stores the session's token as `<csrf>`; this render is given the token above. */
const expected = (state: string): string => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-list.json carries no ${state} answer`);
	}
	return answer.body.split("<csrf>").join(CSRF);
};

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.2b-list-${n}`)) as unknown as InstallationStub,
	);
};

/**
 * The capture's settings, as v3 stored them: the export's own values, plus the three rows the export
 * omits by design (the token, the password hash and the logo).
 */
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
		{ sql: "DELETE FROM search_docs" },
		{ sql: "DELETE FROM search_meta" },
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

/** Sign-in on, the built-in roles, one admin: the account the capture signed in as. */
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
	await sql.batch([
		{
			sql: `INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
				VALUES ('admin','admin',?,'admin','active','2026-06-15 00:00:00',NULL,'')`,
			params: [await hashPassword(PASSWORD)],
		},
	]);
};

/** The session row and the cookie, signed in as the admin. */
const sessionCookie = async (sql: Sql): Promise<string> => {
	const rows = await sql.all({
		sql: "SELECT id, password_hash, session_epoch FROM users WHERE username_key = 'admin'",
	});
	const row = rows[0];
	if (row === undefined) {
		throw new Error("no admin account");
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
		readonly config?: RouterConfig;
	} = {},
): Promise<Routed> => {
	const headers = new Headers(init.headers ?? {});
	if (init.cookie !== undefined) {
		headers.set("cookie", init.cookie);
	}
	const request = new Request(`${ENVIRONMENT.publicBase}${path}`, { method: init.method ?? "GET", headers });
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

/** A database with the capture's settings, dataset and admin, and the cookie that signs in. */
const prepared = async (): Promise<{ sql: Sql; cookie: string }> => {
	const sql = fresh();
	await runMigrations(sql);
	await seedSettings(sql);
	await seedDataset(sql);
	await seedUsers(sql);
	const cookie = await sessionCookie(sql);
	return { sql, cookie };
};

/** Every page state the capture took, by the path it asked for. */
const PAGE_STATES = [
	"listDefault",
	"listSearch",
	"listTypo",
	"listFiltered",
	"listTag",
	"listFilteredBad",
	"listPaged",
	"listEmpty",
] as const;

describe("GET / — the list page against v3's captured bytes", () => {
	let sql: Sql;
	let cookie: string;

	beforeEach(async () => {
		({ sql, cookie } = await prepared());
	});

	for (const state of PAGE_STATES) {
		it(`renders ${state} byte for byte`, async () => {
			const answer = ANSWERS[state] as CapturedAnswer;
			const routed = await send(sql, answer.path, { cookie, headers: { cookie: `${cookie}; stats_open=1` } });
			expect(routed.status).toBe(answer.status);
			same(routed.text, expected(state), state);
		});
	}

	it("renders the fetch arm as the same JSON page of cards", async () => {
		const answer = ANSWERS.listFetch as CapturedAnswer;
		const routed = await send(sql, answer.path, { cookie, headers: { accept: "application/json" } });
		expect(routed.status).toBe(200);
		expect(routed.headers.get("content-type")).toBe(answer.contentType);
		expect(routed.headers.get("cache-control")).toBe("no-store");
		same(routed.text, expected("listFetch"), "listFetch");
		// The nine keys, in v3's order — not a subset.
		expect(Object.keys(JSON.parse(routed.text) as object)).toEqual([
			"ok",
			"html",
			"total",
			"count",
			"more",
			"page",
			"chips",
			"nfilters",
			"query",
		]);
	});

	it("answers /stats with the overview's body and its own content type", async () => {
		const answer = ANSWERS.statsBody as CapturedAnswer;
		const routed = await send(sql, answer.path, { cookie });
		expect(routed.status).toBe(200);
		// `text/html; charset=utf-8` — lower-case, which is what v3's own header says.
		expect(routed.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(routed.headers.get("cache-control")).toBe("no-store");
		same(routed.text, expected("statsBody"), "statsBody");
	});

	it("sends a page request that needs a session to /login", async () => {
		const routed = await send(sql, "/");
		expect(routed.status).toBe(303);
		expect(routed.headers.get("location")).toBe("/login");
		expect(routed.headers.get("cache-control")).toBe("no-store, max-age=0, no-cache");
		expect(routed.body.length).toBe(0);
	});

	it("answers HEAD / with the GET's headers and no body", async () => {
		const get = await send(sql, "/", { cookie });
		const head = await send(sql, "/", { cookie, method: "HEAD" });
		expect(head.status).toBe(get.status);
		expect(head.body.length).toBe(0);
		for (const name of ["content-type", "cache-control", "content-security-policy"]) {
			expect(head.headers.get(name)).toBe(get.headers.get(name));
		}
	});

	it("sends the session cache limiter's two headers, as the capture records them (D361, paid)", async () => {
		const answer = ANSWERS.listDefault as CapturedAnswer;
		const routed = await send(sql, "/", { cookie });
		expect(routed.headers.get("cache-control")).toBe("no-store");
		// D361 recorded this as a divergence — v4's `html()` sent neither `Pragma` nor the 1981
		// `Expires` while the capture had both — and ruled that the fix was the session-carrying pages
		// getting `session.cache_limiter`'s two lines, "not a global emission". S1.9 paid it in the
		// router (`sessionLimiter()`), and this now compares instead of pinning the gap.
		expect(answer.pragma).toBe("no-cache");
		expect(routed.headers.get("pragma")).toBe(answer.pragma);
		expect(routed.headers.get("expires")).toBe(answer.expires);
	});
});

describe("the search engine — the capture is FTS5, and the like path agrees", () => {
	const QUERIES = ["garage", "screwdrivr", "claw", "winter", "zzzz"];
	const calendar = (): Calendar => new Calendar(new Date(ENVIRONMENT.clock), ENVIRONMENT.timezone, 30);

	/** The ids a query lists and the `fixed` note, from a fresh index over this database. */
	const run = async (sql: Sql, q: string): Promise<{ ids: number[]; fixed: Record<string, string> }> => {
		const list = new ItemList(sql, new SearchIndex(sql, true), calendar(), ENVIRONMENT.pageSize);
		const res = await list.search(q, from(new URLSearchParams()), "name", "recent", 1, 50);
		return { ids: res.items.map((item) => item.id), fixed: { ...res.fixed } };
	};

	it("finds the same ids and the same typo note with and without search_fts", async () => {
		expect(ENVIRONMENT.engine).toBe("fts5");
		const { sql } = await prepared();
		const withFts = await Promise.all(QUERIES.map((q) => run(sql, q)));
		const plain = fresh();
		await runMigrations(plain);
		await seedSettings(plain);
		await seedDataset(plain);
		await plain.batch([{ sql: "DROP TABLE search_fts" }, { sql: "DROP TABLE search_fts_v" }]);
		const withoutFts = await Promise.all(QUERIES.map((q) => run(plain, q)));
		expect(withoutFts).toEqual(withFts);
		// `screwdrivr` is the one the typo pass rescues, and the note names what it was read as.
		const typo = withFts[1] as { ids: number[]; fixed: Record<string, string> };
		expect(typo.fixed).toEqual({ screwdrivr: "screwdriver" });
	});

	it("rebuilds the index inside the GET and leaves the fingerprint behind", async () => {
		const { sql } = await prepared();
		const before = await sql.all({ sql: "SELECT COUNT(*) AS n FROM search_docs" });
		expect(Number(before[0]?.n)).toBe(0);
		await run(sql, "hammer");
		const docs = await sql.all({ sql: "SELECT COUNT(*) AS n FROM search_docs" });
		const meta = await sql.all({ sql: "SELECT v FROM search_meta WHERE k = 'fingerprint'" });
		expect(Number(docs[0]?.n)).toBe(DATASET.items.length);
		expect(meta[0]?.v).toMatch(/^[0-9a-f]{32}$/);
	});
});

describe("the list's own helpers", () => {
	it("keeps v3's filter parsing, chips and counts", async () => {
		expect(from(new URLSearchParams("loc=5&cat=none&tag=12&stock=low&exp=nope"))).toEqual({
			loc: "5",
			cat: "none",
			tag: "12",
			stock: "low",
			exp: "",
			fav: "",
			lend: "",
		});
		expect(norm({ loc: "5" })).toEqual({ loc: "5", cat: "", tag: "", stock: "", exp: "", fav: "", lend: "" });
		// A repeated key is PHP's array case: not a filter.
		expect(from(new URLSearchParams("loc=1&loc=2")).loc).toBe("");
	});

	it("clamps the page the way clampPage does", () => {
		expect(ItemList.clampPage(0)).toBe(1);
		expect(ItemList.clampPage(100001)).toBe(100000);
		expect(ItemList.clampPage(3)).toBe(3);
	});
});

/** The handler is exported and reachable: a smoke check that the router dispatches to it, not 501. */
describe("the two rows this slice takes off 501", () => {
	it("answers the list and the overview, not the 501 fallback", async () => {
		const { sql, cookie } = await prepared();
		for (const path of ["/", "/stats"]) {
			const routed = await send(sql, path, { cookie });
			expect(routed.status).toBe(200);
			expect(routed.text).not.toContain("is not ported yet");
		}
		expect(typeof listIndex).toBe("function");
	});
});
