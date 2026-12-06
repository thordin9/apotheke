// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before the
// PHP app was retired.
//
// The media half of the restore (plan §5 Phase 5 S3e, D276) — `restorePhotos()`, `restoreAttachments()`,
// `restoreOriginals()`, `linkOriginals()` and the `created` list `discard()` walks: one case per carried
// method, named after it (`modules/Backup/Restorer.php:1109`, `:1184`, `:1223`, `:1057`, `:968`).
//
// **The oracle is v3's own restore, not a re-implementation.** `php-restore-media.json` holds a real
// archive `Backups::create()` wrote over the files and rows `v4/scripts/restore-media-state.php` laid
// down, the two edits the capture names (`thumbs/<the no-thumbnail photo>` deleted, and two entries
// added to `originals/index.json`), the `Restored:` and `warning:` lines `php bin/restore.php --yes`
// printed, and every media key that restore left in the target's data directory with its sha256. So
// "v4 wrote the same objects" is a comparison against v3's own output, and no sentence here is typed.
//
// **Three differences are named rather than dodged:**
//
//   * **D276, the thumbnail.** `thumbs/<the second photo>` is absent here and present in v3's inventory:
//     v3 had a thumbnail file and the archive's entry was deleted, so v3 *drew* one; this build has no
//     decoder and does not. `drawnByV3` names it, and one warning per restore says how many were not
//     drawn.
//   * **`originals/.htaccess`** is not in v3's inventory either: `LocalStorage` writes that file into
//     every directory it makes, so the capture leaves it out — it is a web server's marker, not a media
//     object, and `Blobs` has no directory to put it in.
//   * **`SETTINGS_NOT_PERMITTED`** is in v4's warnings and not in v3's: the CLI restore may restore the
//     settings (`BackupCli::restore()` passes `$settings = true`), so this capture took v3's other
//     branch. v4 has both since `S3f`; this case pins the one that may not (`settings: false`), and the
//     one that may is pinned by `restore-apply.spec.ts` with an admin's actor. Which actor a **queued**
//     restore imports with — the CLI's nobody, or the requester the job row names — is `S3f-a`'s and is
//     pinned by `test/jobs/restore-actor.spec.ts`.
//
// **The order of the warnings** is v3's — the photos' phase (`:441-447`), the attachments', the camera
// files', then the settings sentence — with D276's one line where the photos finish, which is why it is
// second in the list below.

import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { UserError } from "../../src/auth/users";
import { restore, SETTINGS_NOT_PERMITTED } from "../../src/backup/restore-apply";
import {
	ATTACHMENT_MISMATCH,
	NOT_A_JPEG,
	ORIGINAL_MISSING,
	thumbsNotDrawn,
} from "../../src/backup/restore-media";
import { BUSY } from "../../src/backup/restore-stage";
import type { ZipSource } from "../../src/backup/zip-read";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { runMigrations } from "../../src/db/migration-runner";
import { KNOWN_VERSIONS } from "../../src/db/migrations";
import { type Sql, statement } from "../../src/db/sql";
import { columnsOf } from "../../src/jobs/trigger";
import { loadConfig } from "../../src/platform/config";
import { Secrets } from "../../src/platform/secrets";
import fixture from "../fixtures/php-restore-media.json";
import { MemoryBlobs } from "../helpers/blobs";

const ARCHIVE = new Uint8Array(Buffer.from(fixture.archive.base64, "base64"));

const source = (bytes: Uint8Array): ZipSource => ({
	size: bytes.length,
	read: async (at, length) => bytes.subarray(at, Math.min(at + length, bytes.length)),
});

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
};

/** v3's inventory, minus the two keys v4 has no subject for (`originals/.htaccess`, the drawn thumb). */
const expectedObjects = (): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const [key, sha] of Object.entries(fixture.inventory)) {
		if (fixture.drawnByV3.includes(key)) {
			continue;
		}
		out[key] = sha;
	}
	return out;
};

