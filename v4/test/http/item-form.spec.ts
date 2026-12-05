// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the answers are v3's own bytes, captured at `785fc514`.
//
// The add and edit forms, end to end (plan §5 S2.2e-2, D450): v3's `ItemController::create()` `:34-53`,
// `edit()` `:83-95`, `form()` `:284-295` and `defaults()` `:298-313` over `ItemView::form()`
// `:205-318`, `picker()` `:576-600` and `scanDialog()` `:320-327`.
//
// The oracle is `php-item-form.json`, produced by `v4/scripts/gen-item-form-fixture.sh` from the
// running app with `APOTHEKE_CLOCK=2026-06-15 09:00:00`. Every page is compared BYTE FOR BYTE; the
// only normalisation is a session's CSRF token (`<csrf>`, three sessions) and the version the footer
// prints (`<version>`).
//
// One step stores six settings before it is sent (`formNewDefaults`): `new_item_defaults()` prints
// `default_quantity`, `default_min_qty`, `default_tags`, `default_notes`, `default_purchase_today` and
// `default_expiry_months`, and a page whose bytes are a function of a setting has to be captured under
// it. The replay applies the same six in the same order, from the answer's own `setup`.
//
// The autofill branch of the template is NOT captured and is not claimed to be: v4 has no Autofill
// module until Phase 4, so `formAutofill()` answers null — which is v3's state with autofill off, and
// that is what every captured answer holds. The branch is still ported (the template is one function)
// and the last case below drives it directly with a synthetic `attrs()`, which is a unit test of my
// reading of the template rather than a comparison against v3. D442's class, named.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ActivityView } from "../../src/activity/view";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { Calendar } from "../../src/catalog/calendar";
import { type AutofillAttrs, ItemView } from "../../src/catalog/item-view";
import { listSettings } from "../../src/catalog/list-settings";
import { ListView } from "../../src/catalog/list-view";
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
import fixture from "../fixtures/php-item-form.json";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";

/** Each session's token; three sessions, three values, all printed as `<csrf>` in the fixture. */
const CSRF = {
	admin: "0123456789abcdef".repeat(4),
	viewer: "fedcba9876543210".repeat(4),
	maker: "abababababababab".repeat(4),
} as const;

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
		readonly json: boolean;
		readonly setup?: string;
		readonly who: "admin" | "viewer" | "maker" | "anon";
		readonly cookie: "no" | "none" | "no-cookie";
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
	readonly locations: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly categories: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly items: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly tags: ReadonlyArray<Readonly<Record<string, unknown>>>;
	readonly item_tags: ReadonlyArray<Room>;
	readonly users: ReadonlyArray<{ readonly id: number; readonly username: string; readonly role: string }>;
	readonly roles: ReadonlyArray<{
		readonly role_key: string;
		readonly name: string;
		readonly perms: string;
	}>;
};
type Room = Readonly<Record<string, unknown>>;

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
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.2e-2-form-${n}`)) as unknown as InstallationStub,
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
		{ sql: "DELETE FROM items" },
		{ sql: "DELETE FROM locations" },
		{ sql: "DELETE FROM categories" },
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
};

/** The built-in roles, the capture's accounts and the `maker` role it wrote. */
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
	init: { readonly cookie?: string; readonly method?: string; readonly accept?: string } = {},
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

/**
 * Replay the capture's requests up to and including `state`, from a fresh install, and answer that
 * answer's response. A step's `setup` (a `;`-separated list of `setting:<name>=<json>`) is written
 * first, exactly as the capture wrote it.
 */
const replayThrough = async (state: string): Promise<Routed> => {
	const sql = fresh();
	await runMigrations(sql);
	await seedSettings(sql);
	await seedState(sql);
	await seedUsers(sql);
	const jars: Record<string, string> = {
		admin: await sessionCookie(sql, "admin", CSRF.admin),
		viewer: await sessionCookie(sql, "viewer", CSRF.viewer),
		maker: await sessionCookie(sql, "maker", CSRF.maker),
	};
	let last: Routed | null = null;
	for (const name of ORDER) {
		const answer = ANSWERS[name];
		if (answer === undefined) {
			throw new Error(`php-item-form.json carries no ${name} answer`);
		}
		const request = answer.request;
		if (request.setup !== undefined) {
			for (const pair of request.setup.split(";")) {
				const at = pair.replace(/^setting:/, "").indexOf("=");
				const key = pair.replace(/^setting:/, "").slice(0, at);
				const value = pair.replace(/^setting:/, "").slice(at + 1);
				await sql.batch([{ sql: "UPDATE settings SET value = ? WHERE name = ?", params: [value, key] }]);
			}
		}
		const cookie = request.who === "anon" ? undefined : jars[request.who];
		last = await send(sql, request.path, {
			...(cookie === undefined ? {} : { cookie }),
			method: request.method,
			...(request.json ? { accept: "application/json" } : {}),
		});
		if (name === state) {
			return last;
		}
	}
	throw new Error(`${state} is not in php-item-form.json`);
};

/** The fixture stores every session's token as `<csrf>`; this replay prints the one that sent it. */
const expected = (state: string): string => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-item-form.json carries no ${state} answer`);
	}
	const token = answer.request.who === "anon" ? "" : CSRF[answer.request.who];
	return answer.body.split("<csrf>").join(token);
};

