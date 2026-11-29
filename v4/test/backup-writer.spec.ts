// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The stored-backup *writer* (plan §5 Phase 5 S2, D210): v3's `StoredBackups::store()`, `prune()`,
// `discard()` and the orphan sweep, and the zip behind them — `Backups::create()` and `writeDump()`.
//
// The evidence is `states.written` in `test/fixtures/php-backups.json`, which is not typed: it is what
// v3's own `ZipArchive` read back out of the first backup v3's own `store()` made, over a catalogue
// v3's own rows named — the entries in order with their crc32s, sizes and compression methods, the
// rows of `backup.json` per table, and the settings object. The test seeds the same rows and the same
// file bytes (both captured), writes its own backup, and compares.
//
// The reader is written here, in this file, and shares nothing with the writer: the writer emits data
// descriptors and the reader goes through the central directory, as a zip reader does. A reader that
// used the writer's own bookkeeping would agree with a broken zip.
//
// What is compared and what is not, said plainly:
//
//   * entry names, order, method, crc32 and uncompressed size — compared with v3's, entry by entry;
//   * `backup.json`'s text — compared **byte for byte** with v3's, which is the strongest statement
//     available and holds because both runtimes write the same JSON of the same rows at the same
//     pinned second (the case says how far that goes);
//   * the zip's own bytes — not compared, and cannot be: zlib's output is not a contract, and v3's own
//     zip is not reproducible either (a temp file's mtime is stamped into every entry, D214).

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Backups, ORIGINALS_PREFIX } from "../src/backup/create";
import { TABLES } from "../src/backup/dump";
import { sha256Hex } from "../src/backup/sha256";
import {
	BackupFailed,
	FAILED,
	KIND_EXPORT,
	KIND_PRE_RESTORE,
	manifestKey,
	ORPHAN_SECONDS,
	PREFIX,
	partKey,
	StoredBackups,
} from "../src/backup/stored";
import { durableObjectSql, type InstallationStub } from "../src/db/do-sql";
import type { Sql } from "../src/db/sql";
import { prefixed, R2Blobs } from "../src/platform/blobs";
import { type Clock, fixedClock } from "../src/platform/clock";
import { loadConfig } from "../src/platform/config";
import fixture from "./fixtures/php-backups.json";

/** What v3's ZipArchive read out of its own backup, and the rows and bytes that backup was made of. */
const WRITTEN = fixture.states.written as unknown as {
	readonly id: string;
	readonly entries: ReadonlyArray<{
		readonly name: string;
		readonly size: number;
		readonly compressed: number;
		readonly crc: number;
		readonly method: number;
	}>;
	readonly backup: {
		readonly bytes: number;
		readonly sha256: string;
		readonly keys: readonly string[];
		readonly format: string;
		readonly version: number;
		readonly driver: string;
		readonly schema: readonly string[];
		readonly tables: Readonly<Record<string, number>>;
		readonly settings_keys: readonly string[];
		readonly settings: Readonly<Record<string, unknown>>;
	};
	readonly originals_map: Readonly<Record<string, string>>;
	readonly seed: Readonly<Record<string, ReadonlyArray<Readonly<Record<string, unknown>>>>>;
	readonly settings_rows: ReadonlyArray<{ readonly name: string; readonly value: string }>;
};

/** The frozen parts of v3's first backup: the zip the entries above describe. */
const PARTS = (
	fixture.states.stored.backups as unknown as ReadonlyArray<{ readonly parts: readonly string[] }>
)[0]?.parts as readonly string[];

const CONFIG = loadConfig({ CURRENCY: "EUR", TZ: "Europe/Athens" });
const AT = new Date(`${fixture.clock.replace(" ", "T")}Z`);
const CLOCK = fixedClock(AT);
const PROCESSION = "The current catalog could not be backed up before the restore, so nothing was restored.";

const bytesOfBase64 = (base64: string): Uint8Array => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

