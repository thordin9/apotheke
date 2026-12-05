// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the answers are v3's own bytes, captured at `785fc514`.
//
// The item write, end to end (plan §5 S2.2e-3, D460): v3's `ItemController::save()` `:97-248` over
// `ItemRepository::save()/saveRef()` `:127-255` with `hosted()` `:299-302`, `UndoTokens`' create half
// (`create()` `:129-139`, `snapshot()` `:59-96`, `prune()` `:232-256`) and `RoutePermission::need()`'s
// `/save` rule (`:97-102`).
//
// The oracle is `php-save.json`, produced by `v4/scripts/gen-save-fixture.sh` from the running app
// with `APOTHEKE_CLOCK=2026-06-15 09:00:00`. Every answer is compared BYTE FOR BYTE; the only
// normalisation is a session's CSRF token (`<csrf>`, four sessions) and the version the footer prints
// (`<version>`).
//
// This capture is a SEQUENCE and the order is the point: a create moves the next id, an edit that
// changes a field is what puts an undo token in an edit's `Location`, and the answer after it is the
// same request with nothing changed and no token. Each case replays the recorded requests up to its
// own answer, against the fixture's own starting rows.
//
// The LAST case compares the end state — locations, categories, items, tags, item tags, photos,
// activity and undo tokens — with the rows v3 left, so a divergence the HTTP answer cannot show stays
// visible. There are exactly two, both named here and in `S2.2e-3`'s DoD:
//
//   * a posted photo is STORED by v3 and not by v4 (no codec, D436): the redirect is equal, the
//     `item_photos` row for item 10 is not, and `items.image` for that item is `<stored>` against
//     `null` (D461);
//   * an undo token's 32 random hex is `<token>` on both sides by construction, so only its action,
//     label, payload, files and expiry are compared.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { hosted, hostedRefusal } from "../../src/catalog/item-save";
import { D1Sql } from "../../src/db/d1";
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
import fixture from "../fixtures/php-save.json";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";
const ADMIN_CSRF = "0123456789abcdef".repeat(4);
const VIEWER_CSRF = "fedcba9876543210".repeat(4);
const MAKER_CSRF = "a1a1a1a1a1a1a1a1".repeat(4);
const STEWARD_CSRF = "b2b2b2b2b2b2b2b2".repeat(4);

interface Captured {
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
		readonly who: "admin" | "viewer" | "maker" | "steward" | "anon";
		readonly csrf: boolean;
		readonly photo: boolean;
	};
}

