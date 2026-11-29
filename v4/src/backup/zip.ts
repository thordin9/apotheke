// A zip written as a stream (plan §5 Phase 5 S2, D210's `store()`).
//
// v3 writes its zip to a file with `ZipArchive`, then reads that file back in 8 MiB parts. A Worker
// has no disk and 128 MB of memory, so the shape has to be the other way round: the entries are
// produced in order and the bytes go straight to a sink, which is the part writer.
//
// Two consequences that are decisions, not accidents:
//
//   * **Data descriptors** (general-purpose bit 3). A local file header normally carries the entry's
//     crc32 and sizes, which are only known after its data has been written — impossible without
//     seeking back. So each entry's header carries zeros and a data descriptor follows the data; the
//     central directory at the end has the real values, which is what every reader (libzip, Python's
//     `zipfile`, `unzip`) actually reads. That v3's own `ZipArchive` opens a zip written this way is
//     measured once in the S2 report rather than assumed.
//   * **DEFLATE comes from `CompressionStream('deflate-raw')`**, workerd's zlib. Raw deflate is
//     exactly what a zip entry's method 8 holds.
//
// **Which entries are compressed is v3's rule, measured rather than guessed.** `Backups::stored()`
// sets `CM_STORE` for `images/`, `thumbs/` and `originals/`; everything else is left at libzip's
// default, which compresses an entry and *stores* it when compressing made it no smaller (measured
// against the bulk PHP 8.4.23, libzip 1.11.4: a 17-byte PDF came back method 0 at 17 bytes, while
// `ORIGINAL`×3 came back method 8 at 12). `add()`'s "auto" mode is that rule; a caller that hands
// over bytes has them all, so measuring costs one compressed copy of one entry.
//
// **The compressed bytes are not libzip's, and that is a named delta, not an equality.** Same
// entries, same order, same methods, same crc32s and same uncompressed sizes as the backup v3
// makes of the same catalogue — but workerd's zlib and libzip 1.11.4 emit different deflate
// streams for the same input, so the *zip* differs in its total: 3,314 bytes here against v3's
// 3,193 for the seeded fixture, the 121 bytes sitting in `backup.json` and `originals/index.json`
// (both method 8, both stored entries identical). `test/backup-writer.spec.ts` therefore compares
// name, order, method, crc32 and uncompressed size and does **not** compare `compressed` — that
// is deliberate. Do not "fix" the capture by making it compare compressed sizes: it would pin
// this box's zlib version, fail on the next one, and tell a reader nothing about correctness.
//
// Not implemented, and named rather than half-done: no zip64. An entry or a whole zip past 4 GiB
// would need it, and a pharmacy catalogue that large is not the target; the limit is stated here so a
// later failure reads as this sentence rather than as corruption.

/** Where the zip's bytes go. `store()` hands this to the part writer. */
export type ZipSink = (chunk: Uint8Array) => Promise<void> | void;

/** A stored entry, as the central directory describes it: what a reader will report. */
export interface ZipEntry {
	readonly name: string;
	/** 0 = stored, 8 = deflated. */
	readonly method: number;
	/** Bytes before compression. */
	readonly size: number;
	/** Bytes after compression. */
	readonly compressed: number;
	/** CRC-32 of the uncompressed bytes. */
	readonly crc: number;
	/** Where the local header starts. */
	readonly offset: number;
}

const STORE = 0;
const DEFLATE = 8;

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

/** CRC-32 of a run of bytes, continuing from `crc` (start at 0). */
export const crc32 = (crc: number, bytes: Uint8Array): number => {
	let c = ~crc;
	for (const byte of bytes) {
		c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
	}
	return ~c >>> 0;
};

/** Raw DEFLATE of a whole entry, for the entries whose bytes are in hand. */
export const deflate = async (bytes: Uint8Array): Promise<Uint8Array> => {
	const stream = new CompressionStream("deflate-raw");
	const writer = stream.writable.getWriter();
	const pump = new Response(stream.readable).arrayBuffer();
	await writer.write(bytes);
	await writer.close();
	return new Uint8Array(await pump);
};

/** A little-endian field writer, for the headers (never for the data). */
class Fields {
	private readonly bytes: number[] = [];
	u16(value: number): this {
		this.bytes.push(value & 0xff, (value >>> 8) & 0xff);
		return this;
	}
	u32(value: number): this {
		this.bytes.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
		return this;
	}
	done(): Uint8Array {
		return Uint8Array.from(this.bytes);
	}
}

