// P6.1: the trust boundary at the edge (plan §5 Phase 6, D158).
//
// `clientAddress()` is `cf-connecting-ip`, then `x-forwarded-for`'s first hop, then "". That reading
// is v4's contract (D141) and this file does not change it. What it decides is *whose budget a
// sign-in spends*: the throttle keys the per-address counter on it (`session/throttle.ts:60-67`,
// `src/auth/sign-in.ts:121-131`).
//
// The measurement is through the throttle — the `auth_attempts` rows it writes — and not off
// `clientAddress()`'s return value, because a test of the reader says nothing about what the counter
// did. `test/session/signin.spec.ts` already pins the reader; this pins the effects, which is what
// the self-host page owes an operator:
//
//   * two addresses the fronting proxy asserts are two budgets, and a request asserting neither
//     header lands in the shared one;
//   * the shared one is ONE bucket for everybody, so thirty attempts from it refuse the thirty-first
//     while every other address is still free — the lockout any single client can cause.
//
// The key is `sha256(canonical address)`'s first 32 hex digits, and for a plain IPv4 address the
// canonical form is the address itself (`addressScope()`). The expected values below are computed
// from that rule rather than from `bucket()`, so a change to either half shows up here.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { newToken } from "../../src/session/csrf";
import { sha256Hex } from "../../src/session/digest";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import { hit, LIMITS } from "../../src/session/throttle";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;

const sqlite = (name: string): Sql =>
	durableObjectSql(env.INSTALLATION.get(env.INSTALLATION.idFromName(name)) as unknown as InstallationStub);

/** The three tables this file touches: 0034's sessions, 0026's users, 0022's auth_attempts. */
const createTables = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{
			sql: `CREATE TABLE IF NOT EXISTS sessions (
				id           TEXT NOT NULL PRIMARY KEY,
				data         TEXT NOT NULL,
				expires_at   INTEGER NOT NULL,
				lock_token   TEXT NOT NULL DEFAULT '',
				locked_until INTEGER NOT NULL DEFAULT 0
			)`,
		},
		{
			sql: `CREATE TABLE IF NOT EXISTS users (
				id            INTEGER PRIMARY KEY AUTOINCREMENT,
				username      TEXT NOT NULL,
				username_key  TEXT NOT NULL UNIQUE,
				password_hash TEXT NOT NULL,
				role          TEXT NOT NULL,
				created_at    TEXT NOT NULL,
				last_login_at TEXT,
				status        TEXT NOT NULL DEFAULT 'active',
				session_epoch TEXT NOT NULL DEFAULT ''
			)`,
		},
		{
			sql: `CREATE TABLE IF NOT EXISTS auth_attempts (
				id     INTEGER PRIMARY KEY AUTOINCREMENT,
				kind   TEXT NOT NULL,
				client TEXT NOT NULL,
				at     INTEGER NOT NULL
			)`,
		},
	]);
};

const CONFIG: RouterConfig = {
	publicUrl: "",
	https: false,
	hosted: false,
	maxUploadMb: 20,
	page: { ...TEST_PAGE, csrf: "", consent: false },
	login: TEST_LOGIN,
	signInEnabled: true,
	// These attempts are all failures, and every one of them would otherwise wait out `SignInPace`'s
	// 1000 ms deadline. The deadline has its own fixture; here it is noise.
	signInDeadlineMs: 0,
};

/** The counter's key for an address, computed the way the docs state it. */
const addressKey = async (address: string): Promise<string> => (await sha256Hex(address)).slice(0, 32);

/** The shared key: what every headerless client's address bucket is. */
const sharedKey = async (): Promise<string> => addressKey("");

/** A session a page render would have left: a token, and no account yet. */
const anonymousSession = async (sql: Sql): Promise<{ id: string; token: string }> => {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	const id = btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, ",")
		.replace(/=+$/, "");
	const token = newToken();
	await writeSession(sql, {
		id,
		values: { uid: null, authEpoch: "", csrf: token, lastActivity: NOW, signedInAt: 0 },
		now: NOW,
		lifetimeSeconds: LIFETIME,
	});
	return { id, token };
};

interface Answer {
	readonly status: number;
	readonly body: string;
}

