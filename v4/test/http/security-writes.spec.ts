// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the pages are v3's own bytes, captured at `785fc514`.
//
// The security section's write side, end to end (plan §5 S1.8, D474–D476): v3's
// `SecurityController::save()` `:57-70`, `::reset()` `:73-78`, `::password()` `:81-132`, plus
// `SignInSwitch` 40 and the `auth_enabled` row `readPageData()` reads.
//
// The oracle is `php-security-writes.json`, produced by
// `v4/scripts/gen-security-writes-fixture.sh` from the running app with
// `APOTHEKE_CLOCK=2026-06-15 09:00:00`, and every page is compared BYTE FOR BYTE. The only
// normalisations are a session's CSRF token (`<csrf>` — four of them: the admin's before and after
// the password change rotated it, the viewer's, and the anonymous visitor's) and the version the
// footer prints (`<version>`).
//
// This capture is a SEQUENCE: each case replays the recorded requests up to its own answer, in the
// fixture's order, so the password change that moves the epoch and the switch that writes
// `auth_enabled` are replayed rather than arranged. The config is rebuilt per request from the rows,
// as `index.ts` builds it — a static `signInEnabled` would hide the whole switch.
//
// What each case is for:
//
//   * the page twice: two answers with the same bytes, so a difference is the code's, not the
//     clock's (D455's expected-equal pair);
//   * `save()`'s 422 carries the count sentence, the field message and the posted values echoed;
//   * `reset()` answers its own toast, never the save's;
//   * the change arm keeps THIS session (its next page renders) and moves the epoch, so the same
//     account's other session is out on its next request;
//   * `mode=disable` writes `auth_enabled = false`, and the proof is the EFFECT: `/login` answers
//     `303 /` afterwards, as v3 does when sign-in is off;
//   * sign-in off is the one state the guest arm is reachable in — the visitor becomes the anonymous
//     admin — so `pwGuestWrong` is a 403 with v3's sentence and `pwEnable` turns it back on;
//   * a viewer's 403 on all three, 419 without the token on all three, and a consenting visitor with
//     no account refused with `303 /login` before the handler;
//   * the four `?done=` toasts;
//   * one pass over all thirty answers, and the rows the sequence leaves.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { loadConfig } from "../../src/platform/config";
import { APP_VERSION } from "../../src/platform/version";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import { readPageData } from "../../src/settings";
import fixture from "../fixtures/php-security-writes.json";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
/** The admin's password as the capture minted it, then the one the change arm sets. */
const PASSWORD = "fixture-password";
const VIEWER_PASSWORD = "viewer-password";
const CSRF = "0123456789abcdef".repeat(4);
const VIEWER_CSRF = "fedcba9876543210".repeat(4);
const ANON_CSRF = "a1b2c3d4e5f60718".repeat(4);
const SECOND_CSRF = "0f1e2d3c4b5a6978".repeat(4);
const NOBODY_CSRF = "5a5b5c5d5e5f6071".repeat(4);

interface CapturedAnswer {
	readonly path: string;
	readonly method: string;
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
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
		readonly setup: string | null;
		readonly who: "admin" | "viewer" | "anon";
		readonly csrf: boolean;
	};
}

const ANSWERS = fixture.answers as unknown as Readonly<Record<string, CapturedAnswer>>;
const ORDER = Object.keys(ANSWERS);
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, SettingValue>>;
const ENVIRONMENT = fixture.environment as unknown as { readonly publicBase: string; readonly clock: string };
const STATE = fixture.state as unknown as {
	readonly users: ReadonlyArray<{ readonly id: number; readonly username: string; readonly role: string }>;
};
const FINAL = fixture.final as unknown as {
	readonly settings: ReadonlyArray<{ readonly name: string; readonly value: string }>;
	readonly users: ReadonlyArray<{ readonly id: number; readonly username: string; readonly role: string }>;
};
const CLOCK = ENVIRONMENT.clock;
const APP = { ...loadConfig({}), appPassword: PASSWORD };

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

