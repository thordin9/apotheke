// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `GET /api/v1/backups` and `GET /api/v1/backups/{id}` (plan §5 Phase 5 S1, D210): v3's answers,
// replayed against `test/fixtures/php-backups.json` — captured over HTTP from a migrated and seeded
// install whose backups v3's own `StoredBackups::store()` made — and against
// `tests/Modules/Backup/StoredBackupsTest.php` for the rules no capture can show (a manifest that
// must not be read, a part that is gone).
//
// The oracle is one file, and it is the stronger kind: the ids, the sizes, the sha256s and the bytes
// are v3's, so the list and the download are compared **byte for byte**, not field by field. The one
// place this file cannot do that is the 410 — see the case, and the delta it names.
//
// Four of v3's thirteen methods in that file are what this slice can carry, one case each:
//
//   :69  testTheManifestListsEveryPartUnderTheBackupsFolder → "a manifest lists every part, under its
//        own folder" (the store's output v3 wrote, not a `store()` call: that is S2)
//   :177 testAManifestWithAWrongPartListIsNotRead           → "a manifest whose part list does not
//        describe its parts is not read"
//   :219 testABackupIsKeptInPartsAndReadBackWhole           → "a backup is kept in parts and read
//        back whole" — both halves now that `store()` has landed (S2)
//   :477 testTheListAndDownloadNeedTheBackupPermission      → "the list and the download need the
//        backup permission" (this method drives the two API routes and has no page in it)
//
// Eight of the thirteen methods have evidence between this file and `test/backup-writer.spec.ts`:
// `:69`, `:177`, `:219` and `:477` here, and `:114`, `:146`, `:248` and `:267` there. The five that
// do not are `:320`, `:344` and `:367` (restore, S3) and `:433` and `:461` (the `/backup` page, S6).
// The row stays `scheduled`: `ported` means every method the row counts has evidence (D182).

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { permsJson, ROLE_DEFAULTS } from "../../src/auth/permissions";
import { manifestKey, partKey, StoredBackups } from "../../src/backup/stored";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import type { Sql } from "../../src/db/sql";
import { type RouterConfig, routeRequest } from "../../src/http/router";
import { INSTALLATION_ID, R2Blobs } from "../../src/platform/blobs";
import { loadConfig } from "../../src/platform/config";
import { hashPassword } from "../../src/platform/passwords";
import { CONSENT_COOKIE } from "../../src/session/consent";
import { newToken } from "../../src/session/csrf";
import { sessionEpoch } from "../../src/session/epoch";
import { openSession } from "../../src/session/request";
import { writeSession } from "../../src/session/store";
import fixture from "../fixtures/php-backups.json";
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

/** The installation prefix `R2Blobs` applies, spelled once: the fixture is seeded through it. */
const PREFIX = `installations/${INSTALLATION_ID}/`;

interface StoredBackup {
	readonly id: string;
	readonly manifest: Record<string, unknown> & {
		readonly parts: number;
		readonly size: number;
		readonly sha256: string;
		readonly files: ReadonlyArray<{ readonly key: string; readonly size: number; readonly sha256: string }>;
	};
	readonly manifestText: string;
	readonly parts: readonly string[];
}

interface Answer {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly body?: string;
	readonly bodyBase64?: string;
	readonly curlExit?: number;
}

const STORED = fixture.states.stored as unknown as {
	readonly backups: readonly StoredBackup[];
	readonly crafted: ReadonlyArray<{ readonly id: string; readonly why: string }>;
};

const ANSWERS = fixture.answers as unknown as ReadonlyArray<{
	readonly name: string;
	readonly request: { readonly method: string; readonly path: string };
	readonly response: Answer;
}>;

type AnswerRecord = (typeof ANSWERS)[number];

const answerRecord = (name: string): AnswerRecord => {
	const found = ANSWERS.find((a) => a.name === name);
	if (found === undefined) {
		throw new Error(`no captured answer ${name}`);
	}
	return found;
};