let n = 0;
const database = async (): Promise<Sql> => {
	n += 1;
	const sql = durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`s3e-media-${n}`)) as unknown as InstallationStub,
	);
	await runMigrations(sql);
	return sql;
};

const run = async (sql: Sql, store: MemoryBlobs): Promise<Awaited<ReturnType<typeof restore>>> =>
	await restore(
		source(ARCHIVE),
		{
			sql,
			known: KNOWN_VERSIONS,
			columns: columnsOf(sql),
			media: { data: store, originals: null },
			// S3f: this archive carries no settings, so nothing imports them — the factory still has to
			// exist, because a restore's dependencies are required, not defaulted.
			settings: async () => ({
				config: loadConfig(env),
				roles: {},
				now: "2026-12-06 03:00:00",
				secrets: Secrets.create(undefined),
				actor: null,
			}),
		},
		{ settings: false, sha256: await sha256Hex(ARCHIVE), by: null },
	);

it("restorePhotos: a photo and its archived thumbnail are copied with v3's bytes", async () => {
	const sql = await database();
	const store = new MemoryBlobs();
	const out = await run(sql, store);
	const expected = expectedObjects();
	for (const name of [
		"images/0123456789abcdef0123456789abcdef.jpg",
		"thumbs/0123456789abcdef0123456789abcdef.jpg",
		"images/fedcba9876543210fedcba9876543210.jpg",
	]) {
		const bytes = store.objects.get(name);
		expect(bytes, name).toBeDefined();
		expect(await sha256Hex(bytes as Uint8Array), name).toBe(expected[name]);
	}
	// v3's count: one per photo that passed the JPEG check, whether or not the object already existed.
	expect(out.photos).toBe(fixture.v3.photos);
	expect(out.photos).toBe(2);
});

it("restorePhotos: a photo that is not a JPEG is skipped with v3's sentence, and not counted", async () => {
	const sql = await database();
	const store = new MemoryBlobs();
	const out = await run(sql, store);
	expect(out.warnings[0]).toBe(NOT_A_JPEG("00112233445566778899aabbccddeeff.jpg"));
	expect(out.warnings[0]).toBe(fixture.v3.warnings[0]);
	// The archive carries the entry; the restore must not copy it.
	expect(store.objects.has("images/00112233445566778899aabbccddeeff.jpg")).toBe(false);
});

it("restorePhotos: a missing thumbnail is not drawn, and one warning says how many", async () => {
	const sql = await database();
	const store = new MemoryBlobs();
	const out = await run(sql, store);
	// D276: v3 drew this one (it is in v3's inventory); this build does not write it at all.
	expect(fixture.drawnByV3).toEqual(["thumbs/fedcba9876543210fedcba9876543210.jpg"]);
	expect(store.objects.has("thumbs/fedcba9876543210fedcba9876543210.jpg")).toBe(false);
	expect(out.warnings.filter((warning) => warning === thumbsNotDrawn(1))).toHaveLength(1);
	expect(thumbsNotDrawn(1)).toBe("1 thumbnail was not drawn: this build has no image decoder.");
	// The photo itself was still restored.
	expect(store.objects.has("images/fedcba9876543210fedcba9876543210.jpg")).toBe(true);
});

it("restoreAttachments: one that matches its name is written, one that does not is skipped", async () => {
	const sql = await database();
	const store = new MemoryBlobs();
	const out = await run(sql, store);
	expect(store.text("files/99887766554433221100ffeeddccbbaa.png")).not.toBeNull();
	expect(store.objects.has("files/11223344556677889900aabbccddeeff.pdf")).toBe(false);
	expect(out.warnings).toContain(ATTACHMENT_MISMATCH("11223344556677889900aabbccddeeff.pdf"));
	expect(ATTACHMENT_MISMATCH("11223344556677889900aabbccddeeff.pdf")).toBe(fixture.v3.warnings[1]);
});

