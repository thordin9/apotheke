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
//     `http/filters.ts`' own arm and not a second one;
//   * the header set in BOTH directions (D406/D408). The replay above asks, of each header the capture
//     recorded, that v4 sends it equal — it cannot see a header v4 ADDS, and `Content-Type` or
//     `Content-Length` on a 304, 416 or 404 is exactly where v3 removed one on purpose. So the second
//     case compares the answer's own header names against the capture's: a name in one and not the
//     other fails and is named. The allowlist below is for a deliberate v4-only header; it is empty
//     because the answer's whole header set was measured equal, security headers included.
//
// That closure found one on its first run: the signed-out 401 carried `Content-Type: ""`, and v3 sends
// no `Content-Type` there at all. It is removed (`http/filters.ts`, the `/media/` arm) — a header sent
// with an empty value is still a header.
//
// One slot is blind and this file says so rather than implying coverage: a `Content-Type` that a
// *handler* puts on a bodiless answer never reaches a client here, because the `securityheaders`
// after-filter deletes it on every bodiless `>= 400` answer (`http/filters.ts:721-724`, CI4's own
// `EmptyBody::untype()`). So the plant for that slot was substituted in the same element — an extra
// header on the 404 — and the `Content-Type` half is enforced by the capture comparison only where a
// before-filter answers (which is exactly the 401 above, where it fired).

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { Backups } from "../../src/backup/create";
import { restore } from "../../src/backup/restore-apply";
import { settingsFor } from "../../src/backup/restore-settings";
import { columnsOf } from "../../src/backup/restores-api";
import { D1Sql } from "../../src/db/d1";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { KNOWN_VERSIONS } from "../../src/db/migrations";
import { installQuotas } from "../../src/db/quotas";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { byteRange, mediaKey, noneMatch } from "../../src/media/serve";
import { type Blobs, INSTALLATION_ID, R2Blobs } from "../../src/platform/blobs";
import { systemClock } from "../../src/platform/clock";
import { loadConfig } from "../../src/platform/config";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import passiveDocument from "../fixtures/passive.pdf?raw";
import fixture from "../fixtures/php-media.json";
import { MemoryBlobs } from "../helpers/blobs";
import { jpeg } from "../helpers/jpeg";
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