/** A clock that advances by a second per request, so `keepSignIn` is observable at all. */
let tick = 0;
const nextNow = (): number => {
	tick += 1;
	return NOW + tick;
};

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s1.8-security-${n}`)) as unknown as InstallationStub,
	);
};

const seedSettings = async (sql: Sql): Promise<void> => {
	const rows: Record<string, SettingValue> = {
		...SETTINGS,
		// Not in the export (it is a protected row): the capture's install starts with sign-in on,
		// which is the state `spark apotheke:seed` leaves at `APOTHEKE_CLOCK`.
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

/** The built-in roles and the two accounts the capture signed in as. */
const seedUsers = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
	]);
	await sql.batch(
		ROLE_DEFAULTS.map(([key, name, perms]) => ({
			// `builtin: 1` — the role cards print `<em>built-in</em>` for these, as migration 0022 writes them.
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,1,'2026-06-15 00:00:00')",
			params: [key, name, permsJson(perms)],
		})),
	);
	const passwords: Readonly<Record<string, string>> = { admin: PASSWORD, viewer: VIEWER_PASSWORD };
	for (const user of STATE.users) {
		await sql.batch([
			{
				// Both accounts signed in at the capture's clock, so the card prints "Last sign-in"
				// rather than "Never signed in" — the row v3's `touchLastLogin()` writes.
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

const hashPasswordOf = async (password: string): Promise<string> => {
	const { hashPassword } = await import("../../src/platform/passwords");
	return hashPassword(password);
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
			// `PageSettings.signInEnabled`: the menu's "Sign out" is drawn only when sign-in is on, and
			// the anonymous admin's page must not offer it.
			signInEnabled: data.page.signInEnabled,
		},
		login: { registrationOpen: data.registrationOpen, guestBrowsing: data.guestBrowsing },
		signInEnabled: data.signInEnabled,
		// `SignInPace`'s seam: the capture passes the deadline in wall time, a test does not.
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
	const now = nextNow();
	const session = await openSession({
		sql,
		request,
		now,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const config = await configFor(sql, path, cookie);
	const routed = await routeRequest(request, config, session);
	// `index.ts:180-191`: the writes are flushed before the answer leaves, and the session's cookie
	// lines are appended to it. A rejection replays without this and stays signed out forever.
	await session.flush();
	const answerHeaders = new Headers(routed.response.headers);
	for (const line of session.cookieLines()) {
		answerHeaders.append("set-cookie", line);
	}
	return { status: routed.response.status, headers: answerHeaders, text: await routed.response.text() };
};

/** The token the session behind `cookie` now prints, re-read after a rotation. */
const tokenOf = async (sql: Sql, cookie: string): Promise<string> => {
	const request = new Request(`${ENVIRONMENT.publicBase}/`, { headers: { cookie } });
	const session = await openSession({
		sql,
		request,
		now: nextNow(),
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	return session.csrf;
};

/** The session's `signed_in_at`, which `keepSignIn` is the difference between keeping and moving. */
const signedInAtOf = async (sql: Sql, cookie: string): Promise<number> => {
	const request = new Request(`${ENVIRONMENT.publicBase}/`, { headers: { cookie } });
	const session = await openSession({
		sql,
		request,
		now: nextNow(),
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	return session.values.signedInAt;
};

/** The `apothekesid` a response set, or null when it set none. */
const rotated = (headers: Headers): string | null => {
	const all = headers.get("set-cookie") ?? "";
	const cookie = all.includes("apothekesid=") ? all.slice(all.lastIndexOf("apothekesid=") - 0) : "";
	const at = cookie.indexOf("apothekesid=");
	if (at === -1) {
		return null;
	}
	const rest = cookie.slice(at + "apothekesid=".length);
	const end = rest.indexOf(";");
	return end === -1 ? rest : rest.slice(0, end);
};

interface Played {
	readonly sql: Sql;
	readonly cookies: Readonly<Record<string, string>>;
	readonly last: Routed;
	readonly tokens: Readonly<Record<string, string>>;
}

/**
 * Replay the capture's requests up to and including `state`, from a fresh install, and answer that
 * answer's response. Every request is the fixture's own; the config is rebuilt from the rows before
 * each one, and a session whose token a response rotated is re-read rather than assumed.
 */
const replayThrough = async (state: string): Promise<Played> => {
	const played = await replay(state);
	const last = played.seen[state];
	if (last === undefined) {
		throw new Error(`${state} is not in php-security-writes.json`);
	}
	return { sql: played.sql, cookies: played.cookies, last, tokens: { admin: played.tokenAt[state] ?? "" } };
};

interface Pass {
	readonly sql: Sql;
	readonly cookies: Readonly<Record<string, string>>;
	readonly seen: Readonly<Record<string, Routed>>;
	/** The token the answer's OWN session held when it was sent: the admin's changes mid-sequence. */
	readonly tokenAt: Readonly<Record<string, string>>;
}

/** The whole sequence once, recording every answer; `stopAt` ends it at one answer. */
const replay = async (stopAt?: string): Promise<Pass> => {
	const sql = fresh();
	await runMigrations(sql);
	await seedSettings(sql);
	await seedUsers(sql);
	const cookies: Record<string, string> = {
		admin: await sessionCookie(sql, "admin", CSRF),
		admin2: await sessionCookie(sql, "admin", SECOND_CSRF),
		viewer: await sessionCookie(sql, "viewer", VIEWER_CSRF),
		anon: await sessionCookie(sql, null, ANON_CSRF),
		// The capture used a FRESH jar for `secAnon` — the `anon` one had signed in as the admin by
		// then (`pwEnable`). One more consenting visitor is that jar.
		nobody: await sessionCookie(sql, null, NOBODY_CSRF),
	};
	const tokens: Record<string, string> = {
		admin: CSRF,
		admin2: SECOND_CSRF,
		viewer: VIEWER_CSRF,
		anon: ANON_CSRF,
		nobody: NOBODY_CSRF,
	};
	const seen: Record<string, Routed> = {};
	const tokenAt: Record<string, string> = {};
	for (const name of ORDER) {
		const answer = ANSWERS[name];
		if (answer === undefined) {
			throw new Error(`php-security-writes.json carries no ${name} answer`);
		}
		const request = answer.request;
		if (request.setup !== null) {
			throw new Error(`${name}: setup ${request.setup} is not part of this capture`);
		}
		// The fixture names the session, not the jar: the second admin session is the account's other
		// one, and only `secOldSession` is sent by it.
		const who = name === "secOldSession" ? "admin2" : name === "secAnon" ? "nobody" : request.who;
		const cookie = cookies[who] ?? CONSENTED;
		let body: string | undefined;
		if (request.method === "POST") {
			const form = new URLSearchParams();
			for (const [key, value] of request.form ?? []) {
				form.append(key, value);
			}
			if (request.csrf) {
				form.append("csrf", tokens[who] ?? "");
			}
			body = form.toString();
		}
		tokenAt[name] = tokens[who] ?? "";
		const routed = await send(sql, request.path, {
			cookie,
			method: request.method,
			...(body === undefined ? {} : { body }),
			...(request.json ? { accept: "application/json" } : {}),
		});
		seen[name] = routed;
		const next = rotated(routed.headers);
		if (next !== null) {
			cookies[who] = `${CONSENTED}; apothekesid=${next}`;
			tokens[who] = await tokenOf(sql, cookies[who] as string);
		}
		if (name === stopAt) {
			return { sql, cookies, seen, tokenAt };
		}
	}
	return { sql, cookies, seen, tokenAt };
};

/** The fixture stores every session's token as `<csrf>`; this replay prints the one that sent it. */
const expected = (state: string, tokens: Readonly<Record<string, string>>): string => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-security-writes.json carries no ${state} answer`);
	}
	return answer.body.split("<csrf>").join(tokens.admin ?? "");
};

