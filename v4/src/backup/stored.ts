// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The stored backups (plan §5 Phase 5, D210): v3's `modules/Backup/StoredBackups.php`. A backup lives
// in the data storage under `backups/`, one folder per backup:
//
//   backups/<id>/part-00001 …   the zip in parts of PART_BYTES
//   backups/<id>/manifest.json  written last, so a backup is listed only once every part is stored
//
// and the id is the UTC time plus six random hex characters (`20261112-093000-1a2b3c`), which sorts
// oldest first as a string. `get()` answers **null** for anything malformed rather than repairing it:
// the manifest is a record of what was stored, and a record that had to be fixed up on read is not
// one. `all()` is newest first, exports included; "neither counted nor pruned" is a `prune()` rule.
//
// S1 was the read side (`get`, `all`, `bytes`, `keep`). S2 added the write side, and it is the same
// class in v3 and here: `store()` — `Backups::create()` from `create.ts`, into the parts cut below —
// `prune()`, which is the keep rule *and* the 24-hour orphan sweep (not a timer: a step of `prune()`,
// whose only caller is `store()`), and `discard()`, which deletes a manifest before its parts so a
// half-deleted backup is never listed.
//
// The writer is a dependency rather than a field this class builds: the two read routes (`api.ts`)
// build a store for a listing and a download, and a `BackupWriter` needs the catalogue's settings and
// a database, which a GET has no reason to assemble. A store built without one answers the reads and
// refuses `store()` with a message that says so — the alternative, an object that silently cannot
// write, is the trap this shape avoids.
//
// Two v3 details that are *not* translatable and are therefore absent rather than faked:
//
//   * `keysOf()` has a `LocalStorage` branch that lists a directory with `scandir()`, and
//     `removeFolder()` calls `rmdir()`. Object storage has no folders: `Blobs::list()` on the prefix
//     is the whole of it, on R2 and on the disk bucket alike.
//   * v3's `store()` wrote the zip to a temp file, read it back in parts, then hashed the file. There
//     is no file here: the zip arrives as a stream (`create.ts`), the parts are cut from it as it
//     fills, and the size and the digest are counted on the way past (`Sha256`, because
//     `crypto.subtle.digest` cannot be fed one chunk at a time).

import type { Sql } from "../db/sql";
import { statement } from "../db/sql";
import type { Blobs } from "../platform/blobs";
import { type Clock, systemClock } from "../platform/clock";
import type { BackupWriter } from "./create";
import { TABLES } from "./dump";
import { Sha256, sha256Hex } from "./sha256";

/** `StoredBackups::PREFIX`: every backup lives under this prefix, and nothing else does. */
export const PREFIX = "backups/";

/** `StoredBackups::PART_BYTES`: 8 MiB, one part per object read. */
export const PART_BYTES = 8 * 1024 * 1024;

/** `StoredBackups::KIND_PRE_RESTORE`: the backup a restore makes before it replaces the catalogue. */
export const KIND_PRE_RESTORE = "pre-restore";

/** `StoredBackups::KIND_EXPORT`: a backup the hosting side asked for; never counted, never pruned. */
export const KIND_EXPORT = "export";

/** `StoredBackups::FAILED`. S2's `store()` answers it; kept here because the sentence is the store's. */
export const FAILED =
	"The current catalog could not be backed up before the restore, so nothing was restored.";

/** `StoredBackups::ORPHAN_SECONDS`: when a folder with no manifest is left by a `store()` that stopped. */
export const ORPHAN_SECONDS = 86400;

/** `StoredBackups::ID`: the UTC time and six hex characters, anchored at both ends. */
const ID = /^\d{8}-\d{6}-[a-f0-9]{6}$/;

/** `StoredBackups::files()`'s digest rule. */
const SHA256 = /^[a-f0-9]{64}$/;

/** One stored part, as the manifest records it. `key` is relative to the backup's folder. */
export interface BackupPart {
	readonly key: string;
	readonly size: number;
	readonly sha256: string;
}

