// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The restore dry run (plan §5 Phase 5 S3b, D223): `RestoreObjectStore::finish()` and the
// `Restorer::open()` it calls, against v3's own case files — `tests/Modules/Backup/RestoreUploadsTest.php`
// `:124` (`testAChecksumMismatchOrARefusedBackupRemovesTheUpload`, the one method this landing earns)
// and `tests/Modules/Backup/BackupHelpersTest.php` `:221`
// (`testAZipIsRefusedOnItsEntriesBeforeItsContents`, whose cases are five of the six sentences).
//
// **No pin is typed here.** Every sentence and every byte comes from `test/fixtures/php-restore-finish.json`,
// captured by `v4/scripts/gen-restore-finish-fixture.sh` from v3 itself — the 200 bodies over HTTP, the
// entry refusals from `Restorer::open()` on archives v3 never writes — and the archives travel as
// base64, so this reader meets v3's writer.
//
// `MAX_ENTRIES` has no case, and that is a finding rather than an omission: an archive with more than
// 65,535 entries cannot be written without zip64 (the end-of-central-directory count is 16 bits), and
// v4 refuses zip64 by name. v3's own `many` case builds such an archive with `addEmptyDir`, so it is
// zip64 too — v3 answers `The backup has too many files.` where v4 answers the zip64 sentence. See
// `src/backup/zip-read.ts`.

import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { UserError } from "../../src/auth/users";
import { TABLES } from "../../src/backup/dump";
import { scanBackupJson } from "../../src/backup/json-scan";
import { openBackup } from "../../src/backup/restore-open";
import { chunkKey, type Manifest, manifestKey, RestoreUploads, ROOT } from "../../src/backup/restores";
import { ZIP64_REFUSED, ZipReader, type ZipSource } from "../../src/backup/zip-read";
import { durableObjectSql, type InstallationStub } from "../../src/db/do-sql";
import { KNOWN_VERSIONS } from "../../src/db/migrations";
import type { Sql } from "../../src/db/sql";
import { type Blobs, INSTALLATION_ID, R2Blobs } from "../../src/platform/blobs";
import fixture from "../fixtures/php-restore-finish.json";

const ZIPS = fixture.zips as unknown as Readonly<Record<string, string>>;
const ANSWERS = fixture.answers as unknown as readonly {
	readonly name: string;
	readonly response: { readonly status: number; readonly body?: string };
}[];

const bytesOf = (name: string): Uint8Array => new Uint8Array(Buffer.from(ZIPS[name] as string, "base64"));

/** The archive as a `ZipSource`: any window, from bytes in hand. */
const source = (bytes: Uint8Array): ZipSource => ({
	size: bytes.length,
	read: async (at, length) => bytes.subarray(at, Math.min(at + length, bytes.length)),
});

let n = 0;
const freshBucket = (): R2Blobs => {
	n += 1;
	return new R2Blobs(env.BLOBS, `${INSTALLATION_ID}-s3b-${n}`);
};

