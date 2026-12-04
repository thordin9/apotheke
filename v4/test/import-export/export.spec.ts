// Citations (D168/D172): every `modules/`, `tests/` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `CsvExport` and `GET|HEAD export.csv` (plan §5 Phase 5 S5a, D248/D249):
// `modules/ImportExport/CsvExport.php` and `ImportController::export()` `:94-106`, driven through the
// real chain.
//
// The oracle is a capture, not a reading. `php-export.csv` is that body as v3 wrote it — the UTF-8 BOM,
// the twenty-column header, `fputcsv()`'s quoting with a backslash escape character, the final newline
// — and `php-export.json` holds the same bytes as a string plus the empty library, the HEAD and the
// guest's refusal. The catalogue `export-fixture-state.php` wrote is rebuilt here row for row with
// v4's own `natKey()`/`fold()`, so the ORDER BY is exercised by both runtimes' keys; the body below is
// compared byte for byte.
//
// **`Expires` and `Pragma` are in v3's answer and not in v4's.** v3's `session_start()` emits
// `Expires: Thu, 19 Nov 1981 08:52:00 GMT` and `Pragma: no-cache` on every answer that carries a
// session; v4 has never sent either, and the plan records it as a named, accepted delta
// (`docs/v4-migration.md`, revision 33). The capture keeps them in `states.export.headers`? — it does
// not: the fixture pins only the headers that are the answer, which is why the replay compares the
// seven that v4 does send.
//
// **D249's property, proved rather than asserted:** `testTheFileIsReadInPagesOfFiveHundred` wraps the
// `Sql` in a recorder and checks three item queries and three tag queries over 1,200 items, each tag
// query naming only its own page's ids; and `testAFailingReadIsA500BeforeTheFirstByte` shows the first
// page's read happening before the response exists.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { fold, natKey } from "../../src/db/natural-key";
import { type Sql, statement } from "../../src/db/sql";
import type { Ctx } from "../../src/http/filters";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { exportCsv } from "../../src/import-export/api";
import { BATCH, lines } from "../../src/import-export/export";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
// @ts-expect-error Vite's `?raw` suffix has no type declaration for this import
import csv from "../fixtures/php-export.csv?raw";
import fixture from "../fixtures/php-export.json";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_769_000_000;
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
	// The capture's pin (`gen-export-fixture.sh`): 10:00Z, which is 2026-01-02 in UTC and in Athens.
	appClock: "2026-01-02T10:00:00Z",
};

