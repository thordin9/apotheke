// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The CSV import's API commit and its job end to end (plan §5 Phase 5 S5c-2, D508): v3's
// `Api\ImportsController::commit()` `:149-196` and `::accepted()` `:199-202`,
// `Imports::commitRows()` `:462-529` with a `JobContext`, and `Jobs/ImportCommitJob.php`.
//
// The oracle is `php-import-job.json`, produced by `v4/scripts/gen-import-job-fixture.sh` from the
// running app at `APOTHEKE_CLOCK=2026-06-15 09:00:00`, and it is a SEQUENCE whose order is the point:
//
//   upload           POST /api/v1/imports (multipart) — the row every refusal below is about
//   (seeded)         `imports-fixture-state.php rows` and `gone`: 2 done, 3 swept, 4 eli's
//   commitBadJson    the body is read only after the running-job check, and it is not JSON
//   commitBadMap     `name` twice: 422 on `map`
//   commitNoSkip     one row in error: 422 on `rows`, v3's API sentence
//   commitNoToken    the chain answers first: 403 `csrf.invalid` — the API's, not the page's 419
//   commitViewer     403 for a role without `import`
//   commitSignedOut  401
//   commitStranger   eli's import, and a missing id: the same 404
//   commitDone       409
//   commitGone       410
//   commit           202, the job's six fields, `Location: /api/v1/jobs/1`
//   commitAgain      the SAME job, byte for byte — the expected-equal pair (D455)
//   jobQueued        the job through S6a's read
//   importBefore     the upload, its mapping saved, not yet imported
//   (v3's worker)    `spark jobs:work --once` runs the job for real
//   jobDone          done, `progress` done/total, `result` the commit's summary
//   importDone       the import row finished
//   home             the dashboard after it
//
// Last case: the tables, `jobs` included — the DoD's "the rows each answer leaves behind". The job's
// row is the one a replay cannot fake: `attempts` 1, its payload, its checkpoint and its result are
// the worker's own writes.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { runSeeds } from "../../src/db/seed";
import { type Sql, statement } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { IMPORT_COMMIT_TYPE, handler as importCommit, importsForJob } from "../../src/jobs/import-commit";
import { JobQueue } from "../../src/jobs/queue";
import { JobRunner } from "../../src/jobs/runner";
import { INSTALLATION_ID, R2Blobs } from "../../src/platform/blobs";
import { loadConfig } from "../../src/platform/config";
import { APP_VERSION } from "../../src/platform/version";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import { readPageData } from "../../src/settings";
import fixture from "../fixtures/php-import-job.json";
import { SLOW_TEST_MS } from "../helpers/deadline";
import { seedCatalogue, seedImportRows } from "../helpers/imports";
import { TEST_PAGE } from "../helpers/page";
import { resetSchema } from "../helpers/schema";

const CLOCK = "2026-06-15 09:00:00";
const NOW = Date.UTC(2026, 5, 15, 9, 0, 0) / 1000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "fixture-password";
const CSRF: Readonly<Record<string, string>> = {
	admin: "0123456789abcdef".repeat(4),
	ed: "bedcba9876543210".repeat(4),
	eli: "cedcba9876543210".repeat(4),
	vera: "dedcba9876543210".repeat(4),
};

interface CapturedAnswer {
	readonly method: string;
	readonly path: string;
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly body?: string;
}

const STATES = fixture.states as unknown as Readonly<Record<string, CapturedAnswer>>;
const FINAL = fixture.final as unknown as {
	readonly tables: Readonly<
		Record<
			string,
			{ readonly columns: readonly string[]; readonly rows: ReadonlyArray<Record<string, unknown>> }
		>
	>;
	readonly settings: ReadonlyArray<{ readonly name: string; readonly value: string }>;
};
const CSV = fixture.csv;
const APP = { ...loadConfig({}), appPassword: PASSWORD };

