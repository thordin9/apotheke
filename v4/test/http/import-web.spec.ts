// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the pages are v3's own bytes, captured at `785fc514`.
//
// The CSV import's web seam end to end (plan §5 Phase 5 S5c-1, D496): v3's
// `ImportController::index()` `:29-50` and `::import()` `:53-91`, `ImportView::home()` `:48-80` and
// `::map()` `:90-145`, and the per-line engine — `commit()` `:904-922`, `commitRows()` `:462-529`,
// `errorLine()` `:532-536`, `hostedLine()` `:549-578`, `summary()` `:585-600`, `rowErrors()` `:948-951`,
// `summaryText()` `:954-974` and `row()`'s `$sim === null` half.
//
// The oracle is `php-import-web.json`, produced by `v4/scripts/gen-import-web-fixture.sh` from the
// running app at `APOTHEKE_CLOCK=2026-06-15 09:00:00`. Every answer is compared whole — status, every
// header, the `Set-Cookie` lines and the body bytes — after the repo's usual two normalisations (the
// session's CSRF token and the version the footer prints). The clock is NOT normalised: the pinned
// value is the stored form, so every `created_at` and the home page's "15 Jun 2026, 12:00" are v3's.
//
// The sequence is a SEQUENCE and its order is the point: the upload creates import 1, the previews
// and the two mapping refusals are answered against it, the commit without `skip_errors` is v3's 422
// and the one with it is the 303; then a second account uploads, previews and commits a clean file.
// The replay carries every cookie each answer sets (D480), so a handler that answers 303 without the
// state the next page reads fails on that page rather than on a header assertion.
//
// Last case: the TABLES. `final.json` is the database after the last answer, table for table, and the
// replay compares its own (items, item_tags, tags, locations, categories, activity, imports,
// import_rows) with it — the DoD's "the rows each answer leaves behind", which is what catches a
// marker written without its item or a loan whose history row went missing.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { fold, natKey } from "../../src/db/natural-key";
import { runSeeds } from "../../src/db/seed";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { loadConfig } from "../../src/platform/config";
import { APP_VERSION } from "../../src/platform/version";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import { readPageData } from "../../src/settings";
import fixture from "../fixtures/php-import-web.json";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { TEST_PAGE } from "../helpers/page";
import { resetSchema } from "../helpers/schema";

/** The clock the capture pinned (`APOTHEKE_CLOCK=2026-06-15 09:00:00`, the stored form). */
const CLOCK = "2026-06-15 09:00:00";
const NOW = Date.UTC(2026, 5, 15, 9, 0, 0) / 1000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "fixture-password";
const CSRF: Readonly<Record<string, string>> = {
	admin: "0123456789abcdef".repeat(4),
	ed: "bedcba9876543210".repeat(4),
	eli: "cedcba9876543210".repeat(4),
	vera: "dedcba9876543210".repeat(4),
	guest: "eedcba9876543210".repeat(4),
};

interface CapturedAnswer {
	readonly method: string;
	readonly path: string;
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly setCookie: readonly string[];
	readonly body: string;
	readonly bodySha256: string;
	readonly bodyLength: number;
	readonly request: {
		readonly form: ReadonlyArray<readonly [string, string]>;
		readonly who: string | null;
		readonly jar: string;
		readonly file: string | null;
	};
}

const ANSWERS = fixture.answers as unknown as Readonly<Record<string, CapturedAnswer>>;
const ORDER = Object.keys(ANSWERS);
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, string>>;
const FILES = fixture.files as unknown as Readonly<Record<string, string>>;
const FINAL = fixture.final as unknown as {
	readonly tables: Readonly<
		Record<
			string,
			{ readonly columns: readonly string[]; readonly rows: ReadonlyArray<Record<string, unknown>> }
		>
	>;
};
const APP = { ...loadConfig({}), appPassword: PASSWORD };

/**
 * The capture's tokens, normalised out the way the fixture's writer did it: every seeded token, and
 * one this request minted (a page that starts a session prints its own).
 */
const normalise = (text: string): string => {
	let out = text.split(`>v${APP_VERSION}<`).join("><version><");
	for (const token of Object.values(CSRF)) {
		out = out.split(token).join("<csrf>");
	}
	for (const match of text.matchAll(/<meta name="csrf" content="([^"]+)"/g)) {
		const token = match[1];
		if (token !== undefined && token !== "") {
			out = out.split(token).join("<csrf>");
		}
	}
	return out;
};