const configFor = (blobs: Blobs): RouterConfig => ({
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
	blobs: Blobs,
	path: string,
	init: {
		readonly method?: string;
		readonly body?: FormData;
		readonly cookie?: string;
		readonly headers?: Readonly<Record<string, string>>;
	} = {},
): Promise<Routed> => {
	const request = new Request(`http://localhost${path}`, {
		method: init.method ?? "GET",
		...(init.body ? { body: init.body } : {}),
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

/**
 * D406's allowlist: names v4 may send that v3 does not. Empty, and asserted empty below — a header that
 * ever needs to go in here is a divergence to record by name in this file, not to slip in.
 */
const ALLOWED_EXTRA_HEADERS: readonly string[] = [];

/** The answer's own header set, the way a client sees it (names lower-cased by `Headers`). */
const ownHeaders = (headers: Headers): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const [name, value] of headers) {
		out[name] = value;
	}
	return out;
};

/**
 * D406: the header set in BOTH directions. `extra` is a header v4 sent and the capture did not — the
 * blind spot a replay built from the capture's own keys cannot see; `missing` is the other way round.
 */
const headerDelta = (got: Headers, answer: CapturedAnswer): { extra: string[]; missing: string[] } => {
	const mine = ownHeaders(got);
	const theirs = answer.response.headers;
	return {
		extra: Object.keys(mine)
			.filter((name) => theirs[name] === undefined && !ALLOWED_EXTRA_HEADERS.includes(name))
			.sort(),
		missing: Object.keys(theirs)
			.filter((name) => mine[name] === undefined)
			.sort(),
	};
};

/** The statuses whose body v3 answers empty, and where a `Content-Type` would be an addition. */
const BODILESS = [304, 401, 404, 416];

/** The states the capture records as bodiless, by name, so the loop below cannot shrink silently. */
const BODILESS_STATES = [
	"badName",
	"emptyFileRange",
	"missingObject",
	"notModifiedExact",
	"notModifiedList",
	"notModifiedStar",
	"notModifiedWeak",
	"rangeSuffixZero",
	"rangeUnsatisfiable",
	"signedOut",
	"thumbOnlyAskedAsFull",
	"upperCaseName",
	"wrongExtension",
];

async function photoKeys(store: Blobs, name: string, expected: Uint8Array) {
	const pointer = "originals/map/" + name.slice(0, 32);
	const original = "originals/" + new TextDecoder().decode((await store.get(pointer)) ?? new ArrayBuffer(0));
	expect(await store.get(original)).toEqual(expected.buffer);
	const thumb = "thumbs/" + name;
	expect(await store.head(thumb)).not.toBeNull();
	return ["images/" + name, thumb, pointer, original];
}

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

	it.each(["sqlite", "d1"] as const)(
		"validates upload batches, scoped deletion and backup round-trip (%s)",
		async (driver) => {
			const sourceBlobs: Blobs = driver === "d1" ? new R2Blobs(env.BLOBS, INSTALLATION_ID) : blobs;
			if (driver === "d1") {
				sql = new D1Sql(env.DB);
				await runMigrations(sql);
				await seedUsers(sql);
				admin = await sessionCookie(sql);
			}

			await sql.batch([
				{
					sql: "INSERT INTO items(id,name,created_at,updated_at) VALUES(1,'photo',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
				},
			]);
			const bytes = jpeg;
			// Insert a legal JPEG comment to distinguish the second original without changing its pixels.
			const other = Uint8Array.of(255, 216, 255, 254, 0, 3, 65, ...bytes.slice(2));
			const upload = (parts: Uint8Array<ArrayBuffer>[], cookie = admin) => {
				const body = new FormData();
				for (const part of parts)
					body.append("photos[]", new File([part], "original.jpg", { type: "image/jpeg" }));
				return send(sql, sourceBlobs, "/item/1/photos", {
					method: "POST",
					cookie,
					headers: { "x-csrf-token": CSRF },
					body,
				});
			};
			const rows = () =>
				sql.all({ sql: "SELECT id,file,position FROM item_photos WHERE item_id=1 ORDER BY position" });
			const before = await sourceBlobs.list();
			const denied = await upload([bytes], `${CONSENT_COOKIE}=v1`);
			expect(denied.status).toBe(303);
			expect(denied.headers.get("location")).toContain("/login");
			expect((await upload([bytes, bytes.slice(0, -2)])).status).toBe(422);
			expect(await rows()).toEqual([]);
			expect(await sourceBlobs.list()).toEqual(before);
			if (sourceBlobs instanceof MemoryBlobs) expect(sourceBlobs.puts).toHaveLength(0);
			expect((await upload([bytes, other])).status).toBe(303);
			const saved = await rows();
			expect(saved.map((r) => r.position)).toEqual([0, 1]);
			for (const [i, row] of saved.entries()) {
				const path = `/media/full/${row.file}`;
				const get = await send(sql, sourceBlobs, path, { cookie: admin });
				expect(get.status).toBe(200);
				await photoKeys(sourceBlobs, String(row.file), i === 0 ? bytes : other);
				expect(get.body).toEqual(
					new Uint8Array((await sourceBlobs.get("images/" + row.file)) as ArrayBuffer),
				);
				expect((await send(sql, new MemoryBlobs(), path, { cookie: admin })).status).toBe(404);
			}
			const attachments = new FormData();
			attachments.append("files[]", new File([bytes], "資料 notes.jpg", { type: "image/jpeg" }));
			const post = { method: "POST", cookie: admin, headers: { "x-csrf-token": CSRF } };
			const prior = await sourceBlobs.list();
			await sql.batch([{ sql: "UPDATE users SET role='viewer' WHERE username_key='admin'" }]);
			expect(
				(await send(sql, sourceBlobs, "/item/1/attachments", { ...post, body: attachments })).status,
			).toBe(403);
			await sql.batch([
				{ sql: "UPDATE users SET role='admin' WHERE username_key='admin'" },
				{
					sql: "INSERT OR REPLACE INTO settings(name,value,updated_at) VALUES('attach_max_mb','1',CURRENT_TIMESTAMP)",
				},
			]);
			for (const [part, status] of [
				[new File([new Uint8Array(1048577)], "big.jpg", { type: "image/jpeg" }), 413],
				[new File(["plain"], "bad.jpg", { type: "image/jpeg" }), 422],
				[new File(["plain"], "plain.txt", { type: "text/plain" }), 415],
			] as const) {
				const mixed = new FormData();
				mixed.append("files[]", new File([bytes], "valid.jpg", { type: "image/jpeg" }));
				mixed.append("files[]", part);
				expect((await send(sql, sourceBlobs, "/item/1/attachments", { ...post, body: mixed })).status).toBe(
					status,
				);
			}
			expect(await sourceBlobs.list()).toEqual(prior);
			expect(await sql.all({ sql: "SELECT id FROM item_attachments" })).toEqual([]);
			const jsonPost = { ...post, headers: { ...post.headers, Accept: "application/json" } };
			const added = await send(sql, sourceBlobs, "/item/1/attachments", { ...jsonPost, body: attachments });
			expect(added.status).toBe(200);
			expect(JSON.parse(new TextDecoder().decode(added.body))).toEqual({ ok: true, added: 1, count: 1 });
			const [attached] = await sql.all({ sql: "SELECT id,file FROM item_attachments WHERE item_id=1" });
			const imageAttachments = new Map<string, Uint8Array>();
			for (const [mime, encoded] of [
				[
					"image/png",
					"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGYktHRAD/AP8A/6C9p5MAAAAHdElNRQfrAQILIxsfp/G2AAAAFklEQVQI12P8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNy0wMS0wMlQxMTozNToyNyswMDowMIHXUcwAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjctMDEtMDJUMTE6MzU6MjcrMDA6MDDwiulwAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI3LTAxLTAyVDExOjM1OjI3KzAwOjAwp5/IrwAAAABJRU5ErkJggg==",
				],
				[
					"image/webp",
					"UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=",
				],
			] as const) {
				const data = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
				const body = new FormData();
				body.append("files[]", new File([data], "original", { type: mime }));
				const json = mime === "image/png";
				const added = await send(sql, sourceBlobs, "/item/1/attachments", {
					...(json ? jsonPost : post),
					body,
				});
				if (json) {
					expect(added.status).toBe(200);
					expect(JSON.parse(new TextDecoder().decode(added.body))).toEqual({ ok: true, added: 1, count: 2 });
				} else {
					expect(added.status).toBe(303);
					expect(added.headers.get("location")).toBe("/item/1#attachments");
				}
				const [row] = await sql.all({ sql: "SELECT id FROM item_attachments WHERE mime=?", params: [mime] });
				const path = `/attachment/${row?.id}`;
				imageAttachments.set(path, data);
				const got = await send(sql, sourceBlobs, path, { cookie: admin });
				expect(got.body).toEqual(data);
				expect(got.headers.get("content-type")).toBe(mime);
			}
			await sql.batch([
				{
					sql: "INSERT OR REPLACE INTO settings(name,value,updated_at) VALUES('attach_types','\"pdf\"',CURRENT_TIMESTAMP)",
				},
			]);
			const beforePdf = await sourceBlobs.list();
			const rowsBefore = await sql.all({ sql: "SELECT id FROM item_attachments ORDER BY id" });
			expect(
				(await send(sql, sourceBlobs, "/item/1/attachments", { ...post, body: attachments })).status,
			).toBe(415);
			const pdfBody = (text: string) => {
				const body = new FormData();
				body.append("files[]", new File([text], "receipt.pdf", { type: "application/pdf" }));
				return body;
			};
			for (const bad of [
				"%PDF-1.4",
				passiveDocument.replace("/Pages 2", "/Forms 2"),
				passiveDocument.replace("/Catalog", "/OpenAction"),
				passiveDocument.replace("0000000009", "0000000010"),
				passiveDocument + "trailing",
			]) {
				expect(
					(await send(sql, sourceBlobs, "/item/1/attachments", { ...post, body: pdfBody(bad) })).status,
				).toBe(422);
			}
			expect(await sourceBlobs.list()).toEqual(beforePdf);
			expect(await sql.all({ sql: "SELECT id FROM item_attachments ORDER BY id" })).toEqual(rowsBefore);
			expect(
				(await send(sql, sourceBlobs, "/item/1/attachments", { ...post, body: pdfBody(passiveDocument) }))
					.status,
			).toBe(303);
			const [pdfRow] = await sql.all({ sql: "SELECT id FROM item_attachments WHERE mime='application/pdf'" });
			const pdfPath = `/attachment/${pdfRow?.id}`;
			expect(
				await sql.all({
					sql: "SELECT details FROM activity WHERE action='attachment' AND details LIKE '%receipt.pdf%'",
				}),
			).toEqual([{ details: JSON.stringify({ change: "added", file: "receipt.pdf" }) }]);
			await sql.batch([
				{ sql: "UPDATE settings SET value=? WHERE name='attach_types'", params: [JSON.stringify("images")] },
			]);
			expect(
				(await send(sql, sourceBlobs, "/item/1/attachments", { ...post, body: pdfBody(passiveDocument) }))
					.status,
			).toBe(415);
			const pdfBytes = new TextEncoder().encode(passiveDocument);
			expect((await send(sql, sourceBlobs, pdfPath, { cookie: admin })).body).toEqual(pdfBytes);
			const download = `/attachment/${attached?.id}`;
			const att = await send(sql, sourceBlobs, download, { cookie: admin });
			expect(att.headers.get("content-disposition")).toBe(
				`attachment; filename="_ notes.jpg"; filename*=UTF-8''%E8%B3%87%E6%96%99%20notes.jpg`,
			);
			expect(att.headers.get("content-security-policy")).toContain("sandbox");
			expect(att.body).toEqual(bytes);
			const target = driver === "d1" ? new D1Sql(env.RESTORE_DB) : fresh();
			const targetBlobs =
				driver === "d1" ? new R2Blobs(env.RESTORE_BLOBS, INSTALLATION_ID) : new MemoryBlobs();
			expect(await targetBlobs.list()).toEqual([]);
			await runMigrations(target);
			await seedUsers(target);
			const targetCookie = await sessionCookie(target);
			expect((await send(target, targetBlobs, download, { cookie: targetCookie })).status).toBe(404);
			const chunks: Uint8Array<ArrayBuffer>[] = [];
			const backup = new Backups({
				sql,
				blobs: sourceBlobs,
				originals: null,
				config: loadConfig(env),
				clock: systemClock,
				driver,
			});
			await backup.create(async (part) => {
				chunks.push(new Uint8Array(part));
			});
			const archive = new Uint8Array(await new Blob(chunks).arrayBuffer());
			await restore(
				{ size: archive.length, read: async (at, len) => archive.subarray(at, at + len) },
				{
					sql: target,
					media: { data: targetBlobs, originals: null },
					known: KNOWN_VERSIONS,
					columns: (t) => columnsOf(target, t),
					settings: settingsFor(target, () => null),
				},
				{ settings: false, sha256: await sha256(archive) },
			);
			for (const [path, original] of imageAttachments) {
				const restored = await send(target, targetBlobs, path, { cookie: targetCookie });
				expect(restored.status).toBe(200);
				expect(restored.body).toEqual(original);
			}
			expect((await send(target, targetBlobs, pdfPath, { cookie: targetCookie })).body).toEqual(pdfBytes);
			expect((await send(target, targetBlobs, download, { cookie: targetCookie })).body).toEqual(bytes);
			for (const [i, row] of saved.entries()) {
				await photoKeys(targetBlobs, String(row.file), i === 0 ? bytes : other);
				expect(
					(await send(target, targetBlobs, `/media/full/${row.file}`, { cookie: targetCookie })).body,
				).toEqual(new Uint8Array((await sourceBlobs.get("images/" + row.file)) as ArrayBuffer));
			}
			expect((await send(sql, sourceBlobs, `/item/2/attachments/${attached?.id}/delete`, post)).status).toBe(
				404,
			);
			await sql.batch([
				{
					sql: "CREATE TRIGGER refuse_history BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT,'history rollback test'); END",
				},
			]);
			try {
				await expect(
					send(sql, sourceBlobs, `/item/1/attachments/${attached?.id}/delete`, jsonPost),
				).rejects.toThrow(/history rollback test/);
			} finally {
				await sql.batch([{ sql: "DROP TRIGGER refuse_history" }]);
			}
			expect((await send(sql, sourceBlobs, download, { cookie: admin })).body).toEqual(bytes);
			const removed = await send(sql, sourceBlobs, `/item/1/attachments/${attached?.id}/delete`, jsonPost);
			expect(removed.status).toBe(200);
			expect(JSON.parse(new TextDecoder().decode(removed.body))).toEqual({ ok: true, count: 3 });
			expect(
				await sql.all({ sql: "SELECT id FROM item_attachments WHERE id=?", params: [attached?.id] }),
			).toEqual([]);
			expect(
				await sql.all({
					sql: "SELECT item_id,item_name,details FROM activity WHERE action='attachment' AND details LIKE '%removed%'",
				}),
			).toEqual([
				{
					item_id: 1,
					item_name: "photo",
					details: JSON.stringify({ change: "removed", file: "資料 notes.jpg" }),
				},
			]);
			const htmlRemove = await send(sql, sourceBlobs, `/item/1/attachments/${pdfRow?.id}/delete`, post);
			expect(htmlRemove.status).toBe(303);
			expect(htmlRemove.headers.get("location")).toBe("/item/1#attachments");
			expect((await send(sql, sourceBlobs, download, { cookie: admin })).status).toBe(404);
			expect(await sourceBlobs.head(`files/${attached?.file}`)).toBeNull();
			// Source deletion must not affect the restored metadata or its private bucket.
			expect((await send(target, targetBlobs, download, { cookie: targetCookie })).body).toEqual(bytes);
			expect((await send(sql, sourceBlobs, `/item/1/photos/${saved[0]?.id}/delete`, post)).status).toBe(303);
			expect((await send(sql, sourceBlobs, `/media/full/${saved[0]?.file}`, { cookie: admin })).status).toBe(
				404,
			);
			expect(await rows()).toEqual([{ ...saved[1], position: 0 }]);
			expect(await sql.all({ sql: "SELECT image FROM items WHERE id=1" })).toEqual([
				{ image: saved[1]?.file },
			]);
		},
		// Each case boots a second installation and restores a full backup before checking deletion.
		30_000,
	);
	it("deleting photo rows keeps bytes needed by another item or a pending undo", async () => {
		const name = "7".repeat(32) + ".jpg";
		await blobs.put(`images/${name}`, jpeg);
		for (const id of [1, 2])
			await sql.batch([
				{
					sql: "INSERT INTO items(id,name,image,created_at,updated_at) VALUES(?,'copy',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
					params: [id, name],
				},
				{
					sql: "INSERT INTO item_photos(id,item_id,file,position,created_at) VALUES(?,?,?,0,CURRENT_TIMESTAMP)",
					params: [id, id, name],
				},
			]);
		const del = (id: number) =>
			send(sql, blobs, `/item/${id}/photos/${id}/delete`, {
				method: "POST",
				cookie: admin,
				headers: { "x-csrf-token": CSRF },
			});
		expect((await del(1)).status).toBe(303);
		expect(await blobs.get(`images/${name}`)).toEqual(jpeg.buffer);
		await sql.batch([
			{
				sql: "INSERT INTO undo_tokens VALUES(?,'delete','item','[]',?,CURRENT_TIMESTAMP,datetime('now','+1 hour'))",
				params: ["8".repeat(32), JSON.stringify([["photo", name]])],
			},
		]);
		expect((await del(2)).status).toBe(303);
		expect(await sql.all({ sql: "SELECT id FROM item_photos" })).toEqual([]);
		expect(await blobs.get(`images/${name}`)).toEqual(jpeg.buffer);
	});
	it("/save remove_image promotes the next cover and releases only unreferenced bytes (D1/R2)", async () => {
		const db = new D1Sql(env.DB);
		await runMigrations(db);
		await seedUsers(db);
		const store = new R2Blobs(env.BLOBS, INSTALLATION_ID);
		const cookie = await sessionCookie(db);
		const names = ["a", "b", "c"].map((c) => c.repeat(32) + ".jpg");
		const bytes = names.map((_, i) => Uint8Array.of(255, 216, 255, 254, 0, 3, 65 + i, ...jpeg.slice(2)));
		const [free, shared, undo] = names as [string, string, string];
		await db.batch([
			{
				sql: "INSERT INTO items(id,name,image,created_at,updated_at) VALUES(81,'Album',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),(82,'Copy',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
				params: [free, shared],
			},
			{
				sql: "INSERT INTO item_photos(item_id,file,position,created_at) VALUES(81,?,0,CURRENT_TIMESTAMP),(81,?,1,CURRENT_TIMESTAMP),(81,?,2,CURRENT_TIMESTAMP),(82,?,0,CURRENT_TIMESTAMP)",
				params: [free, shared, undo, shared],
			},
			{
				sql: "INSERT INTO undo_tokens VALUES(?,'delete','item','[]',?,CURRENT_TIMESTAMP,datetime('now','+1 hour'))",
				params: ["8".repeat(32), JSON.stringify([["photo", undo]])],
			},
		]);
		for (const [i, original] of bytes.entries()) await store.put(`images/${names[i]}`, original);
		for (let i = 0; i < names.length; i++) {
			const body = new FormData();
			body.set("id", "81");
			body.set("name", "Album");
			body.set("remove_image", "1");
			const res = await send(db, store, "/save", {
				method: "POST",
				cookie,
				headers: { "x-csrf-token": CSRF },
				body,
			});
			expect(res.status).toBe(303);
			const remaining = names.slice(i + 1);
			expect(await db.all({ sql: "SELECT image FROM items WHERE id=81" })).toEqual([
				{ image: remaining[0] ?? null },
			]);
			expect(
				await db.all({ sql: "SELECT file,position FROM item_photos WHERE item_id=81 ORDER BY position" }),
			).toEqual(remaining.map((file, position) => ({ file, position })));
			expect(await store.get(`images/${free}`)).toBeNull();
			expect(await store.get(`images/${shared}`)).toEqual(bytes[1]?.buffer);
			expect(await store.get(`images/${undo}`)).toEqual(bytes[2]?.buffer);
		}
	});
	it("/save commits a JPEG original and rolls back a failed cover replacement (D1/R2)", async () => {
		const db = new D1Sql(env.DB);
		await runMigrations(db);
		await seedUsers(db);
		const store = new R2Blobs(env.BLOBS, INSTALLATION_ID);
		const cookie = await sessionCookie(db);
		const other = Uint8Array.of(255, 216, 255, 254, 0, 3, 65, ...jpeg.slice(2));
		const save = (name: string, id?: number) => {
			const body = new FormData();
			body.append("name", name);
			if (id) body.append("id", String(id));
			body.append("photo", new File([id ? other : jpeg], "original.jpg", { type: "image/jpeg" }));
			return send(db, store, "/save", { method: "POST", cookie, headers: { "x-csrf-token": CSRF }, body });
		};
		const keys = await store.list();
		const created = await save("Original");
		expect(created.status).toBe(303);
		const [item] = await db.all({ sql: "SELECT * FROM items WHERE name='Original'" });
		const id = Number(item?.id);
		const image = String(item?.image);
		expect(created.headers.get("location")).toBe(`/?saved=${id}`);
		const rows = () => db.all({ sql: "SELECT * FROM item_photos WHERE item_id=?", params: [id] });
		const before = await rows();
		expect(before).toMatchObject([{ file: image, position: 0 }]);
		const checkBytes = async () => {
			expect((await store.list()).sort()).toEqual([...keys, ...(await photoKeys(store, image, jpeg))].sort());
			const download = await send(db, store, `/media/full/${image}`, { cookie });
			expect(download.status).toBe(200);
			expect(download.body).toEqual(new Uint8Array((await store.get("images/" + image)) as ArrayBuffer));
		};
		await checkBytes();
		await db.batch([
			{
				sql: "CREATE TRIGGER reject_cover BEFORE INSERT ON item_photos BEGIN SELECT RAISE(ABORT,'cover rollback test'); END",
			},
		]);
		try {
			await expect(save("Replacement", id)).rejects.toThrow(/cover rollback test/);
		} finally {
			await db.batch([{ sql: "DROP TRIGGER reject_cover" }]);
		}
		expect(await db.all({ sql: "SELECT * FROM items WHERE id=?", params: [id] })).toEqual([item]);
		expect(await rows()).toEqual(before);
		await checkBytes();
		expect((await save("Replacement", id)).status).toBe(303);
		const after = await rows();
		expect(after).toHaveLength(1);
		const replacement = String(after[0]?.file);
		expect(replacement).not.toBe(image);
		expect(await db.all({ sql: "SELECT name,image FROM items WHERE id=?", params: [id] })).toEqual([
			{ name: "Replacement", image: replacement },
		]);
		expect((await store.list()).sort()).toEqual(
			[...keys, ...(await photoKeys(store, replacement, other))].sort(),
		);
		expect((await send(db, store, `/media/full/${replacement}`, { cookie })).body).toEqual(
			new Uint8Array((await store.get("images/" + replacement)) as ArrayBuffer),
		);
	});
	it("cleans up R2 after plan refusal on cover and extra photo writes", async () => {
		const db = new D1Sql(env.DB);
		await runMigrations(db);
		await seedUsers(db);
		const cookie = await sessionCookie(db);
		const store = new R2Blobs(env.BLOBS, INSTALLATION_ID);
		await db.batch([
			{
				sql: "INSERT INTO items(id,name,created_at,updated_at) VALUES(99,'already here',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
			},
		]);
		const keys = await store.list();
		await installQuotas(db, { photos: { hard: 0 } });
		try {
			for (const path of ["/save", "/item/99/photos"]) {
				const body = new FormData();
				body.set("name", "blocked cover");
				body.append("photo", new File([jpeg], "photo.jpg", { type: "image/jpeg" }));
				const response = await send(db, store, path, {
					method: "POST",
					cookie,
					headers: { "x-csrf-token": CSRF, Accept: "application/json" },
					body,
				});
				expect(response.status).toBe(422);
				expect(new TextDecoder().decode(response.body)).toContain("Your plan allows 0 photos.");
				expect(await store.list()).toEqual(keys);
				expect(await db.all({ sql: "SELECT id FROM items WHERE name='blocked cover'" })).toEqual([]);
			}
		} finally {
			await installQuotas(db, {});
		}
	}, 30000);
	it("concurrent photo adds share the last slot without stray originals (D1/R2)", async () => {
		const db = new D1Sql(env.DB);
		await runMigrations(db);
		await seedUsers(db);
		const cookie = await sessionCookie(db);
		const store = new R2Blobs(env.BLOBS, INSTALLATION_ID);
		await db.batch([
			{
				sql: "INSERT INTO items(id,name,created_at,updated_at) VALUES(77,'race',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
			},
			{
				sql: `INSERT OR REPLACE INTO settings(name,value,updated_at) VALUES('max_photos','4',CURRENT_TIMESTAMP)`,
			},
		]);
		const priorKeys = await store.list();
		const post = { method: "POST", cookie, headers: { "x-csrf-token": CSRF } };
		const add = (fetch = false) => {
			const body = new FormData();
			body.append("photo", new File([jpeg], "race.jpg", { type: "image/jpeg" }));
			return send(db, store, "/item/77/photos", {
				...post,
				body,
				headers: { ...post.headers, ...(fetch ? { "X-Requested-With": "fetch" } : {}) },
			});
		};
		for (let i = 0; i < 3; i++) expect((await add()).headers.get("location")).toBe(`/item/77?p=${i}#photos`);
		for (let round = 0; round < 4; round++) {
			const responses = await Promise.all(Array.from({ length: 4 }, () => add(true)));
			expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
			for (const r of responses) {
				const answer = JSON.parse(new TextDecoder().decode(r.body));
				if (r.status === 200) expect(answer).toEqual({ ok: true, added: 1, count: 4 });
				else {
					expect([400, 422]).toContain(r.status);
					expect(answer.error).toBe("An item can have at most 4 photos.");
				}
			}
			const rows = await db.all({
				sql: "SELECT id,file,position FROM item_photos WHERE item_id=77 ORDER BY position",
			});
			expect(rows.map((r) => r.position)).toEqual([0, 1, 2, 3]);
			expect((await store.list()).sort()).toEqual(
				[
					...priorKeys,
					...(await Promise.all(rows.map((r) => photoKeys(store, String(r.file), jpeg)))).flat(),
				].sort(),
			);
			expect((await send(db, store, `/item/77/photos/${rows[3]?.id}/delete`, post)).status).toBe(303);
		}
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

describe("the header set in both directions (D406)", () => {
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

	/** One captured answer replayed exactly as the capture made it — the signed-out one without a session. */
	const answerFor = async (answer: CapturedAnswer): Promise<Routed> =>
		send(sql, blobs, answer.request.path, {
			method: answer.request.method,
			...(answer.state === "signedOut" ? { cookie: `${CONSENT_COOKIE}=v1` } : { cookie: admin }),
			headers: answer.request.sent,
		});

	it("sends every header the capture recorded and no header it did not", async () => {
		// A name added here without a recorded reason is how D406 would reopen.
		expect(ALLOWED_EXTRA_HEADERS).toEqual([]);
		const problems: string[] = [];
		for (const answer of ANSWERS) {
			const got = await answerFor(answer);
			const delta = headerDelta(got.headers, answer);
			const label = `${answer.state} ${answer.response.status}`;
			for (const name of delta.extra) {
				problems.push(`${label}: extra ${name}: ${got.headers.get(name) ?? ""}`);
			}
			for (const name of delta.missing) {
				problems.push(`${label}: missing ${name}`);
			}
		}
		expect(problems).toEqual([]);
		// 29 answers read, so an empty comparison cannot pass by never running.
		expect(ANSWERS.length).toBe(29);
	});

	it("a bodiless answer carries neither Content-Type nor Content-Length", async () => {
		const bodiless = ANSWERS.filter((answer) => BODILESS.includes(answer.response.status));
		// The expectation is the capture's, not v3's code: these are the answers where it sends neither.
		expect(bodiless.map((answer) => answer.state).sort()).toEqual(BODILESS_STATES);
		for (const answer of bodiless) {
			expect(Object.keys(answer.response.headers), answer.state).not.toContain("content-type");
			expect(Object.keys(answer.response.headers), answer.state).not.toContain("content-length");
			const got = await answerFor(answer);
			expect(got.status, answer.state).toBe(answer.response.status);
			expect(got.headers.get("content-type"), answer.state).toBeNull();
			expect(got.headers.get("content-length"), answer.state).toBeNull();
			expect(got.body.length, answer.state).toBe(0);
		}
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