/** The page's two normalisations, as the fixture's writer applied them. */
const normalise = (text: string): string => {
	let out = text.split(`>v${APP_VERSION}<`).join("><version><");
	for (const match of text.matchAll(/<meta name="csrf" content="([^"]+)"/g)) {
		const token = match[1];
		if (token !== undefined && token !== "") {
			out = out.split(token).join("<csrf>");
		}
	}
	return out;
};

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s5c-2-import-job-${n}`)) as unknown as InstallationStub,
	);
};

/** The captured install: the seed, then the settings the capture stored over it. */
const seedInstall = async (sql: Sql): Promise<void> => {
	await resetSchema(sql);
	const run = await runMigrations(sql, { now: CLOCK });
	await runSeeds(sql, { config: APP, now: CLOCK, fresh: run.fresh });
	for (const { name, value } of FINAL.settings) {
		await sql.batch([
			{ sql: "DELETE FROM settings WHERE name = ?", params: [name] },
			{ sql: "INSERT INTO settings (name, value, updated_at) VALUES (?,?,?)", params: [name, value, CLOCK] },
		]);
	}
};

const hashPasswordOf = async (password: string): Promise<string> => {
	const { hashPassword } = await import("../../src/platform/passwords");
	return hashPassword(password);
};

/** The built-in roles and the four accounts the capture signed in as. */
const seedUsers = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
	]);
	await sql.batch(
		ROLE_DEFAULTS.map(([key, name, perms]) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,1,?)",
			params: [key, name, permsJson(perms), CLOCK],
		})),
	);
	for (const [username, role] of [
		["admin", "admin"],
		["ed", "editor"],
		["eli", "editor"],
		["vera", "viewer"],
	]) {
		await sql.batch([
			{
				sql: `INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
					VALUES (?,?,?,?,'active',?,?,'')`,
				params: [username, username, await hashPasswordOf(PASSWORD), role, CLOCK, CLOCK],
			},
		]);
	}
};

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
			signInEnabled: data.page.signInEnabled,
		},
		login: { registrationOpen: data.registrationOpen, guestBrowsing: data.guestBrowsing },
		signInEnabled: data.signInEnabled,
		signInDeadlineMs: 0,
		appClock: CLOCK,
	};
};

/** One request the capture made, as the test states it. */
interface Ask {
	readonly state: string;
	readonly method: "GET" | "POST";
	readonly path: string;
	readonly jar: keyof typeof CSRF | "anon";
	readonly json?: string;
	/** False for the missing-token case only. */
	readonly token?: boolean;
	readonly file?: boolean;
}

const send = async (sql: Sql, ask: Ask, cookie: string): Promise<Routed> => {
	const headers = new Headers();
	headers.set("cookie", cookie);
	headers.set("Origin", "http://localhost");
	let body: BodyInit | undefined;
	if (ask.file === true) {
		const form = new FormData();
		form.append("file", new File([CSV], "upload.csv", { type: "text/csv" }));
		body = form;
	} else if (ask.json !== undefined) {
		body = ask.json;
		headers.set("Content-Type", "application/json");
	}
	if (ask.token !== false) {
		headers.set("X-CSRF-Token", CSRF[ask.jar as keyof typeof CSRF] ?? "");
	}
	const request = new Request(`http://localhost${ask.path}`, {
		method: ask.method,
		headers,
		...(body === undefined ? {} : { body }),
	});
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const config = await configFor(sql, ask.path, cookie);
	const routed = await routeRequest(request, config, session);
	await session.flush();
	const answerHeaders = new Headers(routed.response.headers);
	for (const line of session.cookieLines()) {
		answerHeaders.append("set-cookie", line);
	}
	return { status: routed.response.status, headers: answerHeaders, text: await routed.response.text() };
};

const MAP = ["name", "location", "category", "quantity", "tags"];
const BODY = JSON.stringify({ map: MAP, create: true });
const BODY_SKIP = JSON.stringify({ map: MAP, create: true, skip_errors: true });

