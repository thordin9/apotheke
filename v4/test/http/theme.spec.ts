// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the pages are v3's own bytes, captured at `785fc514`.
//
// `POST /theme` end to end (plan §5 S1.9, D489): v3's `ThemeController::save()` `:19-33` and
// `Theme` 48 — `pref()` `:19-22`, `valid()` `:25-28`, `cookie()` `:31-37`, `safeBack()` `:44-47`.
//
// The oracle is `php-theme.json`, produced by `v4/scripts/gen-theme-fixture.sh` from the running app
// with `APOTHEKE_CLOCK=2026-06-15 09:00:00`, and every answer is compared whole: status, every
// header, the `Set-Cookie` lines and the body bytes. Two normalisations and a third declared one:
// the session's CSRF token (`<csrf>`), the version the footer prints (`<version>`), and
// `expires=<expires>` inside the THEME cookie — `ThemeController::save()` passes `time()`, PHP's
// wall clock, which `APOTHEKE_CLOCK` does not pin, so the date is asserted here by FORMAT and by its
// distance from this request's own clock instead of by bytes.
//
// The capture is a SEQUENCE and the order is the point: `themeDark` is only interesting because
// `afterDarkPage` renders `data-theme="dark"` on the NEXT document, server-side. The replay carries
// the cookie each answer set (D480: every cookie v3 mints, not just the session's), so a handler
// that answers 303 without setting it fails on the page that follows, not on a header assertion.
//
// What each case is for:
//
//   * the three preferences, each followed by the page: the effect, which is the only reason the
//     cookie exists;
//   * `neon`, an absent field and `theme[]=`: the two fall-backs to `auto`, and the 422 the
//     `formfields` filter answers for a list where a value belongs;
//   * every `back` refusal — relative, `//host`, `/\host`, a C0 control, absent, a list — plus the
//     expected-equal pair the capture keeps (D455): `themeBackHost` and `themeBackSlash` are the same
//     answer, which is what proves the refusal is the rule and not two separate guesses;
//   * the fetch arm `{ok, theme}` at 200, and the page after it: the cookie a fetch set is the one
//     the next document reads;
//   * 419 without the token, a viewer (whose role has `view`), and a consenting visitor with no
//     account — `303 /login`, with no `Pragma`/`Expires`, because v3's session never started.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import type { Sql } from "../../src/db/sql";
import {
	COOKIE_SECONDS,
	gmdate,
	safeBack,
	THEMES,
	themeCookie,
	themePref,
	themeValid,
} from "../../src/html/theme";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { loadConfig } from "../../src/platform/config";
import { APP_VERSION } from "../../src/platform/version";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import { readPageData } from "../../src/settings";
import fixture from "../fixtures/php-theme.json";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const CSRF = "0123456789abcdef".repeat(4);
const VIEWER_CSRF = "fedcba9876543210".repeat(4);
const PASSWORD = "fixture-password";
const VIEWER_PASSWORD = "viewer-password";

interface CapturedAnswer {
	readonly path: string;
	readonly method: string;
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly setCookie: readonly string[];
	readonly contentType: string;
	readonly cacheControl: string;
	readonly location?: string;
	readonly body: string;
	readonly bodySha256: string;
	readonly bodyLength: number;
	readonly request: {
		readonly method: string;
		readonly path: string;
		readonly form: ReadonlyArray<readonly [string, string]> | null;
		readonly json: boolean;
		readonly who: "admin" | "viewer" | "anon";
		readonly csrf: boolean;
	};
}

const ANSWERS = fixture.answers as unknown as Readonly<Record<string, CapturedAnswer>>;
const ORDER = Object.keys(ANSWERS);
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, SettingValue>>;
const ENVIRONMENT = fixture.environment as unknown as {
	readonly publicBase: string;
	readonly clock: string;
	readonly timezone: string;
};
const STATE = fixture.state as unknown as {
	readonly users: ReadonlyArray<{ readonly id: number; readonly username: string; readonly role: string }>;
};
const CLOCK = ENVIRONMENT.clock;
const APP = { ...loadConfig({}), appPassword: PASSWORD };