/** `@phpstan-type Manifest`: the decoded manifest, in v3's key order. */
export interface BackupManifest {
	readonly id: string;
	readonly created_at: string;
	readonly kind: string;
	readonly size: number;
	readonly sha256: string;
	readonly parts: number;
	readonly by: string | null;
	/** `null` for a manifest written before v3 recorded its parts (`array_key_exists('files')` false). */
	readonly files: readonly BackupPart[] | null;
}

/**
 * `UserError('This backup is no longer complete.', 410)` — a part named by the manifest is not in the
 * store. v3 throws it from `bytes()` while the response is already streaming, so the status never
 * reaches the client there; this slice assembles the bytes first and can answer it.
 */
export class IncompleteBackup extends Error {
	/** `UserError`'s code is the HTTP status. */
	readonly status = 410;

	constructor() {
		super("This backup is no longer complete.");
		this.name = "IncompleteBackup";
	}
}

/**
 * `UserError(StoredBackups::FAILED, 0)` — the backup could not be made or stored, and nothing is
 * kept. v3's code is 0, which is no status: its handler renders a 500 with the sentence.
 */
export class BackupFailed extends Error {
	readonly status = 0;

	constructor(cause: unknown) {
		super(FAILED, { cause });
		this.name = "BackupFailed";
	}
}

/** `partName()`: a part's key relative to its backup's folder, five digits. */
export const partName = (n: number): string => `part-${String(n).padStart(5, "0")}`;

/** `part()`: a part's key under the installation prefix. */
export const partKey = (id: string, n: number): string => `${PREFIX}${id}/${partName(n)}`;

/** `manifestKey()`. */
export const manifestKey = (id: string): string => `${PREFIX}${id}/manifest.json`;

