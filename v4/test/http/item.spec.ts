// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the answers are v3's own bytes, captured at `785fc514`.
//
// The item page, end to end (plan §5 S2.2e-1, D443): v3's `ItemController::show()` `:56-81` and
// `missing()` `:370-376` over `ItemRepository`'s reads (get `:68`, read `:76-107`, photos `:108-112`,
// attachments `:114-120`), `ActivityLog::list()` `:32-47`, `ItemView::item()` `:61-193` with its ten
// helpers, and `Favourites::record()` `:89-130` — the one page that records a view.
//
// The oracle is `php-item.json`, produced by `v4/scripts/gen-item-fixture.sh` from the running app with
// `APOTHEKE_CLOCK=2026-06-15 09:00:00`. Every page is compared BYTE FOR BYTE; the only normalisation is
// a session's CSRF token (`<csrf>`, four sessions) and the version the footer prints (`<version>`).
//
// `Set-Cookie` is compared by attribute, never by digest (D442): the device id is random and its
// `Expires` is wall-clock. The capture records the four cases this page can produce — a first view
// minting `apo_dev`, a later view with the cookie carried back (none), a fetch (none, even on a jar
// that has no device id yet) and a viewer's first view (minted).
//
// Two findings from the capture are asserted here rather than argued in prose:
//
//   * `missing()` answers the ERROR PAGE at 404 even when the request asks for JSON — `show()` RETURNS
//     the page, it does not throw, so the exception handler's `{ok,error}` arm is never reached. DoD(6)
//     expected both shapes; `itemMissing` and `itemMissingJson` are both `text/html`.
//   * a request with no consent at all is a 303 to `/login`, not a page: this app's guest browsing is
//     off, so the third Set-Cookie case DoD(5) named is unreachable here and the fetch is what proves
//     `record()` is skipped.
//
// The plants this file was checked against (harness copies each file to a temp dir and restores it):
// trail from the raw `location_id` (red), `historyMore` always false (red), `record()` on a fetch
// (red), the expiry badge never printed (red), `?p=` keeping a negative (red). The sixth — the device
// cookie REPLACING the session's instead of being appended — is BLIND here and is not claimed: on
// these answers v3 sends no session `Set-Cookie` at all, so `set` and `append` produce the same
// headers. Its observable half was planted instead: minting the id again when the cookie came back
// (red), and dropping `SameSite` from the line (red).

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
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
import fixture from "../fixtures/php-item.json";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";

/** Each session's token; four sessions, four values, all printed as `<csrf>` in the fixture. */
const CSRF = {
	admin: "0123456789abcdef".repeat(4),
	admin2: "0011223344556677".repeat(4),
	viewer: "fedcba9876543210".repeat(4),
	nobody: "abababababababab".repeat(4),
} as const;

interface CapturedCookie {
	readonly name: string;
	readonly value: string;
	readonly attributes: readonly string[];
}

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
	readonly setCookie: readonly CapturedCookie[];
	readonly request: {
		readonly method: string;
		readonly path: string;
		readonly json: boolean;
		readonly who: "admin" | "admin2" | "viewer" | "nobody" | "anon";
		readonly cookie: "no" | "device" | "none" | "no-cookie";
	};
}