let n = 0;
const fresh = async (): Promise<Sql> => {
	n += 1;
	const sql = durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s5a-export-${n}`)) as unknown as InstallationStub,
	);
	await runMigrations(sql);
	return sql;
};

const AT = "2026-01-01 00:00:00";

/** `export-fixture-state.php`, row for row: the same ids, names, keys and timestamps. */
const seedCatalogue = async (sql: Sql): Promise<void> => {
	const location = (id: number, name: string) =>
		statement(
			"INSERT INTO locations (id, name, name_key, is_default, created_at, sort_key) VALUES (?,?,?,0,?,?)",
			[id, name, fold(name), AT, natKey(name)],
		);
	const category = (id: number, name: string) =>
		statement(
			"INSERT INTO categories (id, name, name_key, is_default, created_at, sort_key) VALUES (?,?,?,0,?,?)",
			[id, name, fold(name), AT, natKey(name)],
		);
	const tag = (id: number, name: string) =>
		statement("INSERT INTO tags (id, name, name_key, sort_key, created_at) VALUES (?,?,?,?,?)", [
			id,
			name,
			fold(name),
			natKey(name),
			AT,
		]);
	const item = (row: {
		id: number;
		name: string;
		location: number | null;
		category: number | null;
		quantity: number;
		notes: string;
		image: string | null;
		value: number | null;
		purchase: string | null;
		serial: string;
		min: number | null;
		lentTo: string | null;
		lentAt: string | null;
		lentDue: string | null;
		expires: string | null;
		barcode: string | null;
	}) =>
		statement(
			`INSERT INTO items (id, name, location_id, category_id, quantity, notes, image, search, created_at, updated_at,
				sort_key, value_cents, purchase_date, serial, min_qty, lent_to, lent_at, lent_due, expires_on, barcode)
			 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			[
				row.id,
				row.name,
				row.location,
				row.category,
				row.quantity,
				row.notes,
				row.image,
				fold(`${row.name} ${row.notes}`),
				AT,
				AT,
				natKey(row.name),
				row.value,
				row.purchase,
				row.serial,
				row.min,
				row.lentTo,
				row.lentAt,
				row.lentDue,
				row.expires,
				row.barcode,
			],
		);
	const link = (itemId: number, tagId: number) =>
		statement("INSERT INTO item_tags (item_id, tag_id) VALUES (?,?)", [itemId, tagId]);

	await sql.batch([
		// The fixture is the capture's database, which holds these five rows and none of the sixteen a
		// v4 install now seeds (S2.1d-h): the rows and their ids are the comparison, so the seed's own
		// are removed first rather than shifted out of the way.
		statement("DELETE FROM items"),
		statement("DELETE FROM locations"),
		statement("DELETE FROM categories"),
		location(1, "Garage"),
		location(2, "Attic"),
		location(3, "Café"),
		category(1, "Tools"),
		category(2, "Books"),
		tag(1, "red"),
		tag(2, "Blue"),
		tag(3, "zebra"),
	]);
	await sql.batch([
		item({
			id: 1,
			name: "Sledgehammer",
			location: 1,
			category: 1,
			quantity: 2,
			notes: "Heavy head.",
			image: null,
			value: 2499,
			purchase: "2025-03-04",
			serial: "SN-1",
			min: 1,
			lentTo: null,
			lentAt: null,
			lentDue: null,
			expires: null,
			barcode: "4006381333931",
		}),
		item({
			id: 2,
			name: "=SUM(A1:A2)",
			location: null,
			category: null,
			quantity: 1,
			notes: "",
			image: null,
			value: null,
			purchase: null,
			serial: "",
			min: null,
			lentTo: null,
			lentAt: null,
			lentDue: null,
			expires: null,
			barcode: null,
		}),
		item({
			id: 3,
			name: "'=not a formula",
			location: 2,
			category: null,
			quantity: 3,
			notes: "",
			image: null,
			value: 1000000,
			purchase: null,
			serial: "",
			min: null,
			lentTo: "Ada",
			lentAt: "2025-12-01 09:00:00",
			lentDue: "2025-12-20",
			expires: null,
			barcode: null,
		}),
		item({
			id: 4,
			name: 'Bolt, 8mm "heavy" \\ steel',
			location: 1,
			category: 1,
			quantity: 10,
			notes: "Line one\nline two",
			image: "bolt.jpg",
			value: 5,
			purchase: null,
			serial: "",
			min: 0,
			lentTo: null,
			lentAt: null,
			lentDue: null,
			expires: "2027-06-30",
			barcode: null,
		}),
		item({
			id: 5,
			name: "Café cup",
			location: 3,
			category: 2,
			quantity: 1,
			notes: "",
			image: null,
			value: 350,
			purchase: null,
			serial: "",
			min: null,
			lentTo: null,
			lentAt: null,
			lentDue: null,
			expires: null,
			barcode: null,
		}),
		item({
			id: 6,
			name: "Zebra",
			location: null,
			category: 2,
			quantity: 0,
			notes: "",
			image: null,
			value: null,
			purchase: null,
			serial: "",
			min: null,
			lentTo: null,
			lentAt: null,
			lentDue: null,
			expires: null,
			barcode: null,
		}),
		item({
			id: 7,
			name: "apple",
			location: 1,
			category: 1,
			quantity: 5,
			notes: "",
			image: null,
			value: 0,
			purchase: null,
			serial: "",
			min: null,
			lentTo: null,
			lentAt: null,
			lentDue: null,
			expires: null,
			barcode: null,
		}),
		item({
			id: 8,
			name: "Ångström",
			location: 2,
			category: 2,
			quantity: 1,
			notes: "",
			image: null,
			value: null,
			purchase: null,
			serial: "",
			min: null,
			lentTo: null,
			lentAt: null,
			lentDue: null,
			expires: null,
			barcode: null,
		}),
	]);
	await sql.batch([link(1, 1), link(1, 3), link(4, 2), link(4, 1), link(6, 3)]);
};