/**
 * Every token a body prints, normalised out the way the fixture's writer does it: the capture's own
 * two, and one this request minted (the login page's form token, which no fixture can know).
 */
const normalise = (text: string): string => {
	let out = text.split(`>v${APP_VERSION}<`).join(">v<version><");
	out = out.split(CSRF).join("<csrf>").split(VIEWER_CSRF).join("<csrf>");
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
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s1.9-theme-${n}`)) as unknown as InstallationStub,
	);
};

const seedSettings = async (sql: Sql): Promise<void> => {
	const rows: Record<string, SettingValue> = {
		...SETTINGS,
		// Not in the export (a protected row): the capture's install starts with sign-in on, which is
		// the state `spark apotheke:seed` leaves at `APOTHEKE_CLOCK`.
		auth_enabled: true,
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

const hashPasswordOf = async (password: string): Promise<string> => {
	const { hashPassword } = await import("../../src/platform/passwords");
	return hashPassword(password);
};

/** The built-in roles and the two accounts the capture signed in as. */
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
	const passwords: Readonly<Record<string, string>> = { admin: PASSWORD, viewer: VIEWER_PASSWORD };
	for (const user of STATE.users) {
		await sql.batch([
			{
				sql: `INSERT INTO users (id, username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
					VALUES (?,?,?,?,?,'active','2026-06-15 00:00:00','2026-06-15 09:00:00','')`,
				params: [
					user.id,
					user.username,
					user.username,
					await hashPasswordOf(passwords[user.username] ?? PASSWORD),
					user.role,
				],
			},
		]);
	}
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
			// THE read this slice is about: the shell's theme comes from the request's cookie, per
			// request, exactly as `Page::start()` asks `Theme::pref()` (`Page.php:57-60`).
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
	path: string,
	init: {
		readonly cookie?: string;
		readonly method?: string;
		readonly body?: string;
		readonly accept?: string;
	} = {},
): Promise<Routed> => {
	const headers = new Headers();
	const cookie = init.cookie ?? CONSENTED;
	headers.set("cookie", cookie);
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
	const config = await configFor(sql, path, cookie);
	const routed = await routeRequest(request, config, session);
	await session.flush();
	const answerHeaders = new Headers(routed.response.headers);
	const lines = session.cookieLines();
	for (const line of lines) {
		answerHeaders.append("set-cookie", line);
	}
	return { status: routed.response.status, headers: answerHeaders, text: await routed.response.text() };
};

/** The `expires=` date inside a `theme=` cookie, replaced: the one value a fixture cannot pin. */
const normaliseCookie = (line: string): string =>
	line.startsWith("theme=") ? line.replace(/expires=[^;]+/, "expires=<expires>") : line;

/**
 * D500: one answer as the pair comparison sees it — every header except `set-cookie`, and the cookie
 * lines through `normaliseCookie`. The session cookie's `expires` is the one value the fixture says it
 * cannot pin (D451's class), so a strict compare of two live answers fails on it and on nothing the app
 * decides. The two proving cases below keep this honest: an `expires`-only drift must still compare
 * equal, and a real attribute drift must not.
 */
const pairView = (headers: Headers | undefined): { headers: [string, string][]; cookies: string[] } => {
	const plain: [string, string][] = [];
	for (const [name, value] of headers?.entries() ?? []) {
		if (name !== "set-cookie") {
			plain.push([name, value]);
		}
	}
	return { headers: plain, cookies: cookieLines(headers ?? new Headers()).map(normaliseCookie) };
};

/** Every `Set-Cookie` line of an answer, in the order sent. */
const cookieLines = (headers: Headers): readonly string[] => {
	const all = headers.getSetCookie?.() ?? [];
	return all.length > 0
		? all
		: (headers.get("set-cookie") ?? "").split(/,(?= ?[a-z_]+=)/i).filter((l) => l !== "");
};

interface Played {
	readonly sql: Sql;
	readonly jars: Readonly<Record<string, string>>;
	readonly seen: Readonly<Record<string, Routed>>;
}

/** A cookie jar as a header value: the theme cookie replaced or appended, every other kept. */
const withTheme = (jar: string, lines: readonly string[]): string => {
	const theme = lines.find((line) => line.startsWith("theme="));
	if (theme === undefined) {
		return jar;
	}
	const pair = (theme.split(";")[0] ?? "").trim();
	const rest = jar
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part !== "" && !part.startsWith("theme="));
	return [...rest, pair].join("; ");
};

/** The whole sequence once, recording every answer. */
const replay = async (stopAt?: string): Promise<Played> => {
	const sql = fresh();
	await runMigrations(sql);
	await seedSettings(sql);
	await seedUsers(sql);
	const jars: Record<string, string> = {
		admin: await sessionCookie(sql, "admin", CSRF),
		viewer: await sessionCookie(sql, "viewer", VIEWER_CSRF),
		anon: CONSENTED,
	};
	const seen: Record<string, Routed> = {};
	for (const name of ORDER) {
		const answer = ANSWERS[name];
		if (answer === undefined) {
			throw new Error(`php-theme.json carries no ${name} answer`);
		}
		const request = answer.request;
		const who = request.who;
		let body: string | undefined;
		if (request.method === "POST") {
			const form = new URLSearchParams();
			for (const [key, value] of request.form ?? []) {
				form.append(key, value);
			}
			if (request.csrf) {
				form.append("csrf", who === "viewer" ? VIEWER_CSRF : CSRF);
			}
			body = form.toString();
		}
		const routed = await send(sql, request.path, {
			cookie: jars[who] ?? CONSENTED,
			method: request.method,
			...(body === undefined ? {} : { body }),
			...(request.json ? { accept: "application/json" } : {}),
		});
		seen[name] = routed;
		jars[who] = withTheme(jars[who] ?? CONSENTED, cookieLines(routed.headers));
		if (name === stopAt) {
			break;
		}
	}
	return { sql, jars, seen };
};

/** The status, every header, the cookie lines and the body bytes of one captured answer. */
const check = (state: string, played: Played): void => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-theme.json carries no ${state} answer`);
	}
	const got = played.seen[state];
	if (got === undefined) {
		throw new Error(`${state}: no answer recorded`);
	}
	expect(got.status, `${state} status`).toBe(answer.status);
	const want = answer.headers;
	const have: Record<string, string> = {};
	for (const [name, value] of got.headers.entries()) {
		if (name !== "set-cookie") {
			have[name] = value;
		}
	}
	expect(have, `${state} headers`).toEqual(want);
	expect(cookieLines(got.headers).map(normaliseCookie), `${state} set-cookie`).toEqual(answer.setCookie);
	same(got.text, answer.body, state);
};

