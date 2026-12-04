// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The starter taxonomy (plan §5 S2.1d-h, D376–D377): the sixteen locations and categories a fresh
// install owes, and the marker and the flag that decide whether it owes them.
//
// The oracle is PHP's own output, not a restatement of it. `php-html.json`'s `taxonomy` block is read
// out of the database v3's seeder wrote during the page capture (see `gen-html-fixtures.sh`): every
// row's `id`, `name`, `name_key`, `sort_key`, `is_default` and `parent_id`, verbatim. The capture's
// database also holds one row the seed did not write — `Shelf B`, created through `POST /locations`
// for S2.1d-e-c — so it is excluded BY NAME here rather than silently dropped.
//
// What each case exists for:
//
//   * the sixteen rows, column for column against PHP's;
//   * the same sixteen options, in the same order, on the page a fresh install renders;
//   * the marker (`seeded_defaults`, `LegacyFunctions.php:247`, `:265`) — a second run adds nothing,
//     and neither does a run on a database where the rows were deleted afterwards, which is what
//     keeps an upgrade from restoring what an operator removed;
//   * `seed_defaults` off (`config-functions.php:69`): nothing written and no marker, so the flag
//     cannot be flipped back on and quietly seed a database that already shipped without it;
//   * an upgrade never seeds (`fresh: false`, `PdoMigrationRunner.php:224`);
//   * `force` (`Services::starterData()`, `app/Config/Services.php:923`): restores a deleted set and
//     inserts nothing twice;
//   * the default is marked only when no row is default (`LegacyFunctions.php:261-263`) — the case
//     that dies if the `UPDATE` runs unconditionally, because the partial unique index refuses a
//     second `is_default = 1`.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { durableObjectSql, type InstallationStub } from "../src/db/do-sql";
import { runMigrations } from "../src/db/migration-runner";
import {
	runSeeds,
	SEED_CATEGORIES,
	SEED_DEFAULT_CATEGORY,
	SEED_DEFAULT_LOCATION,
	SEED_LOCATIONS,
	SEEDED_DEFAULTS,
	seedStarterData,
} from "../src/db/seed";
import type { Sql } from "../src/db/sql";
import { type RouterConfig, routeRequest } from "../src/http/router";
import { loadConfig } from "../src/platform/config";
import { CONSENT_COOKIE } from "../src/session/consent";
import { sessionEpoch } from "../src/session/epoch";
import { openSession } from "../src/session/request";
import { writeSession } from "../src/session/store";
import fixture from "./fixtures/php-html.json";
import { TEST_LOGIN, TEST_PAGE } from "./helpers/page";
import { resetSchema } from "./helpers/schema";

const CLOCK = "2026-11-23 12:00:00";
const PASSWORD = "correct horse battery staple 2026";
const BASE = "http://localhost:9091";

const config = loadConfig({ APP_PASSWORD: PASSWORD, TZ: "UTC", SEED_DEFAULTS: "true" });

interface RecordedRow {
	readonly id: number;
	readonly name: string;
	readonly name_key: string;
	readonly sort_key: string;
	readonly is_default: number;
	readonly parent_id: number | null;
	readonly path: string;
	readonly selected: boolean;
}

const TAXONOMY = fixture.taxonomy as unknown as {
	readonly location: readonly RecordedRow[];
	readonly category: readonly RecordedRow[];
};
/** The capture's own insertion (S2.1d-e-c), not part of the seed. */
const CAPTURE_ONLY = "Shelf B";

/**
 * The sixteen rows PHP's seeder wrote, in the order its database returned them, projected to the
 * columns the seed writes: `path` and `selected` are the page's rendering, asserted elsewhere.
 */
