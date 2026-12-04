// Citations (D168/D172): the `modules/` paths below are read at `785fc514` — the commit this slice's
// capture was taken at — and they are still present at `5d65939e^`, the commit before the PHP app was
// retired.
//
// `/media/{full|thumb}/{32hex}.jpg` (plan §5 S2.2a, D402) — v3's `MediaController::serve()`
// (`modules/Media/Controllers/MediaController.php:21-64`) replayed against `test/fixtures/php-media.json`,
// v3's own answers, captured over HTTP with every served file's mtime pinned to 1700000000.
//
// The fixture is the oracle for the whole protocol, and the ETag makes that exact rather than
// approximate: it is `"<name>-<seconds>"`, so a byte comparison of the header compares the *number*
// too. `MemoryBlobs.head()` reports the pinned second (`test/helpers/blobs.ts`), which is the one thing
// a real bucket cannot be asked for — R2 assigns `uploaded`.
//
// What each section asserts, and why it is not a restatement of the code:
//
//   * the replay: every captured answer, every header the app sent, and the body by length and digest;
//   * the order of operations: a served name with no object answers 404 **without reading** — v3 asks
//     `modifiedAt()` first (`:27-28`) and only reads when it is not null, and `MemoryBlobs.gets` is how
//     that is observed rather than inferred;
//   * the ETag's source: the answer's tag is the pinned second, not the object's own opaque etag;
//   * the decode: CI4 decodes a URI segment before routing, so `%61<31 hex>` is the same photo — the
//     capture's `percentEncodedName` case records it;
//   * the signed-out arm: the permission filter's bare 401 (`PermissionFilter.php:95-100`), which is
//     `http/filters.ts`' own arm and not a second one.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { byteRange, mediaKey, noneMatch } from "../../src/media/serve";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import fixture from "../fixtures/php-media.json";
import { MemoryBlobs } from "../helpers/blobs";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";
const CSRF = "0123456789abcdef".repeat(4);

interface CapturedFile {
	readonly dir: string;
	readonly name: string;
	readonly mtime: number;
	readonly bytes: number;
	readonly sha256: string;
}

interface CapturedAnswer {
	readonly state: string;
	readonly request: {
		readonly method: string;
		readonly path: string;
		readonly sent: Readonly<Record<string, string>>;
	};
	readonly response: {
		readonly status: number;
		readonly headers: Readonly<Record<string, string>>;
		readonly bodyLength: number;
		readonly bodySha256: string;
	};
}

const FILES = (fixture as unknown as { readonly files: Readonly<Record<string, CapturedFile>> }).files;
const ANSWERS = (fixture as unknown as { readonly answers: readonly CapturedAnswer[] }).answers;

/** The bytes the capture wrote: `(i * 7) % 251`, restated rather than shipped as a blob. */
const pattern = (length: number): Uint8Array => Uint8Array.from({ length }, (_, i) => (i * 7) % 251);

/** A store holding the four served files at the pinned second, and nothing else. */
const stored = (): MemoryBlobs => {
	const blobs = new MemoryBlobs();
	blobs.uploadedAt = FILES.full?.mtime ?? 0;
	for (const file of Object.values(FILES)) {
		blobs.objects.set(`${file.dir}/${file.name}`, pattern(file.bytes));
	}
	return blobs;
};