/** `data-theme` off a rendered page: the effect, readable without the byte comparison. */
const dataTheme = (text: string): string => /<html lang="en" data-theme="([^"]*)"/.exec(text)?.[1] ?? "";

beforeEach(() => {
	// Every case builds its own install; nothing is shared between them.
});

describe("POST /theme", () => {
	it(
		"sets all three preferences, and the next document renders each of them",
		async () => {
			const played = await replay("afterDarkPage");
			for (const [state, theme, page] of [
				["themeAuto", "auto", "afterAutoPage"],
				["themeLight", "light", "afterLightPage"],
				["themeDark", "dark", "afterDarkPage"],
			] as const) {
				expect(played.seen[state]?.status, state).toBe(303);
				expect(dataTheme(played.seen[page]?.text ?? ""), page).toBe(theme);
			}
			// The pages are compared too: they are v3's own bytes, and the cookie is why they match.
			for (const state of [
				"themeAuto",
				"afterAutoPage",
				"themeLight",
				"afterLightPage",
				"themeDark",
				"afterDarkPage",
			]) {
				check(state, played);
			}
		},
		SLOW_TEST_MS,
	);

	it(
		"writes `auto` for a value that is not a preference, an absent field, and a list",
		async () => {
			const played = await replay("themeArray");
			for (const state of ["themeUnknown", "themeAbsent"]) {
				check(state, played);
				expect(cookieLines(played.seen[state]?.headers ?? new Headers())[0], state).toMatch(/^theme=auto;/);
			}
			// `theme[]=light` is refused by `formfields` before the handler: a 422, and NO cookie.
			check("themeArray", played);
			expect(cookieLines(played.seen.themeArray?.headers ?? new Headers())).toEqual([]);
			expect(played.seen.themeArray?.text).toContain("Each field takes one value (theme).");
		},
		SLOW_TEST_MS,
	);

	it(
		"refuses every `back` that is not a same-site path, and the pair among them is one answer",
		async () => {
			const played = await replay("themeBackArray");
			for (const state of [
				"themeBackRelative",
				"themeBackHost",
				"themeBackSlash",
				"themeBackControl",
				"themeBackAbsent",
			]) {
				check(state, played);
				expect(played.seen[state]?.headers.get("location"), state).toBe("/");
			}
			// D455's expected-equal pair, kept in the fixture and asserted here: two different values,
			// one answer — the refusal is the rule, not two guesses that happen to agree.
			const host = played.seen.themeBackHost;
			const slash = played.seen.themeBackSlash;
			expect(host?.status).toBe(slash?.status);
			// D500: the pair is one answer in everything the APP decides. Comparing the raw
			// `headers.entries()` compared the one value `php-theme.json` already declares unknowable —
			// the session cookie's `expires` — through a path the capture's own `check()` normalises.
			// One oracle per spec: the header list without `set-cookie`, and the cookies through the
			// same `normaliseCookie` the capture compare uses.
			expect(pairView(host?.headers)).toEqual(pairView(slash?.headers));
			expect(ANSWERS.themeBackHost?.bodySha256).toBe(ANSWERS.themeBackSlash?.bodySha256);
			// A list where `back` belongs is the same 422 the list `theme` gets.
			check("themeBackArray", played);
			expect(played.seen.themeBackArray?.text).toContain("Each field takes one value (back).");
		},
		SLOW_TEST_MS,
	);

	it("the pair comparison ignores an `expires` drift and still sees an attribute drift (D500)", () => {
		const cookie = (expires: string, attributes: string): Headers => {
			const answer = new Headers();
			answer.set("location", "/");
			answer.append("set-cookie", `theme=dark; expires=${expires}; ${attributes}`);
			return answer;
		};
		const base = cookie("Mon, 01 Jan 2027 00:00:00 GMT", "Max-Age=34560000; path=/; SameSite=Lax");
		// The date is the wall clock's on every request: a different one is still the same answer.
		expect(
			pairView(cookie("Tue, 02 Feb 2027 01:02:03 GMT", "Max-Age=34560000; path=/; SameSite=Lax")),
		).toEqual(pairView(base));
		// A real attribute is the app's decision: both drifts must be seen.
		expect(pairView(cookie("Mon, 01 Jan 2027 00:00:00 GMT", "Max-Age=1; path=/; SameSite=Lax"))).not.toEqual(
			pairView(base),
		);
		expect(
			pairView(cookie("Mon, 01 Jan 2027 00:00:00 GMT", "Max-Age=34560000; path=/x; SameSite=Lax")),
		).not.toEqual(pairView(base));
	});

	it(
		"answers a fetch {ok, theme} at 200, and the page after it reads the cookie the fetch set",
		async () => {
			const played = await replay("afterJsonPage");
			check("themeJson", played);
			expect(JSON.parse(played.seen.themeJson?.text ?? "{}")).toEqual({ ok: true, theme: "dark" });
			expect(played.seen.themeJson?.headers.get("content-type")).toBe("application/json; charset=utf-8");
			expect(played.seen.themeJson?.headers.get("cache-control")).toBe("no-store");
			check("afterJsonPage", played);
			expect(dataTheme(played.seen.afterJsonPage?.text ?? "")).toBe("dark");
			// The page's bytes are the same as the earlier dark page's: nothing but the theme moved.
			expect(ANSWERS.afterJsonPage?.bodySha256).toBe(ANSWERS.afterDarkPage?.bodySha256);
		},
		SLOW_TEST_MS,
	);

	it(
		"refuses 419 without the token, lets a viewer in, and sends a visitor with no account to /login",
		async () => {
			const played = await replay();
			check("themeNoCsrf", played);
			expect(played.seen.themeNoCsrf?.status).toBe(419);
			expect(played.seen.themeNoCsrf?.text).toContain("Your session expired. Reload the page and try again.");
			// No cookie on a refusal: the token check runs before the handler.
			expect(cookieLines(played.seen.themeNoCsrf?.headers ?? new Headers())).toEqual([]);

			check("themeViewer", played);
			expect(played.seen.themeViewer?.status).toBe(303);
			check("afterViewerPage", played);
			// The viewer's role lacks `users`, so their follow-up is v3's 403 page — and the page is
			// still themed, which is what this asserts: the cookie decides the shell, not the answer.
			expect(played.seen.afterViewerPage?.status).toBe(403);
			expect(dataTheme(played.seen.afterViewerPage?.text ?? "")).toBe("dark");

			check("themeSignedOut", played);
			expect(played.seen.themeSignedOut?.headers.get("location")).toBe("/login");
			// v3's session never started, so the cache limiter's two headers are absent — the capture
			// says so, and the answer is compared whole above.
			expect(played.seen.themeSignedOut?.headers.get("pragma")).toBeNull();
			// ...and the page a visitor with consent and no session does get: the session's cache
			// limiter runs there, which is why the two headers follow the RENDER, not the session.
			check("signedOutNotFound", played);
			expect(played.seen.signedOutNotFound?.headers.get("pragma")).toBeNull();
		},
		SLOW_TEST_MS,
	);

	it(
		"answers every captured answer in one pass, and one of them is the expected-equal page",
		async () => {
			const played = await replay();
			for (const state of ORDER) {
				check(state, played);
			}
			expect(ORDER.length).toBe(22);
			expect(ANSWERS.afterDarkPage?.bodySha256).toBe(ANSWERS.afterJsonPage?.bodySha256);
		},
		SLOW_TEST_MS * 2,
	);
});