/** Byte equality with the FIRST difference named, not a 40 KB dump. */
const same = (rendered: string, want: string, label: string): void => {
	const received = normalise(rendered);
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
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s5c-1-import-${n}`)) as unknown as InstallationStub,
	);
};

/**
 * The captured install's settings and its starter catalogue: `spark apotheke:seed` is `runSeeds()`, and
 * the fixture's settings are applied over it as stored (their values are already the column's encoding).
 */
const seedSettings = async (sql: Sql): Promise<void> => {
	// The Durable Object's storage outlives a run, so the install is dropped first: a "fresh" that
	// is not fresh would skip the starter taxonomy and leave another run's rows in the comparison.
	await resetSchema(sql);
	const run = await runMigrations(sql, { now: CLOCK });
	await runSeeds(sql, { config: APP, now: CLOCK, fresh: run.fresh });
	for (const [name, value] of Object.entries(SETTINGS)) {
		await sql.batch([
			{ sql: "DELETE FROM settings WHERE name = ?", params: [name] },
			{
				sql: "INSERT INTO settings (name, value, updated_at) VALUES (?,?, '2026-06-15 09:00:00')",
				params: [name, value],
			},
		]);
	}
};

/**
 * `v4/scripts/imports-fixture-state.php catalogue`, row for row: the tag `camping` (the only one that
 * exists, so a row's `kitchen`/`gift`/`outdoor` are made) and item 1, `Mug` in Garage / Kitchen with
 * quantity 3 — the row one CSV line updates and another matches exactly.
 */
const seedCatalogue = async (sql: Sql): Promise<void> => {
	const at = "2026-01-02 10:00:00";
	const rows = await sql.all({
		sql: "SELECT id, name_key FROM locations UNION ALL SELECT id, name_key FROM categories",
	});
	void rows;
	const idOf = async (table: "locations" | "categories", name: string): Promise<number> => {
		const found = await sql.all({
			sql: `SELECT id FROM ${table} WHERE name_key = ?`,
			params: [fold(name)],
		});
		const row = found[0];
		if (row === undefined) {
			throw new Error(`the seed has no ${table} row named ${name}`);
		}
		return Number(row.id);
	};
	const garage = await idOf("locations", "Garage");
	const kitchen = await idOf("categories", "Kitchen");
	await sql.batch([
		{
			sql: "INSERT INTO tags (id, name, name_key, sort_key, created_at) VALUES (1,'camping',?,?,?)",
			params: [fold("camping"), natKey("camping"), at],
		},
		{
			sql: `INSERT INTO items (id, name, location_id, category_id, quantity, notes, image, search, created_at, updated_at, sort_key)
				VALUES (1,'Mug',?,?,3,'',NULL,?,?,?,?)`,
			params: [garage, kitchen, fold("Mug"), at, at, natKey("Mug")],
		},
	]);
};

const hashPasswordOf = async (password: string): Promise<string> => {
	const { hashPassword } = await import("../../src/platform/passwords");
	return hashPassword(password);
};

/** The built-in roles and the four accounts the capture signed in as. */
const seedUsers = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
	]);
	await sql.batch(
		ROLE_DEFAULTS.map(([key, name, perms]) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,1,'2026-06-15 00:00:00')",
			params: [key, name, permsJson(perms)],
		})),
	);
	for (const [username, role] of [
		["admin", "admin"],
		["ed", "editor"],
		["eli", "editor"],
		["vera", "viewer"],
	]) {
		await sql.batch([
			{
				sql: `INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
					VALUES (?,?,?,?,'active','2026-06-15 00:00:00','2026-06-15 09:00:00','')`,
				params: [username, username, await hashPasswordOf(PASSWORD), role],
			},
		]);
	}
};

/** `Ci4ImportHtmlScopeTest::asGuestWithImport()`'s two updates: guest browsing on, Import for a guest. */
const guestOn = async (sql: Sql, on: boolean): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM settings WHERE name = 'auth_guest_disabled'" },
		{
			sql: "INSERT INTO settings (name, value, updated_at) VALUES ('auth_guest_disabled', ?, '2026-06-15 09:00:00')",
			params: [on ? "false" : "true"],
		},
		{
			sql: "UPDATE roles SET perms = ? WHERE role_key = 'guest'",
			params: [on ? '["view","import"]' : '["view"]'],
		},
	]);
};

/** A session row and the cookie for it: an account's, or a consenting visitor's with no account. */
const sessionCookie = async (sql: Sql, username: string | null, csrf: string): Promise<string> => {
	let uid: number | null = null;
	let authEpoch = "";
	if (username !== null) {
		const rows = await sql.all({
			sql: "SELECT id, password_hash, session_epoch FROM users WHERE username_key = ?",
			params: [username],
		});
		const row = rows[0];
		if (row === undefined) {
			throw new Error(`no ${username} account`);
		}
		uid = Number(row.id);
		authEpoch = await sessionEpoch({
			id: uid,
			passwordHash: String(row.password_hash),
			sessionEpoch: String(row.session_epoch),
		});
	}
	const raw = crypto.getRandomValues(new Uint8Array(32));
	const sid = btoa(String.fromCharCode(...raw))
		.replace(/\+/g, "-")
		.replace(/\//g, ",")
		.replace(/=+$/, "");
	await writeSession(sql, {
		id: sid,
		values: { uid, authEpoch, csrf, lastActivity: NOW, signedInAt: uid === null ? 0 : NOW },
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

/** The config `index.ts` builds per request, from the rows the request can read. */
const configFor = async (sql: Sql, path: string, cookie: string): Promise<RouterConfig> => {
	const data = await readPageData(sql, APP, path, true, cookie);
	return {
		publicUrl: "",
		https: false,
		hosted: false,
		maxUploadMb: 20,
		page: {
			...TEST_PAGE,
			appName: data.page.appName,
			tagline: data.page.tagline,
			theme: data.page.theme,
			accent: data.page.accent,
			csrf: "",
			consent: true,
			signInEnabled: data.page.signInEnabled,
		},
		login: { registrationOpen: data.registrationOpen, guestBrowsing: data.guestBrowsing },
		signInEnabled: data.signInEnabled,
		signInDeadlineMs: 0,
		appClock: CLOCK,
	};
};

const send = async (
	sql: Sql,
	answer: CapturedAnswer,
	cookie: string,
	minted: string | null = null,
): Promise<Routed> => {
	const headers = new Headers();
	headers.set("cookie", cookie);
	const method = answer.method;
	let body: BodyInit | undefined;
	if (method === "POST") {
		const form = new FormData();
		for (const [key, value] of answer.request.form) {
			form.append(key, value);
		}
		if (answer.request.who !== null) {
			// A visitor's token is the one the page it read minted; an account's is seeded above.
			form.append("csrf", answer.request.who === "guest" ? (minted ?? "") : (CSRF[answer.request.who] ?? ""));
		}
		if (answer.request.file !== null) {
			const content = FILES[answer.request.file] ?? "";
			form.append("csv", new File([content], answer.request.file, { type: "text/csv" }));
		}
		body = form;
		headers.set("Origin", "http://localhost");
		headers.set("Referer", `http://localhost${answer.path}`);
	}
	const request = new Request(`http://localhost${answer.path}`, {
		method,
		headers,
		...(body === undefined ? {} : { body }),
	});
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const config = await configFor(sql, answer.path, cookie);
	const routed = await routeRequest(request, config, session);
	await session.flush();
	const answerHeaders = new Headers(routed.response.headers);
	for (const line of session.cookieLines()) {
		answerHeaders.append("set-cookie", line);
	}
	return { status: routed.response.status, headers: answerHeaders, text: await routed.response.text() };
};