const sha256 = async (bytes: Uint8Array): Promise<string> =>
	[...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p2-media-${n}`)) as unknown as InstallationStub,
	);
};

/** The roles and the one admin: `/media/` carries the `view` permission. */
const seedUsers = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
	]);
	await sql.batch(
		ROLE_DEFAULTS.map(([key, name, perms]) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,0,'2026-01-01 00:00:00')",
			params: [key, name, permsJson(perms)],
		})),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch([
		{
			sql: `INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
				VALUES (?,?,?,'admin','active','2026-01-01 00:00:00',NULL,'')`,
			params: ["admin", "admin", hash],
		},
	]);
};

/** The session row and the cookie, signed in as the admin. */
const sessionCookie = async (sql: Sql): Promise<string> => {
	const rows = await sql.all({
		sql: "SELECT id, password_hash, session_epoch FROM users WHERE username_key = 'admin'",
		params: [],
	});
	const row = rows[0];
	if (row === undefined) {
		throw new Error("no admin");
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

const configFor = (blobs: MemoryBlobs): RouterConfig => ({
	publicUrl: "",
	https: false,
	hosted: false,
	maxUploadMb: 20,
	page: TEST_PAGE,
	login: TEST_LOGIN,
	signInEnabled: true,
	mediaBlobs: blobs,
});

interface Routed {
	readonly status: number;
	readonly headers: Headers;
	readonly body: Uint8Array;
}

/** One request through the real chain, with the captured request headers and nothing else. */
const send = async (
	sql: Sql,
	blobs: MemoryBlobs,
	path: string,
	init: {
		readonly method?: string;
		readonly cookie?: string;
		readonly headers?: Readonly<Record<string, string>>;
	} = {},
): Promise<Routed> => {
	const request = new Request(`http://localhost${path}`, {
		method: init.method ?? "GET",
		headers: { ...(init.headers ?? {}), cookie: init.cookie ?? CONSENTED },
	});
	const session = await openSession({
		sql,
		request,
		now: NOW,
		secure: false,
		limits: { lifetimeSeconds: LIFETIME, idleSeconds: IDLE },
	});
	const routed = await routeRequest(request, configFor(blobs), session);
	await session.flush();
	const body = new Uint8Array(await routed.response.arrayBuffer());
	return { status: routed.response.status, headers: routed.response.headers, body };
};

/** The captured header set of an answer, as a plain object. */
const capturedHeaders = (answer: CapturedAnswer): Record<string, string> => ({ ...answer.response.headers });

describe("media serve, replayed against v3's own answers", () => {
	let sql: Sql;
	let admin: string;
	let blobs: MemoryBlobs;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		admin = await sessionCookie(sql);
		blobs = stored();
	});

	it("replays all 29 captured answers: status, every header and the body's digest", async () => {
		const seen: string[] = [];
		for (const answer of ANSWERS) {
			const signedOut = answer.state === "signedOut";
			const got = await send(sql, blobs, answer.request.path, {
				method: answer.request.method,
				...(signedOut ? { cookie: `${CONSENT_COOKIE}=v1` } : { cookie: admin }),
				headers: answer.request.sent,
			});
			const label = `${answer.state} ${answer.request.method} ${answer.request.path}`;
			expect(got.status, label).toBe(answer.response.status);
			const headers: Record<string, string> = {};
			for (const name of Object.keys(answer.response.headers)) {
				const value = got.headers.get(name);
				if (value !== null) {
					headers[name] = value;
				}
			}
			expect(headers, label).toEqual(capturedHeaders(answer));
			expect(got.body.length, label).toBe(answer.response.bodyLength);
			expect(await sha256(got.body), label).toBe(answer.response.bodySha256);
			seen.push(label);
		}
		// A comparison that never ran passes everything: every answer named.
		expect(seen.length).toBe(ANSWERS.length);
		expect(seen).toContain("full200 GET /media/full/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg");
		expect(seen).toContain("signedOut GET /media/full/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg");
	});
});