/** MS-DOS date and time, in UTC: what a zip header carries, at two-second resolution. */
const dosStamp = (at: Date): { time: number; date: number } => {
	const year = at.getUTCFullYear();
	return {
		time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (Math.floor(at.getUTCSeconds() / 2) & 0x1f),
		// 1980 is the format's epoch; an earlier date is clamped rather than wrapped.
		date: ((Math.max(year, 1980) - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
	};
};

const utf8 = new TextEncoder();

/** The zip, written in one pass: `add()` / `addStream()` in order, then `finish()`. */
export class ZipWriter {
	private readonly entries: ZipEntry[] = [];
	private offset = 0;
	private readonly time: number;
	private readonly date: number;
	private finished = false;

	constructor(
		private readonly sink: ZipSink,
		at: Date,
	) {
		const stamp = dosStamp(at);
		this.time = stamp.time;
		this.date = stamp.date;
	}

	/** One entry whose bytes are in hand. `mode` is v3's (and libzip's) choice for it. */
	async add(name: string, bytes: Uint8Array, mode: "store" | "deflate" | "auto"): Promise<ZipEntry> {
		let method = STORE;
		let data = bytes;
		if (mode !== "store") {
			const compressed = await deflate(bytes);
			if (mode === "deflate" || compressed.length < bytes.length) {
				method = DEFLATE;
				data = compressed;
			}
		}
		const entry = await this.startEntry(name, method);
		await this.emit(data);
		return this.endEntry(entry, crc32(0, bytes), data.length, bytes.length);
	}

	/**
	 * One entry produced as it is written: `backup.json`. Always deflated, because it is the one entry
	 * that cannot be held to be measured — and the JSON does compress (5,341 bytes to 1,834 on the S2
	 * fixture). v3 lets libzip choose there too; a dump that did not compress would be stored by v3
	 * and deflated here, a size difference no reader sees.
	 */
	async addStream(name: string, source: AsyncIterable<Uint8Array>): Promise<ZipEntry> {
		const entry = await this.startEntry(name, DEFLATE);
		let crc = 0;
		let size = 0;
		let compressed = 0;
		const stream = new CompressionStream("deflate-raw");
		const reader = stream.readable.getReader();
		// The reader's rejection is claimed here, at the moment it is created: a handler attached only
		// later would leave the rejection briefly unhandled, which a runtime reports even though the
		// caller does see the error.
		let pumped: unknown = null;
		const pump = (async () => {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) {
					return;
				}
				compressed += value.length;
				await this.emit(value);
			}
		})().catch((error: unknown) => {
			pumped = error;
		});
		const writer = stream.writable.getWriter();
		try {
			for await (const chunk of source) {
				crc = crc32(crc, chunk);
				size += chunk.length;
				await writer.write(chunk);
			}
			await writer.close();
		} catch (error) {
			// The sink refused a chunk (a part that would not store, a fence that moved): abort the
			// stream and drain the reader before rethrowing, so nothing is left in flight.
			await writer.abort().catch(() => undefined);
			await pump;
			throw error;
		}
		await pump;
		if (pumped !== null) {
			throw pumped;
		}
		return this.endEntry(entry, crc, compressed, size);
	}

	/** The central directory and the end record. Every entry's real sizes are here. */
	async finish(): Promise<readonly ZipEntry[]> {
		if (this.finished) {
			throw new Error("ZipWriter: finish twice");
		}
		this.finished = true;
		const directory = this.offset;
		for (const entry of this.entries) {
			const nameBytes = utf8.encode(entry.name);
			await this.emit(
				new Fields()
					.u32(0x02014b50)
					.u16(20) // version made by
					.u16(20) // version needed
					.u16(this.flagsFor(entry.name))
					.u16(entry.method)
					.u16(this.time)
					.u16(this.date)
					.u32(entry.crc)
					.u32(entry.compressed)
					.u32(entry.size)
					.u16(nameBytes.length)
					.u16(0) // extra
					.u16(0) // comment
					.u16(0) // disk
					.u16(0) // internal attributes
					.u32(0) // external attributes
					.u32(entry.offset)
					.done(),
			);
			await this.emit(nameBytes);
		}
		const size = this.offset - directory;
		await this.emit(
			new Fields()
				.u32(0x06054b50)
				.u16(0)
				.u16(0)
				.u16(this.entries.length)
				.u16(this.entries.length)
				.u32(size)
				.u32(directory)
				.u16(0)
				.done(),
		);
		return this.entries;
	}

	/** The local header and the name. The crc and the sizes are in the descriptor that follows. */
	private async startEntry(
		name: string,
		method: number,
	): Promise<{ name: string; method: number; offset: number }> {
		if (this.finished) {
			throw new Error("ZipWriter: add after finish");
		}
		const nameBytes = utf8.encode(name);
		const offset = this.offset;
		await this.emit(
			new Fields()
				.u32(0x04034b50)
				.u16(20)
				.u16(this.flagsFor(name))
				.u16(method)
				.u16(this.time)
				.u16(this.date)
				.u32(0) // crc32: in the descriptor
				.u32(0) // compressed size: in the descriptor
				.u32(0) // uncompressed size: in the descriptor
				.u16(nameBytes.length)
				.u16(0)
				.done(),
		);
		await this.emit(nameBytes);
		return { name, method, offset };
	}

	/** The data descriptor, and the entry as the directory will describe it. */
	private async endEntry(
		entry: { name: string; method: number; offset: number },
		crc: number,
		compressed: number,
		size: number,
	): Promise<ZipEntry> {
		await this.emit(new Fields().u32(0x08074b50).u32(crc).u32(compressed).u32(size).done());
		const stored: ZipEntry = {
			name: entry.name,
			method: entry.method,
			offset: entry.offset,
			size,
			compressed,
			crc,
		};
		this.entries.push(stored);
		return stored;
	}

	private flagsFor(name: string): number {
		// Bit 3: crc and sizes follow the data. Bit 11: the name is UTF-8, only when it is not ASCII
		// (as libzip does — every name a backup writes is ASCII).
		return 0x0008 | (/^[\x20-\x7e]*$/.test(name) ? 0 : 0x0800);
	}

	private async emit(bytes: Uint8Array): Promise<void> {
		this.offset += bytes.length;
		await this.sink(bytes);
	}
}