const ANSWERS = fixture.answers as unknown as Readonly<Record<string, CapturedAnswer>>;
/** The capture's own order: the first view mints the device id the later ones carry. */
const ORDER = Object.keys(ANSWERS);
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, SettingValue>>;
const ENVIRONMENT = fixture.environment as unknown as {
	readonly publicBase: string;
	readonly clock: string;
};
const STATE = fixture.state as unknown as {
	readonly locations: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly categories: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly items: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly tags: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly item_tags: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly item_photos: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly item_attachments: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly activity: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly users: ReadonlyArray<{ readonly id: number; readonly username: string; readonly role: string }>;
	readonly roles: ReadonlyArray<{
		readonly role_key: string;
		readonly name: string;
		readonly perms: string;
	}>;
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

/** Byte equality with the FIRST difference named, not a 27 KB dump. */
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
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.2e-item-${n}`)) as unknown as InstallationStub,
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

/** Every row the capture's database held, with its own ids. */
const seedState = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM item_tags" },
		{ sql: "DELETE FROM tags" },
		{ sql: "DELETE FROM item_photos" },
		{ sql: "DELETE FROM item_attachments" },
		{ sql: "DELETE FROM activity" },
		{ sql: "DELETE FROM items" },
		{ sql: "DELETE FROM locations" },
		{ sql: "DELETE FROM categories" },
		{ sql: "DELETE FROM recent_views" },
	]);
	for (const row of STATE.locations) {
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
	for (const row of STATE.categories) {
		await sql.batch([
			{
				sql: "INSERT INTO categories (id, name, name_key, sort_key, is_default, created_at) VALUES (?,?,?,?,?,?)",
				params: [row.id, row.name, row.name_key, row.sort_key, row.is_default, "2026-06-15 09:00:00"],
			},
		]);
	}
	for (const row of STATE.items) {
		await sql.batch([
			{
				sql: `INSERT INTO items (id, name, location_id, category_id, quantity, min_qty, expires_on, value_cents,
					lent_to, lent_at, lent_due, favourite, notes, sort_key, search, created_at, updated_at,
					image, purchase_date, serial, barcode)
					VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
					row.image ?? null,
					row.purchase_date ?? null,
					row.serial ?? "",
					row.barcode ?? "",
				],
			},
		]);
	}
	for (const row of STATE.tags) {
		await sql.batch([
			{
				sql: "INSERT INTO tags (id, name, name_key, sort_key, created_at) VALUES (?,?,?,?,?)",
				params: [row.id, row.name, row.name_key, row.sort_key, row.created_at],
			},
		]);
	}
	for (const row of STATE.item_tags) {
		await sql.batch([
			{ sql: "INSERT INTO item_tags (item_id, tag_id) VALUES (?,?)", params: [row.item_id, row.tag_id] },
		]);
	}
	for (const row of STATE.item_photos) {
		await sql.batch([
			{
				sql: "INSERT INTO item_photos (id, item_id, file, position, created_at) VALUES (?,?,?,?, '2026-05-02 10:00:00')",
				params: [row.id, row.item_id, row.file, row.position],
			},
		]);
	}
	for (const row of STATE.item_attachments) {
		await sql.batch([
			{
				sql: "INSERT INTO item_attachments (id, item_id, file, name, mime, size, created_at) VALUES (?,?,?,?,?,?, '2026-05-03 11:00:00')",
				params: [row.id, row.item_id, row.file, row.name, row.mime, row.size],
			},
		]);
	}
	for (const row of STATE.activity) {
		await sql.batch([
			{
				sql: "INSERT INTO activity (id, item_id, item_name, action, details, created_at, actor) VALUES (?,?,?,?,?,?,?)",
				params: [row.id, row.item_id, row.item_name, row.action, row.details, row.created_at, row.actor],
			},
		]);
	}
};

/** The built-in roles, the capture's four accounts and the `nobody` role it wrote. */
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
		readonly accept?: string;
	} = {},
): Promise<Routed> => {
	const headers = new Headers();
	if (init.cookie !== undefined) {
		headers.set("cookie", init.cookie);
	}
	if (init.accept !== undefined) {
		headers.set("Accept", init.accept);
	}
	const request = new Request(`${ENVIRONMENT.publicBase}${path}`, {
		method: init.method ?? "GET",
		headers,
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

/** The device id the replay mints, per session: `apo_dev` is what the capture's own jar carried. */
interface Jar {
	cookie: string;
	device: string | null;
}

interface Played {
	readonly sql: Sql;
	readonly jars: Readonly<Record<string, Jar>>;
	readonly last: Routed;
}

/**
 * Replay the capture's requests up to and including `state`, from a fresh install, and answer that
 * answer's response — the method, path, JSON arm, session and cookie state the fixture recorded.
 */
const replayThrough = async (state: string): Promise<Played> => {
	const sql = fresh();
	await runMigrations(sql);
	await seedSettings(sql);
	await seedState(sql);
	await seedUsers(sql);
	const jars: Record<string, Jar> = {
		admin: { cookie: await sessionCookie(sql, "admin", CSRF.admin), device: null },
		admin2: { cookie: await sessionCookie(sql, "admin", CSRF.admin2), device: null },
		viewer: { cookie: await sessionCookie(sql, "viewer", CSRF.viewer), device: null },
		nobody: { cookie: await sessionCookie(sql, "nobody", CSRF.nobody), device: null },
	};
	let last: Routed | null = null;
	for (const name of ORDER) {
		const answer = ANSWERS[name];
		if (answer === undefined) {
			throw new Error(`php-item.json carries no ${name} answer`);
		}
		const request = answer.request;
		const jar = request.who === "anon" ? null : (jars[request.who] ?? null);
		let cookie: string | undefined;
		if (request.cookie === "no-cookie") {
			cookie = undefined;
		} else if (jar === null) {
			cookie = CONSENTED;
		} else {
			cookie =
				request.cookie === "device" && jar.device !== null
					? `${jar.cookie}; apo_dev=${jar.device}`
					: jar.cookie;
		}
		last = await send(sql, request.path, {
			...(cookie === undefined ? {} : { cookie }),
			method: request.method,
			...(request.json ? { accept: "application/json" } : {}),
		});
		if (jar !== null) {
			for (const line of last.headers.getSetCookie()) {
				const match = /^apo_dev=([0-9a-f]{32})/.exec(line);
				if (match !== null) {
					jar.device = match[1] as string;
				}
			}
		}
		if (name === state) {
			return { sql, jars, last };
		}
	}
	throw new Error(`${state} is not in php-item.json`);
};

/** The fixture stores every session's token as `<csrf>`; this replay prints the one that sent it. */
const expected = (state: string): string => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-item.json carries no ${state} answer`);
	}
	const token = answer.request.who === "anon" ? "" : CSRF[answer.request.who];
	return answer.body.split("<csrf>").join(token);
};

/**
 * The status, the type, the cache control and the bytes of one captured answer. `Expires` and
 * `Pragma` are v3's session cache limiter (D361): recorded in the fixture, not asserted here, because
 * v4 emits them on refusals and not on a rendered page.
 */
const check = (state: string, routed: Routed): void => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-item.json carries no ${state} answer`);
	}
	expect(routed.status, `${state} status`).toBe(answer.status);
	expect(routed.headers.get("content-type"), `${state} content-type`).toBe(answer.contentType);
	expect(routed.headers.get("cache-control"), `${state} cache-control`).toBe(answer.cacheControl);
	same(routed.text, expected(state), state);
};