const ANSWERS = fixture.answers as unknown as Readonly<Record<string, Captured>>;
const ORDER = Object.keys(ANSWERS);
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, SettingValue>>;
const ENVIRONMENT = fixture.environment as unknown as {
	readonly publicBase: string;
	readonly clock: string;
	readonly timezone: string;
};
const STATE = fixture.state as unknown as {
	readonly locations: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly categories: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly items: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly tags: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly item_tags: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly item_photos: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly users: ReadonlyArray<{ readonly id: number; readonly username: string; readonly role: string }>;
	readonly roles: ReadonlyArray<{
		readonly role_key: string;
		readonly name: string;
		readonly perms: string;
	}>;
};
const FINAL = fixture.final as unknown as {
	readonly locations: ReadonlyArray<Record<string, unknown>>;
	readonly categories: ReadonlyArray<Record<string, unknown>>;
	readonly items: ReadonlyArray<Record<string, unknown>>;
	readonly tags: ReadonlyArray<Record<string, unknown>>;
	readonly item_tags: ReadonlyArray<Record<string, unknown>>;
	readonly item_photos: ReadonlyArray<Record<string, unknown>>;
	readonly activity: ReadonlyArray<Record<string, unknown>>;
	readonly undo_tokens: ReadonlyArray<Record<string, unknown>>;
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

/** Byte equality with the FIRST difference named, not a 10 KB dump. */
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
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.2e-3-save-${n}`)) as unknown as InstallationStub,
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

/** Every row the capture's database held, with its own ids and stored keys. */
const seedDataset = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM item_tags" },
		{ sql: "DELETE FROM tags" },
		{ sql: "DELETE FROM item_photos" },
		{ sql: "DELETE FROM items" },
		{ sql: "DELETE FROM locations" },
		{ sql: "DELETE FROM categories" },
		{ sql: "DELETE FROM activity" },
		{ sql: "DELETE FROM undo_tokens" },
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
					lent_to, lent_at, lent_due, favourite, notes, sort_key, search, created_at, updated_at, image,
					purchase_date, serial, barcode)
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
					row.serial,
					row.barcode,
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
				sql: "INSERT INTO item_photos (id, item_id, file, position, created_at) VALUES (?,?,?,?,?)",
				params: [row.id, row.item_id, row.file, row.position, row.created_at],
			},
		]);
	}
};

/** The built-in roles, the capture's four accounts, and the two roles it wrote. */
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
				sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,0,'2026-06-15 00:00:00')",
				params: [role.role_key, role.name, role.perms],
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
		readonly body?: BodyInit;
		readonly contentType?: string;
		readonly accept?: string;
	} = {},
): Promise<Routed> => {
	const headers = new Headers();
	headers.set("cookie", init.cookie ?? CONSENTED);
	// A `FormData` body carries its own multipart boundary: setting a type would strip it.
	if (init.contentType !== undefined && init.contentType !== "") {
		headers.set("Content-Type", init.contentType);
	}
	headers.set("Origin", ENVIRONMENT.publicBase);
	headers.set("Referer", `${ENVIRONMENT.publicBase}${path}`);
	if (init.accept !== undefined) {
		headers.set("Accept", init.accept);
	}
	const request = new Request(`${ENVIRONMENT.publicBase}${path}`, {
		method: "POST",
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

const TOKENS: Readonly<Record<string, string>> = {
	admin: ADMIN_CSRF,
	viewer: VIEWER_CSRF,
	maker: MAKER_CSRF,
	steward: STEWARD_CSRF,
};

interface Played {
	readonly sql: Sql;
	readonly last: Routed;
}

/**
 * Replay the capture's requests up to and including `state`, from a fresh install, and answer that
 * answer's response. Every request is the fixture's own: the method, path, fields, JSON arm, session
 * and token.
 */
const replayThrough = async (state: string): Promise<Played> => {
	const sql = fresh();
	await runMigrations(sql);
	await seedSettings(sql);
	await seedDataset(sql);
	await seedUsers(sql);
	const cookies: Record<string, string> = {
		admin: await sessionCookie(sql, "admin", ADMIN_CSRF),
		viewer: await sessionCookie(sql, "viewer", VIEWER_CSRF),
		maker: await sessionCookie(sql, "maker", MAKER_CSRF),
		steward: await sessionCookie(sql, "steward", STEWARD_CSRF),
	};
	let last: Routed | null = null;
	for (const name of ORDER) {
		const answer = ANSWERS[name];
		if (answer === undefined) {
			throw new Error(`php-save.json carries no ${name} answer`);
		}
		const request = answer.request;
		const cookie = request.who === "anon" ? CONSENTED : cookies[request.who];
		let body: BodyInit | undefined;
		let contentType = "application/x-www-form-urlencoded";
		if (request.photo) {
			// D461: v4 stores nothing, so the bytes are only what makes the request a multipart POST.
			const form = new FormData();
			for (const [key, value] of request.form ?? []) {
				form.append(key, value);
			}
			if (request.csrf) {
				form.append("csrf", TOKENS[request.who] ?? ADMIN_CSRF);
			}
			form.append(
				"photo",
				new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], "posted.jpg", { type: "image/jpeg" }),
			);
			body = form;
			contentType = "";
		} else if (request.form !== null) {
			const form = new URLSearchParams();
			for (const [key, value] of request.form) {
				form.append(key, value);
			}
			if (request.csrf) {
				form.append("csrf", TOKENS[request.who] ?? ADMIN_CSRF);
			}
			body = form.toString();
		} else if (request.csrf) {
			body = new URLSearchParams({ csrf: TOKENS[request.who] ?? ADMIN_CSRF }).toString();
		}
		last = await send(sql, request.path, {
			...(cookie === undefined ? {} : { cookie }),
			...(body === undefined ? {} : { body }),
			...(contentType === "" ? {} : { contentType }),
			...(request.json ? { accept: "application/json" } : {}),
		});
		if (name === state) {
			return { sql, last };
		}
	}
	throw new Error(`${state} is not in php-save.json`);
};

/** The fixture stores every session's token as `<csrf>`; this replay prints the one that sent it. */
const expected = (state: string): string => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-save.json carries no ${state} answer`);
	}
	const token = TOKENS[answer.request.who] ?? ADMIN_CSRF;
	return answer.body.split("<csrf>").join(token);
};

