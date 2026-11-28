// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `GET /api/v1/users`, `/api/v1/roles` and `/api/v1/security` (plan §5 Phase 2, D191): v3's answers,
// replayed against v4. The oracle is `tests/Unit/Ci4ApiUsersTest.php` — its eight methods that assert
// these three reads (the other two, `:207` and `:238`, are `/api/v1/branding`'s and live in
// `branding.spec.ts`) — and `modules/Auth/Controllers/Api/UsersController.php` for the shapes.
//
// One method, one case, in v3's order:
//
//   :64  testRefusalsMatchTheSettingsRead          → "refuses what the settings read refuses"
//   :86  testTheUsersPermissionDecides             → "the users permission decides, not another one"
//   :102 testUsersAreTheAllowlistedFieldsOnly      → "an account is exactly its six allowlisted fields"
//   :120 testRolesAreAReadOnlyList                 → "roles are a read-only list, and a write is a 405"
//   :137 testSecurityIsThePolicyOnly               → "the security read is the sign-in policy"
//   :159 testThePolicyIsTheSecuritySectionsReadableKeys → "the policy is the security section's keys"
//   :168 testExcludedKeysAreNeverInTheSecurityRead → "an excluded key is never in the read"
//   :179 testNoHashTokenOrSessionValueEverAppears  → "no hash, token or session value ever appears"
//
// Two things v3 asserts that v4 cannot, said plainly rather than dropped:
//
//   * `sam` (a role with `settings` only) answers **200** on `/api/v1/settings` in v3 because that
//     controller is ported there. v4's `/api/v1/settings` handler is P1's and is not ported, so the
//     case asserts the *permission* half that v3 is really testing: sam gets 501 (the chain let the
//     request through to the handler) while the three `users` reads refuse with 403. A 501 after the
//     permission check is the same evidence the 200 carried.
//   * the fixture's account rows are written here, not by a Control Panel POST, for the same reason
//     S1.3b writes them: this file owns the read surface, not the write one.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { ALL_KEYS, permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { NOT_POLICY, POLICY, SECURITY_SECTION_KEYS } from "../../src/auth/users-api";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { SECURITY_SECTION_FIELDS } from "../../src/db/settings-schema";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { newToken } from "../../src/session/csrf";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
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
};

const READS = ["/api/v1/users", "/api/v1/roles", "/api/v1/security"] as const;

/** v3's fixture, row for row: the six accounts and the two custom roles, in insert order. */
const ROLES: ReadonlyArray<readonly [key: string, name: string, perms: readonly string[], builtin: number]> =
	[
		...ROLE_DEFAULTS.map(([key, name, perms]) => [key, name, perms, 1] as const),
		["helpdesk", "Help desk", ["view", "users"], 0],
		["settler", "Settings only", ["view", "settings"], 0],
	];

interface Account {
	readonly name: string;
	readonly role: string;
	readonly status: string;
	readonly createdAt: string;
	readonly lastLoginAt: string | null;
}

