// Citations (D168/D172): every `modules/`, `tests/` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The CSV API (plan §5 Phase 5 S5b, D255): `POST /api/v1/imports`, `GET /api/v1/imports/{id}` and
// `GET /api/v1/imports/{id}/preview` — v3's `modules/ImportExport/Controllers/Api/ImportsController.php`
// `create` `:33-49`, `show` `:52-84`, `preview` `:87-134`, driven through the real chain.
//
// **The oracle is a capture, not a reading.** `php-imports.json` was answered by v3 itself on the bulk
// binary (`v4/scripts/gen-imports-fixture.sh`) for every state these three routes have: a 201 with
// `Location`, a 200 with the columns and the sample, a done import with neither, a missing id and a
// stranger's upload (the same 404), a viewer's 403, a signed-out 401, a swept file's 410, the dry run
// with and without a `map=` query (both `Link` directions), the two mapping refusals, and the three
// upload refusals. The replay compares status, content type, the `Location`/`Link` headers and the body
// text as it came — with **one** normalisation, the clock (`<stamp>`), because `Imports::upload()`
// stores `Clock::now()` and v3's is the wall clock when `APOTHEKE_CLOCK` is unset.
//
// What the capture cannot reach, and this file asserts instead:
//
//   * **a guest's 403** (L-1500). On the API a signed-out client is the chain's 401 before any handler,
//     so v3's "Imports need a signed-in account." is reachable only through the *store* — its case is
//     in `imports.spec.ts`, and the capture's `create_signed_out` state pins the 401 that hides it.
//   * **the 50-row page.** The capture pages with `per_page=2`; the default is 50, and a 120-row file
//     is generated here rather than captured, because a 120-row fixture would be a file nobody reads.
//   * **a preview that writes nothing**, and **a sweep that keeps a 23-hour-old object** — both are
//     `preview.spec.ts`'s and `imports.spec.ts`'s, at the store.
//
// `Ci4ApiImportsTest` (7 methods) and `ImportPreviewTest` (3) flip with this landing: the first is the
// API's seven, and `testAnOverLongNameOrNotesIsARowErrorNotCutShort` is a *preview* refusal — the
// over-long name is `ItemInput::limit()`'s, and `:126` below is that case.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { type Sql, statement } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { INSTALLATION_ID, R2Blobs } from "../../src/platform/blobs";
import { loadConfig } from "../../src/platform/config";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { newToken } from "../../src/session/csrf";
import { openSession } from "../../src/session/request";
import fixture from "../fixtures/php-imports.json";
import { CSV, HEADER, seedCatalogue, seedImportRows } from "../helpers/imports";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_767_348_000; // 2026-01-02T10:00:00Z, the pinned clock the v4 side answers with
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";

const CONFIG: RouterConfig = {
	publicUrl: "",
	https: false,
	hosted: false,
	maxUploadMb: 20,
	page: { ...TEST_PAGE, csrf: "", consent: false },
	login: TEST_LOGIN,
	signInEnabled: true,
	restoreChunkKb: loadConfig({}).uploads.restoreChunkKb,
	restoreMaxMb: loadConfig({}).uploads.restoreMaxMb,
	restoreMaxUploads: loadConfig({}).uploads.restoreMaxUploads,
	// The one clock seam: `importsFor()` reads it, so a stored `created_at` is the fixture's `<stamp>`.
	appClock: "2026-01-02T10:00:00Z",
};

interface State {
	readonly method: string;
	readonly path: string;
	readonly status: number;
	readonly headers: Record<string, string>;
	readonly body?: string;
}

const STATES = fixture.states as unknown as Record<string, State>;

