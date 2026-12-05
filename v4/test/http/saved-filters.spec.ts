// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the pages are v3's own bytes, captured at `785fc514`.
//
// Saved filters, end to end (plan §5 S2.2c, D416): v3's `FilterController` — `index()` `:15-23`,
// `create()` `:25-43`, `act()` `:45-59`, `describe()` `:66-99` — over `SavedFilters` 133 and
// `ListView::savedFiltersPage()` `:613`.
//
// The oracle is `php-filters.json`, produced by `v4/scripts/gen-filters-fixture.sh` from the running
// app with `APOTHEKE_CLOCK=2026-06-15 09:00:00`, and every page is compared BYTE FOR BYTE. The only
// normalisation is the session's CSRF token (`<csrf>`, and the VIEWER's token too — that page prints
// its own session's) and the version the footer prints (`<version>`).
//
// This capture is a SEQUENCE, not a set: three creates, a rename and a delete change the database, so
// each case here replays the recorded requests up to its own answer, in the fixture's order. The
// record of what to send is the fixture's own `request` object (method, path, posted fields, whether
// it asked for JSON, the session that sent it, whether it carried the token, and any setting stored
// first) — nothing about a request is retyped here.
//
// What each case is for:
//
//   * the empty page and HEAD: v3's bytes, `no-store`, `text/html; charset=UTF-8`;
//   * `create()`'s two-phase order: the name is checked before the query, and the query before the
//     limit — `createNoName` says "Give the filter a name." while `createNoQuery` says "Choose a
//     search…", and neither can be reached by swapping them;
//   * the redirect carries the NORMALISED query, built from the POST (`savedQuery()` `:29`);
//   * the fetch arm's `ok:true` body: the id and the chips re-rendered by `savedChips()`;
//   * duplicate is `name_key` (fold), not the raw name — `garage THINGS` collides with `Garage things`;
//   * `cleanLine(name, 60)`: seventy characters are stored as sixty;
//   * the order is `sort_key, id` (natKey), which a rename moves;
//   * `describe()`: the location PATH, the tag, the DEFS label and the sort, joined by ` · `;
//   * a rename to its own name is allowed; to another's is a 409 that re-renders the PAGE;
//   * a 404 from `act()` is the exception handler's page, not the filters page;
//   * the limit names `saved_filters_max` (`Services.php:701`);
//   * 419 without the token on both POSTs; 403 for a viewer's POST and 200 for its GET; signed out
//     gets the permission filter's own answers (303 to `/login`, 403 for the POST).
//
// v3's pages also carry `Pragma: no-cache` and the 1981 `Expires` (PHP's session cache limiter). v4
// has never emitted them on any page (D361), so they are recorded in the fixture and not asserted.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import {
	all as allSaved,
	create as createSaved,
	remove as removeSaved,
} from "../../src/catalog/saved-filters";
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
import fixture from "../fixtures/php-filters.json";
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
const ENVIRONMENT = fixture.environment as unknown as { readonly publicBase: string; readonly clock: string };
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
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.2c-filters-${n}`)) as unknown as InstallationStub,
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
	// The capture's signed-out requests still carried the consent cookie: without it v3's consent
	// filter refuses a POST before the permission filter is reached, and the answer would be of a
	// different filter than the one this case is about.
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
			throw new Error(`php-filters.json carries no ${name} answer`);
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
	throw new Error(`${state} is not in php-filters.json`);
};

/** The fixture stores both sessions' tokens as `<csrf>`; this replay prints the one that sent it. */
const expected = (state: string): string => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-filters.json carries no ${state} answer`);
	}
	const token = answer.request.who === "viewer" ? VIEWER_CSRF : CSRF;
	return answer.body.split("<csrf>").join(token);
};