const answer = (name: string): Answer => answerRecord(name).response;

/** The one-part pre-restore backup, and the four-part export: v3's own order is newest first. */
const ONE = STORED.backups.find((b) => b.manifest.parts === 1) as StoredBackup;
const MANY = STORED.backups.find((b) => b.manifest.parts > 1) as StoredBackup;

const bytesOf = (base64: string): Uint8Array => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

const store = (): StoredBackups => new StoredBackups(new R2Blobs(env.BLOBS, INSTALLATION_ID), 5);

/** Every object under `backups/`, deleted: the bucket outlives one test. */
const clearBucket = async (): Promise<void> => {
	for (const object of (await env.BLOBS.list({ prefix: `${PREFIX}backups/` })).objects) {
		await env.BLOBS.delete(object.key);
	}
};

/** The fixture's two backups, written as v3 wrote them: the manifest, then its parts. */
const seedBucket = async (): Promise<void> => {
	for (const backup of STORED.backups) {
		await env.BLOBS.put(`${PREFIX}${manifestKey(backup.id)}`, backup.manifestText);
		for (const [i, part] of backup.parts.entries()) {
			await env.BLOBS.put(`${PREFIX}${partKey(backup.id, i + 1)}`, bytesOf(part));
		}
	}
};

const putManifest = async (id: string, document: unknown): Promise<void> => {
	await env.BLOBS.put(`${PREFIX}${manifestKey(id)}`, JSON.stringify(document));
};

let n = 0;
const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p5-backups-api-${n}`)) as unknown as InstallationStub,
	);
};

/** Sign-in on, the built-in roles, an admin, and `desk`: `view` and `restore-only`, no `backup`. */
const seedUsers = async (sql: Sql): Promise<void> => {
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
	const roles: ReadonlyArray<readonly [string, string, readonly string[]]> = [
		...ROLE_DEFAULTS,
		["desk", "Desk", ["view", "restore-only"]],
	];
	await sql.batch(
		roles.map(([key, name, perms]) => ({
			sql: "INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES (?,?,?,?,'2026-01-01 00:00:00')",
			params: [key, name, permsJson(perms), ROLE_DEFAULTS.some(([k]) => k === key) ? 1 : 0],
		})),
	);
	const hash = await hashPassword(PASSWORD);
	await sql.batch(
		[
			["admin", "admin"],
			["desk", "desk"],
			["vera", "viewer"],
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
	readonly text: string;
}

const send = async (
	sql: Sql,
	path: string,
	init: { readonly cookie?: string; readonly config?: RouterConfig } = {},
): Promise<Routed> => {
	const headers = new Headers();
	if (init.cookie !== undefined) {
		headers.set("cookie", init.cookie);
	}
	const request = new Request(`http://localhost${path}`, { method: "GET", headers });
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

const problemBody = (status: number, title: string, detail: string, code: string): string =>
	JSON.stringify({ type: "about:blank", title, status, detail, code });