it("restoreOriginals: a kept camera file is restored, and a served name the rows do not name is not", async () => {
	const sql = await database();
	const store = new MemoryBlobs();
	const out = await run(sql, store);
	const base = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg";
	expect(await sha256Hex(store.objects.get(`originals/${base}`) as Uint8Array)).toBe(
		fixture.inventory[`originals/${base}`],
	);
	// The archive carries this one and `index.json` names it, but no photo has that name: `:1245`'s guard.
	const orphan = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.jpg";
	expect(store.objects.has(`originals/${orphan}`)).toBe(false);
	// A served photo whose camera file the archive lacks: v3's sentence, and nothing written.
	expect(out.warnings).toContain(
		ORIGINAL_MISSING("dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd.jpg"),
	);
	expect(out.warnings).toContain(fixture.v3.warnings[2]);
});

it("linkOriginals: the map entry is written after the rows, and only for a pair that was restored", async () => {
	const sql = await database();
	const store = new MemoryBlobs();
	let rowsWhenMapped: number | null = null;
	store.onPut = async (key) => {
		if (key.startsWith("originals/map/") && rowsWhenMapped === null) {
			const rows = await sql.all(statement("SELECT COUNT(*) AS n FROM items"));
			rowsWhenMapped = Number(rows[0]?.n ?? -1);
		}
	};
	await run(sql, store);
	// `:471-472`: the pointer is written after the rows commit, so the item is already there.
	expect(rowsWhenMapped).toBe(1);
	expect(store.text("originals/map/0123456789abcdef0123456789abcdef")).toBe(
		"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg",
	);
	const index = JSON.parse(fixture.index_json) as Record<string, string>;
	expect(store.text("originals/map/0123456789abcdef0123456789abcdef")).toBe(
		index["0123456789abcdef0123456789abcdef.jpg"],
	);
	// The orphan's map is never written: its served name is not a photo.
	expect([...store.objects.keys()].filter((key) => key.startsWith("originals/map/"))).toEqual([
		"originals/map/0123456789abcdef0123456789abcdef",
	]);
});

it("the whole restore answers what v3 answered, and leaves exactly v3's objects", async () => {
	const sql = await database();
	const store = new MemoryBlobs();
	const out = await run(sql, store);
	// v3's three sentences, in v3's order, with D276's line where the photos finish and the settings
	// sentence that the CLI's `$settings = true` does not produce.
	expect(out.warnings).toEqual([
		fixture.v3.warnings[0],
		thumbsNotDrawn(1),
		fixture.v3.warnings[1],
		fixture.v3.warnings[2],
		SETTINGS_NOT_PERMITTED,
	]);
	const expected = expectedObjects();
	const written: Record<string, string> = {};
	for (const [key, bytes] of store.objects) {
		written[key] = await sha256Hex(bytes);
	}
	expect(written).toEqual(expected);
	// v3's row counts, as `Restored: 1 items, …` printed them (the item and the seed's catalogue).
	expect(out.tables.items).toBe(1);
});

it("a restore whose write fails after two objects removes both and keeps the fence until then", async () => {
	const sql = await database();
	const store = new MemoryBlobs({ failAfter: 2 });
	let fenceHeldAtDelete = false;
	store.onDelete = async () => {
		const rows = await sql.all(statement("SELECT 1 AS ok FROM restore_marker WHERE run = 'fence'"));
		fenceHeldAtDelete = rows.length === 1;
	};
	await expect(run(sql, store)).rejects.toThrow(UserError);
	// Two objects were written (the photo and its thumbnail), both are gone, and no more exists.
	expect(store.puts.map((one) => one.key)).toEqual([
		"images/0123456789abcdef0123456789abcdef.jpg",
		"thumbs/0123456789abcdef0123456789abcdef.jpg",
	]);
	expect(store.objects.size).toBe(0);
	expect(store.deletes).toEqual([
		"thumbs/0123456789abcdef0123456789abcdef.jpg",
		"images/0123456789abcdef0123456789abcdef.jpg",
	]);
	expect(fenceHeldAtDelete).toBe(true);
	// And the fence is given back at the end, whatever happened.
	expect(await sql.all(statement("SELECT run FROM restore_marker WHERE run = 'fence'"))).toEqual([]);
});

