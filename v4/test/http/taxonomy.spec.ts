// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the pages are v3's own bytes, captured at `785fc514`.
//
// The Manage pages, end to end (plan §5 S2.2d, D424): v3's `ManageController` — `index()` `:26-40`,
// `create()` `:42-63`, `confirmDelete()` `:65-80`, `act()` `:82-140`, `notFound()` `:142-146` — over
// `TaxonomyRepository` 441, `TagRepository` 134 and `ActivityLogger` 58.
//
// Two halves, because the two ledger rows this slice flips are of two kinds:
//
//   * the HTTP replay: every answer in `php-taxonomy.json`, byte for byte, plus the database v3 LEFT
//     behind (`final`) — locations, categories, the two item columns and every `activity` row;
//   * the repository tests: `tests/Modules/Taxonomy/TaxonomyTest.php` (6 methods / 4 providers) and
//     `tests/Modules/Taxonomy/WriteFailureTest.php` (8 methods / 8 providers), method by method.
//
// The oracle is `php-taxonomy.json`, produced by `v4/scripts/gen-taxonomy-fixture.sh` from the running
// app with `APOTHEKE_CLOCK=2026-06-15 09:00:00`. The only normalisation is the session's CSRF token
// (`<csrf>`, and the VIEWER's token too — that page prints its own session's) and the version the
// footer prints (`<version>`).
//
// The capture is a SEQUENCE: the POSTs create, rename, set a default, move and delete, so each case
// replays the recorded requests up to its own answer, in the fixture's order. Nothing about a request
// is retyped here — the fixture's own `request` object says what to send.
//
// v3's pages also carry `Pragma: no-cache` and the 1981 `Expires` (PHP's session cache limiter). v4 has
// never emitted them on any page (D361), so they are recorded in the fixture and not asserted.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { ActivityLogger } from "../../src/activity/logger";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { UserError } from "../../src/auth/users";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import type { Sql } from "../../src/db/sql";
import { statement } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { hashPassword } from "../../src/platform/passwords";
import { APP_VERSION } from "../../src/platform/version";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import {
	all as allOf,
	create,
	createUnder,
	defaultId,
	find,
	fromSegment,
	get,
	kindConfig,
	locationPath,
	noneCount,
	removeEntry,
	rename,
	setDefault,
	setParent,
	subtreeIds,
} from "../../src/taxonomy/repo";
import { forItem, inUse, set as setTags } from "../../src/taxonomy/tags";
import fixture from "../fixtures/php-taxonomy.json";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";
/** The admin session's token; the viewer's is a different session's and a different value. */
const CSRF = "0123456789abcdef".repeat(4);
const VIEWER_CSRF = "fedcba9876543210".repeat(4);
/** The clock the capture ran at, in the app's stored form. */
const CLOCK = "2026-06-15 09:00:00";

interface CapturedAnswer {
	readonly path: string;
	readonly method: string;
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly contentType: string;
	readonly cacheControl: string;
	readonly pragma?: string;
	readonly expires?: string;
	readonly body: string;
	readonly bodySha256: string;
	readonly bodyLength: number;
	readonly request: {
		readonly method: string;
		readonly path: string;
		readonly form: ReadonlyArray<readonly [string, string]> | null;
		readonly json: boolean;
		readonly setup: string | null;
		readonly who: "admin" | "viewer" | "anon";
		readonly csrf: boolean;
	};
}