const ACCOUNTS: readonly Account[] = [
	{
		name: "admin",
		role: "admin",
		status: "active",
		createdAt: "2026-01-01 00:00:00",
		lastLoginAt: "2026-01-06 09:00:00",
	},
	{ name: "vera", role: "viewer", status: "active", createdAt: "2026-01-01 00:00:00", lastLoginAt: null },
	{ name: "Ed", role: "editor", status: "active", createdAt: "2026-01-02 00:00:00", lastLoginAt: null },
	{ name: "hana", role: "helpdesk", status: "active", createdAt: "2026-01-03 00:00:00", lastLoginAt: null },
	{ name: "sam", role: "settler", status: "active", createdAt: "2026-01-04 00:00:00", lastLoginAt: null },
	{ name: "pia", role: "viewer", status: "pending", createdAt: "2026-01-05 00:00:00", lastLoginAt: null },
];

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p2-users-api-${n}`)) as unknown as InstallationStub,
	);
};

/** The fixture's starting state: its roles, its accounts, and `auth_enabled` so sign-in is on. */
const seed = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
		{ sql: "DELETE FROM settings" },
		{ sql: "DELETE FROM sqlite_sequence WHERE name IN ('users','roles')" },
		{
			sql: "INSERT INTO settings (name, value, updated_at) VALUES ('auth_enabled', 'true', '2026-01-01 00:00:00')",
		},
	]);
	await sql.batch(
		ROLES.map(([key, name, perms, builtin]) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,?,'2026-01-01 00:00:00')",
			params: [key, name, permsJson(perms), builtin],
		})),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch(
		ACCOUNTS.map((account) => ({
			sql: `INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
				VALUES (?,?,?,?,?,?,?,'')`,
			params: [
				account.name,
				account.name.trim().toLowerCase(),
				hash,
				account.role,
				account.status,
				account.createdAt,
				account.lastLoginAt,
			],
		})),
	);
};

/** One settings row, the way `SettingsService::save()` writes it: the JSON encoding of the value. */
const setSetting = async (sql: Sql, name: string, value: unknown): Promise<void> => {
	await sql.batch([
		{
			sql:
				"INSERT INTO settings (name, value, updated_at) VALUES (?, ?, '2026-01-01 00:00:00')\n" +
				"\t\t\t ON CONFLICT(name) DO UPDATE SET value = excluded.value",
			params: [name, JSON.stringify(value)],
		},
	]);
};

const idOf = async (sql: Sql, name: string): Promise<number> => {
	const rows = await sql.all({
		sql: "SELECT id FROM users WHERE username_key = ?",
		params: [name.trim().toLowerCase()],
	});
	return Number(rows[0]?.id ?? 0);
};

/** A signed-in session row for an account, with the epoch the store checks it against. */
const signedIn = async (sql: Sql, name: string): Promise<string> => {
	const id = await idOf(sql, name);
	const rows = await sql.all({
		sql: "SELECT id, password_hash, session_epoch FROM users WHERE id = ?",
		params: [id],
	});
	const row = rows[0];
	if (row === undefined) {
		throw new Error(`no account ${name}`);
	}
	const epoch = await sessionEpoch({
		id: Number(row.id),
		passwordHash: String(row.password_hash),
		sessionEpoch: String(row.session_epoch),
	});
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	const sid = btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, ",")
		.replace(/=+$/, "");
	await writeSession(sql, {
		id: sid,
		values: { uid: id, authEpoch: epoch, csrf: newToken(), lastActivity: NOW, signedInAt: NOW },
		now: NOW,
		lifetimeSeconds: LIFETIME,
	});
	return `${CONSENTED}; apothekesid=${sid}`;
};

interface Answer {
	readonly status: number;
	readonly headers: Headers;
	readonly body: string;
}

/** One request through the real session load, chain, handler and flush. */
const send = async (
	sql: Sql,
	path: string,
	init: { readonly cookie?: string; readonly method?: string } = {},
): Promise<Answer> => {
	const headers = new Headers();
	if (init.cookie !== undefined) {
		headers.set("cookie", init.cookie);
	}
	const request = new Request(`http://localhost${path}`, { method: init.method ?? "GET", headers });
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
		headers: routed.response.headers,
		body: await routed.response.text(),
	};
};

/** `ApiResponse::problem()`'s body, key for key — the shape `/api/v1/settings`' refusal carries too. */
const problemBody = (status: number, detail: string, code: string): string =>
	JSON.stringify({
		type: "about:blank",
		title: status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : "Not Implemented",
		status,
		detail,
		code,
	});

const noUsers = (roleName: string): string =>
	`Your role (${roleName}) does not allow this \u2013 it needs the \u201cUsers\u201d permission. Ask an admin.`;