/**
 * A session id and its expiry are random/wall-clock on both sides, so the line's SHAPE is what a
 * fixture can pin (D451's class): the id and `expires=`'s VALUE are replaced, and the date's format is
 * asserted separately below — that is what caught v4 writing an RFC 850 date where CI4 writes
 * `'D, d M Y H:i:s T'`.
 */
const httpDate = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const normaliseCookieLine = (line: string): string =>
	normalise(line)
		.replace(/apothekesid=[^;]+/, "apothekesid=<sid>")
		.replace(/expires=[^;]+/, "expires=<date>");

/** Every `Set-Cookie` line of an answer, in the order sent. */
const cookieLines = (headers: Headers): readonly string[] => {
	const all = headers.getSetCookie?.() ?? [];
	return all.length > 0
		? all
		: (headers.get("set-cookie") ?? "").split(/,(?= ?[a-z_]+=)/i).filter((l) => l !== "");
};

/** The token a page printed, or null: the only place a freshly minted session's token exists. */
const printedToken = (text: string): string | null =>
	/<meta name="csrf" content="([^"]+)"/.exec(text)?.[1] ?? null;

/** A cookie jar as a header value: the cookies an answer set, replacing those already there. */
const withCookies = (jar: string, lines: readonly string[]): string => {
	const parts = jar
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part !== "");
	for (const line of lines) {
		const pair = (line.split(";")[0] ?? "").trim();
		const name = pair.split("=")[0] ?? "";
		for (let i = parts.length - 1; i >= 0; i -= 1) {
			if ((parts[i] ?? "").split("=")[0] === name) {
				parts.splice(i, 1);
			}
		}
		parts.push(pair);
	}
	return parts.join("; ");
};