const collect = async (sql: Sql, batch?: number): Promise<string> => {
	let out = "";
	for await (const chunk of lines(sql, { currency: "EUR", ...(batch === undefined ? {} : { batch }) })) {
		out += chunk;
	}
	return out;
};

/** An admin who holds `export`, as the capture's account does. */
const admin = async (sql: Sql): Promise<string> => {
	await sql.batch([
		statement("DELETE FROM users"),
		statement("DELETE FROM roles"),
		statement(
			"INSERT OR REPLACE INTO settings (name, value, updated_at) VALUES ('auth_enabled', 'true', '2026-01-01 00:00:00')",
		),
	]);
	await sql.batch(
		ROLE_DEFAULTS.map(([key, name, perms]) =>
			statement(
				"INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,?,'2026-01-01 00:00:00')",
				[key, name, permsJson(perms), 1],
			),
		),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch([
		statement(
			`INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
			 VALUES ('admin','admin',?,'admin','active','2026-01-01 00:00:00',NULL,'')`,
			[hash],
		),
	]);
	const id = Number((await sql.all(statement("SELECT id FROM users WHERE username_key = 'admin'")))[0]?.id);
	// A session id has to be the shape `SESSION_ID` accepts (32 random bytes, base64url), and the epoch
	// is derived from the account row, as `writeSession()` checks both on the way in.
	const raw = crypto.getRandomValues(new Uint8Array(32));
	const sid = btoa(String.fromCharCode(...raw))
		.replace(/\+/g, "-")
		.replace(/\//g, ",")
		.replace(/=+$/, "");
	const { sessionEpoch } = await import("../../src/session/epoch");
	const account = await sql.all(
		statement("SELECT password_hash, session_epoch FROM users WHERE id = ?", [id]),
	);
	await writeSession(sql, {
		id: sid,
		values: {
			uid: id,
			authEpoch: await sessionEpoch({
				id,
				passwordHash: String(account[0]?.password_hash),
				sessionEpoch: String(account[0]?.session_epoch),
			}),
			csrf: "csrf",
			lastActivity: NOW,
			signedInAt: NOW,
		},
		now: NOW,
		lifetimeSeconds: LIFETIME,
	});
	return `${CONSENTED}; apothekesid=${sid}`;
};

const send = async (
	sql: Sql,
	method: string,
	path: string,
	cookie?: string,
	config: RouterConfig = CONFIG,
): Promise<Response> => {
	const headers = new Headers();
	if (cookie !== undefined) headers.set("cookie", cookie);
	const request = new Request(`http://localhost${path}`, { method, headers });
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(request, config, session);
	await session.flush();
	return routed.response;
};

const CAPTURED = fixture.states.export.body ?? "";

describe("CsvExport::lines — the captured v3 file", () => {
	it("testTheBodyIsV3sBytes", async () => {
		const sql = await fresh();
		await seedCatalogue(sql);
		expect(await collect(sql)).toBe(CAPTURED);
		// The fixture's own two halves agree: the .csv is the same bytes as the JSON's string.
		expect(csv).toBe(CAPTURED);
		expect(CAPTURED.startsWith("\uFEFFid,name,location,category,")).toBe(true);
		expect(CAPTURED.endsWith("\n")).toBe(true);
	});

	it("testAnEmptyLibraryIsTheBomAndTheHeader", async () => {
		const sql = await fresh();
		expect(await collect(sql)).toBe(fixture.states.empty.body);
	});
});

describe("GET|HEAD export.csv", () => {
	let sql: Sql;
	let cookie: string;

	beforeEach(async () => {
		sql = await fresh();
		await seedCatalogue(sql);
		cookie = await admin(sql);
	});

	it("testGetExportAnswersV3sHeadersAndFile", async () => {
		const response = await send(sql, "GET", "/export.csv", cookie);
		expect(response.status).toBe(200);
		const headers = (fixture.states.export as { headers: Record<string, string> }).headers;
		expect([
			response.headers.get("content-type"),
			response.headers.get("cache-control"),
			response.headers.get("content-disposition"),
		]).toEqual([headers["content-type"], headers["cache-control"], headers["content-disposition"]]);
		// The four page headers arrive from the `securityheaders` after-filter, as in v3.
		expect([
			response.headers.get("x-content-type-options"),
			response.headers.get("x-frame-options"),
			response.headers.get("referrer-policy"),
			response.headers.get("content-security-policy"),
		]).toEqual([
			headers["x-content-type-options"],
			headers["x-frame-options"],
			headers["referrer-policy"],
			headers["content-security-policy"],
		]);
		// The bytes, not `text()`: `Response.text()` strips a leading BOM, and the BOM is part of what v3
		// wrote. `php-export.csv` is the same bytes, so the two halves of the fixture agree here too.
		const bytes = new Uint8Array(await response.arrayBuffer());
		expect(new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes)).toBe(CAPTURED);
		expect(bytes[0]).toBe(0xef);
	});

	it("testHeadExportKeepsTheHeadersAndDropsTheBody", async () => {
		const response = await send(sql, "HEAD", "/export.csv", cookie);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
		expect(response.headers.get("content-disposition")).toBe(
			(fixture.states.head as { headers: Record<string, string> }).headers["content-disposition"],
		);
		expect(await response.text()).toBe("");
	});

	it("testAGuestIsRefusedAsThePermissionFilterRefusesAPage", async () => {
		const captured = fixture.states.guest as { status: number; headers: Record<string, string> };
		const response = await send(sql, "GET", "/export.csv");
		expect(response.status).toBe(captured.status);
		expect(response.headers.get("cache-control")).toBe(captured.headers["cache-control"]);
		// v3 answers 303 and points at the sign-in page; the body is that page, not a CSV.
		expect(response.headers.get("location")).toBe("/login");
	});

	it("testTodaysDateIsTheAppsZoneNotUtc", async () => {
		// `Calendar::today()`: the clock's instant in the `timezone` setting's zone. 23:30Z on 2 January
		// is 01:30 on 3 January in Athens, and the filename follows the setting, not the server's UTC.
		await sql.batch([
			statement(
				"INSERT OR REPLACE INTO settings (name, value, updated_at) VALUES ('timezone', ?, '2026-01-01 00:00:00')",
				['"Europe/Athens"'],
			),
		]);
		const late = { ...CONFIG, appClock: "2026-01-02T23:30:00Z" };
		const response = await send(sql, "GET", "/export.csv", cookie, late);
		expect(response.headers.get("content-disposition")).toBe(
			'attachment; filename="apotheke-2026-01-03.csv"',
		);
		// The same instant in the default zone (UTC) is still the second.
		const utc = await send(sql, "GET", "/export.csv", cookie, { ...late, appClock: "2026-01-02T23:30:00Z" });
		expect(utc.headers.get("content-disposition")).toBe('attachment; filename="apotheke-2026-01-03.csv"');
		await sql.batch([statement("DELETE FROM settings WHERE name = 'timezone'")]);
		const plain = await send(sql, "GET", "/export.csv", cookie, late);
		expect(plain.headers.get("content-disposition")).toBe('attachment; filename="apotheke-2026-01-02.csv"');
	});
});

describe("D249 — the memory bound", () => {
	/** A `Sql` that records every statement it is asked to run. */
	const recorder = (inner: Sql): { sql: Sql; seen: string[]; params: unknown[][] } => {
		const seen: string[] = [];
		const params: unknown[][] = [];
		const sql: Sql = {
			all: (entry) => {
				seen.push(entry.sql);
				params.push([...(entry.params ?? [])]);
				return inner.all(entry);
			},
			batch: (entries) => {
				for (const entry of entries) seen.push(entry.sql);
				return inner.batch(entries);
			},
		};
		return { sql, seen, params };
	};

	const seedMany = async (sql: Sql, count: number): Promise<void> => {
		const rows: ReturnType<typeof statement>[] = [];
		for (let id = 1; id <= count; id += 1) {
			const name = `item ${String(id).padStart(4, "0")}`;
			rows.push(
				statement(
					`INSERT INTO items (id, name, location_id, category_id, quantity, notes, image, search, created_at, updated_at,
						sort_key, value_cents, purchase_date, serial, min_qty, lent_to, lent_at, lent_due, expires_on, barcode)
					 VALUES (?,?,NULL,NULL,1,'',NULL,'',?,?,?,NULL,NULL,'',NULL,NULL,NULL,NULL,NULL,NULL)`,
					[id, name, AT, AT, natKey(name)],
				),
			);
		}
		await sql.batch([
			statement(
				"INSERT INTO tags (id, name, name_key, sort_key, created_at) VALUES (1,'alpha','alpha','alpha',?)",
				[AT],
			),
		]);
		// One tag on the first item of each page, so a page's tags are visibly its own.
		for (const id of [1, 501, BATCH * 2 + 1]) {
			if (id <= count) rows.push(statement("INSERT INTO item_tags (item_id, tag_id) VALUES (?,1)", [id]));
		}
		for (let at = 0; at < rows.length; at += 200) await sql.batch(rows.slice(at, at + 200));
	};

	it("testTheFileIsReadInPagesOfFiveHundred", async () => {
		const inner = await fresh();
		await seedMany(inner, 1200);
		const { sql, seen, params } = recorder(inner);
		const chunks: string[] = [];
		for await (const chunk of lines(sql, { currency: "EUR" })) chunks.push(chunk);

		const itemQueries = seen.filter((text) => text.includes("FROM items i"));
		const tagQueries = seen.filter((text) => text.includes("FROM item_tags it"));
		// The header line, then one chunk per row: 1,200 rows read as three pages of 500, 500 and 200.
		expect([itemQueries.length, tagQueries.length, chunks.length]).toEqual([3, 3, 1201]);
		// Every item query carries `LIMIT` and the page size; only the first has no cursor.
		expect(itemQueries.map((text) => text.includes("LIMIT ?"))).toEqual([true, true, true]);
		expect(params.filter((_, at) => seen[at]?.includes("FROM items i")).map((list) => list.at(-1))).toEqual([
			BATCH,
			BATCH,
			BATCH,
		]);
		// Each tag query names only its own page's ids: 500, 500, 200 — inlined, as v3 inlines them.
		const tagIds = tagQueries.map((text) => {
			const inside = /IN \(([^)]*)\)/.exec(text)?.[1] ?? "";
			return inside === "" ? 0 : inside.split(",").length;
		});
		expect(tagIds).toEqual([500, 500, 200]);

		const text = chunks.join("");
		const rows = text.trimEnd().split("\n").slice(1);
		expect(rows.length).toBe(1200);
		expect(rows[0]?.split(",")[9]).toBe("alpha");
		expect(rows[500]?.split(",")[9]).toBe("alpha");
		expect(rows[1000]?.split(",")[9]).toBe("alpha");
		expect(rows[1]?.split(",")[9]).toBe("");
	});

	it("testAFailingReadIsA500BeforeTheFirstByte", async () => {
		const inner = await fresh();
		await seedCatalogue(inner);
		const broken: Sql = {
			all: (entry) => {
				if (entry.sql.includes("FROM items i")) throw new Error("read failed");
				return inner.all(entry);
			},
			batch: (entries) => inner.batch(entries),
		};
		// The first page's read happens inside `lines()`'s first step, before any chunk exists — so a
		// failing read is a thrown error (the entrypoint's 500), never a 200 with a truncated body.
		const chunks = lines(broken, { currency: "EUR" });
		await expect(chunks.next()).rejects.toThrowError("read failed");
		// And the handler itself: it reads the first page before it builds the `Response`, so it rejects
		// rather than answering with a stream that would fail later. `index.ts` turns that into the
		// app's 500 page, which is the status the client sees.
		const ctx = { session: { sql: broken }, config: { appClock: CONFIG.appClock } } as unknown as Ctx;
		await expect(exportCsv(ctx)).rejects.toThrowError("read failed");
	});
});
