// Citations (D168/D172): every `modules/` and `app/Config` path below is read at `5d65939e^`, the last
// commit before the PHP app was retired.
//
// `GET|HEAD /backup.zip` (plan §5 Phase 5 S6b.1, D259/D262): v3's `BackupController::download()`,
// replayed against `test/fixtures/php-backup-download.json` — captured over HTTP from a migrated and
// seeded install whose catalogue `v4/scripts/backup-download-state.php` wrote — and against the two
// rows this slice flips.
//
// The oracle is v3's archive **read back by a zip reader**, entry by entry: name, method, uncompressed
// size and crc32 in order, plus `backup.json`'s text byte for byte. The archive's own bytes are not
// compared and cannot be: every entry carries a temp file's mtime (`D214`) and v4's DEFLATE is
// workerd's zlib rather than libzip's (`zip.ts`'s header names the same delta). `Content-Length` is
// therefore compared with v4's own body, not with v3's number — v3's is libzip's.
//
// What each case carries:
//
//   BackupMemoryTest :26 testTheBackupStreamsUnderALowMemoryLimit → "the archive is made in parts and
//        served one part at a time": the 24 MB `memory_limit` is a PHP knob v4 does not have; the bound
//        that replaces it is the part. The case makes the archive with a 64-byte part and reads it back
//        in those parts, so no step holds more than one.
//   StreamedResponse's property is `test/http/stream.spec.ts`; this file is the route.
//
// D262's property is the failing-generation case: the archive is complete before the `Response` exists,
// so a failing read answers an error (the entrypoint's 500 page) and **no** archive bytes — and the
// parts written so far are deleted.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { backupZip, PART_BYTES, spool } from "../../src/backup/download";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import type { Sql } from "../../src/db/sql";
import type { Ctx } from "../../src/http/filters";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { INSTALLATION_ID } from "../../src/platform/blobs";
import { loadConfig } from "../../src/platform/config";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { newToken } from "../../src/session/csrf";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import fixture from "../fixtures/php-backup-download.json";
import { TEST_LOGIN, TEST_PAGE } from "../helpers/page";

const NOW = 1_764_000_000;
const LIFETIME = 30 * 86_400;
const IDLE = 168 * 3_600;
const CONSENTED = `${CONSENT_COOKIE}=v1`;
const PASSWORD = "long-enough";
/** The pinned instant, as `APOTHEKE_CLOCK` carries it: `Clock::now()` answers the stored form. */
const CLOCK = "2026-01-02T10:00:00Z";

const CONFIG: RouterConfig = {
	publicUrl: "",
	https: false,
	hosted: false,
	maxUploadMb: 20,
	page: { ...TEST_PAGE, csrf: "", consent: false },
	login: TEST_LOGIN,
	signInEnabled: true,
	appClock: CLOCK,
};

const PREFIX = `installations/${INSTALLATION_ID}/`;

interface ZipEntry {
	readonly name: string;
	readonly method: number;
	readonly size: number;
	readonly compressed: number;
	readonly crc: string;
}

const STATES = fixture.states as unknown as {
	readonly archive: Answer;
	readonly head: Answer;
	readonly empty: Answer;
	readonly signed_out: Answer;
	readonly denied: Answer & { readonly sentences: readonly string[] };
	readonly zip: Readonly<
		Record<"archive" | "empty", { readonly entries: readonly ZipEntry[]; readonly backup_json: string }>
	>;
	readonly seed: {
		readonly tables: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
		readonly settings: ReadonlyArray<{ readonly name: string; readonly value: string }>;
	};
};

interface Answer {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly bytes?: number;
}

/* ------------------------------------------------------------------------------------------------
 * A zip reader: the central directory is the truth, and the crc32 below is its own table. It shares
 * nothing with `src/backup/zip.ts`, so a writer that produced a wrong archive could not agree with it.
 * ---------------------------------------------------------------------------------------------- */

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[n] = c >>> 0;
	}
	return table;
})();

