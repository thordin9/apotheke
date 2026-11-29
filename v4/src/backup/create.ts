// The portable backup zip (plan §5 Phase 5 S2, D210): v3's `Backups::create()`.
//
// The entries are v3's, in v3's order, with v3's compression choice per entry:
//
//   backup.json            the dump (`dump.ts`), deflated
//   images/<file>          every served photo the rows name, stored (a JPEG does not compress)
//   thumbs/<file>          its thumbnail, stored; a photo without one is added without it
//   originals/index.json   served name → kept camera file, when any photo still has one
//   originals/<base>       those kept files
//   files/<file>           every attachment the rows name, deflated
//
// A named file that is not in the store is collected in `missing` and the backup still happens —
// v3's rule, and the reason a restore can report "three photos were already gone" instead of failing.
//
// **The streaming shape.** v3 spools the dump to a file, adds every file by path, and writes a zip
// file; `StoredBackups::store()` then reads that file in 8 MiB parts. A Worker has neither disk nor
// the memory for a whole zip, so the same bytes are produced on the way out: `create()` writes the
// entries into a `ZipWriter` whose sink is the caller's, and `store()` cuts that stream into parts as
// it fills. Memory is one entry at a time — and for `backup.json` not even that, since it is a
// generator. Nothing here holds the catalogue.
//
// What v3 had that has no v4 subject, named rather than faked:
//
//   * `tmpDir()`, `stored-<hex>.zip`, `filesize()` and `hash_file()` — there is no temp file: the size
//     and the digest are counters on the stream (`stored.ts`).
//   * the writable-folder checks and the 507 `NO_SPACE` — there is no disk to fill. The bound that
//     replaces it is memory, and it is bounded by the largest single object rather than by the
//     catalogue; a 128 MB Worker would fail on an object that large, and no upload the app accepts
//     (`attach_max_mb`, `image_full_max`) is.
//   * `spool()`ing remote objects to a temp file, `umask(0077)` and `ZipArchive`'s file-mode bits —
//     object storage has no permissions and no folder entries, and the bytes never touch a disk.
//
// And one assumption that is a decision, because nothing in v4 has written a kept original yet: the
// media pipeline is P4, and it will store camera files under `originals/` in the same bucket the rest
// of the media lives in. `ORIGINALS_PREFIX` below is the single place that layout is spelled; when P4
// lands, this is the line it checks.

import type { Sql } from "../db/sql";
import type { Blobs } from "../platform/blobs";
import { prefixed } from "../platform/blobs";
import type { Clock } from "../platform/clock";
import type { AppConfig } from "../platform/config";
import { Dump, validOriginalName } from "./dump";
import { type ZipSink, ZipWriter } from "./zip";

/** Where kept originals live, as a prefix of the one bucket. P4's media pipeline owns this layout. */
export const ORIGINALS_PREFIX = "originals/";

/**
 * What `create()` did, as v3's `Backups::create()` returns it: the row count per table it wrote, the
 * photos it added, the files it could not find, and the zip's size.
 */
export interface BackupStats {
	readonly tables: Readonly<Record<string, number>>;
	readonly photos: number;
	readonly missing: readonly string[];
	readonly bytes: number;
}

/** Everything the writer reads. */
export interface BackupSources {
	readonly sql: Sql;
	/** The data store: `images/`, `thumbs/`, `files/`. */
	readonly blobs: Blobs;
	/** The kept originals, already viewed under `originals/`; null when the install keeps none. */
	readonly originals: Blobs | null;
	readonly config: AppConfig;
	readonly clock: Clock;
	readonly driver: "d1" | "sqlite";
}

/** A small file read whole: an entry is added after its bytes are in hand, and each is bounded. */
const bytesOf = (buffer: ArrayBuffer): Uint8Array => new Uint8Array(buffer);

/** The zip writer, as `store()` needs it: produce the whole zip into a sink. */
export interface BackupWriter {
	create(sink: ZipSink): Promise<BackupStats>;
}

/** v3's `Backups`: the zip, streamed. */
export class Backups implements BackupWriter {
	constructor(private readonly sources: BackupSources) {}

	async create(sink: ZipSink): Promise<BackupStats> {
		const { sql, blobs, config, clock, driver } = this.sources;
		const originals = this.sources.originals ?? prefixed(blobs, ORIGINALS_PREFIX);
		let bytes = 0;
		const zip = new ZipWriter(async (chunk) => {
			bytes += chunk.length;
			await sink(chunk);
		}, clock.now());

		const dump = new Dump({ sql, config, now: clock.stamp(), driver });
		const text = new TextEncoder();
		const document = (async function* () {
			for await (const piece of dump.chunks()) {
				yield text.encode(piece);
			}
		})();
		await zip.addStream("backup.json", document);

		const missing: string[] = [];
		let photos = 0;
		for (const file of dump.photos()) {
			const full = await blobs.get(`images/${file}`);
			if (full === null) {
				missing.push(file);
				continue;
			}
			await zip.add(`images/${file}`, bytesOf(full), "store");
			const thumb = await blobs.get(`thumbs/${file}`);
			if (thumb !== null) {
				await zip.add(`thumbs/${file}`, bytesOf(thumb), "store");
			}
			photos += 1;
		}

		const index = await this.originalIndex(dump.photos(), originals);
		const bases = Object.values(index);
		if (bases.length > 0) {
			// `json_encode($index, JSON_UNESCAPED_SLASHES|JSON_THROW_ON_ERROR)`, keys already sorted.
			await zip.add("originals/index.json", text.encode(JSON.stringify(index)), "auto");
			for (const base of bases) {
				const full = await originals.get(base);
				if (full === null) {
					missing.push(base);
					continue;
				}
				await zip.add(`originals/${base}`, bytesOf(full), "store");
			}
		}

		for (const file of dump.attachments()) {
			const full = await blobs.get(`files/${file}`);
			if (full === null) {
				missing.push(file);
				continue;
			}
			await zip.add(`files/${file}`, bytesOf(full), "auto");
		}

		await zip.finish();
		return { tables: dump.counts, photos, missing, bytes };
	}

	/**
	 * `Backups::originalIndex()`: served name → the kept camera file, for the photos that still have
	 * one. v3 finds it through `originals/map/<first 32 of the served name>`, whose contents are the
	 * base name; the name is checked before it is looked up, and again after.
	 */
	private async originalIndex(
		photoNames: readonly string[],
		originals: Blobs,
	): Promise<Record<string, string>> {
		const index: Record<string, string> = {};
		for (const file of [...photoNames].sort()) {
			const pointer = await originals.get(`map/${file.slice(0, 32)}`);
			if (pointer === null) {
				continue;
			}
			const base = new TextDecoder().decode(pointer).trim();
			if (!validOriginalName(base) || (await originals.get(base)) === null) {
				continue;
			}
			index[file] = base;
		}
		return index;
	}
}
