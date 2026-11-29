// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The stored backups (plan §5 Phase 5 S1, D210): v3's `modules/Backup/StoredBackups.php`, the read
// side only. A backup lives in the data storage under `backups/`, one folder per backup:
//
//   backups/<id>/part-00001 …   the zip in parts of PART_BYTES
//   backups/<id>/manifest.json  written last, so a backup is listed only once every part is stored
//
// and the id is the UTC time plus six random hex characters (`20261112-093000-1a2b3c`), which sorts
// oldest first as a string. `get()` answers **null** for anything malformed rather than repairing it:
// the manifest is a record of what was stored, and a record that had to be fixed up on read is not
// one. `all()` is newest first, exports included — `KIND_EXPORT`'s "neither counted nor pruned" is a
// `prune()` rule and `prune()` is S2's.
//
// What this slice does **not** have, and the same file says why in v3: `store()` (S2 — the ZIP writer
// and the database dump), `prune()` / `discard()` (S2 — the 24-hour orphan sweep and the manifest-first
// delete), and `bytes()`'s streaming caller (S6). Nothing here writes or deletes a byte, which is why
// the oracle is a real v3 install's own backups rather than anything this code could produce.
//
// Two v3 details that are *not* translatable and are therefore absent rather than faked:
//
//   * `keysOf()` has a `LocalStorage` branch that lists a directory with `scandir()`, and
//     `removeFolder()` calls `rmdir()`. Object storage has no folders: `Blobs::list()` on the prefix
//     is the whole of it, on R2 and on the disk bucket alike.
//   * the store's constructor took the storage *and* `Backups` (the ZIP writer) because `store()`
//     needed both. With `store()` in S2, this constructor takes the `Blobs` port and `keep`, and the
//     writer will add its dependency when it lands.
//
// `PART_BYTES` and the two kind names are kept as v3 had them even though nothing here splits a zip:
// `parts` is read from the manifest and `bytes()` walks it, so the numbers belong to the reader.

import type { Blobs } from "../platform/blobs";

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

/** `partName()`: a part's key relative to its backup's folder, five digits. */
export const partName = (n: number): string => `part-${String(n).padStart(5, "0")}`;

/** `part()`: a part's key under the installation prefix. */
export const partKey = (id: string, n: number): string => `${PREFIX}${id}/${partName(n)}`;

/** `manifestKey()`. */
export const manifestKey = (id: string): string => `${PREFIX}${id}/manifest.json`;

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

/** The store: v3's `StoredBackups`, reads only. */
export class StoredBackups {
	constructor(
		private readonly blobs: Blobs,
		private readonly kept: number,
	) {}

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