interface Played {
	readonly sql: Sql;
	readonly seen: Readonly<Record<string, Routed>>;
}

/** The whole sequence once, recording every answer. */
const replay = async (stopAt?: string): Promise<Played> => {
	const sql = fresh();
	await seedSettings(sql);
	await seedCatalogue(sql);
	await seedUsers(sql);
	const jars: Record<string, string> = {
		"admin.jar": await sessionCookie(sql, "admin", CSRF.admin ?? ""),
		"ed.jar": await sessionCookie(sql, "ed", CSRF.ed ?? ""),
		"eli.jar": await sessionCookie(sql, "eli", CSRF.eli ?? ""),
		"vera.jar": await sessionCookie(sql, "vera", CSRF.vera ?? ""),
		// A visitor with consent and NO session: v3 starts one on the first page that prints a token,
		// and that answer's `Set-Cookie` is the only place the id exists.
		"anon.jar": CONSENTED,
	};
	const seen: Record<string, Routed> = {};
	let guestToken: string | null = null;
	for (const name of ORDER) {
		const answer = ANSWERS[name];
		if (answer === undefined) {
			throw new Error(`php-import-web.json carries no ${name} answer`);
		}
		// L-1500/L-1501 are about guest browsing with Import for the Guest role: the capture flipped
		// both around its two guest answers, and so does this.
		if (name === "guestHome") {
			await guestOn(sql, true);
		}
		const jar = jars[answer.request.jar] ?? CONSENTED;
		const routed = await send(sql, answer, jar, guestToken);
		seen[name] = routed;

		if (name === "guestHome") {
			guestToken = printedToken(routed.text);
		}
		jars[answer.request.jar] = withCookies(jar, cookieLines(routed.headers));
		if (name === "guestUpload") {
			await guestOn(sql, false);
		}
		if (name === stopAt) {
			break;
		}
	}
	return { sql, seen };
};

