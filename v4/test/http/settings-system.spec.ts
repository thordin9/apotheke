// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired; the pages are v3's own bytes, captured at `785fc514`.
//
// The system section, end to end (plan §5 Phase 2 S2.1d-e-d, D387): `ControlPanelController::show()`
// `:36-42`, `save()` `:44-82` and `reset()` `:84-91`, over `sectionPage()`'s system branch `:67-72`
// and `ControlPanelView::system()` `:235-253`.
//
// This is the one settings page that is NOT a port: `SystemInfo::rows()` `:33-61` describes a runtime
// v4 does not have (a data directory, a `config.php`, `PHP_VERSION`, a database user and password), so
// D387 decides the row set — four kept, three replaced, five dropped, and `Search engine` absent until
// P3/P4 rather than printed as "none". The oracle is therefore used in two ways:
//
//   * FRAGMENTS of the capture, byte for byte and taken out of it rather than typed: the card's
//     skeleton, the `systable` line, the `Version` row (which v4 prints identically), each kept
//     label's `<th scope="row">…</th>`, and the closing bytes;
//   * everything OUTSIDE the card compared as one string — the head, the blurb, the blank lines the
//     `?>`-eats-the-newline artifact leaves, and the toast. Only the card's interior differs, and it
//     differs by design.
//
// The values v4 puts in the card are computed here and never read back from a capture: the version
// from the tree's `VERSION`, the compatibility date and the flags from `v4/wrangler.jsonc`, the driver
// and storage from `loadDatabaseConfig()`, the starter-data flag from `loadConfig()`, and the schema
// from `schema_migrations`, which this file seeds itself.
//
// `sectionKeys('system')` is empty, so the page has NO save form and NO reset form while both POSTs
// exist: an empty `save()` writes nothing and answers `?done=saved`, `reset()` answers `?done=reset`,
// and `:97` prints the toast — a form-less page that is still toasted, which is what its two `?done=`
// captures pin. The shell's own theme and sign-out forms are v3's and are in the capture's bytes; the
// cases here assert the absence of the SECTION's forms (`#setform`, `.set-reset`).

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
// The tree's `VERSION` and `wrangler.jsonc` as text: `?raw` is Vite's, and the two existing users of
// it (`probes.spec.ts`, `export.spec.ts`) carry the same directive for the same reason — the suffix
// has no type declaration, and workerd has no filesystem to read the files any other way.
// @ts-expect-error Vite's `?raw` suffix has no type declaration for this import
import rawVersion from "../../../VERSION?raw";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { systemInfo } from "../../src/control-panel/system";
import { TOASTS } from "../../src/control-panel/toasts";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { encodeSetting, type SettingValue } from "../../src/db/settings-schema";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { loadDatabaseConfig } from "../../src/platform/config";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
// @ts-expect-error Vite's `?raw` suffix has no type declaration for this import
import rawWrangler from "../../wrangler.jsonc?raw";
import fixture from "../fixtures/php-html.json";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";
/** The session's CSRF token: the one value the capture and this render both normalise. */
const CSRF = "0123456789abcdef".repeat(4);
const CLOCK = "2026-01-02T10:00:00Z";

interface CapturedPage {
	readonly contentType: string;
	readonly cacheControl: string;
	readonly pragma?: string;
	readonly expires?: string;
	readonly body: string;
}

interface CapturedAnswer {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
}

interface CapturedWrite {
	readonly path: string;
	readonly status: number;
	readonly location: string;
	readonly redirect: CapturedAnswer;
}

const PAGES = fixture.pages as unknown as Readonly<Record<string, CapturedPage>>;
const SETTINGS = fixture.settings as unknown as Readonly<Record<string, SettingValue>>;
const WRITES = fixture.writes as unknown as {
	readonly system: {
		readonly save: CapturedWrite;
		readonly reset: CapturedWrite;
		readonly fetch: CapturedAnswer & { readonly body: string };
	};
};
/** The origin the capture was served on. */
const BASE = (fixture.environment as unknown as { readonly publicBase: string }).publicBase;

/** The capture's shell, driven from the recorded settings — never from this box's config. */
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
		accent: String(SETTINGS.accent ?? ""),
		csrf: "",
		consent: true,
	},
	login: TEST_LOGIN,
	signInEnabled: true,
	appClock: CLOCK,
};