/** The capture's sequence, in its order. */
const ASKS: readonly Ask[] = [
	{ state: "commitBadJson", method: "POST", path: "/api/v1/imports/1/commit", jar: "admin", json: '{"map":' },
	{
		state: "commitBadMap",
		method: "POST",
		path: "/api/v1/imports/1/commit",
		jar: "admin",
		json: JSON.stringify({ map: ["name", "name", "category", "quantity", "tags"], create: true }),
	},
	{ state: "commitNoSkip", method: "POST", path: "/api/v1/imports/1/commit", jar: "admin", json: BODY },
	{
		state: "commitNoToken",
		method: "POST",
		path: "/api/v1/imports/1/commit",
		jar: "admin",
		json: BODY,
		token: false,
	},
	{ state: "commitViewer", method: "POST", path: "/api/v1/imports/1/commit", jar: "vera", json: BODY },
	{ state: "commitSignedOut", method: "POST", path: "/api/v1/imports/1/commit", jar: "anon", json: BODY },
	{ state: "commitStranger", method: "POST", path: "/api/v1/imports/4/commit", jar: "ed", json: BODY },
	{ state: "commitMissing", method: "POST", path: "/api/v1/imports/999/commit", jar: "admin", json: BODY },
	{ state: "commitDone", method: "POST", path: "/api/v1/imports/2/commit", jar: "admin", json: BODY },
	{ state: "commitGone", method: "POST", path: "/api/v1/imports/3/commit", jar: "admin", json: BODY },
	{ state: "commit", method: "POST", path: "/api/v1/imports/1/commit", jar: "admin", json: BODY_SKIP },
	{ state: "commitAgain", method: "POST", path: "/api/v1/imports/1/commit", jar: "admin", json: BODY_SKIP },
	{ state: "jobQueued", method: "GET", path: "/api/v1/jobs/1", jar: "admin" },
	{ state: "importBefore", method: "GET", path: "/api/v1/imports/1", jar: "admin" },
];

/** The three states after the worker ran. */
const AFTER: readonly Ask[] = [
	{ state: "jobDone", method: "GET", path: "/api/v1/jobs/1", jar: "admin" },
	{ state: "importDone", method: "GET", path: "/api/v1/imports/1", jar: "admin" },
	{ state: "home", method: "GET", path: "/", jar: "admin" },
];

interface Played {
	readonly sql: Sql;
	readonly seen: Readonly<Record<string, Routed>>;
	readonly jars: Readonly<Record<string, string>>;
}

/** Everything up to and including the pair: the state the job runs in. */
const replay = async (): Promise<Played> => {
	const sql = fresh();
	await seedInstall(sql);
	await seedCatalogue(sql);
	// `apotheke:seed` ran at the capture's pinned clock, so the starter rows carry it; the helper
	// stamps S5b's (the tag and the item keep that one, as `imports-fixture-state.php` writes them).
	await sql.batch([
		statement("UPDATE locations SET created_at = ?", [CLOCK]),
		statement("UPDATE categories SET created_at = ?", [CLOCK]),
	]);
	await seedUsers(sql);
	const blobs = new R2Blobs(env.BLOBS, INSTALLATION_ID);
	const jars: Record<string, string> = {
		admin: await sessionCookie(sql, "admin", CSRF.admin ?? ""),
		ed: await sessionCookie(sql, "ed", CSRF.ed ?? ""),
		eli: await sessionCookie(sql, "eli", CSRF.eli ?? ""),
		vera: await sessionCookie(sql, "vera", CSRF.vera ?? ""),
		anon: CONSENTED,
	};
	const seen: Record<string, Routed> = {};
	seen.upload = await send(
		sql,
		{ state: "upload", method: "POST", path: "/api/v1/imports", jar: "admin", file: true },
		jars.admin ?? CONSENTED,
	);
	await seedImportRows(sql, blobs);
	for (const ask of ASKS) {
		seen[ask.state] = await send(sql, ask, jars[ask.jar] ?? CONSENTED);
	}
	return { sql, seen, jars };
};