/** One `POST /login`, through the real session load, the real chain and the real flush. */
const submit = async (
	sql: Sql,
	client: { readonly id: string; readonly token: string },
	headers: Readonly<Record<string, string>>,
): Promise<Answer> => {
	const merged = new Headers({
		"content-type": "application/x-www-form-urlencoded",
		"sec-fetch-site": "same-origin",
		cookie: `${CONSENTED}; apothekesid=${client.id}`,
		...headers,
	});
	const body = new URLSearchParams({ username: "Nobody", password: "not the password", csrf: client.token });
	const request = new Request("http://localhost/login", {
		method: "POST",
		headers: merged,
		body: body.toString(),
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
	return { status: routed.response.status, body: await routed.response.clone().text() };
};

/** The address-scope keys the throttle has recorded, oldest first. */
const addressBuckets = async (sql: Sql): Promise<readonly string[]> => {
	const rows = await sql.all({
		sql: "SELECT client FROM auth_attempts WHERE kind = 'login_address' ORDER BY id",
	});
	return rows.map((row) => String(row.client));
};

describe("the address bucket the throttle keys on (D158)", () => {
	let sql: Sql;

	beforeEach(async () => {
		sql = sqlite(`throttle-address-${crypto.randomUUID()}`);
		await createTables(sql);
	});

	it("spends a separate budget per asserted address, and the shared one when none is asserted", async () => {
		const client = await anonymousSession(sql);

		// The two addresses a fronting proxy asserts, and one request that asserts nothing at all.
		const a = await submit(sql, client, { "cf-connecting-ip": "198.51.100.7" });
		const b = await submit(sql, client, { "cf-connecting-ip": "203.0.113.9" });
		const none = await submit(sql, client, {});
		expect(a.status, a.body.slice(0, 200)).toBe(401);
		expect(b.status, b.body.slice(0, 200)).toBe(401);
		expect(none.status, none.body.slice(0, 200)).toBe(401);
		expect(a.body).toContain("Wrong user name or password.");

		const buckets = await addressBuckets(sql);
		expect(buckets).toEqual([
			await addressKey("198.51.100.7"),
			await addressKey("203.0.113.9"),
			await sharedKey(),
		]);
		// Stated as a set as well, because "three rows" is the claim that matters to a lockout: two
		// clients with their own addresses never touch each other's counter.
		expect(new Set(buckets).size).toBe(3);
	});

	it("counts a forwarded hop only when the edge header is absent, and never the header's later hops", async () => {
		const client = await anonymousSession(sql);

		// A proxy that asserts the address *and* passes the client's own list: the asserted value wins,
		// which is what makes the nginx/Caddy snippets in `docs/self-host-workerd.md` sufficient.
		await submit(sql, client, {
			"cf-connecting-ip": "203.0.113.7",
			"x-forwarded-for": "198.51.100.4, 10.0.0.1",
		});
		// No asserted address: v4's own fallback takes the *first* hop (D141), not the last.
		await submit(sql, client, { "x-forwarded-for": "198.51.100.4, 10.0.0.1" });

		const buckets = await addressBuckets(sql);
		expect(buckets).toEqual([await addressKey("203.0.113.7"), await addressKey("198.51.100.4")]);
		expect(buckets).not.toContain(await addressKey("10.0.0.1"));
		expect(buckets).not.toContain(await addressKey("198.51.100.4, 10.0.0.1"));
	});

	it("is ONE bucket for every headerless client: thirty attempts refuse the thirty-first for all of them", async () => {
		const [max, window] = LIMITS.login_address ?? [0, 0];
		expect([max, window]).toEqual([30, 900]);

		// Thirty failures from the shared bucket, one second apart so each is its own attempt.
		for (let i = 0; i < max; i++) {
			const allowed = await hit(sql, { kind: "login_address", client: "", now: NOW + i });
			expect(allowed.ok, `attempt ${i + 1} of ${max} was refused early`).toBe(true);
		}
		const refused = await hit(sql, { kind: "login_address", client: "", now: NOW + max });
		expect(refused.ok).toBe(false);
		if (!refused.ok) {
			expect(refused.retryAfterSeconds).toBe(window);
			expect(refused.message).toBe(
				"Too many attempts from this address – please wait 15 minutes and try again.",
			);
		}

		// The refusal took its own row back, so the counter holds exactly the thirty that counted.
		const counted = await sql.all({
			sql: "SELECT COUNT(*) AS n FROM auth_attempts WHERE kind = 'login_address' AND client = ?",
			params: [await sharedKey()],
		});
		expect(Number(counted[0]?.n)).toBe(max);

		// And every other client's budget is untouched — which is exactly what a headerless install
		// cannot give its users: one client's thirty attempts are everybody's.
		const other = await hit(sql, { kind: "login_address", client: "198.51.100.7", now: NOW + max });
		expect(other.ok).toBe(true);
	});
});