/** The fixture stores the session's token as `<csrf>`; this render is given the token above. */
const expected = (name: string): string => {
	const page = PAGES[name];
	if (page === undefined) {
		throw new Error(`php-html.json carries no ${name} page`);
	}
	return page.body.split("<csrf>").join(CSRF);
};

/**
 * Everything except the card's interior: the bytes before `<section class="set-card">` and from the
 * first `</section>` after it. That is the part v4 must reproduce exactly — head, blurb, the
 * `?>`-artifact blank lines, the toast — while the card inside is D387's row set.
 */
const outsideTheCard = (body: string): string => {
	const opening = body.indexOf('<section class="set-card">');
	if (opening === -1) {
		throw new Error("no system card in this page");
	}
	const closing = body.indexOf("</section>", opening);
	if (closing === -1) {
		throw new Error("the system card is never closed");
	}
	return body.slice(0, opening) + body.slice(closing + "</section>".length);
};

/** A fragment of the capture, byte for byte: from `from` up to and including the first `to` after it. */
const fragment = (source: string, from: string, to: string): string => {
	const at = source.indexOf(from);
	if (at === -1) {
		throw new Error(`the capture has no ${from}`);
	}
	const end = source.indexOf(to, at);
	if (end === -1) {
		throw new Error(`the capture has no ${to} after ${from}`);
	}
	return source.slice(at, end + to.length);
};

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s2.1d-e-d-system-${n}`)) as unknown as InstallationStub,
	);
};

/** The capture's 60 settings, stored as v3 stores them, plus the four the export omits by design. */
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
			sql: "INSERT INTO settings (name, value, updated_at) VALUES (?,?, '2026-01-02 10:00:00')",
			params: [name, encodeSetting(value)],
		})),
	);
};

/**
 * Sign-in on, the built-in roles plus `manager` (a role that may open the page but is not `admin`),
 * an admin, the manager's own account, and `gus` (the `guest` role).
 */
const seedUsers = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
	]);
	await sql.batch(
		[
			...ROLE_DEFAULTS.map(([key, name, perms]) => ({ key, name, perms: permsJson(perms) })),
			{ key: "manager", name: "Manager", perms: permsJson(["settings", "view"]) },
		].map((role) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,0,'2026-01-01 00:00:00')",
			params: [role.key, role.name, role.perms],
		})),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch(
		[
			["admin", "admin"],
			["mia", "manager"],
			["gus", "guest"],
		].map(([name, role]) => ({
			sql: `INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
					VALUES (?,?,?,?,'active','2026-01-01 00:00:00',NULL,'')`,
			params: [name, String(name).trim().toLowerCase(), hash, role],
		})),
	);
};

/** The session row and the cookie, signed in as `name`. */
const sessionCookie = async (sql: Sql, name: string): Promise<string> => {
	const rows = await sql.all({
		sql: "SELECT id, password_hash, session_epoch FROM users WHERE username_key = ?",
		params: [name],
	});
	const row = rows[0];
	if (row === undefined) {
		throw new Error(`no account ${name}`);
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
		values: { uid, authEpoch, csrf: CSRF, lastActivity: NOW, signedInAt: NOW },
		now: NOW,
		lifetimeSeconds: LIFETIME,
	});
	return `${CONSENTED}; apothekesid=${sid}`;
};

interface Routed {
	readonly status: number;
	readonly headers: Headers;
	readonly body: Uint8Array;
	readonly text: string;
}

const send = async (
	sql: Sql,
	path: string,
	init: {
		readonly cookie?: string;
		readonly method?: string;
		readonly headers?: Readonly<Record<string, string>>;
		readonly body?: BodyInit;
		readonly config?: RouterConfig;
	} = {},
): Promise<Routed> => {
	const headers = new Headers(init.headers ?? {});
	if (init.cookie !== undefined) {
		headers.set("cookie", init.cookie);
	}
	const request = new Request(`${BASE}${path}`, {
		method: init.method ?? "GET",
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
	const routed = await routeRequest(request, init.config ?? CONFIG, session);
	await session.flush();
	const body = new Uint8Array(await routed.response.arrayBuffer());
	return {
		status: routed.response.status,
		headers: routed.response.headers,
		body,
		text: new TextDecoder().decode(body),
	};
};

/** A form POST with the session's token; the system page has no fields, so this is the token alone. */
const form = (values: Readonly<Record<string, string>> = {}): BodyInit => {
	const body = new URLSearchParams();
	body.set("csrf", CSRF);
	for (const [name, value] of Object.entries(values)) {
		body.set(name, value);
	}
	return body;
};

const FORM_HEADERS = { "content-type": "application/x-www-form-urlencoded" };

/** The tree's `VERSION`, as v3's `Version::current()` would read it (`:15`). */
const VERSION = rawVersion.trim();
/** `v4/wrangler.jsonc`'s two runtime values, read as text: the page must print the deployed ones. */
const COMPAT_DATE = /"compatibility_date"\s*:\s*"([^"]+)"/.exec(rawWrangler)?.[1] ?? "";
const COMPAT_FLAGS = [
	...(/"compatibility_flags"\s*:\s*\[([^\]]*)\]/.exec(rawWrangler)?.[1] ?? "").matchAll(/"([^"]+)"/g),
].map((m) => String(m[1]));

describe("the system section", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		admin = await sessionCookie(sql, "admin");
	});

	it("prints v3's page around a card whose rows D387 decides", async () => {
		const { text } = await send(sql, "/settings/system", { cookie: admin });
		const captured = expected("settingsSystem");

		// Everything but the card's interior, byte for byte: head, blurb, the blank lines the
		// `?>`-eats-the-newline artifact leaves, and the toast slot (empty at `show()`).
		expect(outsideTheCard(text)).toBe(outsideTheCard(captured));

		// The card's skeleton and the rows v4 keeps, each taken out of the capture rather than typed.
		for (const piece of [
			fragment(captured, '<section class="set-card">', '<p class="hint">'),
			fragment(captured, '<table class="systable"', "<tr>"),
			fragment(captured, '<tr><th scope="row">Version</th>', "</tr>"),
			fragment(captured, '<tr><th scope="row">Database driver</th>', "</th>"),
			fragment(captured, '<tr><th scope="row">Starter data on a new database</th>', "</th>"),
			fragment(captured, '<tr><th scope="row">Database schema</th>', "</th>"),
			// The table's closing bytes only: v3's second hint paragraph inside this card is rewritten
			// (D387), and everything from `</section>` on is pinned by `outsideTheCard` above.
			fragment(captured, "</tbody></table>", '<p class="hint">'),
		]) {
			expect(text, piece.slice(0, 60)).toContain(piece);
		}
	});

	it("drops the rows a Worker cannot answer, and does not print `Search engine` at all", async () => {
		const { text } = await send(sql, "/settings/system", { cookie: admin });
		for (const label of [
			// replaced: their values describe a filesystem, a file and a PHP version
			"Data directory",
			"Config file",
			"PHP",
			// dropped: no filesystem, no DSN, no credentials on D1
			"SQLite file",
			"Database",
			"Database user",
			"Schema",
			"Database password",
			// absent: no search subsystem before P3/P4, and "none" would read as a defect (D276)
			"Search engine",
		]) {
			expect(text, label).not.toContain(`<th scope="row">${label}</th>`);
		}
		expect(text).not.toContain('id="search-engine"');
		expect(text).not.toContain("SQLite FTS5");
	});

	it("computes every value it prints: the build, the runtime, the driver and the schema", async () => {
		// `schema_migrations` is seeded here, so the page cannot be echoing a constant.
		await sql.batch([
			{ sql: "DELETE FROM schema_migrations" },
			{
				sql: "INSERT INTO schema_migrations (version, name, applied_at) VALUES ('0001','one','2026-01-01 00:00:00')",
			},
			{
				sql: "INSERT INTO schema_migrations (version, name, applied_at) VALUES ('0042','two','2026-01-01 00:00:00')",
			},
		]);
		const { text } = await send(sql, "/settings/system", { cookie: admin });

		// The version is the tree's `VERSION`, through the same pattern `Version::current()` applies.
		expect(VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
		expect(text).toContain(`<code id="app-version">${VERSION}</code>`);
		expect(text).toContain(
			'<small>VERSION · <a href="https://github.com/thordin9/apotheke/releases">release notes</a></small>',
		);

		// The runtime is `wrangler.jsonc`'s, not a copy that drifted.
		expect(COMPAT_DATE).not.toBe("");
		expect(text).toContain(
			`<code>workerd</code><small>compatibility date ${COMPAT_DATE} · nodejs_compat</small>`,
		);
		expect(COMPAT_FLAGS).toEqual(["nodejs_compat"]);

		// The driver and its storage: this Worker runs under `DB_DRIVER=sqlite` (vitest.config.ts), so
		// the storage is the installation's own Durable Object.
		expect(env.DB_DRIVER).toBe("sqlite");
		expect(text).toContain(
			"<code>Installation Durable Object storage</code><small>binding INSTALLATION</small>",
		);
		expect(text).toContain("<code>sqlite</code><small>env DB_DRIVER</small>");

		// The starter-data flag is the config's, and the schema is the two rows written above.
		expect(text).toContain("<code>yes</code><small>env SEED_DEFAULTS</small>");
		expect(text).toContain("<code>0042</code><small>2 migrations applied</small>");
		expect(text).toContain("<code>environment variables</code><small>Worker vars and secrets</small>");
	});

	it("has no save form and no reset form, and is a page of its own", async () => {
		const { status, headers, text } = await send(sql, "/settings/system", { cookie: admin });
		expect(status).toBe(200);
		expect(text).toContain("<title>System · Settings · Apotheke</title>");
		expect(text).toContain('<main class="wrap narrow set-system">');
		expect(text).toContain('<p class="hint">Database and storage (read-only)</p>');
		// `sectionKeys('system')` is empty, so `:79-95` prints neither form. The shell's theme and
		// sign-out forms are v3's own and stay; the SECTION's two are what must be absent.
		expect(text).not.toContain('id="setform"');
		expect(text).not.toContain('class="set-reset"');
		expect(text).not.toContain("/settings/system/reset");
		expect(headers.get("content-type")).toBe(PAGES.settingsSystem?.contentType);
		expect(headers.get("cache-control")).toBe("no-store");
		// D361: the capture records v3's `Pragma`/`Expires`, this Worker sends neither.
		// D361's divergence, paid at S1.9 (the router's `sessionLimiter()`).
		expect(PAGES.settingsSystem?.pragma).toBe("no-cache");
		expect(headers.get("pragma")).toBe(PAGES.settingsSystem?.pragma);
	});

	it("answers HEAD /settings/system with the GET's headers and no body", async () => {
		const get = await send(sql, "/settings/system", { cookie: admin });
		const head = await send(sql, "/settings/system", { cookie: admin, method: "HEAD" });
		expect(head.status).toBe(200);
		expect([...head.headers].sort()).toEqual([...get.headers].sort());
		expect(head.body.byteLength).toBe(0);
		expect(get.body.byteLength).toBeGreaterThan(0);
	});

	it("saves nothing and still redirects: 303, v3's header set, and the toasted page", async () => {
		const captured = WRITES.system.save.redirect;
		const out = await send(sql, WRITES.system.save.path, {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form(),
		});
		expect(out.status).toBe(captured.status);
		expect(out.headers.get("location")).toBe(WRITES.system.save.location);
		expect(out.headers.get("cache-control")).toBe(captured.headers["cache-control"]);
		expect(out.headers.get("pragma")).toBe(captured.headers.pragma);

		const page = await send(sql, "/settings/system?done=saved", { cookie: admin });
		expect(page.status).toBe(200);
		expect(outsideTheCard(page.text)).toBe(outsideTheCard(expected("settingsSystemSaved")));
		expect(page.text).toContain(`<div class="toast" role="status">${TOASTS.saved}</div>`);
		// A form-less page that carries a toast: no form and no reset route reachable from it.
		expect(page.text).not.toContain('id="setform"');
	});

	it("resets the empty section and answers ?done=reset with its own toast", async () => {
		const captured = WRITES.system.reset.redirect;
		const out = await send(sql, WRITES.system.reset.path, {
			cookie: admin,
			method: "POST",
			headers: FORM_HEADERS,
			body: form(),
		});
		expect(out.status).toBe(captured.status);
		expect(out.headers.get("location")).toBe(WRITES.system.reset.location);

		const page = await send(sql, "/settings/system?done=reset", { cookie: admin });
		expect(outsideTheCard(page.text)).toBe(outsideTheCard(expected("settingsSystemReset")));
		expect(page.text).toContain(`<div class="toast" role="status">${TOASTS.reset}</div>`);
	});

	it("answers the fetch arm of both POSTs with {ok,redirect} at 200, no-store", async () => {
		for (const path of ["/settings/system", "/settings/system/reset"]) {
			const out = await send(sql, path, {
				cookie: admin,
				method: "POST",
				headers: { ...FORM_HEADERS, accept: "application/json" },
				body: form(),
			});
			expect(out.status, path).toBe(200);
			expect(out.headers.get("content-type"), path).toBe("application/json; charset=utf-8");
			expect(out.headers.get("cache-control"), path).toBe("no-store");
			const done = path.endsWith("/reset") ? "reset" : "saved";
			expect(out.text, path).toBe(JSON.stringify({ ok: true, redirect: `/settings/system?done=${done}` }));
		}
		// The captured answer for the save arm carries v3's page header set: no CORP, no COOP (D352).
		expect(WRITES.system.fetch.headers["content-type"]).toBe("application/json; charset=utf-8");
		expect(WRITES.system.fetch.headers["cache-control"]).toBe("no-store");
		expect(WRITES.system.fetch.headers["x-content-type-options"]).toBe("nosniff");
		expect(WRITES.system.fetch.headers["cross-origin-resource-policy"]).toBeUndefined();
	});

	it("puts the write chain in front of both POSTs: no token is 419", async () => {
		for (const path of ["/settings/system", "/settings/system/reset"]) {
			const out = await send(sql, path, { cookie: admin, method: "POST", headers: FORM_HEADERS, body: "" });
			expect(out.status, `POST ${path}`).toBe(419);
		}
	});

	it("answers 403 on the page and on both POSTs for a role without settings", async () => {
		const gus = await sessionCookie(sql, "gus");
		expect((await send(sql, "/settings/system", { cookie: gus })).status).toBe(403);
		for (const path of ["/settings/system", "/settings/system/reset"]) {
			const out = await send(sql, path, { cookie: gus, method: "POST", headers: FORM_HEADERS, body: form() });
			expect(out.status, `POST ${path}`).toBe(403);
		}
	});

	it("answers the page for the manager role, with the same card", async () => {
		const mia = await sessionCookie(sql, "mia");
		const page = await send(sql, "/settings/system", { cookie: mia });
		expect(page.status).toBe(200);
		expect(page.text).toContain('<main class="wrap narrow set-system">');
		expect(page.text).toContain('<table class="systable" id="systable"><tbody>');
	});
});

describe("SystemInfo's rows, per driver and flag", () => {
	/** The row whose label is `label`; every case asserts the label set, so a missing one is a failure. */
	const row = (vars: Parameters<typeof systemInfo>[0], label: string): { value: string; source: string } => {
		const found = systemInfo(vars, []).rows.find((r) => r.label === label);
		if (found === undefined) {
			throw new Error(`no ${label} row`);
		}
		return { value: found.value, source: found.source };
	};

	it("keeps v3's row order and prints exactly five rows, whatever the driver", () => {
		const labels = systemInfo({}, []).rows.map((r) => r.label);
		expect(labels).toEqual([
			"Storage",
			"Database driver",
			"Starter data on a new database",
			"Configuration",
			"Runtime",
		]);
	});

	it("names the storage each driver actually uses, and where it came from", () => {
		expect(row({}, "Storage")).toEqual({
			value: "D1 (one database per installation)",
			source: "binding DB",
		});
		expect(row({}, "Database driver")).toEqual({ value: "d1", source: "default" });

		expect(row({ DB_DRIVER: "sqlite" }, "Storage")).toEqual({
			value: "Installation Durable Object storage",
			source: "binding INSTALLATION",
		});
		expect(row({ DB_DRIVER: "sqlite" }, "Database driver")).toEqual({
			value: "sqlite",
			source: "env DB_DRIVER",
		});

		expect(row({ RQLITE_URL: "http://node.local:4001" }, "Storage")).toEqual({
			value: "rqlite at node.local:4001",
			source: "env RQLITE_URL",
		});
		expect(row({ RQLITE_URL: "http://node.local:4001" }, "Database driver")).toEqual({
			value: "rqlite",
			source: "inferred from RQLITE_URL",
		});
	});

	it("never prints RQLITE_URL's credentials", () => {
		const vars = { RQLITE_URL: "http://admin:s3cret@node.local:4001" };
		const storage = row(vars, "Storage");
		expect(storage.value).toBe("rqlite at node.local:4001");
		expect(JSON.stringify(systemInfo(vars, []))).not.toContain("s3cret");
		expect(JSON.stringify(systemInfo(vars, []))).not.toContain("admin");
	});

	it("agrees with loadDatabaseConfig() on the mode for all three drivers", () => {
		for (const vars of [{}, { DB_DRIVER: "sqlite" }, { RQLITE_URL: "http://node.local:4001" }]) {
			expect(row(vars, "Database driver").value, JSON.stringify(vars)).toBe(loadDatabaseConfig(vars).mode);
		}
	});

	it("reads the starter-data flag through v3's spellings, and seeds on a value it cannot read", () => {
		expect(row({}, "Starter data on a new database").value).toBe("yes");
		for (const off of ["0", "false", "off", "no", "NO", " false "]) {
			expect(row({ SEED_DEFAULTS: off }, "Starter data on a new database").value, off).toBe("no");
		}
		for (const on of ["1", "true", "on", "yes", "maybe"]) {
			expect(row({ SEED_DEFAULTS: on }, "Starter data on a new database").value, on).toBe("yes");
		}
		expect(row({ SEED_DEFAULTS: "no" }, "Starter data on a new database").source).toBe("env SEED_DEFAULTS");
	});

	it("prints the last applied version and the count, and an empty schema when none is applied", () => {
		expect(systemInfo({}, [])).toMatchObject({ schema: "", migrations: 0 });
		expect(systemInfo({}, ["0001", "0042"])).toMatchObject({ schema: "0042", migrations: 2 });
	});
});

describe("the six rows the port leaves on 501", () => {
	let sql: Sql;
	let admin: string;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		await seedSettings(sql);
		admin = await sessionCookie(sql, "admin");
	});

	/** `autofill`'s page and its two POSTs, and the logo pair. */
	const UNPORTED_GET = ["/settings/autofill"];
	const UNPORTED_POST = [
		"/settings/autofill",
		"/settings/autofill/reset",
		"/settings/logo",
		"/settings/logo/reset",
	];

	it("counts them: one GET|HEAD pair and four POSTs — six rows, nothing else in the controller", () => {
		expect(UNPORTED_GET.length * 2 + UNPORTED_POST.length).toBe(6);
	});

	it("answers 501 for every one of them, naming the handler", async () => {
		for (const path of UNPORTED_GET) {
			const get = await send(sql, path, { cookie: admin });
			expect(get.status, `GET ${path}`).toBe(501);
			expect((JSON.parse(get.text) as { code: string }).code).toBe("route.not_implemented");
			const head = await send(sql, path, { cookie: admin, method: "HEAD" });
			expect(head.status, `HEAD ${path}`).toBe(501);
			expect(head.body.byteLength).toBe(0);
		}
		for (const path of UNPORTED_POST) {
			const out = await send(sql, path, {
				cookie: admin,
				method: "POST",
				headers: { ...FORM_HEADERS, "x-csrf-token": CSRF },
				body: form(),
			});
			expect(out.status, `POST ${path}`).toBe(501);
			expect((JSON.parse(out.text) as { code: string }).code).toBe("route.not_implemented");
		}
	});

	it("puts the write chain in front of the POSTs among them: no token is 419, not 501", async () => {
		for (const path of UNPORTED_POST) {
			const out = await send(sql, path, { cookie: admin, method: "POST", headers: FORM_HEADERS, body: "" });
			expect(out.status, `POST ${path}`).toBe(419);
		}
	});
});
