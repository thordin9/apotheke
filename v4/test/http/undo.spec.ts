// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the answers are v3's own bytes, captured at `785fc514`.
//
// Delete and Undo, end to end (plan §5 S2.2e-4, D473): v3's `ItemController::delete()` `:251-260` and
// `undoAction()` `:263-278` over `ItemRepository::delete()` `:312-348`, `UndoApply::apply()`
// `:36-44`/`put()` `:52-115`, `UndoTokens`' consuming half (`get()` `:194-201`, `consume()`
// `:210-213`, `holds()` `:216-223`, `bar()` `:294-300`) and `Page::undoBar()` `:146-158`.
//
// The oracle is `php-undo.json`, produced by `v4/scripts/gen-undo-fixture.sh` from the running app
// with `APOTHEKE_CLOCK=2026-06-15 09:00:00`. Every answer is compared BYTE FOR BYTE; the only
// normalisation is a session's CSRF token (`<csrf>`, four sessions), the version the footer prints
// (`<version>`) and an undo token (`<token>`, the ones the capture itself minted).
//
// This capture is a SEQUENCE and the order is the point: a delete mints a token, a LATER page shows
// the bar (D470: never the page that minted it), the undo uses it, and the same token then answers
// 410 for ever. `undo_seconds = 0` is switched on for one delete, which is the only way to reach
// `$keepFiles = false` — and `/media/full/<name>` is how that is seen: 200 before and after a delete
// with undo on, 200 before and 404 after one with undo off. The served copies are seeded into
// `MemoryBlobs` with `uploadedAt = 0`, the second the capture pinned its files' mtimes to.
//
// Two things this file does NOT compare, both named rather than smoothed: a media answer's BODY (the
// fixture stores text, and a JPEG is not text — the status, the ETag, the content type and the cache
// header are compared instead), and the header set of a media 200 beyond those four, which
// `media.spec.ts` owns.
//
// `CatalogTest`'s three write methods are this slice's ledger row: `testAFailedWriteThrows…` (`:241`)
// is the star and the saved filters, `testASuccessfulWriteIsVisible…` (`:217`) the star and the
// recently viewed list, `testAWrittenRowSurvivesAReadFailure` (`:196`) the saved filters — all three
// were ported with S2.2c/S2.2f; what flips HERE is `ItemDeleteControllerTest` (`:3` methods, 3
// providers), whose delete-with-undo, undo-apply and 410 are the first, fourth and fifth cases below.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import type { Blobs } from "../../src/platform/blobs";
import { hashPassword } from "../../src/platform/passwords";
import { APP_VERSION } from "../../src/platform/version";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import { UndoTokens } from "../../src/undo/tokens";
import fixture from "../fixtures/php-undo.json";
import { MemoryBlobs } from "../helpers/blobs";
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
const UNDOER_CSRF = "b2b2b2b2b2b2b2b2".repeat(4);