/** The status, the type, the cache control and the bytes of one captured answer. */
const check = (state: string, routed: Routed): void => {
	const answer = ANSWERS[state];
	if (answer === undefined) {
		throw new Error(`php-item-form.json carries no ${state} answer`);
	}
	expect(routed.status, `${state} status`).toBe(answer.status);
	expect(routed.headers.get("content-type"), `${state} content-type`).toBe(answer.contentType);
	expect(routed.headers.get("cache-control"), `${state} cache-control`).toBe(answer.cacheControl);
	same(routed.text, expected(state), state);
};

describe("the item forms", () => {
	it(
		"renders v3's bytes for the add form, its picks, the barcode and the toast",
		async () => {
			for (const state of [
				"formNew",
				"formNewPick",
				"formNewBadPick",
				"formNewBarcode",
				"formNewSaved",
				"formNewSavedMissing",
			] as const) {
				check(state, await replayThrough(state));
			}

			// `$pick` `:37-41`: a digit that resolves wins, otherwise the kind's default.
			const picked = await replayThrough("formNewPick");
			expect(picked.text).toContain('<option value="7" selected>');
			const fallback = await replayThrough("formNewBadPick");
			expect(fallback.text).toContain('<option value="1" selected>');
			expect(fallback.text).not.toContain('<option value="999999"');

			// `ItemInput::barcode()`: whitespace is stripped.
			const coded = await replayThrough("formNewBarcode");
			expect(coded.text).toContain('name="barcode" id="barcode" value="4006381333931"');

			// The toast names the item the repository resolved; a miss prints none at all.
			const saved = await replayThrough("formNewSaved");
			expect(saved.text).toContain('<div class="toast" role="status">Saved “Hammer”</div>');
			const missing = await replayThrough("formNewSavedMissing");
			expect(missing.text).not.toContain('class="toast"');
		},
		SLOW_TEST_MS,
	);

	it(
		"prints new_item_defaults() under the settings the step stored",
		async () => {
			// Six settings, one page: the fresh install's page first, then the same page under them.
			const freshPage = await replayThrough("formNew");
			expect(freshPage.text).toContain('name="quantity" value="1"');
			expect(freshPage.text).toContain('name="min_qty" id="min_qty" value=""');
			expect(freshPage.text).toContain('name="purchase_date" id="purchase_date" value=""');
			expect(freshPage.text).toContain('name="expires_on" id="expires_on" value=""');
			expect(freshPage.text).toContain('<details class="more-fields">');

			const set = await replayThrough("formNewDefaults");
			check("formNewDefaults", set);
			expect(set.text).toContain('name="quantity" value="3"');
			expect(set.text).toContain('name="min_qty" id="min_qty" value="2"');
			expect(set.text).toContain('name="tags" id="tags" value="garage, winter"');
			expect(set.text).toContain('name="purchase_date" id="purchase_date" value="2026-06-15"');
			// `today + default_expiry_months`: a real calendar computation, not a string.
			expect(set.text).toContain('name="expires_on" id="expires_on" value="2027-06-15"');
			expect(set.text).toContain("From the shop</textarea>");
			// A filled optional field opens the `<details>`.
			expect(set.text).toContain('<details class="more-fields" open>');
		},
		SLOW_TEST_MS,
	);

	it(
		"renders the edit form for an item that is filled and for one that is empty",
		async () => {
			const filled = await replayThrough("formEditFilled");
			check("formEditFilled", filled);
			expect(filled.text).toContain('<input type="hidden" name="id" value="1">');
			expect(filled.text).toContain('name="tags" id="tags" value="Tools, winter"');
			// `moneyInput()`: cents as a decimal string, never cents.
			expect(filled.text).toContain('name="value" id="value" value="19.99"');
			expect(filled.text).toContain('name="serial" id="serial" value="SN-0042"');
			expect(filled.text).toContain('name="barcode" id="barcode" value="4006381333931"');
			expect(filled.text).toContain('name="purchase_date" id="purchase_date" value="2025-11-30"');
			expect(filled.text).toContain('name="expires_on" id="expires_on" value="2027-03-31"');
			// `hasImg`: the stored photo is the preview and the label offers a retake.
			expect(filled.text).toContain('src="/media/thumb/a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg"');
			expect(filled.text).toContain("Retake photo");
			expect(filled.text).toContain('name="remove_image"');
			expect(filled.text).toContain('<div class="actionbar-in one">');

			const empty = await replayThrough("formEditNulls");
			check("formEditNulls", empty);
			expect(empty.text).toContain('name="min_qty" id="min_qty" value=""');
			expect(empty.text).toContain('name="value" id="value" value=""');
			expect(empty.text).toContain('name="serial" id="serial" value=""');
			expect(empty.text).toContain('name="expires_on" id="expires_on" value=""');
			expect(empty.text).toContain('<img id="preview" alt="" hidden>');
			expect(empty.text).not.toContain("Retake photo");

			const copied = await replayThrough("formEditCopied");
			check("formEditCopied", copied);
			expect(copied.text).toContain('<div class="toast" role="status">Copy created – edit it here</div>');
		},
		SLOW_TEST_MS,
	);

	it(
		"answers a missing item with the error page on both arms, and HEAD without a body",
		async () => {
			// `edit()` returns `missing()`; it does not throw, so the JSON arm is never reached (D446).
			const page = await replayThrough("formEditMissing");
			check("formEditMissing", page);
			expect(page.status).toBe(404);
			expect(page.text).toContain("Item not found.");
			const json = await replayThrough("formEditMissingJson");
			check("formEditMissingJson", json);
			expect(json.headers.get("content-type")).toBe("text/html; charset=UTF-8");
			expect(json.text).toContain("Item not found.");

			for (const state of ["formNewHead", "formEditHead"] as const) {
				const head = await replayThrough(state);
				check(state, head);
				expect(head.text, `${state} body`).toBe("");
			}
		},
		SLOW_TEST_MS,
	);

	it(
		"splits create from edit by permission and keeps the reader's shell",
		async () => {
			// `viewer` reads and exports: `/new` is `create`, so it is refused there.
			const viewer = await replayThrough("formNewViewer");
			check("formNewViewer", viewer);
			expect(viewer.status).toBe(403);

			// `maker` creates and may not edit: the same surface, the other permission.
			const maker = await replayThrough("formNewMaker");
			check("formNewMaker", maker);
			expect(maker.status).toBe(200);
			expect(maker.text).toContain("role-maker");
			const edit = await replayThrough("formEditMaker");
			check("formEditMaker", edit);
			expect(edit.status).toBe(403);

			// The admin's form carries no role class of its own.
			const admin = await replayThrough("formNew");
			expect(admin.text).not.toContain("role-maker");

			const signedOut = await replayThrough("formNewSignedOut");
			check("formNewSignedOut", signedOut);
			expect(signedOut.status).toBe(303);
			expect(signedOut.headers.get("location")).toBe("/login");
		},
		SLOW_TEST_MS,
	);

	it(
		"renders the autofill affordances when attrs() answers — unit, not captured",
		async () => {
			// v4 has no Autofill module until Phase 4, so no capture can reach this branch. It is
			// driven here with a synthetic `FormAutofill::attrs()` and the expectation is my reading
			// of the template, NOT v3's bytes: D442's class, stated rather than hidden.
			const calendar = new Calendar(new Date(NOW * 1000), "Europe/Athens", 30);
			const values = SETTINGS as Readonly<Record<string, SettingValue>>;
			const view = new ItemView(
				{ ...TEST_PAGE, csrf: "token" },
				new ListView(listSettings(values), { ...TEST_PAGE, csrf: "token" }, null, calendar, APP_VERSION),
				calendar,
				new ActivityView("€", "H:i", "Europe/Athens"),
				{
					currency: "€",
					dateFormat: "Y-m-d",
					maxPhotos: 12,
					maxUpload: 20_971_520,
					undoSeconds: 30,
					attachMaxPerItem: 10,
					attachTypes: "pdf,jpg,png,webp",
					attachMaxMb: 10,
					lendDueDays: 14,
				},
			);
			const attrs: AutofillAttrs = {
				timeout: 20,
				side: 1024,
				auto: true,
				latency: 900,
				photos: [{ id: 3, file: "a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg", position: 0 }],
			};
			const body = view.form(
				null,
				{
					name: "",
					location_id: null,
					new_location: "",
					category_id: null,
					new_category: "",
					serial: "",
					barcode: "",
					quantity: 1,
					min_qty: "",
					tags: "",
					notes: "",
					value: "",
					purchase_date: "",
					expires_on: "",
					af_defaults: ["category"],
				},
				[],
				[],
				[],
				attrs,
				null,
			);
			expect(body).toContain(
				'novalidate data-autofill="1" data-af-timeout="20" data-af-side="1024" data-af-auto="1" data-af-defaults="category" data-af-latency="900">',
			);
			expect(body).toContain('<div class="af-feedback" id="af-feedback" hidden>');
			expect(body).toContain('<div class="af-actions" id="af-actions" hidden>');
			expect(body).toContain('id="af-analyze-3" data-af-photo="3"');
			// ...and none of it when attrs() answers null, which is what the capture holds.
			const plain = view.form(
				null,
				{
					name: "",
					location_id: null,
					new_location: "",
					category_id: null,
					new_category: "",
					serial: "",
					barcode: "",
					quantity: 1,
					min_qty: "",
					tags: "",
					notes: "",
					value: "",
					purchase_date: "",
					expires_on: "",
				},
				[],
				[],
				[],
				null,
				null,
			);
			expect(plain).toContain('class="itemform" novalidate>');
			expect(plain).not.toContain("data-autofill");
			expect(plain).not.toContain("af-feedback");
		},
		SLOW_TEST_MS,
	);
});