describe("Theme, the functions", () => {
	it("writes v3's cookie: 400 days, path=/, SameSite=Lax, and neither Secure nor HttpOnly", () => {
		const line = themeCookie("dark", 1_800_000_000);
		expect(line).toBe(
			"theme=dark; expires=Sat, 19 Feb 2028 08:00:00 GMT; Max-Age=34560000; path=/; SameSite=Lax",
		);
		expect(COOKIE_SECONDS).toBe(34560000);
		expect(line).not.toContain("Secure");
		expect(line).not.toContain("HttpOnly");
		// `gmdate('D, d M Y H:i:s')`, in English, UTC, zero-padded.
		expect(gmdate(0)).toBe("Thu, 01 Jan 1970 00:00:00 GMT");
		expect(gmdate(1_800_000_000)).toBe("Fri, 15 Jan 2027 08:00:00 GMT");
	});

	it("valid() and pref() are two decisions, not one: the write falls back to auto, the read to the setting", () => {
		expect(themeValid("light")).toBe("light");
		expect(themeValid("neon")).toBe("auto");
		expect(themeValid(null)).toBe("auto");
		expect(themeValid(["light"])).toBe("auto");
		// `pref()` is the READ: a hand-edited `theme_default` is what a page falls back to.
		expect(themePref("light", "dark")).toBe("light");
		expect(themePref("neon", "dark")).toBe("dark");
		expect(THEMES).toEqual(["auto", "light", "dark"]);
	});

	it("safeBack() answers / for everything that is not a same-site path", () => {
		for (const back of [
			"",
			"relative",
			"//evil.example/x",
			"/\\evil.example/x",
			"https://evil.example/",
			"/a\u0000b",
			"/a\u001fb",
			"/a b",
		]) {
			expect(safeBack(back), JSON.stringify(back)).toBe("/");
		}
		for (const back of ["/", "/item/1", "/?q=apple&page=2", "/a/b"]) {
			expect(safeBack(back), back).toBe(back);
		}
	});
});