/** The status, the type, the cache control, the `Location` and the bytes of one captured answer. */
const check = (state: string, routed: Routed): void => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-save.json carries no ${state} answer`);
	}
	expect(routed.status, `${state} status`).toBe(answer.status);
	expect(routed.headers.get("content-type"), `${state} content-type`).toBe(answer.contentType);
	expect(routed.headers.get("cache-control"), `${state} cache-control`).toBe(answer.cacheControl);
	expect(routed.headers.get("location"), `${state} location`).toBe(answer.location ?? null);
	same(routed.text, expected(state), state);
};

const row = async (
	sql: Sql,
	query: string,
	params: ReadonlyArray<unknown> = [],
): Promise<Record<string, unknown> | null> => {
	const rows = await sql.all({ sql: query, params });
	return rows[0] ?? null;
};

describe("the creates", () => {
	it(
		"saves an item and answers /?saved=<id>, with its history and its tags",
		async () => {
			const played = await replayThrough("saveCreate");
			check("saveCreate", played.last);
			expect(played.last.headers.get("location")).toBe("/?saved=7");

			const item = await row(played.sql, "SELECT * FROM items WHERE id = 7");
			expect(item?.name).toBe("New lamp");
			expect(Number(item?.location_id)).toBe(4);
			expect(Number(item?.category_id)).toBe(2);
			expect(Number(item?.quantity)).toBe(2);
			// `ItemInput::money()`: "12.50" is 1250 cents.
			expect(Number(item?.value_cents)).toBe(1250);
			expect(String(item?.sort_key)).toBe("new lamp");
			const tags = await played.sql.all({
				sql: "SELECT t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = 7",
			});
			expect(tags.map((tag) => String(tag.name))).toEqual(["light"]);
			const history = await row(played.sql, "SELECT action, details, actor FROM activity WHERE item_id = 7");
			expect(String(history?.action)).toBe("created");
			expect(JSON.parse(String(history?.details))).toEqual({
				location: "Garage",
				category: "Tools",
				quantity: 2,
				tags: ["light"],
			});
			expect(String(history?.actor)).toBe("admin");
		},
		SLOW_TEST_MS,
	);

	it(
		"answers the fetch arm with the same redirect, as JSON",
		async () => {
			const played = await replayThrough("saveCreateJson");
			check("saveCreateJson", played.last);
			expect(JSON.parse(played.last.text)).toEqual({ ok: true, redirect: "/?saved=12" });
		},
		SLOW_TEST_MS,
	);

	it(
		'keeps the picks on "Save & new" and filters the ones that are null',
		async () => {
			const played = await replayThrough("saveCreateAnother");
			check("saveCreateAnother", played.last);
			expect(played.last.headers.get("location")).toBe("/new?loc=4&cat=2&saved=8");
		},
		SLOW_TEST_MS,
	);

	it(
		'leaves a pick out of the "Save & new" query when it is empty',
		async () => {
			const played = await replayThrough("saveCreateAnotherOne");
			check("saveCreateAnotherOne", played.last);
			expect(played.last.headers.get("location")).toBe("/new?loc=4&saved=9");
		},
		SLOW_TEST_MS,
	);

	it(
		"creates a typed-in location and the item in one unit of work",
		async () => {
			const played = await replayThrough("saveCreateInline");
			check("saveCreateInline", played.last);
			expect(played.last.headers.get("location")).toBe("/?saved=10");
			const location = await row(
				played.sql,
				"SELECT id, name, parent_id FROM locations WHERE name = 'Attic loft'",
			);
			expect(location?.name).toBe("Attic loft");
			expect(location?.parent_id).toBeNull();
			const item = await row(played.sql, "SELECT location_id FROM items WHERE id = 10");
			expect(Number(item?.location_id)).toBe(Number(location?.id));
			const history = await row(played.sql, "SELECT details FROM activity WHERE item_id = 10");
			expect(JSON.parse(String(history?.details))).toEqual({ location: "Attic loft", quantity: 1 });
		},
		SLOW_TEST_MS,
	);

	it(
		"stores no photo, where v3 stores one — the named divergence (D461)",
		async () => {
			const played = await replayThrough("saveCreatePhoto");
			// v3's answer, byte for byte: the redirect and the headers are the same.
			check("saveCreatePhoto", played.last);
			expect(played.last.headers.get("location")).toBe("/?saved=13");
			// The item itself IS saved: what is missing is the photo.
			const item = await row(played.sql, "SELECT name, image FROM items WHERE id = 13");
			expect(item?.name).toBe("Photographed thing");
			expect(item?.image).toBeNull();
			// v3 leaves one `item_photos` row for it; the capture keeps that visible, and v4 has none.
			expect(FINAL.item_photos.filter((photo) => Number(photo.item_id) === 13)).toHaveLength(1);
			const photos = await played.sql.all({ sql: "SELECT id FROM item_photos WHERE item_id = 13" });
			expect(photos).toHaveLength(0);
			// Its history says nothing about a photo, because there is no photo to undo.
			const history = await row(played.sql, "SELECT details FROM activity WHERE item_id = 13");
			expect(JSON.parse(String(history?.details))).toEqual({ location: "Garage", quantity: 1 });
		},
		SLOW_TEST_MS,
	);

	it(
		'reads "12,5" as a decimal, not as a group',
		async () => {
			const played = await replayThrough("saveValueComma");
			check("saveValueComma", played.last);
			const item = await row(played.sql, "SELECT value_cents FROM items WHERE id = 11");
			expect(Number(item?.value_cents)).toBe(1250);
		},
		SLOW_TEST_MS,
	);
});

describe("the edits", () => {
	it(
		"carries an undo token when a field changed",
		async () => {
			const played = await replayThrough("saveEditChange");
			expect(played.last.status).toBe(303);
			expect(played.last.headers.get("location")).toMatch(/^\/item\/1\?undo=[0-9a-f]{32}$/);
			const token = String(played.last.headers.get("location")).split("undo=")[1];
			const stored = await row(
				played.sql,
				"SELECT action, label, payload, files, expires_at FROM undo_tokens WHERE token = ?",
				[token],
			);
			expect(String(stored?.action)).toBe("edit");
			expect(String(stored?.label)).toBe("Saved “Hammer”");
			expect(String(stored?.files)).toBe("[]");
			expect(String(stored?.expires_at)).toBe("2026-06-15 09:00:30");
			const payload = JSON.parse(String(stored?.payload)) as {
				items: Array<{ row: Record<string, unknown>; tags: string[] }>;
			};
			expect(payload.items).toHaveLength(1);
			// The snapshot is the item BEFORE the save: quantity 1, and its tags in the stored order.
			expect(payload.items[0]?.row.quantity).toBe(1);
			expect(payload.items[0]?.tags).toEqual(["Tools", "winter"]);
			const item = await row(played.sql, "SELECT quantity FROM items WHERE id = 1");
			expect(Number(item?.quantity)).toBe(3);
			const history = await played.sql.all({
				sql: "SELECT action FROM activity WHERE item_id = 1 ORDER BY id",
			});
			expect(history.map((entry) => String(entry.action))).toEqual(["edited", "quantity"]);
		},
		SLOW_TEST_MS,
	);

	it(
		"writes no token when nothing changed, though the tag order still reads as a change",
		async () => {
			const played = await replayThrough("saveEditSame");
			check("saveEditSame", played.last);
			expect(played.last.headers.get("location")).toBe("/item/1");
			const tokens = await played.sql.all({ sql: "SELECT token FROM undo_tokens" });
			expect(tokens).toHaveLength(1);
			// v3 logs the tags row anyway: `implode(', ', …)` compares "Tools, winter" with "winter, Tools".
			const history = await played.sql.all({
				sql: "SELECT details FROM activity WHERE item_id = 1 ORDER BY id",
			});
			expect(JSON.parse(String(history[history.length - 1]?.details))).toEqual({
				changes: { tags: ["Tools, winter", "winter, Tools"] },
			});
		},
		SLOW_TEST_MS,
	);

	it(
		"refuses a maker’s save of an EXISTING item, because /save is `edit` with an id",
		async () => {
			const played = await replayThrough("saveMakerEdits");
			check("saveMakerEdits", played.last);
			expect(played.last.status).toBe(403);
			expect(played.last.text).toContain("it needs the “Edit” permission");
			// Nothing was written.
			const item = await row(played.sql, "SELECT name FROM items WHERE id = 1");
			expect(item?.name).toBe("Hammer");
		},
		SLOW_TEST_MS,
	);

	it(
		"refuses a move by a role that may edit and not move — the handler’s own gate",
		async () => {
			const played = await replayThrough("saveEditMoveDenied");
			check("saveEditMoveDenied", played.last);
			expect(played.last.status).toBe(403);
			expect(played.last.text).toContain("it needs the “Move” permission");
			const item = await row(played.sql, "SELECT location_id FROM items WHERE id = 1");
			expect(Number(item?.location_id)).toBe(7);
		},
		SLOW_TEST_MS,
	);

	it(
		"lets the same role save without moving, and gives the edit its token",
		async () => {
			const played = await replayThrough("saveStewardEdits");
			expect(played.last.status).toBe(303);
			expect(played.last.headers.get("location")).toMatch(/^\/item\/1\?undo=[0-9a-f]{32}$/);
			const item = await row(played.sql, "SELECT name FROM items WHERE id = 1");
			expect(item?.name).toBe("Hammer (steward)");
			const history = await row(
				played.sql,
				"SELECT details, actor FROM activity WHERE item_id = 1 ORDER BY id DESC LIMIT 1",
			);
			expect(JSON.parse(String(history?.details))).toEqual({
				changes: { name: ["Hammer", "Hammer (steward)"], tags: ["Tools, winter", "winter, Tools"] },
			});
			expect(String(history?.actor)).toBe("steward");
		},
		SLOW_TEST_MS,
	);

	it(
		"removes the cover photo, renumbers the rest and mirrors the new cover — with no token",
		async () => {
			const played = await replayThrough("saveEditRemoveImage");
			check("saveEditRemoveImage", played.last);
			// The strip that decides the token drops `image`, so a cover change writes none.
			expect(played.last.headers.get("location")).toBe("/item/1");
			const photos = await played.sql.all({
				sql: "SELECT file, position FROM item_photos WHERE item_id = 1 ORDER BY position",
			});
			expect(photos.map((photo) => [String(photo.file), Number(photo.position)])).toEqual([
				["b2c3d4e5f60718293a4b5c6d7e8f9012.jpg", 0],
				["c3d4e5f60718293a4b5c6d7e8f90123.jpg", 1],
			]);
			const item = await row(played.sql, "SELECT image FROM items WHERE id = 1");
			expect(String(item?.image)).toBe("b2c3d4e5f60718293a4b5c6d7e8f9012.jpg");
		},
		SLOW_TEST_MS,
	);
});

describe("the refusals", () => {
	it(
		"re-renders the form at 422 with what was posted, and writes nothing",
		async () => {
			const noName = await replayThrough("saveNoName");
			check("saveNoName", noName.last);
			expect(noName.last.text).toContain("Please give the item a name.");

			const longName = await replayThrough("saveLongName");
			check("saveLongName", longName.last);
			expect(longName.last.text).toContain("Name is too long (at most 200 characters).");

			const quantity = await replayThrough("saveBadQuantity");
			check("saveBadQuantity", quantity.last);
			expect(quantity.last.text).toContain("Quantity must be a whole number between 0 and 1,000,000.");

			const nameless = await replayThrough("saveNewNoName");
			check("saveNewNoName", nameless.last);
			expect(nameless.last.text).toContain("Type a name for the new location.");

			const vanished = await replayThrough("saveVanishedLocation");
			check("saveVanishedLocation", vanished.last);
			expect(vanished.last.text).toContain("That location no longer exists. Please pick another.");

			// Nothing any of the five wrote: the five creates before them are all there is.
			const items = await row(vanished.sql, "SELECT COUNT(*) AS n FROM items");
			expect(Number(items?.n)).toBe(12);
			const locations = await row(vanished.sql, "SELECT COUNT(*) AS n FROM locations");
			expect(Number(locations?.n)).toBe(9);
			const refused = await row(
				vanished.sql,
				"SELECT COUNT(*) AS n FROM items WHERE name IN ('Nameless place','Gone place','Too many')",
			);
			expect(Number(refused?.n)).toBe(0);
			const located = await row(
				vanished.sql,
				"SELECT COUNT(*) AS n FROM locations WHERE name = 'Attic loft'",
			);
			expect(Number(located?.n)).toBe(1);
		},
		SLOW_TEST_MS,
	);

	it(
		"answers a refusal to a fetch as {ok:false,error} at the same status",
		async () => {
			const played = await replayThrough("saveNoNameJson");
			check("saveNoNameJson", played.last);
			expect(JSON.parse(played.last.text)).toEqual({ ok: false, error: "Please give the item a name." });
		},
		SLOW_TEST_MS,
	);

	it(
		"answers the thrown 404 on both arms — this route THROWS where show() returns",
		async () => {
			const page = await replayThrough("saveMissingPage");
			check("saveMissingPage", page.last);
			expect(page.last.text).toContain("Item not found.");

			const json = await replayThrough("saveMissingJson");
			check("saveMissingJson", json.last);
			expect(JSON.parse(json.last.text)).toEqual({ ok: false, error: "Item not found." });
		},
		SLOW_TEST_MS,
	);

	it(
		"answers 419 without the token, 403 to a role without create, and 303 to /login",
		async () => {
			// The page, the sentence and the status are v3's, and since S1.9 so is the caching line:
			// a CSRF refusal is answered after the session's cache limiter, so it carries CI4's triple
			// rather than the bare `no-store` D136 named and S1.9 closed.
			const noToken = await replayThrough("saveNoCsrf");
			expect(noToken.last.status).toBe(419);
			expect(noToken.last.headers.get("content-type")).toBe(ANSWERS.saveNoCsrf?.contentType);
			expect(noToken.last.headers.get("cache-control")).toBe("no-store, max-age=0, no-cache");
			same(noToken.last.text, expected("saveNoCsrf"), "saveNoCsrf");

			const viewer = await replayThrough("saveViewer");
			check("saveViewer", viewer.last);
			expect(viewer.last.status).toBe(403);

			const signedOut = await replayThrough("saveSignedOut");
			check("saveSignedOut", signedOut.last);
			expect(signedOut.last.headers.get("location")).toBe("/login");
		},
		SLOW_TEST_MS,
	);
});

describe("the rows the sequence leaves", () => {
	it(
		"matches v3's end state, except for the photo v4 cannot store (D461)",
		async () => {
			// The sequence's last step: the end state is whatever the whole capture left.
			const played = await replayThrough("saveCreatePhoto");
			const sql = played.sql;
			const dump = async (query: string): Promise<Array<Record<string, unknown>>> => {
				const rows = await sql.all({ sql: query });
				return rows.map((entry) => ({ ...entry }));
			};

			expect(
				await dump("SELECT id, name, name_key, sort_key, is_default, parent_id FROM locations ORDER BY id"),
			).toEqual(FINAL.locations);
			expect(
				await dump("SELECT id, name, name_key, sort_key, is_default FROM categories ORDER BY id"),
			).toEqual(FINAL.categories);
			expect(await dump("SELECT id, name, name_key, sort_key FROM tags ORDER BY id")).toEqual(FINAL.tags);
			expect(await dump("SELECT item_id, tag_id FROM item_tags ORDER BY item_id, tag_id")).toEqual(
				FINAL.item_tags,
			);
			// The photo divergence touches one item in three tables, and each is named here:
			// v3 records `photo: true` on the create that stored a photo, v4 stores none so its
			// history says nothing it cannot back with a row, and the photo row itself is absent.
			const activity = await dump(
				"SELECT item_id, item_name, action, details, actor FROM activity ORDER BY id",
			);
			const wantedActivity = FINAL.activity.map((entry) => {
				if (Number(entry.item_id) !== 13) {
					return { ...entry };
				}
				const details = JSON.parse(String(entry.details)) as Record<string, unknown>;
				delete details.photo;
				return { ...entry, details: JSON.stringify(details) };
			});
			expect(activity).toEqual(wantedActivity);

			// The items: v3's row for row, with item 13's `image` being the photo v4 never stored.
			const items = await dump(
				`SELECT id, name, location_id, category_id, quantity, min_qty, expires_on, value_cents, notes, image,
					serial, barcode, updated_at FROM items ORDER BY id`,
			);
			expect(items).toEqual(
				FINAL.items.map((entry) => (Number(entry.id) === 13 ? { ...entry, image: null } : { ...entry })),
			);

			// The photos: the seeded three minus the cover `remove_image` deleted, and NOT item 10's.
			expect(await dump("SELECT id, item_id, file, position FROM item_photos ORDER BY id")).toEqual(
				FINAL.item_photos.filter((photo) => Number(photo.item_id) !== 13).map((photo) => ({ ...photo })),
			);

			// The two tokens: v3's label, payload, files and expiry, under v4's own random token.
			const tokens = await dump(
				"SELECT action, label, payload, files, created_at, expires_at FROM undo_tokens ORDER BY action, label",
			);
			const wantedTokens = FINAL.undo_tokens.map((entry) => {
				const copy = { ...entry };
				delete copy.token;
				return copy;
			});
			expect(tokens).toEqual(wantedTokens);
		},
		SLOW_TEST_MS,
	);
});

describe("the hosted refusal", () => {
	it("is decided by the driver, and names every kind the form typed", () => {
		// `hosted()` `:299-302` is `$this->db instanceof D1\Connection`: the DRIVER decides, not a
		// setting. A `D1Sql` over a stub is enough to answer that question — `d1.spec.ts` builds one
		// the same way — and it is the only shape of this test that does not write to the shared D1
		// database every spec file is also using. That is named, not hidden: the route-level exchange
		// on a real D1 is NOT covered by this slice.
		const d1 = new D1Sql({
			prepare: () => {
				throw new Error("the stub is never queried");
			},
		} as unknown as D1Database);
		const sql = fresh();
		expect(hosted(d1)).toBe(true);
		expect(hosted(sql)).toBe(false);

		const one = hostedRefusal(["location"]);
		expect(one?.status).toBe(422);
		expect(one?.message).toBe(
			"On the hosted catalog, add the new location first, then choose it for the item.",
		);
		const both = hostedRefusal(["location", "category"]);
		expect(both?.message).toBe(
			"On the hosted catalog, add the new location and category first, then choose it for the item.",
		);
		expect(hostedRefusal([])).toBeNull();
	});
});