const ANSWERS = fixture.answers as unknown as Readonly<Record<string, CapturedAnswer>>;
/** The capture's own order: the sequence the POSTs make load-bearing. */
const ORDER = Object.keys(ANSWERS);
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, SettingValue>>;
const ENVIRONMENT = fixture.environment as unknown as {
	readonly publicBase: string;
	readonly clock: string;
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
};
const FINAL = fixture.final as unknown as {
	readonly locations: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly categories: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly items: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly activity: ReadonlyArray<Readonly<Record<string, unknown>>>;
};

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
	appClock: ENVIRONMENT.clock,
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
	const from = Math.max(0, at - 160);
	throw new Error(
		`${label}: first difference at ${at} of ${want.length}\n` +
			`  want: ${JSON.stringify(want.slice(from, at + 160))}\n` +
			`  got:  ${JSON.stringify(received.slice(from, at + 160))}`,
	);
};

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.2d-taxonomy-${n}`)) as unknown as InstallationStub,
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
		{ sql: "DELETE FROM activity" },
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

/** The built-in roles, the admin the capture signed in as, and the viewer it signed in as second. */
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
	readonly last: Routed;
}

/**
 * Replay the capture's requests up to and including `state`, from a fresh install, and answer that
 * answer's response. Every request is the fixture's own: the method, path, fields, JSON arm, session,
 * token and any setting stored first.
 */
const replayThrough = async (state: string): Promise<Played> => {
	const sql = fresh();
	await runMigrations(sql);
	await seedSettings(sql);
	await seedDataset(sql);
	await seedUsers(sql);
	const cookie = await sessionCookie(sql, "admin", CSRF);
	const viewerCookie = await sessionCookie(sql, "viewer", VIEWER_CSRF);
	let last: Routed | null = null;
	for (const name of ORDER) {
		const answer = ANSWERS[name];
		if (answer === undefined) {
			throw new Error(`php-taxonomy.json carries no ${name} answer`);
		}
		const request = answer.request;
		const who = request.who;
		const actorCookie = who === "admin" ? cookie : who === "viewer" ? viewerCookie : undefined;
		const actorToken = who === "viewer" ? VIEWER_CSRF : CSRF;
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
		last = await send(sql, request.path, {
			...(actorCookie === undefined ? {} : { cookie: actorCookie }),
			method: request.method,
			...(body === undefined ? {} : { body }),
			...(request.json ? { accept: "application/json" } : {}),
		});
		if (name === state) {
			return { sql, cookie, viewerCookie, last };
		}
	}
	throw new Error(`${state} is not in php-taxonomy.json`);
};

/** The fixture stores both sessions' tokens as `<csrf>`; this replay prints the one that sent it. */
const expected = (state: string): string => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-taxonomy.json carries no ${state} answer`);
	}
	const token = answer.request.who === "viewer" ? VIEWER_CSRF : CSRF;
	return answer.body.split("<csrf>").join(token);
};

/**
 * The 419 both POSTs answer without the token carries v3's CI4 `Cache-Control` set, where v4's CSRF
 * refusal answers exactly `no-store` — the divergence `test/http/refusal-cache.spec.ts` pins on
 * purpose (D136). Named here rather than absorbed: the status, the type and the bytes are still
 * compared; only that header is the known difference, and it is asserted to be `no-store`. The
 * permission filter's 403 is NOT one of these — that arm sends the same set v3 sends, which is why
 * `createViewer` is checked in full.
 */
const REFUSAL_CACHE = new Set(["createNoCsrf", "deleteNoCsrf"]);