it("a failure answer is v3's FAILED sentence, not the store's", async () => {
	const sql = await database();
	const store = new MemoryBlobs({ failAfter: 1 });
	const error = await run(sql, store).catch((thrown: unknown) => thrown);
	expect(error).toBeInstanceOf(UserError);
	expect((error as UserError).message).toBe("The backup could not be restored. Nothing was changed.");
	expect((error as UserError).status).toBe(422);
});

it("an object that is already there is kept, bytes and all", async () => {
	const sql = await database();
	const store = new MemoryBlobs();
	const keptPhoto = new TextEncoder().encode("a photo that was already there");
	const keptThumb = new TextEncoder().encode("a thumbnail that was already there");
	await store.put("images/0123456789abcdef0123456789abcdef.jpg", keptPhoto);
	await store.put("thumbs/0123456789abcdef0123456789abcdef.jpg", keptThumb);
	const out = await run(sql, store);
	// Both branches of v3's `create()`: an object that exists is kept, and it is not in `created`, so a
	// later failure could not delete it. The count still says the photo was restored.
	expect(store.text("images/0123456789abcdef0123456789abcdef.jpg")).toBe("a photo that was already there");
	expect(store.text("thumbs/0123456789abcdef0123456789abcdef.jpg")).toBe(
		"a thumbnail that was already there",
	);
	expect(out.photos).toBe(2);
	// The attachment and the other photo were written as usual.
	expect(store.objects.has("files/99887766554433221100ffeeddccbbaa.png")).toBe(true);
});

it("a taken-over fence stops the media before the next file and leaves the objects it wrote", async () => {
	const sql = await database();
	const store = new MemoryBlobs();
	let released = false;
	store.onPut = async (key) => {
		if (!released && key.startsWith("images/")) {
			released = true;
			// Another restore claims the fence between two files (`RestoreFence::claim()` is one batch).
			await sql.batch([
				statement("DELETE FROM restore_marker WHERE run = 'fence'"),
				statement(
					"INSERT INTO restore_marker (run, sha256, applied_at) VALUES ('fence', 'someone-else', '2026-01-02 10:00:00.000000')",
				),
			]);
		}
	};
	const error = await run(sql, store).catch((thrown: unknown) => thrown);
	// v3 `:264-266`: a lost lease is `BUSY`, 409.
	expect(error).toBeInstanceOf(UserError);
	expect((error as UserError).message).toBe(BUSY);
	expect((error as UserError).status).toBe(409);
	// `discard()` checks the fence first, so nothing this restore wrote is removed — a newer restore may
	// own those names (v3's rule, `:968-1004`).
	expect(store.deletes).toEqual([]);
	// One file's work is the photo **and** its thumbnail: v3 checks the fence once per file (`:1118`),
	// before either write, so the takeover is seen at the next file, not between the two.
	expect([...store.objects.keys()]).toEqual([
		"images/0123456789abcdef0123456789abcdef.jpg",
		"thumbs/0123456789abcdef0123456789abcdef.jpg",
	]);
});

it("the archive v4 restores is the one v3 wrote, entry for entry", async () => {
	const out = new Uint8Array(Buffer.from(fixture.archive.base64, "base64"));
	expect(await sha256Hex(out)).toBe(fixture.archive.sha256);
	expect(fixture.entries.map((entry) => entry.name)).toEqual([
		"backup.json",
		"images/00112233445566778899aabbccddeeff.jpg",
		"images/0123456789abcdef0123456789abcdef.jpg",
		"thumbs/0123456789abcdef0123456789abcdef.jpg",
		"images/fedcba9876543210fedcba9876543210.jpg",
		"originals/index.json",
		"originals/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg",
		"files/11223344556677889900aabbccddeeff.pdf",
		"files/99887766554433221100ffeeddccbbaa.png",
		"originals/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.jpg",
	]);
});
