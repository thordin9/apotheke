// The starting state and the request driver the page-cost measurements share (P7.1's budget,
// P7.5-a's headroom): one seeded catalogue, one signed-in session, and `send()` running a request
// the way `index.ts` runs it. Extracted from `statement-budget.spec.ts` unchanged when the headroom
// measurement needed the same seam — a copy would have been a second seed that could drift.

import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { D1Sql } from "../../src/db/d1";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { RqliteSql } from "../../src/db/rqlite";
import type { Sql } from "../../src/db/sql";
import { statement } from "../../src/db/sql";
import type { RouterConfig } from "../../src/http/router";
import { routeRequest } from "../../src/http/router";
import { key } from "../../src/import-export/imports";
import { INSTALLATION_ID, R2Blobs } from "../../src/platform/blobs";
import { loadConfig } from "../../src/platform/config";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import { readPageData } from "../../src/settings";
import { CSV, HEADER, seedCatalogue } from "./imports";
import { TEST_LOGIN, TEST_PAGE } from "./page";
import type { StatementCount } from "./statement-count";

export const NOW = 1_767_348_000;
export const LIFETIME = 30 * 86_400;
export const IDLE = 168 * 3_600;
export const CONSENTED = `${CONSENT_COOKIE}=v1`;
export const PASSWORD = "long-enough";
export const CSRF = "0123456789abcdef".repeat(4);

export const CONFIG: RouterConfig = {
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

/** The starting state every page is measured against: roles, four accounts, the catalogue, an upload. */
export const seed = async (sql: Sql): Promise<void> => {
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
export const signedIn = async (sql: Sql, name: string): Promise<string> => {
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

export interface Sent {
	readonly status: number;
	readonly text: string;
}

/**
 * One request, the way `index.ts` runs it: the session loads, the router answers, the session
 * flushes. That is what a request costs, and it is why the counter wraps the whole of it.
 */
export const send = async (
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

export const form = (fields: Record<string, string>): FormData => {
	const body = new FormData();
	for (const [name, value] of Object.entries(fields)) body.set(name, value);

	return body;
};

/** Asks one request and returns its cost. `reset()` first, so a case's numbers are the case's. */
export const cost = async (
	counted: StatementCount,
	run: () => Promise<Sent>,
	status: number,
): Promise<{ statements: number; calls: number }> => {
	counted.reset();
	const sent = await run();
	expect(sent.status, sent.text.slice(0, 200)).toBe(status);

	return { statements: counted.statements(), calls: counted.calls() };
};

/** The three drivers every page cost is measured on: the Durable Object, D1's binding, rqlite. */
export interface Driver {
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
export const DRIVERS: readonly Driver[] = [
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