describe("GET /api/v1/backups and /api/v1/backups/{id}", () => {
	let sql: Sql;

	beforeEach(async () => {
		sql = fresh();
		await seedUsers(sql);
		await clearBucket();
	});

	it("a manifest lists every part, under its own folder", async () => {
		// v3 `:69`: the manifest lists every part relative to the backup's folder, with its size and
		// sha256, the sizes adding up to the backup's own — and nothing else was written there.
		await seedBucket();

		for (const backup of [ONE, MANY]) {
			const read = await store().get(backup.id);
			expect(read).not.toBeNull();
			// The fixture's manifest is the file v3 wrote: same keys, same order, same values.
			expect(JSON.stringify(read)).toBe(JSON.stringify(backup.manifest));

			const files = backup.manifest.files;
			expect(files.length).toBe(backup.manifest.parts);
			let total = 0;
			for (const [i, file] of files.entries()) {
				expect(file.key).toBe(`part-${String(i + 1).padStart(5, "0")}`);
				const stored = await env.BLOBS.get(`${PREFIX}${partKey(backup.id, i + 1)}`);
				expect(stored).not.toBeNull();
				const bytes = new Uint8Array(await (stored as R2ObjectBody).arrayBuffer());
				expect([bytes.byteLength, await sha256Of(bytes)]).toEqual([file.size, file.sha256]);
				total += file.size;
			}
			expect(total).toBe(backup.manifest.size);

			// Every object under the folder is the manifest or one of the parts: no strays.
			const keys = (await env.BLOBS.list({ prefix: `${PREFIX}backups/${backup.id}/` })).objects.map((o) =>
				o.key.slice(`${PREFIX}backups/${backup.id}/`.length),
			);
			expect(keys.sort()).toEqual(["manifest.json", ...files.map((f) => f.key)].sort());
		}
	});

	it("a manifest whose part list does not describe its parts is not read", async () => {
		// v3 `:177`, every variant it lists: a key that escapes the folder, an absolute key, the full
		// key, another part's name, a size that does not add up, a digest that is not lowercase hex,
		// a list that is short, one that is not a list and one that is not an array — plus the three
		// field rules `get()` states but that test does not reach (`:143`: the id, and integer `size`
		// and `parts` with `parts` at least one). A manifest from before v3 wrote part lists is read.
		await seedBucket();
		const real = JSON.parse(ONE.manifestText) as {
			size: number;
			files: Array<{ key: string; size: number; sha256: string }>;
			[id: string]: unknown;
		};
		const first = real.files[0] as { key: string; size: number; sha256: string };
		const variants: Record<string, unknown> = {
			parent: { ...real, files: [{ ...first, key: "../part-00001" }] },
			absolute: { ...real, files: [{ ...first, key: `/${"backups"}/${ONE.id}/part-00001` }] },
			"full key": { ...real, files: [{ ...first, key: `backups/${ONE.id}/part-00001` }] },
			"other name": { ...real, files: [{ ...first, key: "part-00002" }] },
			grown: { ...real, files: [{ ...first, size: first.size + 1 }] },
			sha256: { ...real, files: [{ ...first, sha256: first.sha256.toUpperCase() }] },
			"not a list": { ...real, files: { a: first } },
			"not an array": { ...real, files: "part-00001" },
			// The three field rules `get()` also names: `id` must be the folder it was read from,
			// `size` and `parts` must be integers, and `parts` at least one.
			id: { ...real, id: MANY.id },
			size: { ...real, size: String(ONE.manifest.size) },
			// `parts` and `size` together, because either rule alone can be satisfied by a document
			// the other one refuses: no parts, and nothing for them to add up to.
			parts: { ...real, parts: 0, size: 0, files: [] },
			// `json_decode($raw, true, 5)`: a fifth level of containers is a JsonException, so a
			// manifest that nests deeper is not read even though `JSON.parse` would take it.
			depth: { ...real, extra: { a: { b: { c: { d: 1 } } } } },
		};
		const admin = await signedIn(sql, "admin");
		for (const [what, document] of Object.entries(variants)) {
			await putManifest(ONE.id, document);
			expect([what, await store().get(ONE.id)]).toEqual([what, null]);
			const refusal = await send(sql, `/api/v1/backups/${ONE.id}`, { cookie: admin });
			expect([what, refusal.status, refusal.text]).toEqual([
				what,
				404,
				answer("download_missing").body as string,
			]);
		}
		// A manifest `get()` refuses is a backup `all()` does not list — v3's `if ($m !== null)` — so
		// the list loses that entry and keeps the other one.
		const listed = await send(sql, "/api/v1/backups", { cookie: admin });
		expect((JSON.parse(listed.text) as { backups: Array<{ id: string }> }).backups.map((b) => b.id)).toEqual([
			MANY.id,
		]);

		// A manifest with no `files` at all is a backup from before v3 wrote them: read, with `files`
		// null, and its bytes still describe a whole zip whose digest is the manifest's.
		const old = { ...JSON.parse(ONE.manifestText) } as Record<string, unknown>;
		delete old.files;
		await putManifest(ONE.id, old);
		const read = await store().get(ONE.id);
		expect(read).not.toBeNull();
		const older = read as NonNullable<typeof read>;
		expect(older.files).toBeNull();
		expect(await sha256Of(join(await store().bytes(older)))).toBe(older.sha256);

		// And back to the manifest v3 wrote, which reads as it did.
		await putManifest(ONE.id, JSON.parse(ONE.manifestText));
		expect(JSON.stringify(await store().get(ONE.id))).toBe(JSON.stringify(ONE.manifest));
	});

	it("a backup is kept in parts and read back whole", async () => {
		// v3 `:219`'s read half: several parts, newest first, the zip assembled from them is exactly
		// the size and the sha256 the manifest names, and the list advertises the same numbers.
		await seedBucket();
		expect(MANY.manifest.parts).toBeGreaterThan(1);

		const manifest = await store().get(MANY.id);
		expect(manifest).not.toBeNull();
		const parts = await store().bytes(manifest as NonNullable<typeof manifest>);
		const zip = join(parts);
		expect([zip.byteLength, await sha256Of(zip)]).toEqual([MANY.manifest.size, MANY.manifest.sha256]);
		// It is a zip: v3's archive of the catalogue. What is *inside* it is S2's subject, not this
		// slice's, so the signature is what is asserted here.
		expect(Array.from(zip.subarray(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);

		const all = await store().all();
		expect(all.map((m) => m.id)).toEqual([MANY.id, ONE.id]);

		const admin = await signedIn(sql, "admin");
		const download = await send(sql, `/api/v1/backups/${MANY.id}`, { cookie: admin });
		expect(download.status).toBe(200);
		const captured = answer("download_b");
		expect(download.body).toEqual(bytesOf(captured.bodyBase64 as string));
		expect(download.body).toEqual(zip);
		for (const [name, value] of Object.entries(captured.headers)) {
			expect([name, download.headers.get(name)]).toEqual([name, value]);
		}
	});

	it("the list and the download need the backup permission", async () => {
		// v3 `:477`: a guest is refused sign-in, a role with `restore-only` is refused by name, and
		// `backup` is what the two routes ask for. Then the answers themselves, byte for byte.
		await seedBucket();
		const paths = ["/api/v1/backups", `/api/v1/backups/${ONE.id}`];

		for (const path of paths) {
			const guest = await send(sql, path);
			expect([path, guest.status, guest.text]).toEqual([path, 401, answer("list_guest").body as string]);
		}

		const desk = await signedIn(sql, "desk");
		for (const path of paths) {
			const refused = await send(sql, path, { cookie: desk });
			expect([path, refused.status, refused.text]).toEqual([path, 403, answer("list_desk").body as string]);
		}

		const listed = await send(sql, "/api/v1/backups", { cookie: await signedIn(sql, "admin") });
		expect(listed.status).toBe(200);
		expect(listed.text).toBe(answer("list_stored").body as string);
		expect(listed.headers.get("content-type")).toBe(answer("list_stored").headers["content-type"]);
		expect(listed.headers.get("cache-control")).toBe("no-store");

		// The viewer's role carries `backup` on a new install, so a viewer downloads and lists.
		const viewer = await signedIn(sql, "vera");
		expect((await send(sql, "/api/v1/backups", { cookie: viewer })).status).toBe(200);

		const missing = await send(sql, "/api/v1/backups/20200101-000000-000000", {
			cookie: await signedIn(sql, "admin"),
		});
		expect([missing.status, missing.text]).toEqual([404, answer("download_missing").body as string]);

		// Nothing stored at all: v3's own empty answer, in v3's own bytes.
		await clearBucket();
		const empty = await send(sql, "/api/v1/backups", { cookie: await signedIn(sql, "admin") });
		expect([empty.status, empty.text]).toEqual([200, answer("list_empty").body as string]);
		expect(empty.text).toBe('{"backups":[],"keep":5}');
	});

	it("a backup whose part is gone answers v3's 410, and the delta that makes possible", async () => {
		// v3 names the status itself: `bytes()` throws `UserError('This backup is no longer complete.',
		// 410)`. The capture shows what v3 could actually deliver: status 410, `Content-Length: 1550`
		// and **920 bytes of the zip** — the stream had already started, so the exception's status
		// reached the client but the body is the part that was written before it. v4 assembles the
		// parts first (true streaming is S6's, D210), so the same condition is a clean problem+json
		// with v3's own sentence. Recorded here rather than smoothed over: the status matches v3, the
		// body is deliberately not v3's.
		await seedBucket();
		const capturedRecord = answerRecord("download_incomplete");
		const captured = capturedRecord.response;
		expect(captured.status).toBe(410);
		expect(captured.headers["content-length"]).toBe(String(MANY.manifest.size));
		expect(captured.bodyBase64).toBeDefined();
		expect(bytesOf(captured.bodyBase64 as string).byteLength).toBeLessThan(MANY.manifest.size);
		// curl 18: "transfer closed with … bytes remaining to read" — the headers promised 1550 bytes
		// and v3 sent 920 of them.
		expect((capturedRecord as { curlExit?: number }).curlExit).toBe(18);

		await env.BLOBS.delete(`${PREFIX}${partKey(MANY.id, 3)}`);
		expect(await store().get(MANY.id)).not.toBeNull();

		const refused = await send(sql, `/api/v1/backups/${MANY.id}`, { cookie: await signedIn(sql, "admin") });
		expect(refused.status).toBe(410);
		expect(refused.text).toBe(
			problemBody(410, "Gone", "This backup is no longer complete.", "request.failed"),
		);
		// And the list still lists it: the manifest is intact, only a part is missing.
		const listed = await send(sql, "/api/v1/backups", { cookie: await signedIn(sql, "admin") });
		expect(listed.text).toBe(answer("list_stored").body as string);
	});

	it("`keep` is uploads.restore_keep_backups, clamped 1–50", async () => {
		// `BackupsController::index()` prints `StoredBackups::keep()`, which is the config value and not
		// the number of backups listed. v3 clamps it twice (`ApothekeConfig.php:105`).
		expect(loadConfig({}).uploads.restoreKeepBackups).toBe(5);
		expect(loadConfig({ RESTORE_KEEP_BACKUPS: "3" }).uploads.restoreKeepBackups).toBe(3);
		expect(loadConfig({ RESTORE_KEEP_BACKUPS: "0" }).uploads.restoreKeepBackups).toBe(1);
		expect(loadConfig({ RESTORE_KEEP_BACKUPS: "99" }).uploads.restoreKeepBackups).toBe(50);
		expect(loadConfig({ RESTORE_KEEP_BACKUPS: "" }).uploads.restoreKeepBackups).toBe(5);

		await seedBucket();
		const admin = await signedIn(sql, "admin");
		const other = await send(sql, "/api/v1/backups", {
			cookie: admin,
			config: { ...CONFIG, restoreKeepBackups: 3 },
		});
		expect(JSON.parse(other.text).keep).toBe(3);
		// A configuration that says nothing gets v3's default rather than a wrong number.
		expect(JSON.parse((await send(sql, "/api/v1/backups", { cookie: admin })).text).keep).toBe(5);
	});
});

/** `hash('sha256', $bytes)`, as the manifest's digests are — the runtime's own digest. */
const sha256Of = async (bytes: Uint8Array): Promise<string> => {
	const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
};

const join = (parts: readonly Uint8Array[]): Uint8Array => {
	const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.byteLength;
	}
	return out;
};