/** The status, the content type, the cache control and the bytes of one captured answer. */
const check = (state: string, routed: Routed): void => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-taxonomy.json carries no ${state} answer`);
	}
	expect(routed.status, `${state} status`).toBe(answer.status);
	expect(routed.headers.get("content-type"), `${state} content-type`).toBe(answer.contentType);
	expect(routed.headers.get("cache-control"), `${state} cache-control`).toBe(
		REFUSAL_CACHE.has(state) ? "no-store" : answer.cacheControl,
	);
	same(routed.text, expected(state), state);
};

/** The Repository pair the taxonomy tests build: the repo's functions over one Sql and one clock. */
const history = (actor: string | null = "ada"): ActivityLogger => new ActivityLogger(() => actor, CLOCK);

/** An item row, the way `TaxonomyTest::item()` makes one. */
const item = async (sql: Sql, name: string, locationId: number | null): Promise<number> => {
	await sql.batch([
		{
			sql: "INSERT INTO items (name, location_id, quantity, favourite, notes, sort_key, search, created_at, updated_at) VALUES (?,?,1,0,'','x','x','2026-01-01 00:00:00','2026-01-01 00:00:00')",
			params: [name, locationId],
		},
	]);
	const rows = await sql.all(
		statement("SELECT id FROM items WHERE name = ? ORDER BY id DESC LIMIT 1", [name]),
	);
	return Number(rows[0]?.id ?? 0);
};

/**
 * A database with only the migrations: the repository tests' start. The schema seeds a first location,
 * category and item, and v3's tests create their own rows, so the six catalog tables are emptied —
 * exactly the set `seedDataset()` clears.
 */
const bare = async (): Promise<Sql> => {
	const sql = fresh();
	await runMigrations(sql);
	await sql.batch([
		{ sql: "DELETE FROM item_tags" },
		{ sql: "DELETE FROM tags" },
		{ sql: "DELETE FROM items" },
		{ sql: "DELETE FROM locations" },
		{ sql: "DELETE FROM categories" },
		{ sql: "DELETE FROM activity" },
	]);
	return sql;
};

beforeEach(() => {
	// Every case builds its own install; nothing is shared between them.
});

describe("the Manage pages", () => {
	it(
		"answers v3's bytes for the locations list, and HEAD answers the same headers",
		async () => {
			const page = await replayThrough("locationsIndex");
			check("locationsIndex", page.last);
			expect(page.last.text).toContain('id="loc-4"');
			expect(page.last.text).not.toContain("route.not_implemented");

			const head = await replayThrough("locationsHead");
			check("locationsHead", head.last);
			expect(head.last.text).toBe("");
			for (const [name, value] of Object.entries(ANSWERS.locationsIndex?.headers ?? {})) {
				if (name === "pragma" || name === "expires") {
					continue;
				}
				expect(head.last.headers.get(name), `HEAD ${name}`).toBe(value);
			}
		},
		SLOW_TEST_MS,
	);

	it(
		"answers v3's bytes for the categories list, which is the same page with the other kind's words",
		async () => {
			const page = await replayThrough("categoriesIndex");
			check("categoriesIndex", page.last);
			expect(page.last.text).toContain('id="cat-');
		},
		SLOW_TEST_MS,
	);

	it(
		"adds a name once: the same key in another case is found, and says so",
		async () => {
			for (const state of ["createOk", "createExists", "createSeedName"] as const) {
				const played = await replayThrough(state);
				check(state, played.last);
				expect(played.last.headers.get("location"), `${state} location`).toMatch(/#loc-\d+$/);
			}
			// The three answers name the SAME id: one row, found three times.
			const ids = (["createOk", "createExists", "createSeedName"] as const).map((state) => {
				const location = ANSWERS[state]?.headers.location ?? "";
				return location.slice(location.lastIndexOf("#loc-") + 5);
			});
			expect(ids[0]).toBe(ids[1]);
			expect(ids[2]).toBe(String(DATASET.locations.find((row) => row.name === "Garage")?.id));
		},
		SLOW_TEST_MS,
	);

	it(
		"refuses an empty name on the page at 422, and adds under a parent with `createUnder`",
		async () => {
			const empty = await replayThrough("createEmpty");
			check("createEmpty", empty.last);
			expect(empty.last.text).toContain("Location name cannot be empty.");

			const under = await replayThrough("createUnder");
			check("createUnder", under.last);

			const missing = await replayThrough("createMissingParent");
			check("createMissingParent", missing.last);
			expect(missing.last.text).toContain("That parent location no longer exists.");

			const category = await replayThrough("createCategory");
			check("createCategory", category.last);
			// A category has no parent: the field is ignored, and the row is top-level by shape.
			const after = await replayThrough("categoriesAfterCreate");
			check("categoriesAfterCreate", after.last);
			expect(after.last.text).toContain("Garden");
		},
		SLOW_TEST_MS,
	);

	it(
		"answers the fetch arm with {ok:true, id, name, created}",
		async () => {
			for (const state of ["createJson", "createJsonExists"] as const) {
				const played = await replayThrough(state);
				check(state, played.last);
				const parsed = JSON.parse(played.last.text) as { ok: boolean; created: boolean };
				expect(parsed.ok).toBe(true);
				expect(parsed.created).toBe(state === "createJson");
			}
		},
		SLOW_TEST_MS,
	);

	it(
		"lists the new rows in natural order with their tree positions",
		async () => {
			const after = await replayThrough("locationsAfterCreate");
			check("locationsAfterCreate", after.last);
			expect(after.last.text).toContain("Basement");
			expect(after.last.text).toContain("Bin");
			expect(after.last.text).toContain('data-depth="2"');
		},
		SLOW_TEST_MS,
	);

	it(
		"renames, refuses a taken name at 422 carrying the stored spelling, and refuses an empty one",
		async () => {
			const ok = await replayThrough("renameOk");
			check("renameOk", ok.last);
			expect(ok.last.headers.get("location")).toContain("?done=renamed#loc-");

			const taken = await replayThrough("renameDuplicate");
			check("renameDuplicate", taken.last);
			expect(taken.last.text).toContain("A location called \u201cAttic\u201d already exists.");

			const empty = await replayThrough("renameEmpty");
			check("renameEmpty", empty.last);
			expect(empty.last.text).toContain("Location name cannot be empty.");
		},
		SLOW_TEST_MS,
	);

	it(
		"sets and clears the default without leaving two",
		async () => {
			const on = await replayThrough("defaultOn");
			check("defaultOn", on.last);
			const list = await replayThrough("locationsDefault");
			check("locationsDefault", list.last);
			// Exactly one row is the default: the badge appears once.
			expect(list.last.text.match(/<span class="badge">Default<\/span>/g) ?? []).toHaveLength(1);

			const off = await replayThrough("defaultOff");
			check("defaultOff", off.last);
			const none = await replayThrough("defaultNoField");
			check("defaultNoField", none.last);
			expect(none.last.headers.get("location")).toContain("?done=default#");
		},
		SLOW_TEST_MS,
	);

	it(
		"moves a location, answers a cycle and a missing parent at 422, and a bad value on the error page",
		async () => {
			const ok = await replayThrough("parentOk");
			check("parentOk", ok.last);
			const json = await replayThrough("parentJson");
			check("parentJson", json.last);
			expect(JSON.parse(json.last.text)).toEqual({ ok: true, path: "Pantry" });
			for (const state of ["parentCycle", "parentSelf"] as const) {
				const played = await replayThrough(state);
				check(state, played.last);
				expect(played.last.text).toContain(
					"A location cannot be put inside itself or one of its own sub-locations.",
				);
			}
			const missing = await replayThrough("parentMissing");
			check("parentMissing", missing.last);
			expect(missing.last.text).toContain("That parent location no longer exists.");
			// Thrown before the try: the exception handler's page, not the list's.
			const bad = await replayThrough("parentBadValue");
			check("parentBadValue", bad.last);
			expect(bad.last.text).toContain("Pick a location.");
			const category = await replayThrough("categoryParentAct");
			check("categoryParentAct", category.last);
			expect(category.last.text).toContain("Page not found.");
		},
		SLOW_TEST_MS,
	);

	it(
		"confirms a delete with what will move, and names the sub-locations and the parent",
		async () => {
			const shelf = await replayThrough("confirmDeleteShelf");
			check("confirmDeleteShelf", shelf.last);
			expect(shelf.last.text).toContain("sub-location");
			expect(shelf.last.text).toContain(" into \u201cGarage\u201d");

			const category = await replayThrough("confirmDeleteCategory");
			check("confirmDeleteCategory", category.last);

			const head = await replayThrough("confirmDeleteHead");
			check("confirmDeleteHead", head.last);
			expect(head.last.text).toBe("");
		},
		SLOW_TEST_MS,
	);

	it(
		"asks before deleting a location that holds items, then moves them and logs each one",
		async () => {
			const ask = await replayThrough("deleteAsk");
			check("deleteAsk", ask.last);
			expect(ask.last.headers.get("location")).toMatch(/^\/locations\/\d+\/delete$/);

			const moved = await replayThrough("deleteMove");
			check("deleteMove", moved.last);
			expect(moved.last.headers.get("location")).toBe("/locations?done=deleted");
		},
		SLOW_TEST_MS,
	);

	it(
		"leaves the database v3 left: the moves, the unassignment and every activity row",
		async () => {
			// The last captured answer is the CSRF refusal; replay the whole sequence to its end.
			const played = await replayThrough("deleteNoCsrf");
			const rows = async (sql: string): Promise<ReadonlyArray<Readonly<Record<string, unknown>>>> =>
				await played.sql.all(statement(sql));
			const locations = await rows(
				"SELECT id, name, name_key, sort_key, is_default, parent_id FROM locations ORDER BY id",
			);
			expect(locations.map((row) => ({ ...row }))).toEqual(FINAL.locations.map((row) => ({ ...row })));
			const categories = await rows(
				"SELECT id, name, name_key, sort_key, is_default FROM categories ORDER BY id",
			);
			expect(categories.map((row) => ({ ...row }))).toEqual(FINAL.categories.map((row) => ({ ...row })));
			const items = await rows("SELECT id, name, location_id, category_id FROM items ORDER BY id");
			expect(items.map((row) => ({ ...row }))).toEqual(FINAL.items.map((row) => ({ ...row })));
			const activity = await rows(
				"SELECT item_id, item_name, action, details, actor FROM activity ORDER BY id",
			);
			expect(activity.map((row) => ({ ...row }))).toEqual(FINAL.activity.map((row) => ({ ...row })));
		},
		SLOW_TEST_MS,
	);

	it(
		"refuses a bad move target on the error page, and unassigns a category's items",
		async () => {
			const bad = await replayThrough("deleteBadTarget");
			check("deleteBadTarget", bad.last);
			expect(bad.last.text).toContain("Pick another location to move the items to.");

			const unassign = await replayThrough("deleteUnassign");
			check("deleteUnassign", unassign.last);
			expect(unassign.last.headers.get("location")).toBe("/categories?done=deleted");

			// What the unassign left: no item carries the deleted category.
			const played = await replayThrough("categoriesAfterDelete");
			check("categoriesAfterDelete", played.last);
			const rows = await played.sql.all(
				statement("SELECT COUNT(*) AS n FROM items WHERE category_id IS NOT NULL"),
			);
			expect(Number(rows[0]?.n ?? -1)).toBe(FINAL.items.filter((row) => row.category_id !== null).length);
		},
		SLOW_TEST_MS,
	);

	it(
		"deletes an empty entry on a bare POST and rethrows a missing one as the error page",
		async () => {
			const empty = await replayThrough("deleteEmptyEntry");
			check("deleteEmptyEntry", empty.last);
			const missing = await replayThrough("actNotFound");
			check("actNotFound", missing.last);
			expect(missing.last.text).toContain("Location not found.");
		},
		SLOW_TEST_MS,
	);

	it(
		"answers the four notFound rows: the entry must exist, then `Page not found.`",
		async () => {
			for (const state of [
				"notFoundGetRename",
				"notFoundGetBare",
				"notFoundCategoryBare",
				"notFoundPostBare",
			] as const) {
				const played = await replayThrough(state);
				check(state, played.last);
				expect(played.last.text, state).toContain("Page not found.");
			}
			// A missing id is a different sentence, from `entry()` before `notFound()`'s own throw.
			const missing = await replayThrough("notFoundMissing");
			check("notFoundMissing", missing.last);
			expect(missing.last.text).toContain("Location not found.");
		},
		SLOW_TEST_MS,
	);

	it(
		"lets a viewer read and refuses its POST, and answers 419 without the token",
		async () => {
			const viewer = await replayThrough("locationsViewer");
			check("locationsViewer", viewer.last);
			const post = await replayThrough("createViewer");
			check("createViewer", post.last);
			for (const state of ["createNoCsrf", "deleteNoCsrf"] as const) {
				const played = await replayThrough(state);
				check(state, played.last);
			}
			const out = await replayThrough("locationsSignedOut");
			check("locationsSignedOut", out.last);
			const outPost = await replayThrough("createSignedOut");
			check("createSignedOut", outPost.last);
		},
		SLOW_TEST_MS,
	);
});

describe("TaxonomyTest, method by method", () => {
	it("testKinds: the two segments, and no third", () => {
		// `Kind::fromSegment()` `:33-40`. `Kind::get('tag')` throwing is what the type does instead: the
		// union has two members, so there is no third argument to pass.
		expect(fromSegment("locations")).toBe("location");
		expect(fromSegment("categories")).toBe("category");
		expect(fromSegment("tags")).toBeNull();
		const t = kindConfig("location");
		expect([t.table, t.col, t.path, t.param]).toEqual(["locations", "location_id", "/locations", "loc"]);
	});

	it("testNatkeyPadsNumbers: `Box 2` sorts before `Box 10`", async () => {
		const sql = await bare();
		await create(sql, "location", "Box 2", CLOCK);
		await create(sql, "location", "Box 10", CLOCK);
		const names = (await allOf(sql, "location")).map((row) => row.name);
		expect(names).toEqual(["Box 2", "Box 10"]);
	});

	it(
		"testCreateFindRenameAndDefault: one row per key, natural order, only one default",
		async () => {
			const sql = await bare();
			const box = await create(sql, "location", "  Box\t 2 ", CLOCK);
			expect({ name: box.name, created: box.created }).toEqual({ name: "Box 2", created: true });
			expect(await create(sql, "location", "BOX 2", CLOCK)).toEqual({
				id: box.id,
				name: "Box 2",
				created: false,
			});
			const rows = await sql.all(
				statement("SELECT name_key, sort_key, created_at FROM locations WHERE id = ?", [box.id]),
			);
			expect(rows[0]).toEqual({
				name_key: "box 2",
				sort_key: "box 000000000002",
				created_at: CLOCK,
			});
			expect((await find(sql, "location", "box 2"))?.id).toBe(box.id);

			const tools = (await create(sql, "category", "Tools", CLOCK)).id;
			const food = (await create(sql, "category", "Food", CLOCK)).id;
			expect((await allOf(sql, "category")).map((row) => row.name)).toEqual(["Food", "Tools"]);

			await expect(rename(sql, "category", tools, "food")).rejects.toThrow(
				"A category called \u201cFood\u201d already exists.",
			);
			await rename(sql, "category", tools, "TOOLS");
			expect((await get(sql, "category", tools))?.name).toBe("TOOLS");
			await expect(create(sql, "category", " \t ", CLOCK)).rejects.toThrow("Category name cannot be empty.");

			expect(await defaultId(sql, "category")).toBeNull();
			await setDefault(sql, "category", tools, true);
			await setDefault(sql, "category", food, true);
			expect(await defaultId(sql, "category")).toBe(food);
			await setDefault(sql, "category", tools, false);
			expect(await defaultId(sql, "category")).toBe(food);
			await setDefault(sql, "category", food, false);
			expect(await defaultId(sql, "category")).toBeNull();
		},
		SLOW_TEST_MS,
	);

	it(
		"testTheTreeAndMoves: depth, paths, subtree ids, the refusals, and the rolled-back too-deep add",
		async () => {
			const sql = await bare();
			const garage = (await create(sql, "location", "Garage", CLOCK)).id;
			const shelf = (await createUnder(sql, "location", "Shelf", garage, CLOCK)).id;
			const box = (await createUnder(sql, "location", "Box", shelf, CLOCK)).id;
			await item(sql, "Hammer", box);
			await item(sql, "Saw", garage);
			expect((await allOf(sql, "location")).map((l) => [l.id, l.depth, l.path, l.total])).toEqual([
				[garage, 0, "Garage", 2],
				[shelf, 1, "Garage \u203a Shelf", 1],
				[box, 2, "Garage \u203a Shelf \u203a Box", 1],
			]);
			expect(await locationPath(sql, shelf)).toBe("Garage \u203a Shelf");
			expect(await locationPath(sql, 999)).toBe("");
			expect(await subtreeIds(sql, garage)).toEqual([garage, shelf, box]);

			expect(await setParent(sql, shelf, garage)).toBe(false);
			const cycle = "A location cannot be put inside itself or one of its own sub-locations.";
			for (const [id, parent, message] of [
				[garage, box, cycle],
				[garage, garage, cycle],
				[garage, 999, "That parent location no longer exists."],
				[999, null, "Location not found."],
			] as const) {
				await expect(setParent(sql, id, parent)).rejects.toThrow(message);
			}

			let parent = box;
			for (let i = 3; i <= 6; i += 1) {
				parent = (await createUnder(sql, "location", `L${i}`, parent, CLOCK)).id;
			}
			await expect(createUnder(sql, "location", "Too deep", parent, CLOCK)).rejects.toThrow(
				"Locations can be nested at most 6 levels deep.",
			);
			expect(await find(sql, "location", "Too deep")).toBeNull();

			expect(await setParent(sql, shelf, null)).toBe(true);
			expect((await allOf(sql, "location"))[1]?.depth).toBe(0);
		},
		SLOW_TEST_MS,
	);

	it(
		"testDeleteMovesItemsAndSubLocationsAndLogsThem: both activity shapes, and a missing entry",
		async () => {
			const sql = await bare();
			const garage = (await create(sql, "location", "Garage", CLOCK)).id;
			const shelf = (await createUnder(sql, "location", "Shelf", garage, CLOCK)).id;
			const box = (await createUnder(sql, "location", "Box", shelf, CLOCK)).id;
			const attic = (await create(sql, "location", "Attic", CLOCK)).id;
			const hammer = await item(sql, "Hammer", shelf);
			await item(sql, "Saw", garage);
			await item(sql, "Loose", null);
			expect(await noneCount(sql, "location")).toBe(1);
			expect(await noneCount(sql, "category")).toBe(3);
			expect((await get(sql, "location", shelf))?.n).toBe(1);

			expect(await removeEntry(sql, "location", shelf, attic, history())).toBe(1);
			expect(await get(sql, "location", shelf)).toBeNull();
			const boxRow = await sql.all(statement("SELECT parent_id FROM locations WHERE id = ?", [box]));
			expect(Number(boxRow[0]?.parent_id)).toBe(garage);
			const itemRow = await sql.all(statement("SELECT location_id FROM items WHERE id = ?", [hammer]));
			expect(Number(itemRow[0]?.location_id)).toBe(attic);
			const log = await sql.all(statement("SELECT item_id, item_name, action, details, actor FROM activity"));
			expect(log).toHaveLength(1);
			expect(log[0]).toEqual({
				item_id: hammer,
				item_name: "Hammer",
				action: "moved",
				details: '{"from":"Shelf","to":"Attic","reason":"location deleted"}',
				actor: "ada",
			});

			const tools = (await create(sql, "category", "Tools & \u201cCo\u201d", CLOCK)).id;
			await sql.batch([statement("UPDATE items SET category_id = ? WHERE id = ?", [tools, hammer])]);
			expect(await removeEntry(sql, "category", tools, null, history(null))).toBe(1);
			const last = await sql.all(
				statement("SELECT action, details, actor FROM activity ORDER BY id DESC LIMIT 1"),
			);
			expect(last[0]).toEqual({
				action: "edited",
				details: '{"changes":{"category":["Tools & \u201cCo\u201d",""]},"reason":"category deleted"}',
				actor: null,
			});
			expect(await removeEntry(sql, "location", attic + 100, null, history())).toBe(0);
		},
		SLOW_TEST_MS,
	);

	it(
		"testTags: natural order, the first spelling kept, counts, and unused tags dropped",
		async () => {
			const sql = await bare();
			const a = await item(sql, "A", null);
			const b = await item(sql, "B", null);
			await setTags(sql, a, ["blue 10", "blue 2", "Red"], CLOCK);
			await setTags(sql, b, ["red"], CLOCK);
			expect((await forItem(sql, a)).map((t) => t.name)).toEqual(["blue 2", "blue 10", "Red"]);
			expect((await inUse(sql)).map((t) => [t.name, t.n])).toEqual([
				["blue 2", 1],
				["blue 10", 1],
				["Red", 2],
			]);
			await setTags(sql, a, [], CLOCK);
			expect(await forItem(sql, a)).toEqual([]);
			expect((await inUse(sql)).map((t) => t.name)).toEqual(["Red"]);
			const counted = await sql.all(statement("SELECT COUNT(*) AS n FROM tags"));
			expect(Number(counted[0]?.n)).toBe(1);
		},
		SLOW_TEST_MS,
	);
});

describe("WriteFailureTest, method by method", () => {
	/** `failOn()`: make every $op on $table raise, as a broken disk or a constraint would. */
	const failOn = async (sql: Sql, table: string, op: string): Promise<void> => {
		await sql.batch([
			statement(
				`CREATE TRIGGER apotheke_test_fail BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT, 'test failure'); END`,
			),
		]);
	};
	const dropFailure = async (sql: Sql): Promise<void> => {
		await sql.batch([statement("DROP TRIGGER apotheke_test_fail")]);
	};
	const TABLES = ["locations", "categories", "items", "activity", "tags", "item_tags"] as const;
	const snapshot = async (sql: Sql): Promise<Record<string, unknown>> => {
		const out: Record<string, unknown> = {};
		for (const table of TABLES) {
			const order = table === "item_tags" ? "tag_id" : "id";
			out[table] = await sql.all(statement(`SELECT * FROM ${table} ORDER BY ${order}`));
		}
		return out;
	};

	it(
		"testAFailedAddChangesNothing",
		async () => {
			const sql = await bare();
			const garage = (await create(sql, "location", "Garage", CLOCK)).id;
			const before = await snapshot(sql);
			await failOn(sql, "locations", "INSERT");
			await expect(create(sql, "location", "Box", CLOCK)).rejects.toThrow();
			await expect(createUnder(sql, "location", "Box", garage, CLOCK)).rejects.toThrow();
			expect(await snapshot(sql)).toEqual(before);
		},
		SLOW_TEST_MS,
	);

	it(
		"testAFailedRenameOrDefaultChangesNothing",
		async () => {
			const sql = await bare();
			const tools = (await create(sql, "category", "Tools", CLOCK)).id;
			const food = (await create(sql, "category", "Food", CLOCK)).id;
			await setDefault(sql, "category", tools, true);
			const before = await snapshot(sql);
			await failOn(sql, "categories", "UPDATE");
			await expect(rename(sql, "category", tools, "Gear")).rejects.toThrow();
			await expect(setDefault(sql, "category", food, true)).rejects.toThrow();
			await expect(setDefault(sql, "category", tools, false)).rejects.toThrow();
			expect(await snapshot(sql)).toEqual(before);
		},
		SLOW_TEST_MS,
	);

	it(
		"testAFailedMoveChangesNothing",
		async () => {
			const sql = await bare();
			const garage = (await create(sql, "location", "Garage", CLOCK)).id;
			const box = (await create(sql, "location", "Box", CLOCK)).id;
			const before = await snapshot(sql);
			await failOn(sql, "locations", "UPDATE");
			await expect(setParent(sql, box, garage)).rejects.toThrow();
			expect(await snapshot(sql)).toEqual(before);
		},
		SLOW_TEST_MS,
	);

	it.each([
		["items", "UPDATE"],
		["activity", "INSERT"],
		["locations", "UPDATE"],
		["locations", "DELETE"],
	] as const)(
		"testAFailedDeleteWithMoveChangesNothing: %s %s",
		async (table, op) => {
			const sql = await bare();
			const garage = (await create(sql, "location", "Garage", CLOCK)).id;
			const shelf = (await createUnder(sql, "location", "Shelf", garage, CLOCK)).id;
			await createUnder(sql, "location", "Box", shelf, CLOCK);
			const attic = (await create(sql, "location", "Attic", CLOCK)).id;
			await item(sql, "Hammer", shelf);
			await item(sql, "Saw", shelf);
			const before = await snapshot(sql);
			await failOn(sql, table, op);
			await expect(removeEntry(sql, "location", shelf, attic, history())).rejects.toThrow();
			expect(await snapshot(sql)).toEqual(before);
			// The failure is cleared: the next write on this connection works.
			await dropFailure(sql);
			expect(await removeEntry(sql, "location", shelf, attic, history())).toBe(2);
			const logged = await sql.all(statement("SELECT COUNT(*) AS n FROM activity"));
			expect(Number(logged[0]?.n)).toBe(2);
		},
		SLOW_TEST_MS,
	);

	it(
		"testAFailedHistoryInsertThrows",
		async () => {
			const sql = await bare();
			await failOn(sql, "activity", "INSERT");
			await expect(
				history().log(sql, { itemId: 1, itemName: "Hammer", action: "moved", details: {} }),
			).rejects.toThrow();
			const counted = await sql.all(statement("SELECT COUNT(*) AS n FROM activity"));
			expect(Number(counted[0]?.n)).toBe(0);
		},
		SLOW_TEST_MS,
	);

	it.each([
		["tags", "INSERT"],
		["item_tags", "INSERT"],
		["item_tags", "DELETE"],
		["tags", "DELETE"],
	] as const)(
		"testAFailedTagSetChangesNothing: %s %s",
		async (table, op) => {
			const sql = await bare();
			const a = await item(sql, "A", null);
			await setTags(sql, a, ["red", "old"], CLOCK);
			const before = await snapshot(sql);
			await failOn(sql, table, op);
			await expect(setTags(sql, a, ["red", "blue"], CLOCK)).rejects.toThrow();
			expect(await snapshot(sql)).toEqual(before);
		},
		SLOW_TEST_MS,
	);

	it(
		"testATransactionWithAnUncheckedFailureRollsBack",
		async () => {
			const sql = await bare();
			const before = await snapshot(sql);
			await failOn(sql, "categories", "INSERT");
			await expect(
				sql.batch([
					statement(
						"INSERT INTO locations (name, name_key, sort_key, created_at) VALUES ('Garage','garage','garage','2026-01-01 00:00:00')",
					),
					statement(
						"INSERT INTO categories (name, name_key, sort_key, created_at) VALUES ('Tools','tools','tools','2026-01-01 00:00:00')",
					),
				]),
			).rejects.toThrow();
			expect(await snapshot(sql)).toEqual(before);
		},
		SLOW_TEST_MS,
	);

	it(
		"testAFailedReadThrows",
		async () => {
			const sql = await bare();
			await expect(sql.all(statement("SELECT nope FROM no_such_table"))).rejects.toThrow();
		},
		SLOW_TEST_MS,
	);

	it("a refusal carries its status, which the pages answer with", async () => {
		// `UserError` is v3's `UserError` with `getCode()` typed: every refusal the repository throws
		// names the status its controller answers, so a missing entry is a 404 everywhere.
		const sql = await bare();
		await expect(setParent(sql, 999, null)).rejects.toBeInstanceOf(UserError);
	});

	it(
		"keeps a create's `created` honest when the row already existed",
		async () => {
			const sql = await bare();
			const first = await create(sql, "location", "Garage", CLOCK);
			const again = await create(sql, "location", "garage", CLOCK);
			expect(first.created).toBe(true);
			expect(again).toEqual({ id: first.id, name: "Garage", created: false });
		},
		SLOW_TEST_MS,
	);
});