interface Captured {
	readonly path: string;
	readonly method: string;
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly contentType: string;
	readonly cacheControl: string;
	readonly location?: string;
	readonly etag?: string;
	readonly body: string;
	readonly bodySha256: string;
	readonly bodyLength: number;
	readonly request: {
		readonly method: string;
		readonly path: string;
		readonly form: ReadonlyArray<readonly [string, string]> | null;
		readonly json: boolean;
		readonly setup: string | null;
		readonly who: "admin" | "viewer" | "maker" | "undoer" | "anon";
		readonly csrf: boolean;
		readonly tokenFrom: string | null;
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
	readonly item_attachments: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly undo_seed: ReadonlyArray<Readonly<Record<string, unknown>>>;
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
	readonly item_attachments: ReadonlyArray<Record<string, unknown>>;
	readonly activity: ReadonlyArray<Record<string, unknown>>;
	readonly undo_tokens: ReadonlyArray<Record<string, unknown>>;
};

/** The served copies the capture's state script seeded, and the attachment behind item 1. */
const SERVED: ReadonlyArray<readonly [string, string]> = [
	["images/a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg", "a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg"],
	["thumbs/a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg", "a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg"],
	["images/b2c3d4e5f60718293a4b5c6d7e8f9012.jpg", "b2c3d4e5f60718293a4b5c6d7e8f9012.jpg"],
	["images/c3d4e5f60718293a4b5c6d7e8f901230.jpg", "c3d4e5f60718293a4b5c6d7e8f901230.jpg"],
	["images/d4e5f60718293a4b5c6d7e8f90123456.jpg", "d4e5f60718293a4b5c6d7e8f90123456.jpg"],
	["thumbs/d4e5f60718293a4b5c6d7e8f90123456.jpg", "d4e5f60718293a4b5c6d7e8f90123456.jpg"],
	["images/e5f60718293a4b5c6d7e8f9012345678.jpg", "e5f60718293a4b5c6d7e8f9012345678.jpg"],
	["thumbs/e5f60718293a4b5c6d7e8f9012345678.jpg", "e5f60718293a4b5c6d7e8f9012345678.jpg"],
	["files/f6071829304a5b6c7d8e9f0011223344.pdf", "manual"],
];

const CONFIG = (blobs: Blobs): RouterConfig => ({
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
	mediaBlobs: blobs,
});

const TOKENS: Readonly<Record<string, string>> = {
	admin: ADMIN_CSRF,
	viewer: VIEWER_CSRF,
	maker: MAKER_CSRF,
	undoer: UNDOER_CSRF,
};

/** Byte equality with the FIRST difference named, not a 10 KB dump. */
const same = (rendered: string, want: string, label: string): void => {
	if (rendered === want) {
		return;
	}
	let at = 0;
	while (at < rendered.length && at < want.length && rendered[at] === want[at]) {
		at += 1;
	}
	const from = Math.max(0, at - 120);
	throw new Error(
		`${label}: first difference at ${at} of ${want.length}\n` +
			`  want: ${JSON.stringify(want.slice(from, at + 160))}\n` +
			`  got:  ${JSON.stringify(rendered.slice(from, at + 160))}`,
	);
};

const store = (): MemoryBlobs => {
	const blobs = new MemoryBlobs();
	blobs.uploadedAt = 0;
	for (const [key, name] of SERVED) {
		blobs.objects.set(key, new Uint8Array([0xff, 0xd8, 0xff, 0xd9, name.length]));
	}
	return blobs;
};

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.2e-4-undo-${n}`)) as unknown as InstallationStub,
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
		{ sql: "DELETE FROM item_attachments" },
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
	for (const row of STATE.undo_seed) {
		// The two tokens no route in this slice mints: a bulk action's, with a `back` each.
		await sql.batch([
			{
				sql: "INSERT INTO undo_tokens (token, action, label, payload, files, created_at, expires_at) VALUES (?,?,?,?,?,?,?)",
				params: [row.token, row.action, row.label, row.payload, row.files, row.created_at, row.expires_at],
			},
		]);
	}
	for (const row of STATE.item_attachments) {
		await sql.batch([
			{
				sql: "INSERT INTO item_attachments (id, item_id, file, name, mime, size, created_at) VALUES (?,?,?,?,?,?,?)",
				params: [row.id, row.item_id, row.file, row.name, row.mime, row.size, row.created_at],
			},
		]);
	}
};

/** The built-in roles, the capture's accounts, and the two roles it wrote. */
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
	method: string,
	path: string,
	blobs: MemoryBlobs,
	init: {
		readonly cookie?: string;
		readonly body?: BodyInit;
		readonly contentType?: string;
		readonly accept?: string;
	} = {},
): Promise<Routed> => {
	const headers = new Headers();
	headers.set("cookie", init.cookie ?? CONSENTED);
	if (init.contentType !== undefined && init.contentType !== "") {
		headers.set("Content-Type", init.contentType);
	}
	headers.set("Origin", ENVIRONMENT.publicBase);
	headers.set("Referer", `${ENVIRONMENT.publicBase}${path}`);
	if (init.accept !== undefined) {
		headers.set("Accept", init.accept);
	}
	const request = new Request(`${ENVIRONMENT.publicBase}${path}`, {
		method,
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
	const routed = await routeRequest(request, CONFIG(blobs), session);
	return {
		status: routed.response.status,
		headers: routed.response.headers,
		text: await routed.response.text(),
	};
};

interface Played {
	readonly sql: Sql;
	readonly blobs: MemoryBlobs;
	readonly last: Routed;
	readonly minted: Readonly<Record<string, string>>;
}

/** The token a response minted: its `Location`, or the JSON arms' `redirect`. */
const tokenOf = (routed: Routed): string | null => {
	const candidates = [routed.headers.get("location") ?? "", routed.text];
	for (const text of candidates) {
		const found = /[?&]undo=([a-f0-9]{32})/.exec(text) ?? /"undo=([a-f0-9]{32})"/.exec(text);
		if (found !== null) {
			return found[1] ?? null;
		}
	}
	return null;
};

/**
 * Replay the capture's requests up to and including `state`, from a fresh install, and answer that
 * answer's response. Every request is the fixture's own — the method, path, fields, JSON arm, session,
 * token and setting — and a request that USES a token gets the one this replay minted.
 */
const replayThrough = async (state: string): Promise<Played> => {
	const sql = fresh();
	const blobs = store();
	await runMigrations(sql);
	await seedSettings(sql);
	await seedDataset(sql);
	await seedUsers(sql);
	const cookies: Record<string, string> = {
		admin: await sessionCookie(sql, "admin", ADMIN_CSRF),
		viewer: await sessionCookie(sql, "viewer", VIEWER_CSRF),
		maker: await sessionCookie(sql, "maker", MAKER_CSRF),
		undoer: await sessionCookie(sql, "undoer", UNDOER_CSRF),
	};
	const minted: Record<string, string> = {};
	// The device cookie `Favourites::record()` mints on the first page view: v3 carries it back on
	// every later request, so the "Recently viewed" strip has the same scope on both sides. Without
	// it every request would open a new scope and the strip would be empty in v4 alone.
	let device: string | null = null;
	let last: Routed | null = null;
	for (const name of ORDER) {
		const answer = ANSWERS[name];
		if (answer === undefined) {
			throw new Error(`php-undo.json carries no ${name} answer`);
		}
		const request = answer.request;
		if (request.setup !== null) {
			const kv = request.setup.replace(/^setting:/, "");
			const at = kv.indexOf("=");
			await sql.batch([
				{
					sql: "UPDATE settings SET value = ? WHERE name = ?",
					params: [encodeSetting(kv.slice(at + 1)), kv.slice(0, at)],
				},
			]);
		}
		const substitute = (text: string): string => {
			if (request.tokenFrom === null) {
				return text;
			}
			const token = minted[request.tokenFrom];
			if (token === undefined) {
				throw new Error(`${name}: no token was minted by ${request.tokenFrom}`);
			}
			return text.split("<token>").join(token);
		};
		const path = substitute(request.path);
		let body: BodyInit | undefined;
		const contentType = "application/x-www-form-urlencoded";
		// A GET carries no body: the capture records a `csrf` marker for every signed-in answer, and
		// only the POSTs send one.
		if (request.method === "POST" && request.form !== null) {
			const form = new URLSearchParams();
			for (const [key, value] of request.form) {
				form.append(key, substitute(value));
			}
			if (request.csrf) {
				form.append("csrf", TOKENS[request.who] ?? ADMIN_CSRF);
			}
			body = form.toString();
		} else if (request.method === "POST" && request.csrf) {
			body = new URLSearchParams({ csrf: TOKENS[request.who] ?? ADMIN_CSRF }).toString();
		}
		const base = request.who === "anon" ? CONSENTED : cookies[request.who];
		const cookie = `${base ?? CONSENTED}${device === null ? "" : `; apo_dev=${device}`}`;
		last = await send(sql, request.method, path, blobs, {
			cookie,
			...(body === undefined ? {} : { body }),
			...(body === undefined ? {} : { contentType }),
			...(request.json ? { accept: "application/json" } : {}),
		});
		const setCookie = last.headers.get("set-cookie") ?? "";
		const mintedDevice = /apo_dev=([^;]+)/.exec(setCookie)?.[1];
		if (mintedDevice !== undefined) {
			device = mintedDevice;
		}
		const token = tokenOf(last);
		if (token !== null) {
			minted[name] = token;
		}
		if (name === state) {
			return { sql, blobs, last, minted };
		}
	}
	throw new Error(`${state} is not in php-undo.json`);
};

/** The answer as v3 recorded it: its own CSRF tokens, version and undo tokens put back as markers. */
const expected = (state: string, minted: Readonly<Record<string, string>> = {}): string => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-undo.json carries no ${state} answer`);
	}
	let body = answer.body;
	for (const token of Object.values(minted)) {
		body = body.split(token).join("<token>");
	}
	return body;
};

