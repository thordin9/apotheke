// Reading a backup zip whose bytes are not in memory (plan §5 Phase 5 S3b, D223).
//
// v3 opens the spooled file with `ZipArchive` and reads it at random: the central directory at the
// end names every entry, and `getStream()` decompresses one entry. v4 has the same archive as a
// **sequence of chunk objects** (`uploads/restore/<id>/chunks/<n>`, D220 — R2 has no append), so the
// reader works the same way over an offset→chunk map instead of a file descriptor: `ZipSource.read(at,
// n)` answers any window, and nothing is ever the whole archive.
//
// The four questions this slice had to settle are answered here:
//
//   * **Random access.** The end-of-central-directory record is found by scanning back at most
//     65,557 bytes (22 + the largest comment a zip may carry) — one read, always. The central
//     directory is then walked **record by record**, each record read through a 64 KiB window, so the
//     peak is one record plus the set of names `checkEntries()` needs for its duplicate test. That set
//     is v3's own bound (100,000 names); no part of the directory is ever held whole.
//   * **Two passes, not one.** The hash pass (in `restores.ts`) reads every chunk in order; this
//     reader then fetches only the windows it needs. A single pass is impossible without buffering:
//     the directory that says what the entries are sits *after* the data, so "check the entries, then
//     read one" is two visits to the archive by construction.
//   * **Deflate** is `DecompressionStream('deflate-raw')` (workerd's zlib, the same one the writer
//     uses), method 0 passes through, and **every entry is checked against its declared size and
//     crc32** as it is read — v3's `ZipArchive` does, and `extract()` turns a mismatch into
//     `FAILED`. A method other than 0 or 8, or an encrypted entry, is a refusal named below.
//   * **`backup.json` is scanned, not parsed whole** (`json-scan.ts`), which is why `entryBytes()`
//     hands out slices instead of a buffer.
//
// Named refusals with no v3 subject, because libzip reads what v4 does not:
//
//   * **zip64** — `ZIP64_REFUSED`. An archive past 4 GiB, or one with more than 65,535 entries, needs
//     it. This has a consequence worth stating: `MAX_ENTRIES` can never fire here, because an archive
//     that could exceed it cannot be written without zip64. v3 would answer `MAX_ENTRIES`' sentence
//     for such an archive and v4 answers this one. The check is kept anyway — it is v3's bound, it
//     costs one comparison, and a reader that later learns zip64 gets it back for free.
//   * **a compression method other than 0 or 8** (bzip2, lzma) and **an encrypted entry** —
//     `UNREADABLE`. v3 read them through libzip; v4 has two codecs and says so.
//   * **no temp file**, so `Restorer::extract()`'s spooling, its `xb` open, its `fflush`/`fclose`
//     checks and `Restorer::dropParts()` have no subject. What replaces them is that every byte is
//     counted and checksummed on the way out, which is what those checks were for.

import { UserError } from "../auth/users";
import { crc32 } from "./zip";

/** `Restorer::MAX_UNPACKED`: the sizes the entries declare, unpacked. */
export const MAX_UNPACKED = 4 * 1024 * 1024 * 1024;

/** `Restorer::MAX_ENTRIES`. Unreachable behind the zip64 refusal — see the header. */
export const MAX_ENTRIES = 100_000;

/** `Restorer::MAX_ENTRY`: one file in the zip, unpacked. `backup.json` is exempt. */
export const MAX_ENTRY = 200 * 1024 * 1024;

/** `Restorer::FAILED`: the one sentence for a damaged or unreadable entry. */
export const FAILED = "The backup could not be restored. Nothing was changed.";

/** v4's own, for an archive libzip would have read: named rather than half-done. */
export const ZIP64_REFUSED =
	"This backup was made with zip64, which Apotheke does not read. Nothing was changed.";
export const UNREADABLE = "This backup uses a compression Apotheke does not read. Nothing was changed.";

/** `Restorer::open()`'s refusal for anything that is not a zip v3 could open. */
export const NOT_A_ZIP = "That file is not a zip archive.";

/** The archive's bytes, somewhere else. `read` answers at most `length` bytes, short only at the end. */
export interface ZipSource {
	readonly size: number;
	read(at: number, length: number): Promise<Uint8Array>;
}