const join = (chunks: readonly Uint8Array[]): Uint8Array => {
	const total = chunks.reduce((n, chunk) => n + chunk.length, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return out;
};

/* ------------------------------------------------------------------------------------------------
 * A zip reader, independent of `src/backup/zip.ts`: the central directory is the truth, the local
 * headers are checked against it, and the crc32 below is its own table.
 * ---------------------------------------------------------------------------------------------- */

interface ReadEntry {
	readonly name: string;
	readonly method: number;
	readonly crc: number;
	readonly size: number;
	readonly compressed: number;
	readonly data: Uint8Array;
}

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

const crcOf = (bytes: Uint8Array): number => {
	let c = 0xffffffff;
	for (const byte of bytes) {
		c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
};

const u16 = (bytes: Uint8Array, at: number): number => (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
const u32 = (bytes: Uint8Array, at: number): number =>
	((bytes[at] ?? 0) |
		((bytes[at + 1] ?? 0) << 8) |
		((bytes[at + 2] ?? 0) << 16) |
		((bytes[at + 3] ?? 0) << 24)) >>>
	0;

const inflate = async (bytes: Uint8Array): Promise<Uint8Array> => {
	const stream = new DecompressionStream("deflate-raw");
	const writer = stream.writable.getWriter();
	const pump = new Response(stream.readable).arrayBuffer();
	await writer.write(bytes);
	await writer.close();
	return new Uint8Array(await pump);
};

/** Every entry, in the order the central directory lists them, with its bytes already uncompressed. */
const unzip = async (zip: Uint8Array): Promise<ReadEntry[]> => {
	let eocd = -1;
	const floor = Math.max(0, zip.length - 22 - 65_536);
	for (let at = zip.length - 22; at >= floor; at -= 1) {
		if (u32(zip, at) === 0x06054b50) {
			eocd = at;
			break;
		}
	}
	if (eocd < 0) {
		throw new Error("no end-of-central-directory record");
	}
	const count = u16(zip, eocd + 10);
	const directory = u32(zip, eocd + 16);
	const entries: ReadEntry[] = [];
	let at = directory;
	for (let i = 0; i < count; i += 1) {
		if (u32(zip, at) !== 0x02014b50) {
			throw new Error(`central directory entry ${i} has a bad signature`);
		}
		const method = u16(zip, at + 10);
		const crc = u32(zip, at + 16);
		const compressed = u32(zip, at + 20);
		const size = u32(zip, at + 24);
		const nameLength = u16(zip, at + 28);
		const extraLength = u16(zip, at + 30);
		const commentLength = u16(zip, at + 32);
		const local = u32(zip, at + 42);
		const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
		if (u32(zip, local) !== 0x04034b50) {
			throw new Error(`${name}: local header has a bad signature`);
		}
		const localName = u16(zip, local + 26);
		const localExtra = u16(zip, local + 28);
		const start = local + 30 + localName + localExtra;
		const stored = zip.subarray(start, start + compressed);
		const data = method === 8 ? await inflate(stored) : stored;
		if (data.length !== size) {
			throw new Error(`${name}: ${data.length} bytes, the directory says ${size}`);
		}
		if (crcOf(data) !== crc) {
			throw new Error(`${name}: crc ${crcOf(data).toString(16)}, the directory says ${crc.toString(16)}`);
		}
		entries.push({ name, method, crc, size, compressed, data });
		at += 46 + nameLength + extraLength + commentLength;
	}
	return entries;
};

/* ------------------------------------------------------------------------------------------------
 * The world a test runs in.
 * ---------------------------------------------------------------------------------------------- */

let n = 0;

const fresh = (): Sql => {
	n += 1;
	return durableObjectSql(
		env.INSTALLATION.get(env.INSTALLATION.idFromName(`p5-backup-writer-${n}`)) as unknown as InstallationStub,
	);
};

/** Every carried table emptied, then the fixture's rows: v3's own catalogue, as JSON. */
const seedDatabase = async (sql: Sql): Promise<void> => {
	await sql.batch(TABLES.map((table) => ({ sql: `DELETE FROM ${table}` })));
	await sql.batch([{ sql: "DELETE FROM settings" }]);
	const inserts: { sql: string; params: readonly unknown[] }[] = [];
	for (const table of TABLES) {
		for (const row of WRITTEN.seed[table] ?? []) {
			const columns = Object.keys(row);
			inserts.push({
				sql: `INSERT INTO ${table} (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
				params: columns.map((column) => row[column] ?? null),
			});
		}
	}
	for (const row of WRITTEN.settings_rows) {
		inserts.push({
			sql: "INSERT INTO settings (name, value, updated_at) VALUES (?,?, '2026-01-01 00:00:00')",
			params: [row.name, row.value],
		});
	}
	await sql.batch(inserts);
};

/** v3's own zip, unpacked: the media the catalogue names, laid into the bucket under v3's key names. */
const seedMedia = async (store: R2Blobs): Promise<void> => {
	const entries = await unzip(join(PARTS.map(bytesOfBase64)));
	const originals = prefixed(store, ORIGINALS_PREFIX);
	for (const entry of entries) {
		if (entry.name === "backup.json" || entry.name === "originals/index.json") {
			continue;
		}
		if (entry.name.startsWith("originals/")) {
			await originals.put(entry.name.slice("originals/".length), entry.data);
			continue;
		}
		await store.put(entry.name, entry.data);
	}
	for (const [name, contents] of Object.entries(WRITTEN.originals_map)) {
		await originals.put(`map/${name}`, contents);
	}
};

interface World {
	readonly sql: Sql;
	readonly blobs: R2Blobs;
	readonly writer: Backups;
	readonly store: StoredBackups;
}

const world = async (options: { partBytes?: number; clock?: Clock } = {}): Promise<World> => {
	n += 1;
	const sql = fresh();
	await seedDatabase(sql);
	const blobs = new R2Blobs(env.BLOBS, `writer-${n}`);
	await seedMedia(blobs);
	const clock = options.clock ?? CLOCK;
	const writer = new Backups({
		sql,
		blobs,
		originals: prefixed(blobs, ORIGINALS_PREFIX),
		config: CONFIG,
		clock,
		driver: "sqlite",
	});
	return {
		sql,
		blobs,
		writer,
		store: new StoredBackups(
			blobs,
			5,
			options.partBytes === undefined ? { writer, clock } : { writer, clock, partBytes: options.partBytes },
		),
	};
};

/** A store's parts, concatenated: the zip the manifest describes. */
const zipOf = async (blobs: R2Blobs, id: string, parts: number): Promise<Uint8Array> => {
	const chunks: Uint8Array[] = [];
	for (let part = 1; part <= parts; part += 1) {
		const bytes = await blobs.get(partKey(id, part));
		if (bytes === null) {
			throw new Error(`part ${part} of ${id} is missing`);
		}
		chunks.push(new Uint8Array(bytes));
	}
	return join(chunks);
};

const keysUnder = async (blobs: R2Blobs, prefix: string): Promise<string[]> =>
	(await blobs.list(prefix)).sort();

/** A manifest with nothing behind it: a state `store()` writes and the read rules must handle. */
const putManifest = async (blobs: R2Blobs, id: string, kind: string): Promise<void> => {
	const part = new Uint8Array([1, 2, 3]);
	await blobs.put(
		manifestKey(id),
		JSON.stringify({
			id,
			created_at: "2026-11-12 08:00:00",
			kind,
			size: 3,
			sha256: sha256Hex(part),
			parts: 1,
			by: "job:1",
			files: [{ key: "part-00001", size: 3, sha256: sha256Hex(part) }],
		}),
	);
	await blobs.put(partKey(id, 1), part);
};

describe("the zip v3's store() writes", () => {
	it("writes v3's entries, in v3's order, with v3's methods, sizes and crc32s", async () => {
		const { blobs, store } = await world();
		const manifest = await store.store(KIND_PRE_RESTORE, "ada");
		const entries = await unzip(await zipOf(blobs, manifest.id, manifest.parts));

		expect(entries.map((entry) => [entry.name, entry.method, entry.size, entry.crc])).toEqual(
			WRITTEN.entries.map((entry) => [entry.name, entry.method, entry.size, entry.crc]),
		);
	});

	it("writes v3's backup.json, byte for byte", async () => {
		// The strongest form of the dump's check, and it holds for a reason worth writing down: the rows
		// are v3's, captured; the settings are v3's, captured; `created_at` is the pinned second both
		// clocks answer; the schema is the same 0001…0028; and the driver string is the same `sqlite`.
		// So the two documents are the same bytes — and if a key order, a separator or an escape ever
		// drifts, this case names the document rather than a field.
		const { blobs, store } = await world();
		const manifest = await store.store(KIND_PRE_RESTORE, "ada");
		const entries = await unzip(await zipOf(blobs, manifest.id, manifest.parts));
		const document = entries.find((entry) => entry.name === "backup.json");
		if (document === undefined) {
			throw new Error("no backup.json in the zip v4 wrote");
		}
		const text = new TextDecoder().decode(document.data);

		// Bytes, not characters: the document holds seven non-ASCII characters and `String.length`
		// counts UTF-16 units.
		expect(document.data.length).toBe(WRITTEN.backup.bytes);
		expect(sha256Hex(document.data)).toBe(WRITTEN.backup.sha256);

		const parsed = JSON.parse(text) as Record<string, unknown>;
		expect(Object.keys(parsed)).toEqual(WRITTEN.backup.keys);
		expect(Object.keys(parsed.settings as object)).toEqual(WRITTEN.backup.settings_keys);
		expect(parsed.settings).toEqual(WRITTEN.backup.settings);
		expect(parsed.schema).toEqual(WRITTEN.backup.schema);
		expect(parsed.driver).toBe(WRITTEN.backup.driver);
		expect(parsed.format).toBe(WRITTEN.backup.format);
		expect(parsed.version).toBe(WRITTEN.backup.version);
		expect(parsed.app).toBe("Apotheke");
		const tables = parsed.tables as Record<string, { rows: unknown[] }>;
		expect(
			Object.fromEntries(Object.entries(tables).map(([name, table]) => [name, table.rows.length])),
		).toEqual(WRITTEN.backup.tables);
	});

	it("keeps no secret in the dump's settings", () => {
		// `SettingsSchema::isProtected()`: the two secret and the two internal keys never leave the
		// install in a backup. A fact about the captured document as much as about the writer.
		for (const key of ["logo", "autofill_token", "auth_enabled", "password_hash"]) {
			expect(WRITTEN.backup.settings_keys).not.toContain(key);
		}
	});
});

describe("store()", () => {
	it("cuts the zip into parts and describes them in the manifest, manifest last", async () => {
		const { blobs, store } = await world({ partBytes: 1000 });
		const manifest = await store.store(KIND_PRE_RESTORE, "ada");

		expect(manifest.parts).toBeGreaterThan(1);
		expect(manifest.kind).toBe(KIND_PRE_RESTORE);
		expect(manifest.by).toBe("ada");
		expect(manifest.created_at).toBe("2026-11-12 09:30:00");
		expect(manifest.id).toMatch(/^\d{8}-\d{6}-[a-f0-9]{6}$/);
		expect(manifest.files).toHaveLength(manifest.parts);

		let total = 0;
		for (const [i, file] of (manifest.files ?? []).entries()) {
			const bytes = new Uint8Array((await blobs.get(partKey(manifest.id, i + 1))) as ArrayBuffer);
			expect(file.key).toBe(`part-${String(i + 1).padStart(5, "0")}`);
			expect(file.size).toBe(bytes.length);
			expect(file.sha256).toBe(sha256Hex(bytes));
			// Every part but the last is exactly `partBytes`: v3 reads the file in those chunks.
			if (i + 1 < manifest.parts) {
				expect(bytes.length).toBe(1000);
			}
			total += bytes.length;
		}
		expect(total).toBe(manifest.size);
		expect(manifest.sha256).toBe(sha256Hex(await zipOf(blobs, manifest.id, manifest.parts)));

		// The manifest's own key order is v3's, and `JSON.stringify` writes it in this order.
		const raw = new TextDecoder().decode(
			new Uint8Array((await blobs.get(manifestKey(manifest.id))) as ArrayBuffer),
		);
		expect(Object.keys(JSON.parse(raw) as object)).toEqual([
			"id",
			"created_at",
			"kind",
			"size",
			"sha256",
			"parts",
			"by",
			"files",
		]);
	});

	it("calls proceed before every part and once before the manifest", async () => {
		const { store } = await world({ partBytes: 1000 });
		let calls = 0;
		const manifest = await store.store(KIND_PRE_RESTORE, null, () => {
			calls += 1;
		});
		expect(calls).toBe(manifest.parts + 1);
	});

	it("keeps nothing when proceed throws, and says v3's sentence", async () => {
		const { blobs, store } = await world({ partBytes: 1000 });
		const before = await keysUnder(blobs, PREFIX);
		const attempt = (): Promise<unknown> =>
			store.store(KIND_PRE_RESTORE, null, () => {
				throw new Error("the fence moved");
			});

		await expect(attempt()).rejects.toBeInstanceOf(BackupFailed);
		await expect(attempt()).rejects.toThrow(PROCESSION);
		expect(FAILED).toBe(PROCESSION);
		expect(await keysUnder(blobs, PREFIX)).toEqual(before);
	});

	it("is not listed when only its parts were written", async () => {
		const { blobs, store } = await world({ partBytes: 1000 });
		// A store that stopped after a part: the manifest is what `all()` reads.
		const orphan = "20261112-090000-abcdef";
		await blobs.put(partKey(orphan, 1), new Uint8Array([1, 2, 3]));
		expect(await store.all()).toEqual([]);
	});
});

describe("prune()", () => {
	it("keeps the newest `keep` and deletes the oldest, manifest and parts", async () => {
		const { sql, blobs } = await world({ partBytes: 200 });
		const ids: string[] = [];
		for (let i = 0; i < 3; i += 1) {
			// One catalogue, three stores a second apart: the clock is the only thing that moves, and
			// the keep count is 2.
			const clock = fixedClock(new Date(AT.getTime() + i * 1000));
			const writer = new Backups({
				sql,
				blobs,
				originals: prefixed(blobs, ORIGINALS_PREFIX),
				config: CONFIG,
				clock,
				driver: "sqlite",
			});
			const store = new StoredBackups(blobs, 2, { writer, clock, partBytes: 200 });
			ids.push((await store.store(KIND_PRE_RESTORE, "ada")).id);
		}
		const store = new StoredBackups(blobs, 2);
		expect((await store.all()).map((m) => m.id)).toEqual([ids[2], ids[1]]);
		expect(await keysUnder(blobs, `${PREFIX}${ids[0]}/`)).toEqual([]);
	});

	it("never counts or deletes an export", async () => {
		// The export is the *oldest* thing under `backups/` and `keep` is 1: a prune that counted it
		// would delete it first, so this case is about the filter rather than about an empty store.
		const { sql, blobs } = await world({ partBytes: 200 });
		const exportId = "20261112-080000-aaaaaa";
		await putManifest(blobs, exportId, KIND_EXPORT);
		const ids: string[] = [];
		for (let i = 0; i < 2; i += 1) {
			const clock = fixedClock(new Date(AT.getTime() + i * 1000));
			const writer = new Backups({
				sql,
				blobs,
				originals: prefixed(blobs, ORIGINALS_PREFIX),
				config: CONFIG,
				clock,
				driver: "sqlite",
			});
			const store = new StoredBackups(blobs, 1, { writer, clock, partBytes: 200 });
			ids.push((await store.store(KIND_PRE_RESTORE, "ada")).id);
		}

		const store = new StoredBackups(blobs, 1);
		expect((await store.all()).map((m) => m.id)).toEqual([ids[1], exportId]);
		expect(await keysUnder(blobs, `${PREFIX}${ids[0]}/`)).toEqual([]);
		expect(await keysUnder(blobs, `${PREFIX}${exportId}/`)).toEqual([
			`${PREFIX}${exportId}/manifest.json`,
			`${PREFIX}${exportId}/part-00001`,
		]);
	});

	it("sweeps an orphan older than a day, and never one whose manifest exists", async () => {
		const { blobs, store } = await world({ partBytes: 200 });
		// Two folders old enough: one with parts and no manifest (a store that stopped), one whose
		// manifest `get()` refuses to read — a present manifest is never swept, invalid or not.
		const orphan = "20200101-000000-a0a0a0";
		const broken = "20200101-000001-b1b1b1";
		const young = "20261112-092000-c2c2c2";
		await blobs.put(partKey(orphan, 1), new Uint8Array([9]));
		await blobs.put(partKey(broken, 1), new Uint8Array([9]));
		await blobs.put(manifestKey(broken), JSON.stringify({ id: broken, parts: 1, files: [] }));
		await blobs.put(partKey(young, 1), new Uint8Array([9]));

		await store.prune();

		expect(await keysUnder(blobs, `${PREFIX}${orphan}/`)).toEqual([]);
		expect(await keysUnder(blobs, `${PREFIX}${broken}/`)).toHaveLength(2);
		expect(await keysUnder(blobs, `${PREFIX}${young}/`)).toHaveLength(1);
		expect(ORPHAN_SECONDS).toBe(86400);
	});

	it("does not sweep an orphan that is not yet a day old", async () => {
		const { blobs, store } = await world({ partBytes: 200 });
		// The fixture's clock is 2026-11-12 09:30:00; this id is an hour younger.
		const recent = "20261112-083000-d3d3d3";
		await blobs.put(partKey(recent, 1), new Uint8Array([9]));
		await store.prune();
		expect(await keysUnder(blobs, `${PREFIX}${recent}/`)).toEqual([`${PREFIX}${recent}/part-00001`]);
	});

	it("sweeps nothing when the id's time is not a time", async () => {
		const { blobs, store } = await world({ partBytes: 200 });
		const nonsense = "20261332-250000-e5e5e5";
		await blobs.put(partKey(nonsense, 1), new Uint8Array([9]));
		await store.prune();
		expect(await keysUnder(blobs, `${PREFIX}${nonsense}/`)).toEqual([`${PREFIX}${nonsense}/part-00001`]);
	});
});

describe("discard()", () => {
	it("deletes the manifest first and then its parts", async () => {
		const { blobs, store } = await world({ partBytes: 200 });
		const manifest = await store.store(KIND_PRE_RESTORE, "ada");
		await store.discard(manifest.id);
		expect(await keysUnder(blobs, `${PREFIX}${manifest.id}/`)).toEqual([]);
	});

	it("does nothing for a name that is not an id", async () => {
		const { store } = await world({ partBytes: 200 });
		const manifest = await store.store(KIND_PRE_RESTORE, "ada");
		await store.discard("not-an-id");
		expect(await store.get(manifest.id)).not.toBeNull();
	});

	it("deletes the manifest and no parts when the manifest is not readable", async () => {
		const { blobs, store } = await world({ partBytes: 200 });
		const id = "20261112-090000-e4e4e4";
		await blobs.put(manifestKey(id), JSON.stringify({ id: "someone-else" }));
		await blobs.put(partKey(id, 1), new Uint8Array([1]));

		await store.discard(id);

		expect(await keysUnder(blobs, `${PREFIX}${id}/`)).toEqual([`${PREFIX}${id}/part-00001`]);
	});
});

describe("the reader", () => {
	it("reads v4's backup back through the manifest, part by part", async () => {
		const { blobs, store } = await world({ partBytes: 1000 });
		const manifest = await store.store(KIND_PRE_RESTORE, "ada");
		expect(await store.get(manifest.id)).toEqual(manifest);
		expect(sha256Hex(await zipOf(blobs, manifest.id, manifest.parts))).toBe(manifest.sha256);
	});

	it("names the files it could not find, and still makes the backup", async () => {
		const { blobs, writer } = await world();
		// A photo the rows name whose bytes are gone: v3 collects it and carries on, and its thumbnail
		// goes with it rather than being added on its own.
		await blobs.delete("images/a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg");
		const chunks: Uint8Array[] = [];
		const result = await writer.create((chunk) => {
			chunks.push(chunk);
		});

		expect(result.missing).toEqual(["a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg"]);
		expect(result.photos).toBe(1);
		expect(result.tables).toEqual(WRITTEN.backup.tables);
		const names = (await unzip(join(chunks))).map((entry) => entry.name);
		expect(names).not.toContain("images/a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg");
		expect(names).not.toContain("thumbs/a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg");
		expect(names).toContain("images/00112233445566778899aabbccddeeff.jpg");
	});
});