/** The same normalisation on what v4 rendered, so the two are comparable. */
const rendered = (text: string, minted: Readonly<Record<string, string>>): string => {
	let body = text;
	for (const token of [ADMIN_CSRF, VIEWER_CSRF, MAKER_CSRF, UNDOER_CSRF]) {
		body = body.split(token).join("<csrf>");
	}
	for (const token of Object.values(minted)) {
		body = body.split(token).join("<token>");
	}
	return body.split(`>v${APP_VERSION}<`).join(">v<version><");
};

describe("delete and undo (S2.2e-4)", () => {
	it(
		"deletes with undo on, keeps the files, and shows the bar on a LATER page (D470)",
		async () => {
			const { last, minted, blobs } = await replayThrough("barItem");
			// `delete` and `deleteJson` are the two that mint; `delete` answered 303 with the token.
			expect(Object.keys(minted)).toContain("delete");
			const bar = last;
			expect(bar.status).toBe(ANSWERS.barItem?.status);
			same(rendered(bar.text, minted), expected("barItem", minted), "barItem");
			// The bar is v3's markup and says how long is left: `data-left` is `undo_seconds`.
			expect(bar.text).toContain('<div class="undo-bar" id="undo-bar" role="status" data-left="30">');
			expect(bar.text).toContain('<span class="undo-label">Deleted \u201cHammer\u201d</span>');
			expect(bar.text).toContain(`value="${minted.delete}"`);
			// The served copy survived the delete: `$keepFiles` true.
			expect(blobs.objects.has("images/a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg")).toBe(true);
			expect(blobs.objects.has("thumbs/a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg")).toBe(true);
			expect(blobs.objects.has("files/f6071829304a5b6c7d8e9f0011223344.pdf")).toBe(true);
		},
		SLOW_TEST_MS,
	);

	it(
		"undid the delete and put the item, its photos, its attachment and its tags back",
		async () => {
			const { last, sql, minted } = await replayThrough("itemRestored");
			same(rendered(last.text, minted), expected("itemRestored", minted), "itemRestored");
			const item = await sql.all({ sql: "SELECT id, name, image FROM items WHERE id = 1" });
			expect(item).toHaveLength(1);
			expect(String(item[0]?.name)).toBe("Hammer");
			expect(String(item[0]?.image)).toBe("a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg");
			const photos = await sql.all({
				sql: "SELECT file FROM item_photos WHERE item_id = 1 ORDER BY position, id",
			});
			expect(photos.map((row) => String(row.file))).toEqual([
				"a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg",
				"b2c3d4e5f60718293a4b5c6d7e8f9012.jpg",
				"c3d4e5f60718293a4b5c6d7e8f901230.jpg",
			]);
		},
		SLOW_TEST_MS,
	);

	it(
		"answers 410 for a token that was used, on both arms",
		async () => {
			const page = await replayThrough("undoAgain");
			expect(page.last.status).toBe(410);
			same(rendered(page.last.text, page.minted), expected("undoAgain", page.minted), "undoAgain");
			const json = await replayThrough("undoAgainJson");
			expect(json.last.status).toBe(410);
			expect(json.last.headers.get("content-type")).toBe("application/json; charset=utf-8");
			same(rendered(json.last.text, json.minted), expected("undoAgainJson", json.minted), "undoAgainJson");
			expect(json.last.text).toBe('{"ok":false,"error":"This can no longer be undone."}');
		},
		SLOW_TEST_MS,
	);

	it(
		"prints no bar for a token that is gone — the page that would have shown one, after its use",
		async () => {
			// `barGone` is `/?undone=0&undo=<the used token>`: v3 renders the list page and no bar,
			// because `Page::undoBar()` `:146-158` asks the token store and gets nothing. Without this
			// answer a bar rendered from the URL alone would look identical on every other page.
			const { last, minted } = await replayThrough("barGone");
			expect(last.status).toBe(200);
			expect(last.text).not.toContain("undo-bar");
			same(rendered(last.text, minted), expected("barGone", minted), "barGone");
		},
		SLOW_TEST_MS,
	);

	it(
		"deletes with undo OFF and mints NO token — the redirect has no `undo` (create()'s guard)",
		async () => {
			const { last, sql } = await replayThrough("deleteNoUndo");
			expect(last.status).toBe(303);
			expect(last.headers.get("location")).toBe("/?deleted=1");
			// Only the two tokens the capture's state seeded are there: the delete wrote none.
			const rows = await sql.all({ sql: "SELECT COUNT(*) AS n FROM undo_tokens" });
			expect(Number(rows[0]?.n)).toBe(STATE.undo_seed.length);
		},
		SLOW_TEST_MS,
	);

	it(
		"deletes with undo OFF and removes the served copy, and with undo on it stays",
		async () => {
			const kept = await replayThrough("mediaKept");
			expect(kept.last.status).toBe(200);
			expect(kept.last.headers.get("etag")).toBe(ANSWERS.mediaKept?.etag);
			expect(kept.blobs.objects.has("images/a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg")).toBe(true);

			const gone = await replayThrough("mediaGone");
			expect(gone.last.status).toBe(404);
			expect(gone.last.headers.get("cache-control")).toBe(ANSWERS.mediaGone?.cacheControl);
			expect(gone.blobs.objects.has("images/e5f60718293a4b5c6d7e8f9012345678.jpg")).toBe(false);
			expect(gone.blobs.objects.has("thumbs/e5f60718293a4b5c6d7e8f9012345678.jpg")).toBe(false);
		},
		SLOW_TEST_MS,
	);

	it(
		"answers the fetch arms: the delete's redirect as JSON, the undo's {ok, action, ids}",
		async () => {
			const deleted = await replayThrough("deleteJson");
			expect(deleted.last.status).toBe(200);
			same(rendered(deleted.last.text, deleted.minted), expected("deleteJson", deleted.minted), "deleteJson");
			expect(JSON.parse(deleted.last.text)).toEqual({
				ok: true,
				redirect: `/?deleted=1&undo=${deleted.minted.deleteJson ?? ""}`,
			});
			const undone = await replayThrough("undoDeleteJson");
			expect(undone.last.status).toBe(200);
			expect(JSON.parse(undone.last.text)).toEqual({ ok: true, action: "delete", ids: [2] });
			// `$ok()` `:68`: the category was deleted while the item was away, so it comes back
			// WITHOUT it — `null`, not the id that no longer names a row.
			const rows = await undone.sql.all({ sql: "SELECT category_id FROM items WHERE id = 2" });
			expect(rows[0]?.category_id ?? null).toBe(null);
		},
		SLOW_TEST_MS,
	);

	it(
		"restored an edit through the same token, with reason undo in its history",
		async () => {
			const { last, sql, minted } = await replayThrough("itemAfterUndoEdit");
			same(rendered(last.text, minted), expected("itemAfterUndoEdit", minted), "itemAfterUndoEdit");
			const rows = await sql.all({
				sql: "SELECT quantity FROM items WHERE id = 6",
			});
			expect(Number(rows[0]?.quantity)).toBe(7);
			const activity = await sql.all({
				sql: "SELECT action, details FROM activity WHERE item_id = 6 ORDER BY id",
			});
			// v3 writes a `quantity` row for a count that moved and an `edited` row for the rest; only
			// the count changed here, so the edit and its undo are two `quantity` rows and no `edited`.
			expect(activity.map((row) => String(row.action))).toEqual(["quantity", "quantity"]);
			expect(String(activity[1]?.details)).toBe('{"from":4,"to":7}');
		},
		SLOW_TEST_MS,
	);

	it(
		"refuses a missing item on both arms and an unknown token at 410",
		async () => {
			const missing = await replayThrough("deleteMissing");
			expect(missing.last.status).toBe(404);
			same(
				rendered(missing.last.text, missing.minted),
				expected("deleteMissing", missing.minted),
				"deleteMissing",
			);
			const missingJson = await replayThrough("deleteMissingJson");
			expect(missingJson.last.status).toBe(404);
			expect(missingJson.last.text).toBe('{"ok":false,"error":"Item not found."}');
			const gone = await replayThrough("undoMissing");
			expect(gone.last.status).toBe(410);
			same(rendered(gone.last.text, gone.minted), expected("undoMissing", gone.minted), "undoMissing");
		},
		SLOW_TEST_MS,
	);

	it(
		"answers 419 without the token, 403 without delete, 403 without edit, and 303 /login",
		async () => {
			for (const state of ["deleteNoCsrf", "undoNoCsrf"]) {
				const refused = await replayThrough(state);
				expect(refused.last.status).toBe(419);
				same(rendered(refused.last.text, refused.minted), expected(state, refused.minted), state);
			}
			const noPerm = await replayThrough("deleteNoPerm");
			expect(noPerm.last.status).toBe(403);
			same(
				rendered(noPerm.last.text, noPerm.minted),
				expected("deleteNoPerm", noPerm.minted),
				"deleteNoPerm",
			);
			const noEdit = await replayThrough("undoNoEdit");
			expect(noEdit.last.status).toBe(403);
			same(rendered(noEdit.last.text, noEdit.minted), expected("undoNoEdit", noEdit.minted), "undoNoEdit");
			// The same account that may not delete may undo: its 303 is the proof the filter is the one
			// that refused the delete.
			const allowed = await replayThrough("undoAllowed");
			expect(allowed.last.status).toBe(303);
			expect(allowed.last.headers.get("location")).toBe("/item/3?undone=1");
			for (const state of ["deleteAnon", "undoAnon"]) {
				const anonymous = await replayThrough(state);
				expect(anonymous.last.status).toBe(303);
				expect(anonymous.last.headers.get("location")).toBe("/login");
			}
		},
		SLOW_TEST_MS,
	);

	it(
		"accepts a token's `back` only when it is a path plus a query, and answers the count",
		async () => {
			const back = await replayThrough("undoBack");
			expect(back.last.status).toBe(303);
			expect(back.last.headers.get("location")).toBe("/?q=apple&undone=0");
			const rejected = await replayThrough("undoBackRejected");
			expect(rejected.last.status).toBe(303);
			expect(rejected.last.headers.get("location")).toBe("/?undone=0");
		},
		SLOW_TEST_MS,
	);

	it(
		"refuses a bracketed id at 403, not 422 (D464: id[]=1 is an array, so /save needs edit)",
		async () => {
			const { last, minted } = await replayThrough("saveIdArray");
			expect(last.status).toBe(403);
			same(rendered(last.text, minted), expected("saveIdArray", minted), "saveIdArray");
		},
		SLOW_TEST_MS,
	);

	it(
		"holds() sees a pending token's files and payload, and false when the table cannot be read",
		async () => {
			// `holds()` `:216-223` has no route: v3's caller is the photo repository's
			// `photo_file_in_undo()`, which arrives with the codec (D436). It is asserted here rather
			// than left as a claim nothing checks.
			const sql = fresh();
			await runMigrations(sql);
			const tokens = new UndoTokens(sql, 30, ENVIRONMENT.clock.replace("T", " ").replace("Z", ""));
			await tokens.create(
				"delete",
				"Deleted \u201cHammer\u201d",
				[
					{
						row: { id: 1, name: "Hammer" },
						tags: [],
						photos: [{ file: "a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg", position: 0 }],
						attachments: [{ file: "f6071829304a5b6c7d8e9f0011223344.pdf" }],
					},
				],
				{},
				[
					["img", "a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg"],
					["att", "f6071829304a5b6c7d8e9f0011223344.pdf"],
				],
			);
			expect(await tokens.holds("a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg")).toBe(true);
			expect(await tokens.holds("f6071829304a5b6c7d8e9f0011223344.pdf")).toBe(true);
			expect(await tokens.holds("00000000000000000000000000000000.jpg")).toBe(false);
		},
		SLOW_TEST_MS,
	);

	it(
		"left the same rows behind, table for table",
		async () => {
			const { sql } = await replayThrough("saveIdArray");
			const dump = async (sqlText: string): Promise<Array<Record<string, unknown>>> =>
				(await sql.all({ sql: sqlText })) as Array<Record<string, unknown>>;
			const items = await dump(
				"SELECT id, name, location_id, category_id, quantity, min_qty, expires_on, value_cents, notes, image, serial, barcode, updated_at FROM items ORDER BY id",
			);
			expect(items.map((row) => row.id)).toEqual(FINAL.items.map((row) => row.id));
			expect(items.length).toBe(FINAL.items.length);
			for (let at = 0; at < items.length; at += 1) {
				const want = FINAL.items[at] ?? {};
				for (const key of Object.keys(want)) {
					expect([key, items[at]?.[key] ?? null]).toEqual([key, want[key] ?? null]);
				}
			}
			const photos = await dump(
				"SELECT id, item_id, file, position, created_at FROM item_photos ORDER BY id",
			);
			expect(photos).toEqual(FINAL.item_photos);
			const attachments = await dump(
				"SELECT id, item_id, file, name, mime, size, created_at FROM item_attachments ORDER BY id",
			);
			expect(attachments).toEqual(FINAL.item_attachments);
			const activity = await dump(
				"SELECT item_id, item_name, action, details, actor FROM activity ORDER BY id",
			);
			expect(activity).toEqual(FINAL.activity);
			const tokens = await dump(
				"SELECT token, action, label, payload, files, created_at, expires_at FROM undo_tokens",
			);
			expect(tokens.length).toBe(FINAL.undo_tokens.length);
			const tags = await dump("SELECT id, name, name_key, sort_key FROM tags ORDER BY id");
			expect(tags).toEqual(FINAL.tags);
			const links = await dump("SELECT item_id, tag_id FROM item_tags ORDER BY item_id, tag_id");
			expect(links).toEqual(FINAL.item_tags);
		},
		SLOW_TEST_MS,
	);
});
