// The statement budget (plan §5 P7.1, D534): how many database statements a request issues, counted
// through a test-side wrapper around `Sql` (`test/helpers/statement-count.ts`) — no counter exists in
// `src`, so no production path changed shape to be measurable.
//
// PHP's `RoundTripBudgetTest` (2 methods, retired at `5d65939e`) stated two numbers: round trips on
// D1, statements on SQLite. v4 keeps both, because they bill differently — a `batch()` of n is n
// statements but one round trip, and on rqlite a round trip is an HTTP call while on D1 rows read are
// billed. So each page is measured twice on every driver:
//
//   statements — the count a page grows by when someone adds an N+1, the number the budget is stated in;
//   calls      — the interface trips, which is what a round trip costs on every backend.
//
// THE BUDGET IS ONE NUMBER — `BUDGET` below — and the page that sets it is named here and in
// `v4/docs/statement-budget.md`. It is measured-plus-margin, not a guess: the measured maxima are in
// that document, per page per driver, with the driver each was taken on.
//
// `/healthz` is deliberately not in the table. v3 sent one round trip / three statements at it (a DB
// ping); v4 answers it before the router and touches no `Sql` at all (`src/index.ts`: "must not touch
// a database backend"), so its budget is zero by construction and proving it would prove the code
// says what the comment says. `test/health.spec.ts` already pins that it answers without a backend.
//
// What is NOT counted, and why: migrations and the seed run before a request on the driver directly
// (not through a request's `Sql`), and `RqliteSql`'s 503 retry re-sends a statement it already
// counted once. Neither is a page's cost.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { D1Sql } from "../../src/db/d1";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { RqliteSql } from "../../src/db/rqlite";
import { type Sql, statement } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { key } from "../../src/import-export/imports";
import { INSTALLATION_ID, R2Blobs } from "../../src/platform/blobs";
import { loadConfig } from "../../src/platform/config";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import { readPageData } from "../../src/settings";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { CSV, HEADER, seedCatalogue } from "../helpers/imports";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";
import { resetSchema } from "../helpers/schema";
import { countingSql, type StatementCount } from "../helpers/statement-count";

const NOW = 1_767_348_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";
const CSRF = "0123456789abcdef".repeat(4);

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
	appClock: "2026-01-02T10:00:00Z",
	signInDeadlineMs: 0,
};

/**
 * The budget, as ONE number: the most statements any request in the table may issue. It is the
 * measured maximum in `v4/docs/statement-budget.md` — 37, `GET /` — plus a margin of 5. A full page
 * of an accidental N+1 adds 12 and reds it, so the margin cannot hide one.
 */
const BUDGET = 42;

/**
 * The measured table, pinned exactly: what each request costs on **every** driver, statements and
 * calls. The budget above catches a page that grows on all three at once; this catches a driver
 * that stops agreeing with the other two — which is the property the document states ("identical on
 * all three drivers, which is the point of the `Sql` interface") and that nothing used to defend.
 *
 * Both numbers are asserted with `toBe`, so a drift reds naming the driver and the request, and the
 * failure prints the whole table it measured. A change here is a decision, not a re-baseline: the
 * numbers live in `v4/docs/statement-budget.md` and this constant is that table.
 */
const MEASURED: Readonly<Record<string, { readonly statements: number; readonly calls: number }>> = {
	"GET / (list)": { statements: 37, calls: 37 },
	"GET /item/1 (detail)": { statements: 24, calls: 21 },
	"POST /save (new)": { statements: 22, calls: 17 },
	"POST /save (edit)": { statements: 34, calls: 28 },
	"GET /api/v1/users (admin list)": { statements: 12, calls: 12 },
	"GET /import/5 (map)": { statements: 13, calls: 13 },
	"POST /api/v1/imports/5/commit": { statements: 35, calls: 35 },
	"GET /api/v1/me": { statements: 11, calls: 11 },
};

interface Driver {
	readonly name: string;
	readonly sql: () => Sql;
	readonly skip: boolean;
}

const rqliteUrl = env.RQLITE_URL;
const rqliteAuth = ((): { username: string; password: string } | null => {
	const raw = env.RQLITE_AUTH;
	if (raw === undefined || raw === "") {
		return null;
	}
	const at = raw.indexOf(":");

	return at <= 0 ? null : { username: raw.slice(0, at), password: raw.slice(at + 1) };
})();

let counter = 0;
const DRIVERS: readonly Driver[] = [
	{
		name: "sqlite",
		sql: () => {
			counter += 1;

			return durableObjectSql(
				env.INSTALLATION.get(
					env.INSTALLATION.idFromName(`p7.1-budget-${counter}`),
				) as unknown as InstallationStub,
			);
		},
		skip: false,
	},
	{ name: "d1", sql: () => new D1Sql(env.DB), skip: false },
	{
		name: "rqlite",
		sql: () => new RqliteSql({ url: rqliteUrl, auth: rqliteAuth, readConsistency: "weak" }),
		skip: rqliteUrl === "",
	},
];