/** One entry as the central directory describes it. */
export interface ZipIndexEntry {
	readonly name: string;
	/** 0 = stored, 8 = deflated. */
	readonly method: number;
	/** Bytes before compression, as the directory declares them. */
	readonly size: number;
	/** Bytes after compression. */
	readonly compressed: number;
	/** CRC-32 of the uncompressed bytes. */
	readonly crc: number;
	/** Where the local header starts. */
	readonly offset: number;
	/** General-purpose bits: bit 0 is "encrypted". */
	readonly flags: number;
}

/** `Restorer::entryNameOk()`: the folders the backup writes, and no name outside them. */
export const entryNameOk = (name: string): boolean =>
	name === "backup.json" ||
	name === "originals/index.json" ||
	/^(images|thumbs)\/[a-f0-9]{32}\.jpg$/.test(name) ||
	/^(images|thumbs|files|originals)\/$/.test(name) ||
	/^files\/[a-f0-9]{32}\.(pdf|jpg|png|webp)$/.test(name) ||
	/^originals\/[a-f0-9]{64}\.(jpg|png|webp|gif|heic)$/.test(name);

/** The bytes of one entry, a slice at a time, verified against the directory when it ends. */
export type EntryStream = AsyncGenerator<Uint8Array, void, undefined>;

const SLICE = 64 * 1024;
const WINDOW = 64 * 1024;
const SIGNATURE_EOCD = 0x06054b50;
const SIGNATURE_ZIP64_LOCATOR = 0x07064b50;
const SIGNATURE_CENTRAL = 0x02014b50;
const SIGNATURE_LOCAL = 0x04034b50;