/** One answer out of a completed pass, with the token ITS session held when it was sent. */
const answerOf = (state: string, pass: Pass): Played => {
	const last = pass.seen[state];
	if (last === undefined) {
		throw new Error(`${state}: no answer recorded`);
	}
	return { sql: pass.sql, cookies: pass.cookies, last, tokens: { admin: pass.tokenAt[state] ?? "" } };
};

/** The status, the headers that decide identity, and the bytes of one captured answer. */
const check = (state: string, played: Played): void => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-security-writes.json carries no ${state} answer`);
	}
	expect(played.last.status, `${state} status`).toBe(answer.status);
	expect(played.last.headers.get("content-type"), `${state} content-type`).toBe(answer.contentType);
	expect(played.last.headers.get("cache-control"), `${state} cache-control`).toBe(answer.cacheControl);
	if (answer.location !== undefined) {
		expect(played.last.headers.get("location"), `${state} location`).toBe(answer.location);
	}
	same(played.last.text, expected(state, played.tokens), state);
};

beforeEach(() => {
	// Every case builds its own install; nothing is shared between them.
});

describe("the security section's write side", () => {
	it(
		"answers the page twice with the same bytes, and the second is the pair that proves it",
		async () => {
			const first = await replayThrough("secPage");
			check("secPage", first);
			expect(first.last.text).not.toContain("route.not_implemented");
			const second = await replayThrough("secPageAgain");
			check("secPageAgain", second);
			// D455: the expected-equal pair is kept in the fixture, not only in this file.
			expect(ANSWERS.secPage?.bodySha256).toBe(ANSWERS.secPageAgain?.bodySha256);
		},
		SLOW_TEST_MS,
	);

	it(
		"re-renders the form at 422 with the field message and the posted values echoed",
		async () => {
			const bad = await replayThrough("saveBad");
			check("saveBad", bad);
			expect(bad.last.text).toContain("set-errors");
			// The posted value is what the page echoes, not the stored one.
			expect(bad.last.text).toContain('name="session_days"');
		},
		SLOW_TEST_MS,
	);

	it(
		"saves, resets and fetches both — the section's redirects and their JSON arm",
		async () => {
			const saved = await replayThrough("saveOk");
			check("saveOk", saved);
			expect(saved.last.headers.get("location")).toBe("/settings/security?done=saved");

			const fetched = await replayThrough("saveOkFetch");
			check("saveOkFetch", fetched);
			expect(JSON.parse(fetched.last.text)).toEqual({ ok: true, redirect: "/settings/security?done=saved" });

			const reset = await replayThrough("resetPost");
			check("resetPost", reset);
			// The reset has its own sentence: a `?done=saved` here is the plant this asserts against.
			expect(reset.last.headers.get("location")).toBe("/settings/security?done=reset");

			const resetFetch = await replayThrough("resetFetch");
			check("resetFetch", resetFetch);
		},
		SLOW_TEST_MS,
	);

	it(
		"changes the password: the wrong current one is refused, this session survives and the other is out",
		async () => {
			const wrong = await replayThrough("pwWrongCurrent");
			check("pwWrongCurrent", wrong);
			expect(wrong.last.text).toContain("The current password is not correct.");

			const changed = await replayThrough("pwChange");
			check("pwChange", changed);
			expect(changed.last.headers.get("location")).toBe("/settings/security?done=pw");

			const after = await replayThrough("secAfterPw");
			check("secAfterPw", after);
			expect(after.last.status).toBe(200);
			// `keepSignIn: true`: the session that changed the password keeps its sign-in TIME, so
			// `session_days` does not start again. Without it the stamp would be this request's clock.
			expect(await signedInAtOf(after.sql, after.cookies.admin ?? "")).toBe(NOW);

			// The same account's OTHER session: the epoch moved, so it is signed out.
			const other = await replayThrough("secOldSession");
			check("secOldSession", other);
			expect(other.last.status).toBe(303);
			expect(other.last.headers.get("location")).toBe("/login");
		},
		SLOW_TEST_MS,
	);

	it(
		"turns sign-in off, and the effect is /login's answer — then the guest arm turns it back on",
		async () => {
			const off = await replayThrough("pwDisable");
			check("pwDisable", off);
			expect(off.last.headers.get("location")).toBe("/settings/security?done=pw-off");
			// `auth_enabled` is written where `readPageData()` reads it: the row, not a private field.
			const rows = await off.sql.all({ sql: "SELECT value FROM settings WHERE name = 'auth_enabled'" });
			expect(rows[0]?.value).toBe(encodeSetting(false));

			const login = await replayThrough("loginWhileOff");
			check("loginWhileOff", login);
			expect(login.last.status).toBe(303);
			expect(login.last.headers.get("location")).toBe("/");

			// Sign-in off is the one state the guest arm is reachable in, and its refusal is v3's.
			const guest = await replayThrough("pwGuestWrong");
			check("pwGuestWrong", guest);
			expect(guest.last.status).toBe(403);
			expect(guest.last.text).toContain("Enter the password of the admin “admin” to turn sign-in on again.");

			const on = await replayThrough("pwEnable");
			check("pwEnable", on);
			expect(on.last.headers.get("location")).toBe("/settings/security?done=pw");
			const back = await on.sql.all({ sql: "SELECT value FROM settings WHERE name = 'auth_enabled'" });
			expect(back[0]?.value).toBe(encodeSetting(true));
		},
		SLOW_TEST_MS,
	);

	it(
		"refuses a viewer on all three, 419 without the token, and a visitor with no account with 303 login",
		async () => {
			// One pass, every answer: eight prefixes would be eight installs for the same rows.
			const pass = await replay();
			for (const state of ["secViewer", "saveViewer", "resetViewer", "pwViewer"]) {
				check(state, answerOf(state, pass));
			}
			// D136's divergence, closed at S1.9: v3 answers a 419 with CI4's triple because the
			// session's cache limiter ran, and v4 does now too (the theme capture's `themeNoCsrf`).
			for (const state of ["saveNoCsrf", "resetNoCsrf", "pwNoCsrf"]) {
				const played = answerOf(state, pass);
				expect(played.last.status, `${state} status`).toBe(ANSWERS[state]?.status);
				expect(played.last.headers.get("cache-control"), `${state} cache-control`).toBe(
					"no-store, max-age=0, no-cache",
				);
				expect(played.last.text, `${state} body`).toBe(expected(state, played.tokens));
			}
			const anon = answerOf("secAnon", pass);
			check("secAnon", anon);
			expect(anon.last.headers.get("location")).toBe("/login");
		},
		SLOW_TEST_MS,
	);

	it(
		"carries the four ?done= toasts, each its own sentence",
		async () => {
			const want: Readonly<Record<string, string>> = {
				doneSaved: "Settings saved",
				doneReset: "Section reset to defaults",
				donePw: "Password saved",
				donePwOff: "Sign-in turned off",
			};
			const pass = await replay();
			for (const [state, sentence] of Object.entries(want)) {
				const played = answerOf(state, pass);
				check(state, played);
				expect(played.last.text, state).toContain(sentence);
			}
		},
		SLOW_TEST_MS,
	);

	it(
		"answers every captured answer in one pass, and leaves v3's rows",
		async () => {
			const played = await replay();
			for (const state of ORDER) {
				const last = played.seen[state];
				if (last === undefined) {
					throw new Error(`${state}: no answer recorded`);
				}
				const tokens = { admin: played.tokenAt[state] ?? "" };
				if (state.endsWith("NoCsrf")) {
					// D136/D431: the status and the sentence are v3's; the caching line is v4's.
					expect(last.status, `${state} status`).toBe(ANSWERS[state]?.status);
					expect(last.headers.get("cache-control"), `${state} cache-control`).toBe(
						"no-store, max-age=0, no-cache",
					);
					expect(last.text, `${state} body`).toBe(expected(state, tokens));
					continue;
				}
				check(state, { sql: played.sql, cookies: played.cookies, last, tokens });
			}
			// The rows: the settings the sequence wrote and the accounts it kept.
			const auth = await played.sql.all({ sql: "SELECT value FROM settings WHERE name = 'auth_enabled'" });
			expect(auth[0]?.value).toBe(FINAL.settings.find((row) => row.name === "auth_enabled")?.value);
			const users = await played.sql.all({ sql: "SELECT id, username, role FROM users ORDER BY id" });
			expect(users.map((row) => [row.id, row.username, row.role])).toEqual(
				STATE.users.map((row) => [row.id, row.username, row.role]),
			);
			expect(ORDER.length).toBe(30);
		},
		SLOW_TEST_MS * 2,
	);
});