const seeded = (kind: "location" | "category"): readonly RecordedRow[] =>
	TAXONOMY[kind].filter((row) => row.name !== CAPTURE_ONLY);

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.1d-h-seed-${n}`)) as unknown as InstallationStub,
	);
};

/** Every column the seed writes, in the order its `ORDER BY sort_key, id` returns. */
const rows = async (
	sql: Sql,
	table: "locations" | "categories",
): Promise<
	readonly {
		id: number;
		name: string;
		name_key: string;
		sort_key: string;
		is_default: number;
		parent_id: number | null;
	}[]
> => {
	const out = await sql.all({
		sql: `SELECT id, name, name_key, sort_key, is_default, ${
			table === "locations" ? "parent_id" : "NULL"
		} AS parent_id FROM ${table} ORDER BY sort_key, id`,
	});
	return out.map((row) => ({
		id: Number(row.id),
		name: String(row.name),
		name_key: String(row.name_key),
		sort_key: String(row.sort_key),
		is_default: Number(row.is_default),
		parent_id: row.parent_id === null || row.parent_id === undefined ? null : Number(row.parent_id),
	}));
};

/** The same projection as `rows()` applies, so the comparison is column for column. */
const written = (kind: "location" | "category") =>
	seeded(kind).map((row) => ({
		id: row.id,
		name: row.name,
		name_key: row.name_key,
		sort_key: row.sort_key,
		is_default: row.is_default,
		parent_id: row.parent_id,
	}));

const marker = async (sql: Sql): Promise<string | null> => {
	const found = await sql.all({
		sql: "SELECT value FROM app_settings WHERE name = ?",
		params: [SEEDED_DEFAULTS],
	});
	return found[0] === undefined ? null : String(found[0].value);
};

const count = async (sql: Sql, table: "locations" | "categories"): Promise<number> => {
	const found = await sql.all({ sql: `SELECT COUNT(*) AS n FROM ${table}` });
	return Number(found[0]?.n);
};

describe("the starter taxonomy", () => {
	let sql: Sql;

	beforeEach(async () => {
		sql = fresh();
		await resetSchema(sql);
	});

	it("writes PHP's sixteen starter rows, column for column", async () => {
		const run = await runMigrations(sql, { now: CLOCK });
		const seededRun = await runSeeds(sql, { config, now: CLOCK, fresh: run.fresh });

		expect(seededRun.starterInserted).toBe(SEED_LOCATIONS.length + SEED_CATEGORIES.length);
		expect(await count(sql, "locations")).toBe(6);
		expect(await count(sql, "categories")).toBe(10);
		expect(await rows(sql, "locations")).toEqual(written("location"));
		expect(await rows(sql, "categories")).toEqual(written("category"));
	});

	it("prints the same sixteen options, in the same order, on /settings/items", async () => {
		await runMigrations(sql, { now: CLOCK });
		await runSeeds(sql, { config, now: CLOCK, fresh: true });

		const html = await renderItems(sql);
		expect(options(html, "default_location")).toEqual(
			seeded("location").map((row) => ({ id: row.id, text: row.path })),
		);
		expect(options(html, "default_category")).toEqual(
			seeded("category").map((row) => ({ id: row.id, text: row.path })),
		);
	});

	it("is stopped by its own marker: a second run adds nothing, even after rows are deleted", async () => {
		await runMigrations(sql, { now: CLOCK });
		await runSeeds(sql, { config, now: CLOCK, fresh: true });
		expect(await marker(sql)).toBe(CLOCK);

		const second = await seedStarterData(sql, { now: CLOCK });
		expect(second).toEqual({ inserted: 0, statements: [], marked: true });

		await sql.batch([{ sql: "DELETE FROM locations WHERE name = 'Attic'" }]);
		const afterDelete = await seedStarterData(sql, { now: CLOCK });
		expect(afterDelete.inserted).toBe(0);
		expect(await count(sql, "locations")).toBe(5);
	});

	it("seeds nothing when seed_defaults is off, and leaves no marker behind", async () => {
		const off = loadConfig({ APP_PASSWORD: PASSWORD, TZ: "UTC", SEED_DEFAULTS: "false" });
		expect(off.seedDefaults).toBe(false);

		const run = await runMigrations(sql, { now: CLOCK });
		const seededRun = await runSeeds(sql, { config: off, now: CLOCK, fresh: run.fresh });

		expect(seededRun.starterInserted).toBe(0);
		expect(await count(sql, "locations")).toBe(0);
		expect(await count(sql, "categories")).toBe(0);
		expect(await marker(sql)).toBeNull();
	});

	it("never seeds an upgrade: a migrated database that already existed gets nothing", async () => {
		await runMigrations(sql, { now: CLOCK });
		const seededRun = await runSeeds(sql, { config, now: CLOCK, fresh: false });

		expect(seededRun.starterInserted).toBe(0);
		expect(await count(sql, "locations")).toBe(0);
		expect(await marker(sql)).toBeNull();
	});

	it("restores a deleted set when forced, without duplicating a row", async () => {
		await runMigrations(sql, { now: CLOCK });
		await runSeeds(sql, { config, now: CLOCK, fresh: true });

		await sql.batch([
			{ sql: "DELETE FROM locations WHERE name = ?", params: ["Attic"] },
			{ sql: "DELETE FROM categories WHERE name = ?", params: ["Books"] },
		]);
		const before = await rows(sql, "locations");

		const forced = await seedStarterData(sql, { force: true, now: CLOCK });
		await sql.batch([...forced.statements]);

		expect(forced.inserted).toBe(2);
		expect(await count(sql, "locations")).toBe(6);
		expect(await count(sql, "categories")).toBe(10);
		// The rows that survived keep their ids — a forced run adds, it never rebuilds.
		const after = await rows(sql, "locations");
		for (const row of before) {
			expect(after.find((candidate) => candidate.id === row.id)).toEqual(row);
		}
		// And the restored row is a new one, not a second `Attic`.
		expect(after.filter((row) => row.name === "Attic")).toHaveLength(1);
		expect(after.find((row) => row.name === "Attic")?.sort_key).toBe("attic");
	});

	it("keeps the default an operator chose, marking one only when none is marked", async () => {
		await runMigrations(sql, { now: CLOCK });
		await runSeeds(sql, { config, now: CLOCK, fresh: true });

		// The operator's own choice: `Kitchen`, with `Box 1` no longer the default.
		await sql.batch([
			{ sql: "UPDATE locations SET is_default = 0 WHERE name = ?", params: [SEED_DEFAULT_LOCATION] },
			{ sql: "UPDATE locations SET is_default = 1 WHERE name = ?", params: ["Kitchen"] },
			{ sql: "DELETE FROM locations WHERE name = ?", params: ["Attic"] },
		]);

		const forced = await seedStarterData(sql, { force: true, now: CLOCK });
		await sql.batch([...forced.statements]);

		expect(forced.inserted).toBe(1);
		const defaults = await sql.all({ sql: "SELECT name FROM locations WHERE is_default = 1" });
		expect(defaults.map((row) => String(row.name))).toEqual(["Kitchen"]);
	});

	it("marks the two defaults on a fresh install, by folded name", async () => {
		await runMigrations(sql, { now: CLOCK });
		await runSeeds(sql, { config, now: CLOCK, fresh: true });

		const locations = await sql.all({ sql: "SELECT name FROM locations WHERE is_default = 1" });
		const categories = await sql.all({ sql: "SELECT name FROM categories WHERE is_default = 1" });
		expect(locations.map((row) => String(row.name))).toEqual([SEED_DEFAULT_LOCATION]);
		expect(categories.map((row) => String(row.name))).toEqual([SEED_DEFAULT_CATEGORY]);
	});
});

/** The session cookie of the `admin` the seed created, and the shell a fresh install renders in. */
const renderedConfig = async (sql: Sql): Promise<{ config: RouterConfig; cookie: string }> => {
	const stored = new Map(
		(await sql.all({ sql: "SELECT name, value FROM settings" })).map((row) => [
			String(row.name),
			String(row.value ?? ""),
		]),
	);
	const pageConfig: RouterConfig = {
		publicUrl: "",
		https: false,
		hosted: false,
		maxUploadMb: 20,
		page: {
			...TEST_PAGE,
			appName: stored.get("app_name") ?? "",
			tagline: stored.get("app_tagline") ?? "",
			theme: stored.get("theme_default") ?? "auto",
			accent: stored.get("accent") ?? "",
			csrf: "",
			consent: true,
		},
		login: TEST_LOGIN,
		signInEnabled: true,
		appClock: CLOCK,
	};

	const users = await sql.all({
		sql: "SELECT id, password_hash, session_epoch FROM users WHERE username_key = 'admin'",
	});
	const user = users[0];
	if (user === undefined) {
		throw new Error("the seed created no admin");
	}
	const now = 1_764_000_000;
	const authEpoch = await sessionEpoch({
		id: Number(user.id),
		passwordHash: String(user.password_hash),
		sessionEpoch: String(user.session_epoch),
	});
	const raw = crypto.getRandomValues(new Uint8Array(32));
	const sid = btoa(String.fromCharCode(...raw))
		.replace(/\+/g, "-")
		.replace(/\//g, ",")
		.replace(/=+$/, "");
	await writeSession(sql, {
		id: sid,
		values: { uid: Number(user.id), authEpoch, csrf: "0".repeat(32), lastActivity: now, signedInAt: now },
		now,
		lifetimeSeconds: 30 * 86_400,
	});
	return { config: pageConfig, cookie: `${CONSENT_COOKIE}=v1; apothekesid=${sid}` };
};

const renderItems = async (sql: Sql): Promise<string> => {
	const { config: pageConfig, cookie } = await renderedConfig(sql);
	const request = new Request(`${BASE}/settings/items`, { headers: { cookie } });
	const session = await openSession({
		sql,
		request,
		now: 1_764_000_000,
		secure: false,
		limits: { lifetimeSeconds: 30 * 86_400, idleSeconds: 168 * 3_600 },
	});
	const routed = await routeRequest(request, pageConfig, session);
	await session.flush();
	expect(routed.response.status).toBe(200);
	return new TextDecoder().decode(await routed.response.arrayBuffer());
};

/** The options of one `<select name="...">`, in document order. */
const options = (html: string, name: string): readonly { id: number; text: string }[] => {
	const select = new RegExp(`<select name="${name}"[^>]*>([\\s\\S]*?)</select>`).exec(html);
	if (select === null) {
		throw new Error(`no <select name="${name}"> on the page`);
	}
	return [...(select[1] ?? "").matchAll(/<option value="(\d+)"[^>]*>([^<]*)<\/option>/g)].map((match) => ({
		id: Number(match[1]),
		text: match[2] ?? "",
	}));
};