const crc32 = (data: Uint8Array): string => {
	let crc = 0xffffffff;
	for (const byte of data) {
		crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
	}
	return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
};

interface ReadEntry extends ZipEntry {
	readonly data: Uint8Array;
}

const u16 = (bytes: Uint8Array, at: number): number =>
	(bytes[at] as number) | ((bytes[at + 1] as number) << 8);
const u32 = (bytes: Uint8Array, at: number): number =>
	((bytes[at] as number) |
		((bytes[at + 1] as number) << 8) |
		((bytes[at + 2] as number) << 16) |
		((bytes[at + 3] as number) << 24)) >>>
	0;

const inflate = async (data: Uint8Array): Promise<Uint8Array> => {
	const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
};

const unzip = async (bytes: Uint8Array): Promise<ReadEntry[]> => {
	let eocd = -1;
	for (let at = bytes.length - 22; at >= 0; at -= 1) {
		if (u32(bytes, at) === 0x06054b50) {
			eocd = at;
			break;
		}
	}
	if (eocd === -1) {
		throw new Error("not a zip: no end of central directory");
	}
	const count = u16(bytes, eocd + 10);
	let at = u32(bytes, eocd + 16);
	const out: ReadEntry[] = [];
	for (let i = 0; i < count; i += 1) {
		if (u32(bytes, at) !== 0x02014b50) {
			throw new Error(`not a zip: bad central directory entry ${i}`);
		}
		const method = u16(bytes, at + 10);
		const crc = u32(bytes, at + 16)
			.toString(16)
			.padStart(8, "0");
		const compressed = u32(bytes, at + 20);
		const size = u32(bytes, at + 24);
		const nameLength = u16(bytes, at + 28);
		const extraLength = u16(bytes, at + 30);
		const commentLength = u16(bytes, at + 32);
		const local = u32(bytes, at + 42);
		const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
		const dataAt = local + 30 + u16(bytes, local + 26) + u16(bytes, local + 28);
		const raw = bytes.subarray(dataAt, dataAt + compressed);
		out.push({ name, method, size, compressed, crc, data: method === 8 ? await inflate(raw) : raw });
		at += 46 + nameLength + extraLength + commentLength;
	}
	return out;
};

/* ------------------------------------------------------------------------------------------------
 * The world: a fresh installation, v3's captured rows, and two accounts.
 * ---------------------------------------------------------------------------------------------- */

const TABLES = [
	"locations",
	"categories",
	"tags",
	"items",
	"item_photos",
	"item_tags",
	"item_attachments",
	"app_settings",
	"activity",
	"saved_filters",
	"stocktakes",
	"stocktake_lines",
];

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p5-backup-zip-${n}`)) as unknown as InstallationStub,
	);
};

/** v3's own rows and settings, from the capture: inserted, never re-derived. */
const seedCatalogue = async (sql: Sql): Promise<void> => {
	await sql.batch(TABLES.map((table) => ({ sql: `DELETE FROM ${table}` })));
	await sql.batch([{ sql: "DELETE FROM settings" }]);
	const inserts: { sql: string; params: readonly unknown[] }[] = [];
	for (const table of TABLES) {
		for (const row of STATES.seed.tables[table] ?? []) {
			const columns = Object.keys(row);
			inserts.push({
				sql: `INSERT INTO ${table} (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
				params: columns.map((column) => row[column] ?? null),
			});
		}
	}
	for (const row of STATES.seed.settings) {
		inserts.push({
			sql: "INSERT INTO settings (name, value, updated_at) VALUES (?,?, '2026-01-01 00:00:00')",
			params: [row.name, row.value],
		});
	}
	await sql.batch(inserts);
};