/** `gmdate('Ymd-His', …)`: the compact UTC stamp an id starts with. */
const compactStamp = (at: Date): string => {
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${at.getUTCFullYear()}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}-${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}`;
};

/** `bin2hex(random_bytes($n))`. */
const randomHex = (n: number): string => {
	const bytes = crypto.getRandomValues(new Uint8Array(n));
	return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/**
 * `DateTimeImmutable::createFromFormat('!Ymd-His', substr($id, 0, 15), UTC)`, or null when the
 * first fifteen characters are not a time — the sweep's guard, and it is `!`-strict: a nonsense date
 * like `20261332-250000` is null, not a rolled-over one.
 */
const utcOfId = (id: string): Date | null => {
	const match = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(id.slice(0, 15));
	if (match === null) {
		return null;
	}
	const [year, month, day, hour, minute, second] = match.slice(1).map(Number) as [
		number,
		number,
		number,
		number,
		number,
		number,
	];
	const at = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
	if (
		at.getUTCFullYear() !== year ||
		at.getUTCMonth() !== month - 1 ||
		at.getUTCDate() !== day ||
		at.getUTCHours() !== hour ||
		at.getUTCMinutes() !== minute ||
		at.getUTCSeconds() !== second
	) {
		return null;
	}
	return at;
};

/**
 * PHP's `json_decode($raw, true, 5)`: `depth` is the level count including the value itself, so a
 * fifth level of *containers* is a `JsonException` and the manifest is not read. The depth check is
 * here rather than left out because "null for any malformation" is the rule, and unbounded nesting
 * is one of the malformations v3 refuses.
 */
const depthOf = (value: unknown): number => {
	if (value === null || typeof value !== "object") {
		return 1;
	}
	let deepest = 1;
	for (const child of Object.values(value as Record<string, unknown>)) {
		deepest = Math.max(deepest, depthOf(child));
	}
	return deepest + 1;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `files()`: exactly one entry per part, in order — key `part-0000n` relative to the folder, a size,
 * a 64-hex sha256 — and the sizes adding up to the backup's size. Null for anything else.
 */
const readFiles = (files: unknown, parts: number, size: number): BackupPart[] | null => {
	if (!Array.isArray(files) || files.length !== parts) {
		return null;
	}
	const out: BackupPart[] = [];
	let total = 0;
	for (const [i, entry] of files.entries()) {
		if (!isRecord(entry)) {
			return null;
		}
		const { key, size: partSize, sha256 } = entry;
		if (
			key !== partName(i + 1) ||
			typeof partSize !== "number" ||
			!Number.isInteger(partSize) ||
			partSize < 0 ||
			typeof sha256 !== "string" ||
			!SHA256.test(sha256)
		) {
			return null;
		}
		total += partSize;
		out.push({ key, size: partSize, sha256 });
	}
	return total === size ? out : null;
};

/** What a store needs to write. A store built for reads alone leaves it out. */
export interface StoreWriting {
	/** `Backups`: the zip, streamed into the parts this class cuts. */
	readonly writer: BackupWriter;
	/** `Clock`: the id's time, the manifest's `created_at`, and the orphan sweep's window. */
	readonly clock?: Clock;
	/** Bytes per part. v3's tests construct it with 1,000, which is why it is a parameter. */
	readonly partBytes?: number;
}

/**
 * `Backups::counts()`: `COUNT(*)` for each of the twelve tables, in `TABLES` order — the numbers the
 * `/backup` page prints (S6b.3).
 *
 * v3's `tableExists()` guard before each count has no v4 subject: every backend v4 ships runs the
 * same migrations, so all twelve tables exist by the time an install answers a request, and a table
 * that did not would be a broken install rather than a page with fewer rows. A missing table therefore
 * throws here instead of being quietly left out — the ordinary fail-loud answer.
 */
export const counts = async (sql: Sql): Promise<Record<string, number>> => {
	const out: Record<string, number> = {};
	for (const table of TABLES) {
		const rows = await sql.all(statement(`SELECT COUNT(*) AS n FROM ${table}`));
		out[table] = Number(rows[0]?.n ?? 0);
	}
	return out;
};

/** The store: v3's `StoredBackups`. Reads always; writes when it was given a writer. */
export class StoredBackups {
	private readonly clock: Clock;

	private readonly partBytes: number;

	constructor(
		private readonly blobs: Blobs,
		private readonly kept: number,
		private readonly writing?: StoreWriting,
	) {
		this.clock = writing?.clock ?? systemClock;
		this.partBytes = writing?.partBytes ?? PART_BYTES;
	}

	/** `keep()`: how many stored backups are kept (`backup.keep`, from `uploads.restore_keep_backups`). */
	keep(): number {
		return this.kept;
	}

	/**
	 * `get()`: one manifest, or null. Null for an id that is not an id, a missing manifest, bytes that
	 * are not UTF-8 JSON, JSON deeper than v3 decodes, a field of the wrong type, an `id` that is not
	 * the folder it was read from, `parts` below one, and a `files` list that is not exactly one entry
	 * per part. A manifest with no `files` at all is read — that is a backup from before v3 wrote them.
	 */
	async get(id: string): Promise<BackupManifest | null> {
		if (!ID.test(id)) {
			return null;
		}
		const raw = await this.blobs.get(manifestKey(id));
		if (raw === null) {
			return null;
		}
		let text: string;
		try {
			// `json_decode()` refuses a document that is not valid UTF-8; `fatal` is the same refusal.
			text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
		} catch {
			return null;
		}
		let decoded: unknown;
		try {
			decoded = JSON.parse(text);
		} catch {
			return null;
		}
		if (!isRecord(decoded) || depthOf(decoded) > 5) {
			return null;
		}
		const { size, parts, created_at: createdAt, kind, sha256, by } = decoded;
		if (
			decoded.id !== id ||
			typeof size !== "number" ||
			!Number.isInteger(size) ||
			typeof parts !== "number" ||
			!Number.isInteger(parts) ||
			parts < 1 ||
			typeof createdAt !== "string" ||
			typeof kind !== "string" ||
			typeof sha256 !== "string"
		) {
			return null;
		}
		let files: BackupPart[] | null = null;
		if (Object.hasOwn(decoded, "files")) {
			files = readFiles(decoded.files, parts, size);
			if (files === null) {
				return null;
			}
		}
		return {
			id,
			created_at: createdAt,
			kind,
			size,
			sha256,
			parts,
			by: typeof by === "string" ? by : null,
			files,
		};
	}

	/** `all()`: the stored backups, newest first — the id sorts by time, so the string order is it. */
	async all(): Promise<BackupManifest[]> {
		const ids = await this.ids();
		ids.sort();
		ids.reverse();
		const out: BackupManifest[] = [];
		for (const id of ids) {
			const manifest = await this.get(id);
			if (manifest !== null) {
				out.push(manifest);
			}
		}
		return out;
	}

	/**
	 * `bytes()`: the zip, one part at a time. A part the manifest names but the store does not hold is
	 * `IncompleteBackup` (v3's `UserError('This backup is no longer complete.', 410)`).
	 */
	async bytes(manifest: BackupManifest): Promise<Uint8Array[]> {
		const out: Uint8Array[] = [];
		for (let n = 1; n <= manifest.parts; n += 1) {
			const part = await this.blobs.get(partKey(manifest.id, n));
			if (part === null) {
				throw new IncompleteBackup();
			}
			out.push(new Uint8Array(part));
		}
		return out;
	}

	/**
	 * `store()`: back the whole catalogue up, keep it, then prune the oldest beyond `keep()`.
	 *
	 * The zip is produced by `Backups::create()` into the sink below, which cuts it into parts of
	 * `partBytes` as it fills — no file, no whole zip in memory, the digest and the size counted on the
	 * way past. `proceed` runs before every part and once before the manifest, exactly where v3 calls
	 * it, so a caller can stop a backup that should no longer run (S3's restore fence and the ops path
	 * both need it). It may be async — the ops lease (`ops.ts`, S6b.2) re-reads its claim inside it,
	 * which v3's closure could do because PHP's `$this->row()` is synchronous (D271).
	 *
	 * The manifest is written **last**: a backup is listed only once every part is stored. Any failure
	 * before that deletes what was written and answers `BackupFailed`, so a failed attempt leaves no
	 * listing behind — only parts, and only until the next `store()`'s sweep takes them.
	 */
	async store(
		kind: string,
		by: string | null,
		proceed?: () => void | Promise<void>,
	): Promise<BackupManifest> {
		const writer = this.writing?.writer;
		if (writer === undefined) {
			throw new Error("StoredBackups::store() needs a writer: this store was built for reads");
		}
		const tick = proceed ?? (() => undefined);
		const id = `${compactStamp(this.clock.now())}-${randomHex(3)}`;
		const files: BackupPart[] = [];
		const whole = new Sha256();
		let parts = 0;
		let size = 0;
		let pending: Uint8Array[] = [];
		let pendingLength = 0;

		const emit = async (bytes: Uint8Array): Promise<void> => {
			await tick();
			parts += 1;
			await this.blobs.put(partKey(id, parts), bytes);
			files.push({ key: partName(parts), size: bytes.length, sha256: sha256Hex(bytes) });
			whole.update(bytes);
			size += bytes.length;
		};
		const drain = async (): Promise<void> => {
			while (pendingLength >= this.partBytes) {
				const out = new Uint8Array(this.partBytes);
				let filled = 0;
				while (filled < this.partBytes) {
					const head = pending[0] as Uint8Array;
					const take = Math.min(head.length, this.partBytes - filled);
					out.set(head.subarray(0, take), filled);
					filled += take;
					if (take === head.length) {
						pending.shift();
					} else {
						pending[0] = head.subarray(take);
					}
				}
				pendingLength -= this.partBytes;
				await emit(out);
			}
		};

		let manifest: BackupManifest;
		try {
			await writer.create(async (chunk) => {
				pending.push(chunk);
				pendingLength += chunk.length;
				await drain();
			});
			// The last part is short, and a zip that ended on a boundary gets no empty one: v3's read
			// loop stops at `''` once it has written something.
			if (pendingLength > 0) {
				const rest = new Uint8Array(pendingLength);
				let at = 0;
				for (const chunk of pending) {
					rest.set(chunk, at);
					at += chunk.length;
				}
				pending = [];
				pendingLength = 0;
				await emit(rest);
			}
			await tick();
			manifest = {
				id,
				created_at: this.clock.stamp(),
				kind,
				size,
				sha256: whole.hex(),
				parts,
				by,
				files,
			};
			await this.blobs.put(manifestKey(id), JSON.stringify(manifest));
		} catch (error) {
			// v3: forget the parts, then the folder — and with object storage there is no folder.
			for (let n = 1; n <= parts; n += 1) {
				await this.forget(partKey(id, n));
			}
			throw new BackupFailed(error);
		}
		// v3 prunes after the manifest, outside the try: a prune that fails must not delete the backup
		// that was just made.
		await this.prune();
		return manifest;
	}

	/**
	 * `prune()`: delete the oldest backups beyond `keep()`, then the parts of a `store()` that stopped
	 * before it wrote a manifest.
	 *
	 * Exports are neither counted nor deleted: the hosting side asked for them and removes them itself.
	 * The sweep is **not a timer** — it lives here, and `store()` is its only caller — so a failed
	 * store's parts wait for the next successful one, and then only once they are a day old. The age is
	 * the id's own timestamp in UTC, not a file time; a folder whose manifest **exists** is never swept,
	 * even when that manifest is one `get()` refuses to read.
	 */
	async prune(): Promise<void> {
		const all = await this.ids();
		const kept: string[] = [];
		for (const id of all) {
			const manifest = await this.get(id);
			if (manifest !== null && manifest.kind !== KIND_EXPORT) {
				kept.push(id);
			}
		}
		kept.sort();
		for (const id of kept.slice(0, Math.max(0, kept.length - this.kept))) {
			await this.discard(id);
		}
		const now = Math.floor(this.clock.now().getTime() / 1000);
		for (const id of all) {
			const made = utcOfId(id);
			if (made === null || now - Math.floor(made.getTime() / 1000) < ORPHAN_SECONDS) {
				continue;
			}
			try {
				if ((await this.blobs.head(manifestKey(id))) !== null) {
					continue;
				}
				for (const key of await this.blobs.list(`${PREFIX}${id}/`)) {
					await this.forget(key);
				}
			} catch {
				// Best effort: the next prune tries again.
			}
		}
	}

	/**
	 * `discard()`: delete one backup — the manifest **first**, so a half-deleted one is never listed,
	 * then its parts. An id that is not an id is ignored, and a manifest this store refuses to read
	 * still has its key deleted, with no parts: `parts` comes from the manifest, and there is none.
	 */
	async discard(id: string): Promise<void> {
		if (!ID.test(id)) {
			return;
		}
		const manifest = await this.get(id);
		await this.forget(manifestKey(id));
		for (let n = 1; n <= (manifest?.parts ?? 0); n += 1) {
			await this.forget(partKey(id, n));
		}
	}

	/** Best effort, as v3's `forget()`: the next prune tries again. */
	private async forget(key: string): Promise<void> {
		try {
			await this.blobs.delete(key);
		} catch {
			// Best effort: the next prune tries again.
		}
	}

	/**
	 * `ids()`: the folders under `backups/` whose name is an id. v3 read a directory on local disk and
	 * paged the object listing on R2; here both are one prefix listing, and `Blobs::list()` pages.
	 */
	private async ids(): Promise<string[]> {
		const names = new Set<string>();
		for (const key of await this.blobs.list(PREFIX)) {
			const first = key.slice(PREFIX.length).split("/")[0];
			if (first !== undefined && ID.test(first)) {
				names.add(first);
			}
		}
		return [...names];
	}
}