let m = 0;
const freshSql = (): Sql => {
	m += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p5-finish-${m}`)) as unknown as InstallationStub,
	);
};

/** `Backups::columns($t)`, as the route reads it. */
const columnsOf =
	(sql: Sql) =>
	async (table: string): Promise<readonly string[]> => {
		if (!/^[a-z_]+$/.test(table)) {
			return [];
		}
		return (await sql.all({ sql: `PRAGMA table_info(${table})` })).map((row) => String(row.name));
	};

const uploadsOver = (bucket: Blobs, owner = "user:1", chunkBytes = 1024): RestoreUploads =>
	new RestoreUploads(bucket, {
		chunkBytes,
		maxBytes: 100 * 1_048_576,
		owner: async () => owner,
	});

/** One whole archive as one upload: `create`, then every chunk, in order. */
const storeZip = async (
	uploads: RestoreUploads,
	bytes: Uint8Array,
	sha256: string | null = null,
): Promise<{ id: string; manifest: Manifest }> => {
	const [id, manifest] = await uploads.create(bytes.length, sha256);
	let offset = 0;
	let index = 0;
	while (offset < bytes.length) {
		const slice = bytes.subarray(offset, Math.min(offset + manifest.chunk_size, bytes.length));
		await uploads.append(id, index, slice, slice.length);
		offset += slice.length;
		index += 1;
	}
	return { id, manifest };
};

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
};

const recorded = (name: string): { status: number; body?: string } => {
	const answer = ANSWERS.find((step) => step.name === name);
	if (answer === undefined) {
		throw new Error(`no captured answer ${name}`);
	}
	return answer.response;
};

it("a checksum mismatch or a refused backup removes the upload (:124)", async () => {
	const bucket = freshBucket();
	const uploads = uploadsOver(bucket);
	const bytes = bytesOf("good");
	// v3 `:124`: "The upload does not match its sha256. Start the upload again." — and the record is gone.
	const wrong = await storeZip(uploads, bytes, "0".repeat(64));
	await expect(uploads.finish(wrong.id, async () => "opened")).rejects.toThrow(
		"The upload does not match its sha256. Start the upload again.",
	);
	expect(await bucket.list(`${ROOT}${wrong.id}/`)).toEqual([]);

	// The other half: the archive itself is refused, and the upload goes with it. v3's own sentence,
	// and the capture's 422 body agrees (`finish_badname`).
	const bad = await storeZip(uploads, bytesOf("badname"));
	const refused = recorded("finish_badname");
	const sql = freshSql();
	await expect(
		uploads.finish(bad.id, (zip) => openBackup(zip, { known: KNOWN_VERSIONS, columns: columnsOf(sql) })),
	).rejects.toThrow("Unexpected file in backup: evil.txt");
	expect(refused.status).toBe(422);
	expect(await bucket.list(`${ROOT}${bad.id}/`)).toEqual([]);
});

it("a zip is refused on its entries before its contents (BackupHelpersTest:221)", async () => {
	// The five sentences the capture holds, each from v3's own `Restorer::open()`, plus the one v4
	// answers where v3 would answer `MAX_ENTRIES`.
	const direct = fixture.direct as unknown as readonly { readonly name: string; readonly error?: string }[];
	expect(direct.length).toBe(4);
	for (const { name, error } of direct) {
		if (error === undefined) {
			throw new Error(`${name}: v3 accepted it`);
		}
		await expect(ZipReader.open(source(bytesOf(name))), name).rejects.toThrow(error);
	}
	// `not a zip`: v3's own first case, and the sentence `open()` gives for it.
	await expect(ZipReader.open(source(new TextEncoder().encode("PK not really")))).rejects.toThrow(
		"That file is not a zip archive.",
	);
	// zip64: v4's own refusal, and what `MAX_ENTRIES` can no longer be the first to fire on.
	await expect(ZipReader.open(source(zipWithZip64Marker()))).rejects.toThrow(ZIP64_REFUSED);
});

/** `good.zip` with the end-of-central-directory count set to the zip64 marker. */
const zipWithZip64Marker = (): Uint8Array => {
	const bytes = bytesOf("good").slice();
	for (let at = bytes.length - 22; at >= 0; at -= 1) {
		if (bytes[at] === 0x50 && bytes[at + 1] === 0x4b && bytes[at + 2] === 0x05 && bytes[at + 3] === 0x06) {
			bytes[at + 10] = 0xff;
			bytes[at + 11] = 0xff;
			return bytes;
		}
	}
	throw new Error("no end-of-central-directory record");
};

it("the dry run answers what v3 answered, and carries v3's key order", async () => {
	const sql = freshSql();
	const opened = await openBackup(source(bytesOf("good")), {
		known: KNOWN_VERSIONS,
		columns: columnsOf(sql),
	});
	const captured = JSON.parse(recorded("finish_ok").body as string) as {
		backup: Record<string, unknown>;
	};
	// `created_at` is the pinned clock, not the normalised placeholder: the value is v3's own
	// `backup.json` timestamp and a reader that put anything else here would be a different answer.
	expect(opened.created_at).toBe(fixture.clock);
	expect(opened.driver).toBe("sqlite");
	expect(opened.photos).toBe(2);
	expect(opened.warnings).toEqual([]);
	expect({ ...opened.tables }).toEqual(captured.backup.tables);
	// The key order the 200 body carries, which `Object.keys` preserves.
	expect(Object.keys(captured.backup)).toEqual(["created_at", "driver", "tables", "photos", "warnings"]);
	expect(Object.keys(opened.tables as object)).toEqual(Object.keys(captured.backup.tables as object));
});

it("the warnings name what the archive does not carry, photos before attachments", async () => {
	const sql = freshSql();
	const opened = await openBackup(source(bytesOf("warn")), {
		known: KNOWN_VERSIONS,
		columns: columnsOf(sql),
	});
	const captured = JSON.parse(recorded("finish_warn").body as string) as { backup: Record<string, unknown> };
	expect(opened.warnings).toEqual(captured.backup.warnings);
	expect(opened.photos).toBe(captured.backup.photos);
});

it("an upload that is short, and one that is done, are refused by finish", async () => {
	const bucket = freshBucket();
	const uploads = uploadsOver(bucket);
	const bytes = bytesOf("good");
	// `uploading` with fewer bytes than it declared: v3's 409, and the record stays.
	const short = await uploads.create(bytes.length + 6, null);
	await expect(uploads.finish(short[0], async () => "opened")).rejects.toThrow(
		`The upload is incomplete: 0 of ${bytes.length + 6} bytes received.`,
	);
	expect(await bucket.get(manifestKey(short[0]))).not.toBeNull();
	// A record that is neither `uploading` nor `ready`.
	const done = await storeZip(uploads, bytes, await sha256Hex(bytes));
	await uploads.finish(done.id, async () => "opened");
	const manifest = (await bucket.get(manifestKey(done.id))) as ArrayBuffer;
	expect((JSON.parse(new TextDecoder().decode(manifest)) as Manifest).status).toBe("ready");
	// `ready` is a state `finish` accepts again — v3's "a retry gives the dry run again".
	await expect(uploads.finish(done.id, async () => "second")).resolves.toBe("second");
	const stored = (await bucket.get(manifestKey(done.id))) as ArrayBuffer;
	await bucket.put(manifestKey(done.id), new TextDecoder().decode(stored).replace('"ready"', '"restored"'));
	await expect(uploads.finish(done.id, async () => "third")).rejects.toThrow(
		"This upload was confirmed already.",
	);
});

it("the digest is of the assembled bytes, across chunk boundaries (RestoreObjectStore::spool())", async () => {
	const bucket = freshBucket();
	// A chunk size that does not divide the archive: every part boundary falls inside an entry.
	const uploads = uploadsOver(bucket, "user:1", 1000);
	const bytes = bytesOf("good");
	const { id } = await storeZip(uploads, bytes, await sha256Hex(bytes));
	const opened = await uploads.finish(id, async (zip) => ({
		size: zip.size,
		first: [...(await zip.read(0, 8))].map((b) => b.toString(16).padStart(2, "0")).join(""),
		tail: [...(await zip.read(zip.size - 4, 4))].map((b) => b.toString(16).padStart(2, "0")).join(""),
	}));
	expect(opened.size).toBe(bytes.length);
	expect(opened.first).toBe([...bytes.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join(""));
	expect(opened.tail).toBe(
		[...bytes.subarray(bytes.length - 4)].map((b) => b.toString(16).padStart(2, "0")).join(""),
	);
	const stored = (await bucket.get(manifestKey(id))) as ArrayBuffer;
	expect((JSON.parse(new TextDecoder().decode(stored)) as Manifest).status).toBe("ready");
});

it("a damaged backup.json is the missing sentence, not FAILED (Restorer::extract)", async () => {
	const bucket = freshBucket();
	const uploads = uploadsOver(bucket);
	const bytes = bytesOf("good").slice();
	// One byte of `backup.json`'s data, deep inside the first entry: the deflate stream or the crc32
	// will disagree, and v3's `extract()` answers this entry's damage sentence.
	const entry = (await ZipReader.open(source(bytes))).entry("backup.json");
	if (entry === undefined) {
		throw new Error("no backup.json");
	}
	// The local header's 30 bytes and the name, then the data. Flip a byte a little way in.
	const at = entry.offset + 30 + "backup.json".length + 8;
	bytes[at] = (bytes[at] ?? 0) ^ 0xff;
	const { id } = await storeZip(uploads, bytes, null);
	const sql = freshSql();
	await expect(
		uploads.finish(id, (zip) => openBackup(zip, { known: KNOWN_VERSIONS, columns: columnsOf(sql) })),
	).rejects.toThrow("This is not an Apotheke backup (backup.json is missing).");
	expect(await bucket.list(`${ROOT}${id}/`)).toEqual([]);
});

/** The central directory record of `name`: where it starts, and where its method field is. */
const centralRecord = (bytes: Uint8Array, name: string): number => {
	const wanted = new TextEncoder().encode(name);
	for (let at = 0; at + 46 <= bytes.length; at += 1) {
		if (bytes[at] !== 0x50 || bytes[at + 1] !== 0x4b || bytes[at + 2] !== 0x01 || bytes[at + 3] !== 0x02) {
			continue;
		}
		const nameLength = (bytes[at + 28] ?? 0) | ((bytes[at + 29] ?? 0) << 8);
		if (nameLength !== wanted.length) {
			continue;
		}
		let same = true;
		for (let i = 0; i < nameLength; i += 1) {
			if (bytes[at + 46 + i] !== wanted[i]) {
				same = false;
				break;
			}
		}
		if (same) {
			return at;
		}
	}
	throw new Error(`no central directory record for ${name}`);
};

/** An archive opened whole, as `entryBytes()` needs it for one entry. */
const drain = async (stream: AsyncIterable<Uint8Array>): Promise<number> => {
	let total = 0;
	for await (const slice of stream) {
		total += slice.length;
	}
	return total;
};

it("an entry whose bytes read but whose crc32 does not is FAILED (Restorer::extract)", async () => {
	// A *stored* entry, one byte flipped: it decompresses to exactly its declared size, so only the
	// check at the end of the read can refuse it. That is the half the damaged `backup.json` case
	// cannot reach — there the deflate stream itself fails.
	const bytes = bytesOf("good").slice();
	const first = await ZipReader.open(source(bytes));
	const photo = first.entries.find((entry) => entry.name.startsWith("images/") && entry.method === 0);
	if (photo === undefined) {
		throw new Error("no stored image");
	}
	const at = centralRecord(bytes, photo.name);
	const nameLength = (bytes[at + 28] ?? 0) | ((bytes[at + 29] ?? 0) << 8);
	const local =
		(bytes[at + 42] ?? 0) |
		((bytes[at + 43] ?? 0) << 8) |
		((bytes[at + 44] ?? 0) << 16) |
		((bytes[at + 45] ?? 0) << 24);
	const localName = (bytes[local + 26] ?? 0) | ((bytes[local + 27] ?? 0) << 8);
	const extra = (bytes[local + 28] ?? 0) | ((bytes[local + 29] ?? 0) << 8);
	const data = local + 30 + localName + extra;
	expect(nameLength).toBe(photo.name.length);
	bytes[data] = (bytes[data] ?? 0) ^ 0xff;

	const reopened = await ZipReader.open(source(bytes));
	const entry = reopened.entry(photo.name);
	if (entry === undefined) {
		throw new Error("no entry");
	}
	await expect(drain(reopened.entryBytes(entry))).rejects.toThrow(
		"The backup could not be restored. Nothing was changed.",
	);
});

it("an entry v4 has no codec for is refused by name, not misread (zip-read)", async () => {
	// The directory's method field set to 12 (bzip2): v3 read it through libzip, v4 says so instead.
	const bytes = bytesOf("good").slice();
	const zip = await ZipReader.open(source(bytes));
	const entry = zip.entry("backup.json");
	if (entry === undefined) {
		throw new Error("no backup.json");
	}
	const at = centralRecord(bytes, "backup.json");
	bytes[at + 10] = 12;
	const reopened = await ZipReader.open(source(bytes));
	const patched = reopened.entry("backup.json");
	if (patched === undefined) {
		throw new Error("no entry");
	}
	expect(patched.method).toBe(12);
	await expect(drain(reopened.entryBytes(patched))).rejects.toThrow(
		"This backup uses a compression Apotheke does not read. Nothing was changed.",
	);
});

it("the scan refuses what v3's scan refuses, with v3's sentences", async () => {
	// These documents are hand-made, so the sentences are quoted from `Restorer::scan()` and
	// `::scanTable()` at `5d65939e^` rather than captured: no request makes v3 answer them, because a
	// backup that says any of this never comes out of `Backups::create()`.
	const sql = freshSql();
	const options = { known: KNOWN_VERSIONS, tables: TABLES, columns: columnsOf(sql) };
	const scan = async (text: string): Promise<string> => {
		try {
			await scanBackupJson(
				(async function* () {
					const bytes = new TextEncoder().encode(text);
					yield bytes;
				})(),
				options,
			);
			return "accepted";
		} catch (error) {
			return (error as UserError).message;
		}
	};
	const base = {
		format: "apotheke-backup",
		version: 1,
		created_at: "2026-11-12 09:30:00",
		driver: "sqlite",
		schema: ["0001"],
	};
	const tables = {
		locations: { columns: ["id", "name"], rows: [[1, "a"]] },
		categories: { columns: ["id", "name"], rows: [] },
		items: { columns: ["id", "name"], rows: [] },
	};
	const document = (over: Record<string, unknown>): string => JSON.stringify({ ...base, tables, ...over });

	expect(await scan(document({}))).toBe("accepted");
	expect(await scan('{"format":"apotheke-backup","format":"apotheke-backup"}')).toBe(
		"backup.json names the same key twice.",
	);
	expect(await scan(document({ format: "something-else" }))).toBe("This is not an Apotheke backup.");
	expect(await scan(document({ version: 2 }))).toBe("This backup was made by a newer version of Apotheke.");
	expect(await scan(document({ schema: ["0001", "0099"] }))).toBe(
		"This backup needs a newer version of Apotheke (schema 0099).",
	);
	expect(await scan(document({ tables: { nope: { columns: [], rows: [] } } }))).toBe(
		"Unknown table in backup: nope",
	);
	expect(
		await scan(
			document({
				tables: {
					locations: { columns: ["id", "not_a_column"], rows: [] },
					categories: { columns: ["id", "name"], rows: [] },
					items: { columns: ["id", "name"], rows: [] },
				},
			}),
		),
	).toBe("Unknown column locations.not_a_column in backup.");
	expect(
		await scan(
			document({
				tables: {
					locations: { columns: ["id", "id"], rows: [] },
					categories: { columns: ["id", "name"], rows: [] },
					items: { columns: ["id", "name"], rows: [] },
				},
			}),
		),
	).toBe("Column locations.id is named twice in backup.");
	expect(
		await scan(
			document({
				tables: {
					// The columns come first, as backups write them.
					locations: { rows: [], columns: ["id", "name"] },
					categories: { columns: ["id", "name"], rows: [] },
					items: { columns: ["id", "name"], rows: [] },
				},
			}),
		),
	).toBe("Table locations is malformed.");
	expect(
		await scan(
			document({
				tables: {
					locations: { columns: ["id", "name"], rows: [[1]] },
					categories: { columns: ["id", "name"], rows: [] },
					items: { columns: ["id", "name"], rows: [] },
				},
			}),
		),
	).toBe("A row in locations has the wrong number of values.");
	expect(
		await scan(
			document({
				tables: {
					locations: { columns: ["id", "name"], rows: [[1, true]] },
					categories: { columns: ["id", "name"], rows: [] },
					items: { columns: ["id", "name"], rows: [] },
				},
			}),
		),
	).toBe("A value in locations is not a plain value.");
	expect(await scan(document({ tables: { locations: { columns: ["id", "name"], rows: [] } } }))).toBe(
		"The backup has no categories table.",
	);
	expect(await scan('{"format":"apotheke-backup",')).toBe("backup.json is not valid JSON.");
	// A name split across two windows is still one name — the tokens are joined, not truncated.
	expect(
		await scanBackupJson(
			(async function* () {
				const bytes = new TextEncoder().encode(document({}));
				for (let at = 0; at < bytes.length; at += 3) {
					yield bytes.subarray(at, Math.min(at + 3, bytes.length));
				}
			})(),
			options,
		).then((result) => result.counts.length),
	).toBe(3);
});

it("the scan agrees with json_decode (JsonReaderTest:58)", async () => {
	const sql = freshSql();
	const opened = await openBackup(source(bytesOf("good")), {
		known: KNOWN_VERSIONS,
		columns: columnsOf(sql),
	});
	// `backup.json` out of the archive, decoded whole — the oracle the streaming scan must match.
	const zip = await ZipReader.open(source(bytesOf("good")));
	const entry = zip.entry("backup.json");
	if (entry === undefined) {
		throw new Error("no backup.json");
	}
	const parts: Uint8Array[] = [];
	let length = 0;
	for await (const slice of zip.entryBytes(entry)) {
		parts.push(slice);
		length += slice.length;
	}
	const whole = new Uint8Array(length);
	let at = 0;
	for (const part of parts) {
		whole.set(part, at);
		at += part.length;
	}
	const document = JSON.parse(new TextDecoder().decode(whole)) as {
		tables: Record<string, { rows: unknown[] }>;
		created_at: string;
		driver: string;
	};
	const counts: Record<string, number> = {};
	for (const [table, value] of Object.entries(document.tables)) {
		counts[table] = value.rows.length;
	}
	expect({ ...opened.tables }).toEqual(counts);
	expect(opened.created_at).toBe(document.created_at);
	expect(opened.driver).toBe(document.driver);
});

it("a store built for reading refuses nothing it should, and a missing chunk is a server fault", async () => {
	const bucket = freshBucket();
	const uploads = uploadsOver(bucket);
	const bytes = bytesOf("good");
	const { id } = await storeZip(uploads, bytes, await sha256Hex(bytes));
	// Removing a chunk after the upload finished: the dry run cannot read the archive at all, and v3's
	// spool says the same thing (`The chunk could not be stored.`).
	await bucket.delete(chunkKey(id, 0));
	await expect(uploads.finish(id, async () => "opened")).rejects.toThrow("The chunk could not be stored.");
	// v3's own `spool()` throws the same 500 out of `finish()` without removing anything: only the
	// dry run and the digest mismatch delete a record.
	expect((await bucket.list(`${ROOT}${id}/`)).length).toBeGreaterThan(0);
});

it("finish leaves no lease behind and no chunk of a removed upload", async () => {
	const bucket = freshBucket();
	const uploads = uploadsOver(bucket);
	const bytes = bytesOf("warn");
	const { id } = await storeZip(uploads, bytes, null);
	await uploads.finish(id, async () => "opened");
	// The upload stays, its chunks stay, and the lease is released the way D220 says: written back as
	// an expired body rather than deleted, because a delete has no condition. So the key is still
	// there and nothing holds it.
	const keys = await bucket.list(ROOT);
	expect(keys.some((key) => key === manifestKey(id))).toBe(true);
	expect(keys.filter((key) => key.startsWith(`${ROOT}${id}/chunks/`)).length).toBeGreaterThan(1);
	const lease = keys.find((key) => key.endsWith(`leases/${id}`));
	expect(lease).toBeDefined();
	const held = JSON.parse(new TextDecoder().decode((await bucket.get(lease as string)) as ArrayBuffer)) as {
		expires: number;
	};
	expect(held.expires).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
	// And it can be taken again, which is what "released" means here.
	const again = await uploads.finish(id, async () => "again");
	expect(again).toBe("again");
});