describe("the protocol's own rules", () => {
	let sql: Sql;
	let admin: string;
	let blobs: MemoryBlobs;

	beforeEach(async () => {
		sql = fresh();
		await runMigrations(sql);
		await seedUsers(sql);
		admin = await sessionCookie(sql);
		blobs = stored();
	});

	it("does not read an object whose head is null, and never names the blob's own etag", async () => {
		const missing = `dddddddddddddddddddddddddddddddd.jpg`;
		const got = await send(sql, blobs, `/media/full/${missing}`, { cookie: admin });
		expect(got.status).toBe(404);
		expect(blobs.gets).toEqual([]);
		expect(blobs.heads).toEqual([`images/${missing}`]);

		const served = await send(sql, blobs, `/media/full/${FILES.full?.name ?? ""}`, { cookie: admin });
		expect(served.status).toBe(200);
		// v3's tag is the name and the *second*, never the object's opaque etag (which MemoryBlobs
		// spells `"<key>"`).
		expect(served.headers.get("etag")).toBe(`"${FILES.full?.name ?? ""}-1700000000"`);
		expect(served.headers.get("etag")).not.toBe(`"images/${FILES.full?.name ?? ""}"`);
	});

	it("answers a bad name without touching the store at all", async () => {
		for (const path of [
			"/media/full/notahash.jpg",
			"/media/full/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.jpg",
			`/media/full/${FILES.full?.name ?? ""}.png`,
		]) {
			const got = await send(sql, blobs, path, { cookie: admin });
			expect(got.status, path).toBe(404);
		}
		expect(blobs.heads).toEqual([]);
		expect(blobs.gets).toEqual([]);
	});

	it("decodes the URI segment, as CI4 does before routing", async () => {
		const plain = await send(sql, blobs, `/media/full/${FILES.full?.name ?? ""}`, { cookie: admin });
		const encoded = await send(sql, blobs, `/media/full/%61${(FILES.full?.name ?? "").slice(1)}`, {
			cookie: admin,
		});
		expect(encoded.status).toBe(200);
		expect(encoded.headers.get("etag")).toBe(plain.headers.get("etag"));
		expect(await sha256(encoded.body)).toBe(await sha256(plain.body));
	});

	it("answers HEAD with the GET's headers and no body", async () => {
		const get = await send(sql, blobs, `/media/full/${FILES.full?.name ?? ""}`, { cookie: admin });
		const head = await send(sql, blobs, `/media/full/${FILES.full?.name ?? ""}`, {
			cookie: admin,
			method: "HEAD",
		});
		expect(head.status).toBe(get.status);
		expect([...head.headers.keys()].sort()).toEqual([...get.headers.keys()].sort());
		for (const [name, value] of get.headers) {
			expect(head.headers.get(name), name).toBe(value);
		}
		expect(head.body.length).toBe(0);
	});

	it("signed out: a bare 401 with no body, no Location and no ETag", async () => {
		const got = await send(sql, blobs, `/media/full/${FILES.full?.name ?? ""}`, {
			cookie: `${CONSENT_COOKIE}=v1`,
		});
		expect(got.status).toBe(401);
		expect(got.body.length).toBe(0);
		expect(got.headers.get("location")).toBeNull();
		expect(got.headers.get("etag")).toBeNull();
		expect(got.headers.get("cache-control")).toBe("no-store, max-age=0, no-cache");
	});

	it("the key rule: only the two kinds, and only a served name", () => {
		expect(mediaKey("full", `${FILES.full?.name ?? ""}`)).toBe(`images/${FILES.full?.name ?? ""}`);
		expect(mediaKey("thumb", `${FILES.full?.name ?? ""}`)).toBe(`thumbs/${FILES.full?.name ?? ""}`);
		expect(mediaKey("original", `${FILES.full?.name ?? ""}`)).toBeNull();
		expect(mediaKey("full", "notahash.jpg")).toBeNull();
	});

	it("If-None-Match: *, a list, and the weak comparison", () => {
		const tag = '"x.jpg-1"';
		expect(noneMatch("*", tag)).toBe(true);
		expect(noneMatch(`"a", ${tag}`, tag)).toBe(true);
		expect(noneMatch(`W/${tag}`, tag)).toBe(true);
		expect(noneMatch('"a", "b"', tag)).toBe(false);
		expect(noneMatch("", tag)).toBe(false);
	});

	it("Range: the four 200 branches, the two 416s and the 206s", () => {
		expect(byteRange("bytes=0-99", 5000)).toEqual([0, 99]);
		expect(byteRange("bytes=4000-", 5000)).toEqual([4000, 4999]);
		expect(byteRange("bytes=-50", 5000)).toEqual([4950, 4999]);
		expect(byteRange("bytes=0-999999", 5000)).toEqual([0, 4999]);
		expect(byteRange("bytes=5-1", 5000)).toBeNull();
		expect(byteRange("bytes=0-1,3-4", 5000)).toBeNull();
		expect(byteRange("units=0-1", 5000)).toBeNull();
		expect(byteRange("bytes=", 5000)).toBeNull();
		expect(byteRange("bytes=999999-", 5000)).toBe(false);
		expect(byteRange("bytes=-0", 5000)).toBe(false);
		expect(byteRange("bytes=0-", 0)).toBe(false);
		expect(byteRange("bytes=-1", 0)).toBe(false);
	});
});