/** The one normalisation (see the header): v3 stores the wall clock, v4 a pinned one. */
const STAMP = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/g;
const normalise = (text: string): string => text.replace(STAMP, "<stamp>");

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s5b-api-imports-${n}`)) as unknown as InstallationStub,
	);
};

const seed = async (sql: Sql): Promise<void> => {
	await sql.batch([
		statement("DELETE FROM users"),
		statement("DELETE FROM roles"),
		statement("DELETE FROM sessions"),
		statement("DELETE FROM settings"),
		statement("DELETE FROM imports"),
		statement("DELETE FROM items"),
		statement("DELETE FROM item_tags"),
		statement("DELETE FROM tags"),
		statement("DELETE FROM locations"),
		statement("DELETE FROM categories"),
		statement(
			"DELETE FROM sqlite_sequence WHERE name IN ('users','roles','imports','items','tags','locations','categories')",
		),
		statement(
			`INSERT INTO settings (name, value, updated_at) VALUES
			 ('auth_enabled', 'true', '2026-01-02 10:00:00'),
			 ('import_create_missing', 'true', '2026-01-02 10:00:00'),
			 ('timezone', '"UTC"', '2026-01-02 10:00:00')`,
		),
	]);
	await sql.batch(
		ROLE_DEFAULTS.map(([key, name, perms]) =>
			statement(
				"INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,?,'2026-01-02 10:00:00')",
				[key, name, permsJson(perms), 1],
			),
		),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch(
		[
			["admin", "admin"],
			["ed", "editor"],
			["eli", "editor"],
			["vera", "viewer"],
		].map(([name, role]) =>
			statement(
				`INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
				 VALUES (?,?,?,?,'active','2026-01-02 10:00:00',NULL,'')`,
				[name, String(name).trim().toLowerCase(), hash, role],
			),
		),
	);
	await seedCatalogue(sql);
};

const signedIn = async (sql: Sql, name: string, csrf: string): Promise<string> => {
	const rows = await sql.all({ sql: "SELECT id FROM users WHERE username_key = ?", params: [name] });
	const row = rows[0];
	if (row === undefined) {
		throw new Error(`no account ${name}`);
	}
	const raw = crypto.getRandomValues(new Uint8Array(32));
	const sid = btoa(String.fromCharCode(...raw))
		.replace(/\+/g, "-")
		.replace(/\//g, ",")
		.replace(/=+$/, "");
	const { writeSession } = await import("../../src/session/store");
	const { sessionEpoch } = await import("../../src/session/epoch");
	const account = await sql.all({
		sql: "SELECT password_hash, session_epoch FROM users WHERE id = ?",
		params: [Number(row.id)],
	});
	const mine = account[0];
	await writeSession(sql, {
		id: sid,
		values: {
			uid: Number(row.id),
			authEpoch: await sessionEpoch({
				id: Number(row.id),
				passwordHash: String(mine?.password_hash),
				sessionEpoch: String(mine?.session_epoch),
			}),
			csrf,
			lastActivity: NOW,
			signedInAt: NOW,
		},
		now: NOW,
		lifetimeSeconds: LIFETIME,
	});
	return `${CONSENTED}; apothekesid=${sid}`;
};

interface Sent {
	readonly status: number;
	readonly contentType: string;
	readonly text: string;
	readonly location: string | null;
	readonly link: string | null;
}

/** One request through the chain: the cookies the case needs, the CSRF pair for a write. */
const send = async (
	sql: Sql,
	method: string,
	path: string,
	options: { cookie?: string; csrf?: string; body?: BodyInit | undefined } = {},
): Promise<Sent> => {
	const headers = new Headers();
	if (options.cookie !== undefined) headers.set("cookie", options.cookie);
	if (options.csrf !== undefined) {
		headers.set("origin", "http://localhost");
		headers.set("x-csrf-token", options.csrf);
	}
	const request = new Request(`http://localhost${path}`, {
		method,
		headers,
		...(options.body === undefined ? {} : { body: options.body }),
	});
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(request, CONFIG, session);
	await session.flush();
	return {
		status: routed.response.status,
		contentType: routed.response.headers.get("content-type") ?? "",
		text: await routed.response.text(),
		location: routed.response.headers.get("location"),
		link: routed.response.headers.get("link"),
	};
};

const clearBucket = async (): Promise<void> => {
	for (const object of (await env.BLOBS.list({ prefix: `installations/${INSTALLATION_ID}/tmp/` })).objects) {
		await env.BLOBS.delete(object.key);
	}
};