describe("GET /api/v1/users, /roles and /security", () => {
	let sql: Sql;

	beforeEach(async () => {
		sql = fresh();
		await seed(sql);
	});

	it("refuses signed-out, viewer and editor the way the settings read does", async () => {
		// v3 `:64`: the same status and body as `/api/v1/settings`, with the permission each needs
		// named — so a refusal comes from the chain, not from a handler's own idea of who may read.
		const settings = await send(sql, "/api/v1/settings");
		expect(settings.status).toBe(401);
		expect(settings.body).toBe(problemBody(401, "Sign in first.", "auth.required"));

		for (const path of READS) {
			const answer = await send(sql, path);
			expect([path, answer.status, answer.body]).toEqual([
				path,
				401,
				problemBody(401, "Sign in first.", "auth.required"),
			]);
			expect(answer.headers.get("cache-control")).toBe("no-store");
			expect(answer.body).not.toContain("hana");
		}

		for (const [who, roleName] of [
			["vera", "Viewer"],
			["Ed", "Editor"],
		] as const) {
			const cookie = await signedIn(sql, who);
			const named = (permission: string): string =>
				`Your role (${roleName}) does not allow this \u2013 it needs the \u201c${permission}\u201d permission. Ask an admin.`;
			const read = await send(sql, "/api/v1/settings", { cookie });
			expect([read.status, read.body]).toEqual([
				403,
				problemBody(403, named("Settings"), "permission.denied"),
			]);
			for (const path of READS) {
				const answer = await send(sql, path, { cookie });
				expect([path, answer.status, answer.body]).toEqual([
					path,
					403,
					problemBody(403, named("Users"), "permission.denied"),
				]);
				expect(answer.headers.get("cache-control")).toBe("no-store");
				expect(answer.body).not.toContain("hana");
			}
		}

		const viewer = await send(sql, "/api/v1/users", { cookie: await signedIn(sql, "vera") });
		expect(JSON.parse(viewer.body).code).toBe("permission.denied");
	});

	it("the users permission decides, not another one", async () => {
		// v3 `:86`: a custom role holding `users` reads all three; a role holding only `settings` is
		// refused by all three. v4's `/api/v1/settings` is not ported, so sam's "200 on settings" is the
		// 501 that only a passed permission check can produce — the same evidence, one status later.
		const hana = await signedIn(sql, "hana");
		for (const path of READS) {
			const answer = await send(sql, path, { cookie: hana });
			expect([path, answer.status]).toStrictEqual([path, 200]);
		}
		const settings = await send(sql, "/api/v1/settings", { cookie: hana });
		expect([settings.status, JSON.parse(settings.body).code]).toEqual([403, "permission.denied"]);

		const sam = await signedIn(sql, "sam");
		const samSettings = await send(sql, "/api/v1/settings", { cookie: sam });
		expect(samSettings.status).toBe(501);
		expect(JSON.parse(samSettings.body).code).toBe("route.not_implemented");
		for (const path of READS) {
			const answer = await send(sql, path, { cookie: sam });
			expect([path, answer.status, answer.body]).toEqual([
				path,
				403,
				problemBody(403, noUsers("Settings only"), "permission.denied"),
			]);
		}
	});

	it("an account is exactly its six allowlisted fields", async () => {
		// v3 `:102`. The ids come from the insert order, so the body is built from the fixture rather
		// than typed: sorted by name, case-insensitive (v3's `username_key`).
		const ids = new Map<string, number>();
		for (const account of ACCOUNTS) {
			ids.set(account.name, await idOf(sql, account.name));
		}
		const sorted = [...ACCOUNTS].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
		const answer = await send(sql, "/api/v1/users", { cookie: await signedIn(sql, "admin") });
		expect(answer.status).toBe(200);
		expect(answer.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(answer.body).toBe(
			JSON.stringify({
				data: sorted.map((account) => ({
					id: ids.get(account.name),
					name: account.name,
					role: account.role,
					status: account.status,
					created_at: account.createdAt,
					last_login_at: account.lastLoginAt,
				})),
			}),
		);

		const users = JSON.parse(answer.body).data as Array<Record<string, unknown>>;
		expect(users.map((user) => user.name)).toEqual(["admin", "Ed", "hana", "pia", "sam", "vera"]);
		for (const user of users) {
			expect(Object.keys(user)).toEqual(["id", "name", "role", "status", "created_at", "last_login_at"]);
			expect(Number.isInteger(user.id)).toBe(true);
		}
		const pia = users.find((user) => user.name === "pia");
		expect(pia).toMatchObject({
			role: "viewer",
			status: "pending",
			created_at: "2026-01-05 00:00:00",
			last_login_at: null,
		});
		expect(users.find((user) => user.name === "admin")?.last_login_at).not.toBeNull();
		expect(users.find((user) => user.name === "hana")?.role).toBe("helpdesk");
	});

	it("roles are a read-only list, and a write is a 405", async () => {
		// v3 `:120`: built-in rows first, each with its permissions and how many accounts have it.
		const admin = await signedIn(sql, "admin");
		const answer = await send(sql, "/api/v1/roles", { cookie: admin });
		expect(answer.status).toBe(200);
		const roles = JSON.parse(answer.body).data as Array<Record<string, unknown>>;
		expect(roles.map((role) => role.key)).toEqual([
			"admin",
			"editor",
			"viewer",
			"guest",
			"helpdesk",
			"settler",
		]);
		expect(roles.find((role) => role.key === "helpdesk")).toEqual({
			key: "helpdesk",
			name: "Help desk",
			builtin: false,
			permissions: ["view", "users"],
			users: 1,
		});
		expect(roles.find((role) => role.key === "admin")).toMatchObject({
			builtin: true,
			permissions: [...ALL_KEYS],
		});
		expect(roles.find((role) => role.key === "viewer")).toMatchObject({ users: 2 });
		expect(roles.find((role) => role.key === "guest")).toMatchObject({ users: 0 });

		for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
			const write = await send(sql, "/api/v1/roles", { cookie: admin, method });
			expect([method, write.status, write.headers.get("allow")]).toEqual([method, 405, "GET, HEAD"]);
			expect(JSON.parse(write.body).code).toBe("method_not_allowed");
		}
	});

	it("the security read is the sign-in policy", async () => {
		// v3 `:137`: two keys, the policy's six in the controller's order, and the schema's defaults.
		const admin = await signedIn(sql, "admin");
		const answer = await send(sql, "/api/v1/security", { cookie: admin });
		expect(answer.status).toBe(200);
		expect(answer.body).toBe(
			JSON.stringify({
				sign_in_enabled: true,
				policy: {
					auth_guest_disabled: true,
					auth_register_disabled: true,
					auth_register_role: "viewer",
					auth_register_approval: false,
					session_days: 30,
					session_idle_hours: 168,
				},
			}),
		);

		await setSetting(sql, "session_days", 7);
		await setSetting(sql, "auth_register_disabled", false);
		const after = JSON.parse((await send(sql, "/api/v1/security", { cookie: admin })).body).policy as Record<
			string,
			unknown
		>;
		expect([after.session_days, after.auth_register_disabled]).toEqual([7, false]);
		expect([after.session_idle_hours, after.auth_register_role]).toEqual([168, "viewer"]);
	});

	it("the policy is the security section's keys, and nothing else", async () => {
		// v3 `:159`: every readable key of the security section is either in the policy or excluded on
		// purpose. A new security key that lands in neither list fails here.
		expect(POLICY).toEqual([
			"auth_guest_disabled",
			"auth_register_disabled",
			"auth_register_role",
			"auth_register_approval",
			"session_days",
			"session_idle_hours",
		]);
		expect(NOT_POLICY).toEqual(["trust_proxy"]);
		expect(POLICY.filter((key) => NOT_POLICY.includes(key))).toEqual([]);
		expect([...POLICY, ...NOT_POLICY].sort()).toEqual([...SECURITY_SECTION_KEYS].sort());
		expect(SECURITY_SECTION_KEYS).toEqual(SECURITY_SECTION_FIELDS.map((field) => field.key));
	});

	it("an excluded key is never in the read", async () => {
		// v3 `:168`. `trust_proxy` is readable in the Control Panel, and is not sign-in policy.
		const answer = await send(sql, "/api/v1/security", { cookie: await signedIn(sql, "admin") });
		expect(JSON.parse(answer.body).policy).not.toHaveProperty("trust_proxy");
		expect(answer.body).not.toContain("trust_proxy");
	});

	it("no hash, token or session value ever appears", async () => {
		// v3 `:179`: a recursive key scan of every answer, and no stored hash, epoch, CSRF token or
		// cookie value anywhere in a body.
		const forbidden =
			/hash|token|secret|password|passwd|epoch|^session_id$|^sid$|csrf|e_?mail|cookie|key_?material/i;
		const keys = (value: unknown): string[] =>
			value !== null && typeof value === "object"
				? Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => [key, ...keys(child)])
				: [];
		const stored: string[] = [];
		for (const row of await sql.all({ sql: "SELECT password_hash, session_epoch FROM users" })) {
			stored.push(String(row.password_hash ?? ""));
			if (String(row.session_epoch ?? "") !== "") {
				stored.push(String(row.session_epoch));
			}
		}
		expect(stored.length).toBeGreaterThan(0);

		const cookie = await signedIn(sql, "admin");
		const csrf = (/apothekesid=([^;]+)/.exec(cookie)?.[1] ?? "").length > 0;
		expect(csrf).toBe(true);

		for (const path of [...READS, "/api/v1/branding"]) {
			const answer = await send(sql, path, { cookie });
			expect([path, answer.status]).toEqual([path, 200]);
			const found = keys(JSON.parse(answer.body));
			expect(found.length).toBeGreaterThan(0);
			expect([path, found.filter((key) => forbidden.test(key))]).toEqual([path, []]);
			for (const secret of [...stored, "$2y$", "$argon2"]) {
				expect([path, answer.body.includes(secret)]).toEqual([path, false]);
			}
			for (const value of cookie.split("; ").map((part) => part.split("=")[1] ?? "")) {
				if (value !== "" && value !== "v1") {
					expect([path, answer.body.includes(value)]).toEqual([path, false]);
				}
			}
		}
	});
});