/** The `apo_dev` lines the answer carries, by attribute — never by digest (D442). */
const deviceCookies = (headers: Headers, state: string): string[][] =>
	headers
		.getSetCookie()
		.filter((line) => line.startsWith("apo_dev="))
		.map((line) => {
			const attrs = line
				.split(";")
				.slice(1)
				.map((part) => {
					const raw = part.trim();
					const eq = raw.indexOf("=");
					if (eq === -1) {
						return raw.toLowerCase();
					}
					const key = raw.slice(0, eq).trim().toLowerCase();
					return key === "expires" ? "expires=<date>" : `${key}=${raw.slice(eq + 1).trim()}`;
				});
			expect(line, `${state} device value`).toMatch(/^apo_dev=[0-9a-f]{32};/);
			return attrs;
		});

const wantedDevice = (state: string): readonly (readonly string[])[] =>
	(ANSWERS[state]?.setCookie ?? [])
		.filter((cookie) => cookie.name === "apo_dev")
		.map((cookie) => cookie.attributes);

describe("the item page", () => {
	it(
		"renders v3's bytes for photos, the history and the notes",
		async () => {
			for (const state of [
				"itemPhotos",
				"itemOnePhoto",
				"itemNoPhoto",
				"itemMarkdown",
				"itemTrail",
			] as const) {
				const played = await replayThrough(state);
				check(state, played.last);
			}
		},
		SLOW_TEST_MS,
	);

	it(
		"clamps ?p= to the last photo and max(0, int) the first",
		async () => {
			// 2 is the third of three; 99 the last; -1 the first.
			for (const state of ["itemP2", "itemP99", "itemPNegative"] as const) {
				const played = await replayThrough(state);
				check(state, played.last);
			}
			const third = await replayThrough("itemP2");
			expect(third.last.text).toContain('data-index="2"');
			const last = await replayThrough("itemP99");
			expect(last.last.text).toContain('data-index="2"');
			const first = await replayThrough("itemPNegative");
			expect(first.last.text).toContain('data-index="0"');
		},
		SLOW_TEST_MS,
	);

	it(
		"prints the four toasts in v3's order of precedence",
		async () => {
			const undone = await replayThrough("itemUndone");
			check("itemUndone", undone.last);
			expect(undone.last.text).toContain('<div class="toast" role="status">Undone</div>');
			const edited = await replayThrough("itemEdited");
			check("itemEdited", edited.last);
			expect(edited.last.text).toContain("Photo saved as a new version");
			const reordered = await replayThrough("itemReordered");
			check("itemReordered", reordered.last);
			expect(reordered.last.text).toContain("Photo order saved");
			const merged = await replayThrough("itemMerged");
			check("itemMerged", merged.last);
			expect(merged.last.text).toContain("Merged “Saw” into this item");
			// `undone` wins when both are asked for.
			const both = await replayThrough("itemUndoneAndEdited");
			check("itemUndoneAndEdited", both.last);
			expect(both.last.text).toContain(">Undone</div>");
		},
		SLOW_TEST_MS,
	);

	it(
		"shows the expiry and lending states the store holds",
		async () => {
			const overdue = await replayThrough("itemOverdue");
			check("itemOverdue", overdue.last);
			expect(overdue.last.text).toContain("Overdue");
			expect(overdue.last.text).toContain("is-overdue");
			const soon = await replayThrough("itemSoon");
			check("itemSoon", soon.last);
			expect(soon.last.text).toContain("Expires in 3 days");
			const expired = await replayThrough("itemNoPhoto");
			expect(expired.last.text).toContain("Expired");
		},
		SLOW_TEST_MS,
	);

	it(
		"records the view once, appends the cookie, and never on a fetch",
		async () => {
			// The first view mints `apo_dev`; the line's attributes are v3's.
			const first = await replayThrough("itemPhotos");
			const minted = deviceCookies(first.last.headers, "itemPhotos");
			expect(minted).toHaveLength(1);
			expect(minted).toEqual(wantedDevice("itemPhotos").map((attrs) => attrs));

			// The second view carries it back and must set nothing.
			const again = await replayThrough("itemPhotosAgain");
			check("itemPhotosAgain", again.last);
			expect(deviceCookies(again.last.headers, "itemPhotosAgain")).toHaveLength(0);

			// A fetch never records — the jar has no device id yet, so nothing is minted.
			const fetched = await replayThrough("itemJson");
			check("itemJson", fetched.last);
			expect(deviceCookies(fetched.last.headers, "itemJson")).toHaveLength(0);
			expect(fetched.jars.admin2?.device).toBeNull();

			// ...and the same session's next plain view does.
			const page = await replayThrough("itemJsonThenPage");
			check("itemJsonThenPage", page.last);
			expect(deviceCookies(page.last.headers, "itemJsonThenPage")).toHaveLength(1);

			// A viewer's first view mints one too.
			const viewer = await replayThrough("itemViewer");
			expect(deviceCookies(viewer.last.headers, "itemViewer")).toHaveLength(1);

			// And the row it writes is the fixture's: the scope is the device and the item is 1.
			const rows = await first.sql.all({
				sql: "SELECT scope, item_id FROM recent_views",
				params: [],
			});
			expect(rows).toHaveLength(1);
			const device = first.jars.admin?.device ?? "";
			expect(String(rows[0]?.scope)).toBe(`d:${device}`);
			expect(Number(rows[0]?.item_id)).toBe(1);
		},
		SLOW_TEST_MS,
	);

	it(
		"answers the error page for a miss on both arms, and keeps the role's shell",
		async () => {
			// `missing()` returns the page; it does not throw, so the JSON arm is never reached.
			const page = await replayThrough("itemMissing");
			check("itemMissing", page.last);
			expect(page.last.text).toContain("Item not found.");
			const json = await replayThrough("itemMissingJson");
			check("itemMissingJson", json.last);
			expect(json.last.text).toContain("Item not found.");
			expect(json.last.headers.get("content-type")).toBe("text/html; charset=UTF-8");

			// A viewer's page carries its role's classes; the admin's does not (D441).
			const viewer = await replayThrough("itemViewer");
			check("itemViewer", viewer.last);
			expect(viewer.last.text).toContain("role-viewer");
			const admin = await replayThrough("itemPhotos");
			expect(admin.last.text).not.toContain("role-viewer");
		},
		SLOW_TEST_MS,
	);

	it(
		"answers HEAD as the GET without a body, and the refusals as v3 does",
		async () => {
			const head = await replayThrough("itemHead");
			check("itemHead", head.last);
			expect(head.last.text).toBe("");

			const nobody = await replayThrough("itemNobody");
			check("itemNobody", nobody.last);
			expect(nobody.last.status).toBe(403);

			const signedOut = await replayThrough("itemSignedOut");
			check("itemSignedOut", signedOut.last);
			expect(signedOut.last.headers.get("location")).toBe("/login");

			// No consent at all: this app's guest browsing is off, so the answer is the same redirect.
			const noConsent = await replayThrough("itemNoConsent");
			check("itemNoConsent", noConsent.last);
			expect(noConsent.last.status).toBe(303);
		},
		SLOW_TEST_MS,
	);
});