const form = (text: string, name = "upload.csv"): FormData => {
	const body = new FormData();
	body.set("file", new File([text], name));
	return body;
};

/** The bytes of the 6 MB upload: any 6 MB body is over `MAX_BYTES`, and the server takes it. */
const BIG = "a".repeat(6 * 1024 * 1024);
const NOT_CSV = `not,a,csv${String.fromCharCode(0)}file\n1,2,3,4\n`;

describe("the CSV API, replayed against v3's answers", () => {
	let sql: Sql;
	let admin = "";
	let adminCsrf = "";
	let ed = "";
	let edCsrf = "";
	let vera = "";

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seed(sql);
		await clearBucket();
		adminCsrf = newToken();
		edCsrf = newToken();
		admin = await signedIn(sql, "admin", adminCsrf);
		ed = await signedIn(sql, "ed", edCsrf);
		vera = await signedIn(sql, "vera", newToken());
	});

	/** The body each captured request carried, by its name. */
	const bodyFor = (name: string): FormData | undefined => {
		if (name === "create") return form(CSV);
		if (name === "create_notcsv") return form(NOT_CSV, "nul.csv");
		if (name === "create_big") return form(BIG, "big.csv");
		return undefined;
	};

	it("answers every captured state as v3 did", async () => {
		const order = Object.keys(STATES);
		for (const name of order) {
			const state = STATES[name] as State;
			const by = state.path.startsWith("/api/v1/imports/4") ? ed : admin;
			const csrf = state.path.startsWith("/api/v1/imports/4") ? edCsrf : adminCsrf;
			const cookie =
				name === "show_signed_out" || name === "preview_signed_out"
					? `${CONSENTED}`
					: name === "show_viewer"
						? vera
						: by;
			const sent = await send(sql, state.method, state.path, {
				cookie,
				...(state.method === "POST" ? { csrf, body: bodyFor(name) } : {}),
			});
			// The status, then the two headers the route reasons about, then the body.
			expect(`${name}: ${sent.status}`).toBe(`${name}: ${state.status}`);
			expect(`${name}: ${sent.contentType}`).toBe(`${name}: ${state.headers["content-type"]}`);
			expect(`${name}: ${sent.location}`).toBe(`${name}: ${state.headers.location ?? null}`);
			expect(`${name}: ${sent.link}`).toBe(`${name}: ${state.headers.link ?? null}`);
			expect(`${name}: ${normalise(sent.text)}`).toBe(`${name}: ${normalise(state.body ?? "")}`);
			// The four further rows cannot be made through the API: seed them once the upload exists.
			if (name === "create") {
				await seedImportRows(sql, new R2Blobs(env.BLOBS, INSTALLATION_ID));
			}
		}
	});

	it("pages a 120-row file 50 at a time, with both directions on the middle pages", async () => {
		const rows = [...Array(120).keys()].map((i) => `,Item ${i + 1},Garage,Kitchen,1,,,,,,,,,,`);
		const big = `${HEADER}\n${rows.join("\n")}\n`;
		const created = await send(sql, "POST", "/api/v1/imports", {
			cookie: admin,
			csrf: adminCsrf,
			body: form(big),
		});
		expect(created.status).toBe(201);
		const first = await send(sql, "GET", "/api/v1/imports/1/preview", { cookie: admin });
		const body = JSON.parse(first.text) as {
			data: { line: number }[];
			meta: { page: number; per_page: number; total: number };
			links: { next: string | null; prev: string | null };
		};
		expect(body.meta).toEqual({ page: 1, per_page: 50, total: 120 });
		expect(body.data).toHaveLength(50);
		expect(body.data[0]?.line).toBe(2);
		expect(body.links.prev).toBeNull();
		expect(body.links.next).toContain("per_page=50&page=2");
		expect(first.link).toBe(`<${body.links.next}>; rel="next"`);
		const second = await send(sql, "GET", "/api/v1/imports/1/preview?page=2", { cookie: admin });
		const middle = JSON.parse(second.text) as {
			data: { line: number }[];
			links: { next: string; prev: string };
		};
		expect(middle.data).toHaveLength(50);
		expect(middle.data[0]?.line).toBe(52);
		expect(middle.links.prev).toContain("page=1");
		expect(second.link).toBe(`<${middle.links.next}>; rel="next", <${middle.links.prev}>; rel="prev"`);
		const third = await send(sql, "GET", "/api/v1/imports/1/preview?page=3", { cookie: admin });
		const last = JSON.parse(third.text) as { data: unknown[]; links: { next: string | null; prev: string } };
		expect(last.data).toHaveLength(20);
		expect(last.links.next).toBeNull();
		// The last page still has a `prev`, so the header is there with one link — as v3 builds it.
		expect(third.link).toBe(`<${last.links.prev}>; rel="prev"`);
	});

	it("refuses an over-long name as the row's error, not by cutting it short", async () => {
		const long = "x".repeat(201);
		const csv = `${HEADER}\n,${long},Garage,Kitchen,1,,,,,,,,,,\n`;
		await send(sql, "POST", "/api/v1/imports", { cookie: admin, csrf: adminCsrf, body: form(csv) });
		const sent = await send(sql, "GET", "/api/v1/imports/1/preview", { cookie: admin });
		const body = JSON.parse(sent.text) as {
			data: { state: string; error: string }[];
			summary: { errors: number };
		};
		expect(body.summary.errors).toBe(1);
		expect(body.data[0]?.state).toBe("error");
		expect(body.data[0]?.error).toBe("Name is too long (at most 200 characters).");
	});

	it("keeps a formula-like cell raw and flags only its index (L-1361)", async () => {
		// `CsvCells::formulaLike()` is `/^'*[=+\-@\t\r]/`: the cell is imported as it stands and the
		// answer names the indexes a client must neutralise before writing a CSV of its own.
		const csv = `${HEADER}\n,=1+1,Garage,Kitchen,1,-5,,,,,,,,,,\n,-5,Garage,Kitchen,1,=cmd,,,,,,,,,,\n`;
		await send(sql, "POST", "/api/v1/imports", { cookie: admin, csrf: adminCsrf, body: form(csv) });
		const shown = JSON.parse((await send(sql, "GET", "/api/v1/imports/1", { cookie: admin })).text) as {
			sample: string[][];
			sample_formula: number[][];
		};
		expect(shown.sample[0]?.[1]).toBe("=1+1");
		expect(shown.sample_formula[0]).toEqual([1, 5]);
		expect(shown.sample[1]?.[1]).toBe("-5");
		expect(shown.sample_formula[1]).toEqual([1, 5]);
		const preview = JSON.parse(
			(await send(sql, "GET", "/api/v1/imports/1/preview", { cookie: admin })).text,
		) as {
			data: { formula: number[] }[];
		};
		expect(preview.data[0]?.formula).toEqual([1, 5]);
	});

	it("refuses an over-long notes as the row's error too", async () => {
		const notes = "n".repeat(5001);
		const csv = `${HEADER}\n,Long, Garage,Kitchen,1,${notes},,,,,,,,,,\n`.replace("Long, ", "Long,");
		await send(sql, "POST", "/api/v1/imports", { cookie: admin, csrf: adminCsrf, body: form(csv) });
		const body = JSON.parse(
			(await send(sql, "GET", "/api/v1/imports/1/preview", { cookie: admin })).text,
		) as {
			data: { state: string; error: string }[];
		};
		expect(body.data[0]?.error).toBe("Notes is too long (at most 5,000 characters).");
	});

	it("answers 401 to an upload with no session, before the handler's guest refusal", async () => {
		const sent = await send(sql, "POST", "/api/v1/imports", {
			cookie: CONSENTED,
			csrf: "",
			body: form(CSV),
		});
		expect(sent.status).toBe(401);
		expect(JSON.parse(sent.text)).toMatchObject({ code: "auth.required", detail: "Sign in first." });
	});
});