/** Sign-in on, the built-in roles, an admin, and `gus`: the guest role, which has no `backup`. */
const seedUsers = async (sql: Sql): Promise<void> => {
	await sql.batch([
		{ sql: "DELETE FROM users" },
		{ sql: "DELETE FROM roles" },
		{ sql: "DELETE FROM sessions" },
	]);
	await sql.batch(
		ROLE_DEFAULTS.map(([key, name, perms]) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,1,'2026-01-01 00:00:00')",
			params: [key, name, permsJson(perms)],
		})),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch(
		[
			["admin", "admin"],
			["gus", "guest"],
		].map(([name, role]) => ({
			sql: `INSERT INTO users (username, username_key, password_hash, role, status, created_at, last_login_at, session_epoch)
				VALUES (?,?,?,?,'active','2026-01-01 00:00:00',NULL,'')`,
			params: [name, String(name).trim().toLowerCase(), hash, role],
		})),
	);
};

const signedIn = async (sql: Sql, name: string): Promise<string> => {
	const rows = await sql.all({
		sql: "SELECT id, password_hash, session_epoch FROM users WHERE username_key = ?",
		params: [name],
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
	const raw = crypto.getRandomValues(new Uint8Array(32));
	const sid = btoa(String.fromCharCode(...raw))
		.replace(/\+/g, "-")
		.replace(/\//g, ",")
		.replace(/=+$/, "");
	await writeSession(sql, {
		id: sid,
		values: { uid: Number(row.id), authEpoch: epoch, csrf: newToken(), lastActivity: NOW, signedInAt: NOW },
		now: NOW,
		lifetimeSeconds: LIFETIME,
	});
	return `${CONSENTED}; apothekesid=${sid}`;
};

interface Routed {
	readonly status: number;
	readonly headers: Headers;
	readonly body: Uint8Array;
}

const send = async (
	sql: Sql,
	path: string,
	init: { readonly cookie?: string; readonly method?: string } = {},
): Promise<Routed> => {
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
		body: new Uint8Array(await routed.response.arrayBuffer()),
	};
};

/** Every object under `tmp/`, deleted: the bucket outlives one test, and a leak would show up here. */
const clearTmp = async (): Promise<void> => {
	for (const object of (await env.BLOBS.list({ prefix: `${PREFIX}tmp/` })).objects) {
		await env.BLOBS.delete(object.key);
	}
};

const tmpKeys = async (): Promise<string[]> =>
	(await env.BLOBS.list({ prefix: `${PREFIX}tmp/` })).objects.map((object) => object.key).sort();

describe("GET|HEAD /backup.zip", () => {
	let sql: Sql;
	let admin: string;
	let gus: string;

	beforeEach(async () => {
		sql = fresh();
		await seedUsers(sql);
		await seedCatalogue(sql);
		await clearTmp();
		admin = await signedIn(sql, "admin");
		gus = await signedIn(sql, "gus");
	});

	it("the whole catalogue as a zip, with v3's headers and v3's entries", async () => {
		const answer = await send(sql, "/backup.zip", { cookie: admin });
		expect(answer.status).toBe(STATES.archive.status);

		// v3's four headers. `Content-Length` is the one number that is not v3's to keep: its own is
		// libzip's, so the header is compared with the body beside it.
		expect(answer.headers.get("Content-Type")).toBe(STATES.archive.headers["content-type"]);
		expect(answer.headers.get("Cache-Control")).toBe(STATES.archive.headers["cache-control"]);
		expect(answer.headers.get("Content-Disposition")).toBe(STATES.archive.headers["content-disposition"]);
		expect(answer.headers.get("Content-Length")).toBe(String(answer.body.length));

		const entries = await unzip(answer.body);
		// The reader checks itself against the bytes: each entry's crc32 as recorded must be the crc32
		// of what it decompressed to.
		for (const entry of entries) {
			expect(entry.crc, entry.name).toBe(crc32(entry.data));
		}
		expect(entries.map((entry) => [entry.name, entry.method, entry.size, entry.crc])).toEqual(
			STATES.zip.archive.entries.map((entry) => [entry.name, entry.method, entry.size, entry.crc]),
		);
		const dump = entries.find((entry) => entry.name === "backup.json");
		expect(new TextDecoder().decode(dump?.data)).toBe(STATES.zip.archive.backup_json);

		// Nothing is left behind: the spooled parts are deleted when the stream ends.
		expect(await tmpKeys()).toEqual([]);
	});

	it("HEAD answers the GET's headers exactly, and builds the archive to know them", async () => {
		// Measured on v3: `HEAD /backup.zip` runs the handler, so it sends `Content-Length` — the GET's
		// 1,693 bytes — and no body. The router drops the body, as CI4 does.
		const get = await send(sql, "/backup.zip", { cookie: admin });
		const head = await send(sql, "/backup.zip", { cookie: admin, method: "HEAD" });
		expect(head.status).toBe(STATES.head.status);
		for (const name of ["Content-Type", "Cache-Control", "Content-Disposition", "Content-Length"]) {
			expect(head.headers.get(name), name).toBe(get.headers.get(name));
		}
		expect(head.body.length).toBe(0);
		expect(await tmpKeys()).toEqual([]);
	});

	it("an empty installation still yields a valid archive", async () => {
		// v3's `empty` state deleted the catalogue and kept `app_settings`; the same seven tables here.
		await sql.batch(
			["item_tags", "item_photos", "item_attachments", "items", "tags", "categories", "locations"].map(
				(table) => ({
					sql: `DELETE FROM ${table}`,
				}),
			),
		);
		const answer = await send(sql, "/backup.zip", { cookie: admin });
		expect(answer.status).toBe(200);
		const entries = await unzip(answer.body);
		expect(entries.map((entry) => [entry.name, entry.method, entry.size, entry.crc])).toEqual(
			STATES.zip.empty.entries.map((entry) => [entry.name, entry.method, entry.size, entry.crc]),
		);
		const dump = entries.find((entry) => entry.name === "backup.json");
		expect(new TextDecoder().decode(dump?.data)).toBe(STATES.zip.empty.backup_json);
	});

	it("the filename's stamp is the app's zone, read from the setting", async () => {
		// v3 formats `Calendar::now()` in the `timezone` setting. The pinned instant is 10:00 UTC, so
		// the zone is not decoration: in `Europe/Athens` the stamp is 12:00.
		await sql.batch([
			{
				sql: "UPDATE settings SET value = ? WHERE name = 'timezone'",
				params: ['"Europe/Athens"'],
			},
		]);
		const answer = await send(sql, "/backup.zip", { cookie: admin });
		expect(answer.status).toBe(200);
		expect(answer.headers.get("Content-Disposition")).toBe(
			'attachment; filename="apotheke-backup-2026-01-02-120000.zip"',
		);
	});

	it("a signed-out client is sent to the login page", async () => {
		const answer = await send(sql, "/backup.zip");
		expect(answer.status).toBe(STATES.signed_out.status);
		expect(answer.headers.get("Location")).toBe(STATES.signed_out.headers.location);
		expect(answer.headers.get("Cache-Control")).toBe(STATES.signed_out.headers["cache-control"]);
	});

	it("a role without `backup` is refused with the page that names the permission", async () => {
		const answer = await send(sql, "/backup.zip", { cookie: gus });
		expect(answer.status).toBe(STATES.denied.status);
		expect(answer.headers.get("Content-Type")).toBe(STATES.denied.headers["content-type"]);
		const html = new TextDecoder().decode(answer.body);
		for (const sentence of STATES.denied.sentences) {
			expect(html).toContain(sentence);
		}
		// Nothing was built for a request the filter refused: no parts, and no archive in the bucket.
		expect(await tmpKeys()).toEqual([]);
	});

	it("a failing generation answers an error and no archive bytes, and deletes what it wrote", async () => {
		// D262: the archive is complete before a `Response` exists, so the failure is a throw — the
		// entrypoint's 500 page — and never a 200 whose body stops half way. A browser that saved a
		// truncated archive would only find out at restore time.
		const broken: Sql = {
			all: async (statement) => {
				// Late in the dump (`activity` is the ninth table), so parts exist before the failure.
				if (statement.sql.includes("FROM activity")) {
					throw new Error("read failed");
				}
				return sql.all(statement);
			},
			batch: (statements) => sql.batch(statements),
		};
		const ctx = {
			session: { sql: broken },
			config: { appClock: CLOCK },
			rawMethod: "GET",
		} as unknown as Ctx;
		await expect(backupZip(ctx)).rejects.toThrowError("read failed");
		expect(await tmpKeys()).toEqual([]);

		// A failure *after* parts exist deletes them. The catalogue read above fails before the zip's
		// own deflate stream has produced its first chunk (a stream emits on close), so with the whole
		// catalogue in hand the only reachable failure here is the store's: a part that will not write.
		// Three parts are written and the fourth refuses; all three are gone afterwards.
		let puts = 0;
		const store = {
			get: async (key: string) => {
				const object = await env.BLOBS.get(`${PREFIX}${key}`);
				return object === null ? null : object.arrayBuffer();
			},
			put: async (key: string, body: Uint8Array) => {
				puts += 1;
				if (puts === 4) {
					throw new Error("the store refused a part");
				}
				await env.BLOBS.put(`${PREFIX}${key}`, body);
			},
			delete: async (key: string) => {
				await env.BLOBS.delete(`${PREFIX}${key}`);
			},
			list: async () => [],
			head: async () => null,
			putIf: async () => false,
		};
		const config = loadConfig({ CURRENCY: "EUR", TZ: "UTC" });
		await expect(
			spool(
				{
					sql,
					blobs: store,
					config,
					clock: { now: () => new Date(CLOCK), stamp: () => "2026-01-02 10:00:00" },
					driver: "sqlite",
				},
				64,
			),
		).rejects.toThrowError("the store refused a part");
		expect(puts).toBe(4);
		expect(await tmpKeys()).toEqual([]);
	});

	it("the archive is made in parts and served one part at a time", async () => {
		// `BackupMemoryTest :26`: v3's bound was a 24 MB `memory_limit`; the bound here is the part.
		// With a 64-byte part this archive is many parts, and the sequence is read back one object per
		// chunk — no step ever holds the whole zip.
		const config = loadConfig({ CURRENCY: "EUR", TZ: "UTC" });
		const archive = await spool(
			{
				sql,
				blobs: {
					get: async (key) => {
						const object = await env.BLOBS.get(`${PREFIX}${key}`);
						return object === null ? null : object.arrayBuffer();
					},
					put: async (key, body) => {
						await env.BLOBS.put(`${PREFIX}${key}`, body);
					},
					delete: async (key) => {
						await env.BLOBS.delete(`${PREFIX}${key}`);
					},
					list: async () => [],
					head: async () => null,
					putIf: async () => false,
				},
				config,
				clock: { now: () => new Date(CLOCK), stamp: () => "2026-01-02 10:00:00" },
				driver: "sqlite",
			},
			64,
		);
		expect(archive.parts).toBeGreaterThan(1);

		const chunks: Uint8Array[] = [];
		for await (const chunk of archive.chunks()) {
			chunks.push(chunk);
		}
		expect(chunks.length).toBe(archive.parts);
		for (const chunk of chunks) {
			expect(chunk.length).toBeLessThanOrEqual(64);
		}
		expect(archive.size).toBe(chunks.reduce((total, chunk) => total + chunk.length, 0));
		const joined = new Uint8Array(archive.size);
		let at = 0;
		for (const chunk of chunks) {
			joined.set(chunk, at);
			at += chunk.length;
		}
		const entries = await unzip(joined);
		const dump = entries.find((entry) => entry.name === "backup.json");
		expect(new TextDecoder().decode(dump?.data)).toBe(STATES.zip.archive.backup_json);

		await archive.discard();
		expect(await tmpKeys()).toEqual([]);
	});

	it("a part's size is 8 MiB, as a kept backup's is", () => {
		expect(PART_BYTES).toBe(8 * 1024 * 1024);
	});
});