const u16 = (bytes: Uint8Array, at: number): number => (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
const u32 = (bytes: Uint8Array, at: number): number =>
	((bytes[at] ?? 0) |
		((bytes[at + 1] ?? 0) << 8) |
		((bytes[at + 2] ?? 0) << 16) |
		((bytes[at + 3] ?? 0) << 24)) >>>
	0;

/** A byte window over the source, so a record's fields are one read and not eight. */
class Window {
	private buf: Uint8Array = new Uint8Array(0);
	private base = 0;

	constructor(private readonly source: ZipSource) {}

	async read(at: number, length: number): Promise<Uint8Array> {
		if (length > WINDOW) {
			return this.source.read(at, length);
		}
		if (at >= this.base && at + length <= this.base + this.buf.length) {
			return this.buf.subarray(at - this.base, at - this.base + length);
		}
		this.buf = await this.source.read(at, Math.min(WINDOW, Math.max(length, this.source.size - at)));
		this.base = at;
		return this.buf.subarray(0, Math.min(length, this.buf.length));
	}
}

/**
 * An opened archive: the central directory walked and checked, and nothing else read yet.
 *
 * `open()` is `inspect()`'s first half — `ZipArchive::open(RDONLY)` plus `checkEntries()` — in v3's
 * order: the count, then each entry's name and the declared sizes, then the total, then the largest,
 * then `backup.json`'s presence.
 */
export class ZipReader {
	private constructor(
		readonly source: ZipSource,
		readonly entries: readonly ZipIndexEntry[],
		private readonly byName: ReadonlyMap<string, ZipIndexEntry>,
		private readonly window: Window,
	) {}

	has(name: string): boolean {
		return this.byName.has(name);
	}

	entry(name: string): ZipIndexEntry | undefined {
		return this.byName.get(name);
	}

	/** The entry's bytes, a slice at a time. Throws `FAILED` when the size or the crc32 disagrees. */
	entryBytes(entry: ZipIndexEntry): EntryStream {
		return this.stream(entry);
	}

	static async open(source: ZipSource): Promise<ZipReader> {
		if (source.size < 22) {
			throw new UserError(NOT_A_ZIP, 422);
		}
		const tailLength = Math.min(source.size, 65_557);
		const tailAt = source.size - tailLength;
		const tail = await source.read(tailAt, tailLength);
		let eocd = -1;
		for (let i = tail.length - 22; i >= 0; i -= 1) {
			if (u32(tail, i) === SIGNATURE_EOCD) {
				eocd = i;
				break;
			}
		}
		if (eocd === -1) {
			throw new UserError(NOT_A_ZIP, 422);
		}
		// A zip64 locator sits in the 20 bytes before the record; a marker in any of the three fields
		// means the real values are in the zip64 record, which this reader does not follow.
		if (eocd >= 20 && u32(tail, eocd - 20) === SIGNATURE_ZIP64_LOCATOR) {
			throw new UserError(ZIP64_REFUSED, 422);
		}
		const count = u16(tail, eocd + 10);
		const cdSize = u32(tail, eocd + 12);
		const cdOffset = u32(tail, eocd + 16);
		if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
			throw new UserError(ZIP64_REFUSED, 422);
		}
		if (cdOffset + cdSize > source.size) {
			throw new UserError(NOT_A_ZIP, 422);
		}
		// v3's first check, and the reason it can never fire here: 100,000 entries need zip64.
		if (count > MAX_ENTRIES) {
			throw new UserError("The backup has too many files.", 422);
		}

		const window = new Window(source);
		const decoder = new TextDecoder("utf-8");
		const entries: ZipIndexEntry[] = [];
		const byName = new Map<string, ZipIndexEntry>();
		const seen = new Set<string>();
		let total = 0;
		let largest: string | null = null;
		let at = cdOffset;
		for (let i = 0; i < count; i += 1) {
			const head = await window.read(at, 46);
			if (head.length < 46 || u32(head, 0) !== SIGNATURE_CENTRAL) {
				throw new UserError(NOT_A_ZIP, 422);
			}
			const flags = u16(head, 8);
			const method = u16(head, 10);
			const crc = u32(head, 16);
			const compressed = u32(head, 20);
			const size = u32(head, 24);
			const nameLen = u16(head, 28);
			const extraLen = u16(head, 30);
			const commentLen = u16(head, 32);
			const offset = u32(head, 42);
			// A name longer than any entry the backup writes is refused by the name check below; the
			// window is what stops a hostile length from being a hostile read.
			const nameBytes = await window.read(at + 46, Math.min(nameLen, 512));
			const name = decoder.decode(nameBytes);
			at += 46 + nameLen + extraLen + commentLen;

			total += size;
			if (!entryNameOk(name) || seen.has(name)) {
				// v3's one sentence for both: a name the backup never writes, and a name twice.
				throw new UserError(`Unexpected file in backup: ${name.slice(0, 80)}`, 422);
			}
			seen.add(name);
			if (size > MAX_ENTRY && name !== "backup.json") {
				largest ??= name;
			}
			const entry: ZipIndexEntry = { name, method, size, compressed, crc, offset, flags };
			entries.push(entry);
			byName.set(name, entry);
		}
		if (total > MAX_UNPACKED) {
			throw new UserError("The backup is too large to unpack.", 422);
		}
		if (largest !== null) {
			throw new UserError(`A file in the backup is too large to restore: ${largest.slice(0, 80)}`, 422);
		}
		if (!byName.has("backup.json")) {
			throw new UserError("This is not an Apotheke backup (backup.json is missing).", 422);
		}

		return new ZipReader(source, entries, byName, window);
	}

	private async *stream(entry: ZipIndexEntry): EntryStream {
		if ((entry.flags & 1) !== 0) {
			throw new UserError(FAILED, 422);
		}
		if (entry.method !== 0 && entry.method !== 8) {
			throw new UserError(UNREADABLE, 422);
		}
		const head = await this.window.read(entry.offset, 30);
		if (head.length < 30 || u32(head, 0) !== SIGNATURE_LOCAL) {
			throw new UserError(NOT_A_ZIP, 422);
		}
		const start = entry.offset + 30 + u16(head, 26) + u16(head, 28);
		let at = start;
		let left = entry.compressed;
		const source = this.source;
		const raw = new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (left <= 0) {
					controller.close();
					return;
				}
				const want = Math.min(left, SLICE);
				const bytes = await source.read(at, want);
				if (bytes.length !== want) {
					controller.error(new UserError(FAILED, 422));
					return;
				}
				at += want;
				left -= want;
				controller.enqueue(bytes);
			},
		});
		const body = entry.method === 8 ? raw.pipeThrough(new DecompressionStream("deflate-raw")) : raw;
		const reader = body.getReader();
		let crc = 0;
		let produced = 0;
		try {
			for (;;) {
				const step = await reader.read();
				if (step.done) {
					break;
				}
				const value = step.value;
				crc = crc32(crc, value);
				produced += value.length;
				yield value;
			}
		} catch (error) {
			if (error instanceof UserError) {
				throw error;
			}
			// A deflate stream that will not decode is a damaged entry, which v3 answers with FAILED.
			throw new UserError(FAILED, 422);
		} finally {
			await reader.cancel().catch(() => undefined);
		}
		if (produced !== entry.size || crc !== entry.crc) {
			throw new UserError(FAILED, 422);
		}
	}
}