/** The status, every header, the cookie lines and the body bytes of one captured answer. */
const check = (state: string, played: Played): void => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-import-web.json carries no ${state} answer`);
	}
	const got = played.seen[state];
	if (got === undefined) {
		throw new Error(`${state}: no answer recorded`);
	}
	expect(got.status, `${state} status`).toBe(answer.status);
	const have: Record<string, string> = {};
	for (const [name, value] of got.headers.entries()) {
		if (name !== "set-cookie") {
			have[name] = value;
		}
	}
	expect(have, `${state} headers`).toEqual(answer.headers);
	if (
		JSON.stringify(cookieLines(got.headers).map(normaliseCookieLine)) !==
		JSON.stringify(answer.setCookie.map(normaliseCookieLine))
	) {
		console.error(
			`DEBUG ${state} cookie want=${JSON.stringify(answer.setCookie.map(normaliseCookieLine))} got=${JSON.stringify(
				cookieLines(got.headers).map(normaliseCookieLine),
			)}`,
		);
	}
	const lines = cookieLines(got.headers);
	const dates = lines.flatMap((line) => {
		const found = /expires=([^;]+)/.exec(line)?.[1];
		return found === undefined ? [] : [found];
	});
	for (const date of dates) {
		expect(date, `${state} expires format`).toMatch(httpDate);
	}
	expect(lines.map(normaliseCookieLine), `${state} set-cookie`).toEqual(
		answer.setCookie.map(normaliseCookieLine),
	);
	same(got.text, answer.body, state);
};

beforeEach(() => {
	// Every case builds its own install; nothing is shared between them.
});

describe("the CSV import's web seam", () => {
	it(
		"answers the upload, the mapping page, both previews, the two refusals and the commit as v3 does",
		async () => {
			const played = await replay("homeFinalEd");
			for (const state of [
				"homeEmpty",
				"uploadNoFile",
				"upload",
				"mapPage",
				"previewErrors",
				"previewSkip",
				"previewTwo",
				"previewNoName",
				"commitNoSkip",
				"mapGetPreview",
				"mapUnknown",
				"previewNoCsrf",
				"uploadEd",
				"mapStranger",
				"homeEd",
				"homeViewer",
				"mapViewer",
				"commit",
				"homeDone",
				"homeDoneOther",
				"mapAfterDone",
				"headMap",
				"previewClean",
				"commitClean",
				"homeFinal",
				"homeFinalEd",
			]) {
				check(state, played);
			}
		},
		SLOW_TEST_MS * 4,
	);

	it("a stranger's import is the unknown id's answer, byte for byte", async () => {
		const played = await replay("mapStranger");
		const stranger = played.seen.mapStranger;
		const unknown = played.seen.mapUnknown;
		expect(stranger?.status).toBe(404);
		expect(unknown?.status).toBe(404);
		expect(normalise(stranger?.text ?? "")).toBe(normalise(unknown?.text ?? ""));
		expect(stranger?.text).toContain("Import not found.");
	});

	it("a guest sees no upload form, and uploading is v3's sentence at 403", async () => {
		const played = await replay("guestUpload");
		check("guestHome", played);
		check("guestUpload", played);
		expect(played.seen.guestHome?.text).toContain('id="imp-guest"');
		expect(played.seen.guestHome?.text).not.toContain('id="imp-upload"');
		expect(played.seen.guestUpload?.status).toBe(403);
		expect(played.seen.guestUpload?.text).toContain("Imports need a signed-in account.");
		expect(played.seen.guestUpload?.text).not.toContain('id="imp-upload"');
	});

	it(
		"another user's import is the unknown id's answer on every page and action, and writes need consent",
		async () => {
			const played = await replay("mapStranger");
			const unknown = played.seen.mapUnknown?.text ?? "";
			// `Ci4ImportHtmlScopeTest::testAnotherUserGetsTheUnknownIdAnswerEverywhere`: GET, HEAD, the
			// two POSTs and a GET on the act all answer as an unknown id does, byte for byte, and the
			// token is checked first (a POST without it is 419 for both).
			const sql = played.sql;
			const eliJar = await sessionCookie(sql, "eli", CSRF.eli ?? "");
			const stranger = ANSWERS.mapStranger as CapturedAnswer;
			for (const [method, path] of [
				["GET", "/import/2"],
				["HEAD", "/import/2"],
				["GET", "/import/2/preview"],
				["POST", "/import/2/preview"],
				["POST", "/import/2/commit"],
			] as const) {
				const answer = { ...stranger, method, path };
				const routed = await send(sql, answer, eliJar);
				expect(routed.status, `${method} ${path}`).toBe(404);
				if (method !== "HEAD") {
					expect(normalise(routed.text), `${method} ${path}`).toBe(normalise(unknown));
				}
			}
			// A POST without the token is 419 before the scope check, for a stranger and an unknown id.
			for (const path of ["/import/2/preview", "/import/999999/preview"]) {
				const routed = await send(
					sql,
					{ ...stranger, method: "POST", path, request: { ...stranger.request, who: null } },
					eliJar,
				);
				expect(routed.status, path).toBe(419);
			}
			// And a write without consent is 403 (`Ci4ImportHtmlScopeTest::testWritesStillNeedConsent`).
			const noConsent = eliJar
				.split(";")
				.filter((part) => !part.trim().startsWith(`${CONSENT_COOKIE}=`))
				.join(";");
			const without = await send(sql, { ...stranger, method: "POST", path: "/import/2/preview" }, noConsent);
			expect(without.status).toBe(403);
		},
		SLOW_TEST_MS * 3,
	);

	it("writes the tables v3 writes, table for table", async () => {
		const played = await replay();
		for (const [table, want] of Object.entries(FINAL.tables)) {
			// `import_rows` is the ONE table v4 does not share with a self-hosted v3, and D497 is the
			// ruling: v3 leaves no markers there (its own commit is one transaction with savepoints),
			// v4 writes them on every backend. It is asserted below on its own terms.
			if (table === "import_rows") {
				continue;
			}
			const order = want.columns[0] ?? "id";
			const rows = await played.sql.all({ sql: `SELECT * FROM ${table} ORDER BY ${order}` });
			const have = rows.map((row) => {
				const one: Record<string, unknown> = {};
				for (const column of want.columns) {
					one[column] = row[column] ?? null;
				}
				return one;
			});
			expect(have, table).toEqual(want.rows);
		}
		// D497's divergence, pinned rather than inherited: v3's capture has NO markers, and v4's import
		// leaves one per line it read — `error` for the row that failed, the state and the made-list
		// otherwise — which is what makes a re-commit resume instead of importing a line twice.
		const markers = await played.sql.all({
			sql: "SELECT import_id, line, state, error FROM import_rows ORDER BY import_id, line",
		});
		expect(
			markers.map((m) => [Number(m.import_id), Number(m.line), String(m.state), String(m.error)]),
		).toEqual([
			[1, 2, "new", ""],
			[1, 3, "new", ""],
			[1, 4, "new", ""],
			[1, 5, "update", ""],
			[1, 6, "error", "Quantity “many” is not a whole number from 0 to 1,000,000."],
			[1, 7, "same", ""],
			[2, 2, "new", ""],
			[2, 3, "new", ""],
		]);
	});
});