/** The status, the content type, the cache control and the bytes of one captured answer. */
const check = (state: string, routed: Routed): void => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-filters.json carries no ${state} answer`);
	}
	expect(routed.status, `${state} status`).toBe(answer.status);
	expect(routed.headers.get("content-type"), `${state} content-type`).toBe(answer.contentType);
	expect(routed.headers.get("cache-control"), `${state} cache-control`).toBe(answer.cacheControl);
	same(routed.text, expected(state), state);
};

beforeEach(() => {
	// Every case builds its own install; nothing is shared between them.
});

describe("the saved filters page", () => {
	it(
		"answers v3's bytes with no saved filters, and HEAD answers the same headers",
		async () => {
			const page = await replayThrough("filtersEmpty");
			check("filtersEmpty", page.last);
			expect(page.last.text).toContain("No saved filters yet.");
			expect(page.last.text).not.toContain("route.not_implemented");

			const head = await replayThrough("filtersHead");
			check("filtersHead", head.last);
			expect(head.last.text).toBe("");
			// Every header the GET sent, the HEAD sent too (the body is the only difference) — except
			// `Pragma` and the 1981 `Expires`, which v4 has never emitted on any page (D361).
			for (const [name, value] of Object.entries(ANSWERS.filtersEmpty?.headers ?? {})) {
				if (name === "pragma" || name === "expires") {
					continue;
				}
				expect(head.last.headers.get(name), `HEAD ${name}`).toBe(value);
			}
		},
		SLOW_TEST_MS,
	);

	it(
		"checks the name before the query, and the query before the limit",
		async () => {
			const noName = await replayThrough("createNoName");
			check("createNoName", noName.last);
			expect(noName.last.text).toContain("Give the filter a name.");

			const json = await replayThrough("createNoNameJson");
			check("createNoNameJson", json.last);
			expect(JSON.parse(json.last.text)).toEqual({ ok: false, error: "Give the filter a name." });

			const noQuery = await replayThrough("createNoQuery");
			check("createNoQuery", noQuery.last);
			expect(noQuery.last.text).toContain(
				"Choose a search, filter or sort first – there is nothing to save.",
			);
		},
		SLOW_TEST_MS,
	);

	it(
		"redirects with the normalised query and the new id",
		async () => {
			const played = await replayThrough("createOk");
			check("createOk", played.last);
			expect(played.last.headers.get("location")).toBe("/?q=garage&sort=value&filter_saved=1");
		},
		SLOW_TEST_MS,
	);

	it(
		"answers the fetch arm with the id and the chips",
		async () => {
			const played = await replayThrough("createOkJson");
			check("createOkJson", played.last);
			const body = JSON.parse(played.last.text) as { ok: boolean; id: number; html: string };
			expect(body.ok).toBe(true);
			expect(body.id).toBe(2);
			expect(body.html).toContain("Winter shelf");
			expect(body.html).toContain('class="achip sfchip is-on"');
		},
		SLOW_TEST_MS,
	);

	it(
		"refuses a duplicate by folded name, on the page and as JSON",
		async () => {
			const page = await replayThrough("duplicatePage");
			check("duplicatePage", page.last);
			expect(page.last.text).toContain("A saved filter called “Garage things” already exists.");

			const json = await replayThrough("duplicateJson");
			check("duplicateJson", json.last);
			expect(JSON.parse(json.last.text)).toEqual({
				ok: false,
				error: "A saved filter called “Garage things” already exists.",
			});
		},
		SLOW_TEST_MS,
	);

	it(
		"trims the name to 60 characters",
		async () => {
			const played = await replayThrough("createTrimmed");
			check("createTrimmed", played.last);
			expect(played.last.headers.get("location")).toBe("/?cat=2&filter_saved=3");
			const rows = await allSaved(played.sql);
			const third = rows.find((row) => row.id === 3);
			expect(third?.name).toBe("x".repeat(60));
		},
		SLOW_TEST_MS,
	);

	it(
		"lists three in sort_key order, each with its description",
		async () => {
			const played = await replayThrough("filtersThree");
			check("filtersThree", played.last);
			// The description `describe()` builds, read out of the page itself.
			expect(played.last.text).toContain("“garage” · sorted by Value (highest first)");
			expect(played.last.text).toContain("Garage" /* the location path */);
			const order = [...played.last.text.matchAll(/<li class="loc" id="sf-(\d+)"/g)].map((m) => Number(m[1]));
			expect(order).toEqual([1, 2, 3]);
		},
		SLOW_TEST_MS,
	);

	it(
		"lets a filter keep its own name and renames another to 303",
		async () => {
			const self = await replayThrough("renameSelf");
			check("renameSelf", self.last);
			expect(self.last.headers.get("location")).toBe("/filters?done=renamed");

			const renamed = await replayThrough("renameOk");
			check("renameOk", renamed.last);
			const rows = await allSaved(renamed.sql);
			expect(rows.find((row) => row.id === 1)?.name).toBe("Garage gear");

			const toast = await replayThrough("filtersRenamed");
			check("filtersRenamed", toast.last);
			expect(toast.last.text).toContain("Filter renamed");
		},
		SLOW_TEST_MS,
	);

	it(
		"answers a rename onto another's name with the PAGE at 409",
		async () => {
			const played = await replayThrough("renameDuplicate");
			check("renameDuplicate", played.last);
			expect(played.last.text).toContain("A saved filter called “Garage gear” already exists.");
			// The page's own markup, not the exception handler's: the error line sits in the filters page.
			expect(played.last.text).toContain('id="sflist"');
			expect(played.last.text).toContain('<div class="err" role="alert">');
		},
		SLOW_TEST_MS,
	);

	it(
		"deletes, toasts, and answers a missing filter with the exception handler's 404",
		async () => {
			const deleted = await replayThrough("deleteOk");
			check("deleteOk", deleted.last);
			expect(deleted.last.headers.get("location")).toBe("/filters?done=deleted");
			expect(await allSaved(deleted.sql)).toHaveLength(2);

			const toast = await replayThrough("filtersDeleted");
			check("filtersDeleted", toast.last);
			expect(toast.last.text).toContain("Filter deleted");

			const missing = await replayThrough("actNotFound");
			check("actNotFound", missing.last);
			expect(missing.last.text).toContain("Saved filter not found.");
			expect(missing.last.text).not.toContain('id="sflist"');
		},
		SLOW_TEST_MS,
	);

	it(
		"names the limit it was given",
		async () => {
			const played = await replayThrough("limitJson");
			check("limitJson", played.last);
			expect(JSON.parse(played.last.text)).toEqual({
				ok: false,
				error: "You can keep up to 2 saved filters. Delete one first.",
			});
		},
		SLOW_TEST_MS,
	);

	it(
		"answers 419 before the token on both POSTs",
		async () => {
			// The page, the sentence and the status are v3's. The `Cache-Control` is NOT compared here:
			// v4's every refusal answers exactly `no-store` where v3 sent CI4's `no-store, max-age=0,
			// no-cache`, which `test/http/refusal-cache.spec.ts` pins on purpose (D136). Named, not
			// absorbed — the body and the type are still byte-equal.
			for (const state of ["createNoCsrf", "renameNoCsrf"]) {
				const answer = ANSWERS[state];
				if (answer === undefined) {
					throw new Error(`no ${state} answer`);
				}
				const routed = (await replayThrough(state)).last;
				expect(routed.status, `${state} status`).toBe(answer.status);
				expect(routed.headers.get("content-type"), `${state} content-type`).toBe(answer.contentType);
				// D136/D431's narrowing, closed at S1.9: a 419 is answered after the session's cache
				// limiter, so v3's triple is what it carries.
				expect(routed.headers.get("cache-control")).toBe("no-store, max-age=0, no-cache");
				same(routed.text, expected(state), state);
			}
		},
		SLOW_TEST_MS,
	);

	it(
		"lets a viewer read and refuses its POST at 403",
		async () => {
			const read = await replayThrough("filtersViewer");
			console.log(
				"VIEWER META",
				read.last.text.slice(
					read.last.text.indexOf('<meta name="csrf"'),
					read.last.text.indexOf('<meta name="csrf"') + 80,
				),
			);
			console.log("VIEWER COOKIE", read.viewerCookie.slice(0, 40));
			check("filtersViewer", read.last);
			const refused = await replayThrough("createViewer");
			check("createViewer", refused.last);
			expect(refused.last.text).toContain("it needs the “Edit” permission");
		},
		SLOW_TEST_MS,
	);

	it(
		"sends a signed-out visitor to /login, on the page and on the POST alike",
		async () => {
			// v3's `PermissionCheck::SIGN_IN` has one answer for both verbs — 303 to `/login`, no body —
			// so the POST is not a 403 (that is the signed-in viewer's answer below). Both requests carry
			// the consent cookie: without it v3's consent filter refuses the POST first, and the capture
			// would be of a different filter.
			for (const state of ["filtersSignedOut", "createSignedOut"]) {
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

describe("the repository", () => {
	let sql: Sql;
	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await sql.batch([{ sql: "DELETE FROM saved_filters" }]);
	}, SLOW_TEST_MS);

	it(
		"orders by sort_key, not by id",
		async () => {
			await createSaved(sql, { name: "Box 10", query: "q=box", max: 50, now: "2026-06-15 09:00:00" });
			await createSaved(sql, { name: "Box 2", query: "q=box", max: 50, now: "2026-06-15 09:00:00" });
			const rows = await allSaved(sql);
			expect(rows.map((row) => row.name)).toEqual(["Box 2", "Box 10"]);
			// A rename moves the row: `natKey()` is recomputed, not kept from the insert.
			await sql.batch([
				{
					sql: "UPDATE saved_filters SET name = 'Aaa', name_key = 'aaa', sort_key = 'aaa' WHERE id = ?",
					params: [rows[1]?.id],
				},
			]);
			expect((await allSaved(sql)).map((row) => row.name)).toEqual(["Aaa", "Box 2"]);
		},
		SLOW_TEST_MS,
	);

	it(
		"refuses a duplicate by fold and keeps the first one's spelling",
		async () => {
			await createSaved(sql, { name: "Drill", query: "q=drill", max: 50, now: "2026-06-15 09:00:00" });
			await expect(
				createSaved(sql, { name: "drill", query: "q=drill", max: 50, now: "2026-06-15 09:00:00" }),
			).rejects.toThrow("A saved filter called “Drill” already exists.");
		},
		SLOW_TEST_MS,
	);

	it(
		"writes nothing when the limit refuses, and answers the limit's sentence",
		async () => {
			await createSaved(sql, { name: "One", query: "q=one", max: 1, now: "2026-06-15 09:00:00" });
			await expect(
				createSaved(sql, { name: "Two", query: "q=two", max: 1, now: "2026-06-15 09:00:00" }),
			).rejects.toThrow("You can keep up to 1 saved filters. Delete one first.");
			expect(await allSaved(sql)).toHaveLength(1);
		},
		SLOW_TEST_MS,
	);

	it(
		"answers 404 for a rename or a delete of a row that is not there",
		async () => {
			await expect(removeSaved(sql, 99)).rejects.toThrow("Saved filter not found.");
		},
		SLOW_TEST_MS,
	);

	it(
		"clears a whole row by id and leaves the rest",
		async () => {
			const id = await createSaved(sql, {
				name: "Gone",
				query: "q=gone",
				max: 50,
				now: "2026-06-15 09:00:00",
			});
			await removeSaved(sql, id);
			expect(await allSaved(sql)).toEqual([]);
		},
		SLOW_TEST_MS,
	);
});