/** The status, every header and the body bytes of one captured answer. */
const check = (state: string, seen: Readonly<Record<string, Routed>>): void => {
	const want = STATES[state];
	if (want === undefined) {
		throw new Error(`php-import-job.json carries no ${state} answer`);
	}
	const got = seen[state];
	if (got === undefined) {
		throw new Error(`${state}: no answer recorded`);
	}
	expect(got.status, `${state} status`).toBe(want.status);
	const have: Record<string, string> = {};
	for (const [name, value] of got.headers.entries()) {
		// `php-api.json`'s own note: PHP's session cache limiter (`Pragma`, the 1981 `Expires`) rides
		// on an /api/ answer because a session starts on the request, and is not part of the API
		// contract — the fixture leaves it out and so does this. Page answers pin it.
		const apiSessionHeader = want.path.startsWith("/api/") && (name === "pragma" || name === "expires");
		if (name !== "set-cookie" && !apiSessionHeader) {
			have[name] = value;
		}
	}
	expect(have, `${state} headers`).toEqual(want.headers);
	expect(normalise(got.text), `${state} body`).toBe(want.body ?? "");
};

/** The alarm's runner, with the import job wired the way `installation.ts` wires it. */
const runWorker = async (played: Played): Promise<void> => {
	const deps = {
		sql: played.sql,
		blobs: new R2Blobs(env.BLOBS, INSTALLATION_ID),
		config: APP,
		clock: { now: () => new Date(NOW * 1000), stamp: () => CLOCK },
	};
	const queue = new JobQueue(played.sql, { now: () => NOW });
	const runner = new JobRunner(queue, { [IMPORT_COMMIT_TYPE]: importCommit(deps) }, "test-worker");
	const ran = await runner.runOnce();
	expect(ran?.status).toBe("done");
	// The handler built its own instance from the same wiring, as the alarm does.
	const imports = await importsForJob(deps);
	expect(await imports.get(1)).toMatchObject({ status: "done" });
};

beforeEach(() => {
	// Every case builds its own install.
});

describe("the CSV import's API commit and its job", () => {
	it(
		"answers every refusal and the 202 as v3 does, and the pair of submits is one answer",
		async () => {
			const played = await replay();
			check("upload", played.seen);
			for (const ask of ASKS) {
				check(ask.state, played.seen);
			}
			// The expected-equal pair (D455): the second submit answers the first one's job, byte for
			// byte — the header list with `Location` and the body, nothing normalised.
			expect(played.seen.commitAgain?.headers.get("location")).toBe(
				played.seen.commit?.headers.get("location"),
			);
			expect(played.seen.commitAgain?.text).toBe(played.seen.commit?.text);
			expect(played.seen.commit?.status).toBe(202);
		},
		SLOW_TEST_MS,
	);

	it(
		"the job runs and the tables it writes are v3's, the jobs row included (DoD 7)",
		async () => {
			const played = await replay();
			await runWorker(played);
			const seen: Record<string, Routed> = {};
			for (const ask of AFTER) {
				seen[ask.state] = await send(played.sql, ask, played.jars[ask.jar] ?? CONSENTED);
			}
			check("jobDone", seen);
			check("importDone", seen);
			check("home", seen);

			const tables = [
				"items",
				"item_tags",
				"tags",
				"locations",
				"categories",
				"activity",
				"imports",
				"import_rows",
				"jobs",
			];
			for (const table of tables) {
				const want = FINAL.tables[table];
				if (want === undefined) {
					throw new Error(`php-import-job.json carries no ${table} table`);
				}
				const rows = await played.sql.all({ sql: `SELECT * FROM ${table}` });
				const sort = (list: ReadonlyArray<Record<string, unknown>>): string[] =>
					list
						.map((row) => JSON.stringify(Object.fromEntries(want.columns.map((c) => [c, row[c] ?? null]))))
						.sort();
				expect(sort(rows), `${table} rows`).toEqual(sort(want.rows));
			}
		},
		SLOW_TEST_MS,
	);
});