/** The starting state every page is measured against: roles, four accounts, the catalogue, an upload. */
const seed = async (sql: Sql): Promise<void> => {
	const w = "2026-01-02 10:00:00";
	await sql.batch([
		statement("DELETE FROM sessions"),
		statement("DELETE FROM users"),
		statement("DELETE FROM roles"),
		statement("DELETE FROM settings"),
		statement("DELETE FROM imports"),
		statement("DELETE FROM items"),
		statement("DELETE FROM item_tags"),
		statement("DELETE FROM tags"),
		statement("DELETE FROM locations"),
		statement("DELETE FROM categories"),
		statement("DELETE FROM jobs"),
		statement(
			"DELETE FROM sqlite_sequence WHERE name IN ('users','roles','imports','items','tags','locations','categories','jobs')",
		),
		statement(
			`INSERT INTO settings (name, value, updated_at) VALUES
			 ('auth_enabled', 'true', '${w}'),
			 ('app_name', '"Apotheke"', '${w}'),
			 ('app_tagline', '"the storehouse for your stuff"', '${w}'),
			 ('theme_default', '"auto"', '${w}'),
			 ('timezone', '"UTC"', '${w}'),
			 ('time_format', '"H:i"', '${w}'),
			 ('page_size', '24', '${w}'),
			 ('import_create_missing', 'true', '${w}'),
			 ('session_days', '30', '${w}'),
			 ('session_idle_hours', '168', '${w}')`,
		),
	]);
	await sql.batch(
		ROLE_DEFAULTS.map(([key, name, perms]) =>
			statement("INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,?,?)", [
				key,
				name,
				permsJson(perms),
				1,
				w,
			]),
		),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch(
		[
			["admin", "admin"],
			["ed", "editor"],
		].map(([name, role]) =>
			statement(
				`INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
				 VALUES (?,?,?,?,'active',?,NULL,'')`,
				[name, String(name), hash, role, w],
			),
		),
	);
	await seedCatalogue(sql);
	// Eleven more items beside the catalogue's `Mug`: a page that reads per row must pay per row, and
	// with one item an N+1 would still fit under the budget (D179: a case that can only pass proves
	// nothing). Twelve rows is what the list renders on one page.
	await sql.batch(
		Array.from({ length: 11 }, (_, k) => k + 2).map((id) =>
			statement(
				`INSERT INTO items (id, name, location_id, category_id, quantity, notes, image, search, created_at, updated_at, sort_key)
				 VALUES (?,?,1,1,1,'',NULL,?,?,?,?)`,
				[id, `Item ${id}`, `item ${id}`, "2026-01-02 10:00:00", "2026-01-02 10:00:00", `item-${id}`],
			),
		),
	);
	// The upload the map page and the commit are measured on: a row of its own, with its file, so
	// `imports.rows()` answers from the blob rather than 410 (`importPage`'s missing-file branch).
	const mapping = JSON.stringify([...Array(15).keys()].map((i) => HEADER.split(",")[i]));
	await sql.batch([
		statement(
			`INSERT INTO imports (id, file_name, status, total_rows, mapping, options, result, actor, created_at, finished_at)
			 VALUES (5,'budget.csv','uploaded',6,?,?,NULL,'admin','${w}',NULL)`,
			[mapping, JSON.stringify({ create: true, skip_errors: false })],
		),
	]);
	await new R2Blobs(env.BLOBS, INSTALLATION_ID).put(key(5), CSV);
};

/** The cookie a signed-in session's request carries. */
const signedIn = async (sql: Sql, name: string): Promise<string> => {
	const [row] = await sql.all({
		sql: "SELECT id, password_hash, session_epoch FROM users WHERE username = ?",
		params: [name],
	});
	const id = Number(row?.id);
	const raw = crypto.getRandomValues(new Uint8Array(32));
	const sid = btoa(String.fromCharCode(...raw))
		.replace(/\+/g, "-")
		.replace(/\//g, ",")
		.replace(/=+$/, "");
	await writeSession(sql, {
		id: sid,
		values: {
			uid: id,
			authEpoch: await sessionEpoch({
				id,
				passwordHash: String(row?.password_hash),
				sessionEpoch: String(row?.session_epoch),
			}),
			csrf: CSRF,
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
	readonly text: string;
}

/**
 * One request, the way `index.ts` runs it: the session loads, the router answers, the session
 * flushes. That is what a request costs, and it is why the counter wraps the whole of it.
 */
const send = async (
	counted: StatementCount,
	method: string,
	path: string,
	options: { cookie?: string; csrf?: string; body?: BodyInit; accept?: string; type?: string } = {},
): Promise<Sent> => {
	const headers = new Headers();
	if (options.type !== undefined) headers.set("content-type", options.type);
	if (options.cookie !== undefined) headers.set("cookie", options.cookie);
	if (options.accept !== undefined) headers.set("accept", options.accept);
	if (options.csrf !== undefined) {
		headers.set("origin", "http://localhost");
		headers.set("x-csrf-token", options.csrf);
	}
	const request = new Request(`http://localhost${path}`, {
		method,
		headers,
		...(options.body === undefined ? {} : { body: options.body }),
	});
	// `index.ts` reads the settings row before the session, with its own `requestSql()` — one read
	// every request pays, so it is inside the measurement rather than beside it.
	await readPageData(counted.sql, loadConfig({}), path, options.cookie !== undefined, options.cookie ?? null);
	const session = await openSession({
		sql: counted.sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	await session.load();
	const routed = await routeRequest(request, CONFIG, session);
	await session.flush();

	return { status: routed.response.status, text: await routed.response.text() };
};

const form = (fields: Record<string, string>): FormData => {
	const body = new FormData();
	for (const [name, value] of Object.entries(fields)) body.set(name, value);

	return body;
};

/** Asks one request and returns its cost. `reset()` first, so a case's numbers are the case's. */
const cost = async (
	counted: StatementCount,
	run: () => Promise<Sent>,
	status: number,
): Promise<{ statements: number; calls: number }> => {
	counted.reset();
	const sent = await run();
	expect(sent.status, sent.text.slice(0, 200)).toBe(status);

	return { statements: counted.statements(), calls: counted.calls() };
};

describe("the statement budget, measured for every page §7 names", () => {
	for (const driver of DRIVERS) {
		describe.skipIf(driver.skip)(driver.name, () => {
			/** The one `Sql` this case measures: a fresh Durable Object per case, or the bindings'. */
			let sql: Sql;
			beforeEach(async () => {
				sql = driver.sql();
				await resetSchema(sql);
				await runMigrations(sql);
				await seed(sql);
			});

			it(
				"every page stays inside the one statement budget, and inside it as round trips too",
				async () => {
					const counted = countingSql(sql);
					const admin = await signedIn(sql, "admin");

					const measured: Record<string, { statements: number; calls: number }> = {};

					measured["GET / (list)"] = await cost(
						counted,
						() => send(counted, "GET", "/", { cookie: admin }),
						200,
					);
					measured["GET /item/1 (detail)"] = await cost(
						counted,
						() => send(counted, "GET", "/item/1", { cookie: admin }),
						200,
					);
					measured["POST /save (new)"] = await cost(
						counted,
						() =>
							send(counted, "POST", "/save", {
								cookie: admin,
								csrf: CSRF,
								body: form({ name: "Budget item", quantity: "1", notes: "n", csrf: CSRF }),
								accept: "application/json",
							}),
						200,
					);
					measured["POST /save (edit)"] = await cost(
						counted,
						() =>
							send(counted, "POST", "/save", {
								cookie: admin,
								csrf: CSRF,
								body: form({ id: "1", name: "Mug, edited", quantity: "1", notes: "n", csrf: CSRF }),
								accept: "application/json",
							}),
						200,
					);
					measured["GET /api/v1/users (admin list)"] = await cost(
						counted,
						() => send(counted, "GET", "/api/v1/users", { cookie: admin }),
						200,
					);
					measured["GET /import/5 (map)"] = await cost(
						counted,
						() => send(counted, "GET", "/import/5", { cookie: admin }),
						200,
					);
					measured["POST /api/v1/imports/5/commit"] = await cost(
						counted,
						() =>
							send(counted, "POST", "/api/v1/imports/5/commit", {
								cookie: admin,
								csrf: CSRF,
								body: '{"skip_errors":true}',
								type: "application/json",
							}),
						202,
					);
					// `/api/v1/me` was one of v3's six budgeted requests and costs a session and a read.
					measured["GET /api/v1/me"] = await cost(
						counted,
						() => send(counted, "GET", "/api/v1/me", { cookie: admin }),
						200,
					);

					const report = `${driver.name} ${JSON.stringify(measured)}`;
					console.log(report);
					// The table is closed: a page added or renamed here is a decision, not a silent extra row.
					expect(Object.keys(measured).sort(), report).toEqual(Object.keys(MEASURED).sort());
					for (const [request, { statements: n, calls }] of Object.entries(measured)) {
						const pinned = MEASURED[request];
						if (pinned === undefined) {
							throw new Error(`${request} is measured but not pinned: ${report}`);
						}
						// Exact, per driver: a driver issuing one more statement than the other two reds here
						// naming both, where the ceiling alone would pass.
						expect(n, `${request} statements on ${report}`).toBe(pinned.statements);
						expect(calls, `${request} calls on ${report}`).toBe(pinned.calls);
						// And the ceiling stays: it catches a page growing on all three, where the pin would
						// only say the three moved together.
						expect(n, `${request} ${report}`).toBeLessThanOrEqual(BUDGET);
						expect(calls, `${request} ${report}`).toBeLessThanOrEqual(BUDGET);
					}
					// A fresh installation per driver — the 36-migration chain plus the seed — and three
					// drivers in one case: 1.3 s here, the class `testing.md` gives SLOW_TEST_MS to.
				},
				SLOW_TEST_MS,
			);
		});
	}
});
