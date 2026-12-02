// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// Chunked restore uploads (plan §5 Phase 5 S3a–S3c, D218): the store half of `POST /api/v1/restores…`,
// and — from S3c — `confirm()`, the protocol that turns a finished upload into an outcome.
//
// v3 has two implementations of this store and the class chooses between them
// (`modules/Backup/RestoreUploads.php`, `:113-127`): the filesystem one, which serialises with
// `flock()` and appends chunks to one `data.part`, and `modules/Backup/RestoreObjectStore.php`, which
// uses conditional writes on a versioned storage. A Worker has neither a `flock` nor an append, and
// v4 has one storage port (`Blobs`) for both runtimes, so the **object-storage shape is the one carried
// over** — its conditional writes (`Blobs.putIf`), its lease (`src/platform/lease.ts`), its
// per-upload manifest, and the rule it states in its own header: nothing is written that the read side
// would then have to repair. The deltas from v3's two files, named rather than hidden:
//
//   * **the start is serialised by a lease, not an `flock`** (`uploads/restore/leases/create`, v3's own
//     object-storage answer). `testParallelCreatesLeaveOneUploadPerAccount` is the oracle and runs here
//     as eight concurrent `create()` calls.
//   * **a chunk is its own object** (`<id>/chunks/<n>`), because R2 has no append: writing one
//     `data.part` per chunk would rewrite the whole file each time. `finish()` (S3b) reads them in
//     order; v3's `data.part` key has no v4 subject.
//   * **no `index.json`**: the object store listed its uploads from one CAS'd index, while `Blobs.list()`
//     pages a prefix natively (D210), so a listing is one read and there is nothing to keep in step.
//   * **no free-space check and no `507`**: `disk_free_space()` has no hosted subject, so `create()`
//     keeps the cap (`maxOpen`) and drops the disk half, which is v3's own `freeBytes === null` branch.
//   * **the symlink, `rmdir`, `.removing-` and create.lock-inode checks have no v4 subject**: object
//     storage has no folders, links or modes. What survives of them is that an id is matched whole
//     (`/^[a-f0-9]{32}$/`, anchored) and that a removal is a delete of the keys this store wrote.
//   * **`finish()` reads the chunks, and nothing else**: S3b. v3 spooled the uploaded parts into one
//     temp file, hashed that file, then opened it; here the chunks stay where they are and the hash
//     and the reader both walk them (`Chunked`), so the two spools, `tempnam()`, the `xb` open and
//     the `fflush`/`fclose` checks have no subject. What survives is what they were for: every byte
//     counted, and a short or missing chunk still refuses rather than hashing a truncated file.
//   * **`confirm()` writes `applying` and the outcome, and never applies anything itself**: the
//     restore is the caller's (S3d), handed in as a function, exactly as v3 took a `Closure`. No route
//     calls it yet, because on every backend v4 ships `RestoreConfirmJob::asynchronous()` is true —
//     `Sql` has no connection — so the controller answers 202 and the job is S4. That is why this
//     method is dead code until S4, said here rather than discovered later.
//   * **the staged branches of `interruptedManifest()` are carried, and the stage is optional**: a
//     stopped restore whose swap committed is `restored` (APPLIED) or `restored` with a second warning
//     (REPLACED), and one that never swapped is `failed` with v3's sentence (NONE); with no stage
//     (S3a's four routes) the default `interrupted` branch is what v3 answers with no stage too.
//
// The manifest is v3's, byte for byte: the same keys in the same order (`owner, size, sha256,
// chunk_size, received, next, status`, then `fingerprint`/`result`/`pending` only where v3 writes
// them), the same statuses, and `create()` answers the array it wrote.

import { UserError } from "../auth/users";
import type { Blobs } from "../platform/blobs";
import { ObjectLease } from "../platform/lease";
import type { RestoreStage } from "./restore-stage";
import { APPLIED, NONE, REPLACED } from "./restore-stage";
import { Sha256 } from "./sha256";
import type { ZipSource } from "./zip-read";

/** Seconds without a request after which an upload is removed (`RestoreUploads::IDLE`). */
export const IDLE = 3600;

/** Idle seconds after which another account's unconfirmed upload gives way while the cap is reached. */
export const IDLE_FULL = 600;

/** Room in one request for the multipart framing around a chunk (`RestoreUploads::MULTIPART_MARGIN`). */
export const MULTIPART_MARGIN = 65_536;

export const GUEST = "Restores need a signed-in account.";
export const OWNER_UNREADABLE = "Your account could not be checked. Try again later.";
export const NOT_FOUND = "Restore upload not found.";
export const INTERRUPTED =
	"The restore was interrupted and may have been applied. Check the data before you restore again.";
/** N-1591: the start lock cannot be taken. No path in the message, as v3 decided. */
export const LOCK_UNUSABLE =
	"Restore uploads cannot be started on this server right now. Ask the administrator to check the data folder.";
export const APPLIED_AFTER_STOP =
	"The restore was interrupted after the catalog data was replaced. Check the photos, camera files and settings.";
export const REPLACED_SINCE = "A later restore has replaced this data since.";
export const NOT_APPLIED =
	"The restore was interrupted before the catalog data was replaced. Nothing was changed. Start the upload again.";
/** One sentence for every refusal a busy upload gives (`RestoreUploads` and its object store). */
export const BUSY = "Another request is using this upload. Try again when it has finished.";

/** `RestoreUploads::DONE`: outcome records, which never count as an open upload. */
export const DONE = ["restored", "failed", "interrupted"] as const;

export type RestoreStatus = "uploading" | "ready" | "applying" | "restored" | "failed" | "interrupted";

/** `RestoreUploads::ID`: 32 lowercase hex, anchored (`/D` — a trailing newline is not an id). */
export const ID = /^[a-f0-9]{32}$/;

/** The upload's root, under the installation prefix `Blobs` applies. */
export const ROOT = "uploads/restore/";

export const manifestKey = (id: string): string => `${ROOT}${id}/manifest.json`;
export const chunkKey = (id: string, index: number): string => `${ROOT}${id}/chunks/${index}`;
export const leaseKey = (id: string): string => `${ROOT}leases/${id}`;
/** v3's `create.lock`, as v3's object-storage path keeps it. */
export const CREATE_LEASE = `${ROOT}leases/create`;

/**
 * v3's lease lifetime (`RestoreObjectStore`'s `$leaseTtl` default): a request that dies holding one
 * blocks the surface it guards for this long. Kept at v3's number rather than shortened, because it is
 * the same object a crashed `confirm()` leaves behind.
 */
export const LEASE_TTL = 3600;

/** v3's `RestoreUploads::IDLE` seconds is the sweep's window; `IDLE_FULL` the cap's. */
export type Manifest = {
	readonly owner: string;
	readonly size: number;
	readonly sha256: string | null;
	readonly chunk_size: number;
	readonly received: number;
	readonly next: number;
	readonly status: RestoreStatus;
	readonly fingerprint?: string | null;
	readonly result?: Record<string, unknown>;
	readonly pending?: number;
};

export interface RestoreUploadsOptions {
	/** `uploads.restore_chunk_kb` × 1024, cut to what one request takes (`effectiveChunk`). */
	readonly chunkBytes: number;
	/** `uploads.restore_max_mb` × 1 MiB. */
	readonly maxBytes: number;
	/**
	 * This request's owner key — `user:<id>:<sha256 of the account's created_at>`, or `local` with
	 * sign-in off; null for a guest. A throw means the account could not be read (v3's `WriteFailed`),
	 * which is a 500, not a 403 (`RestoreUploads::me()`).
	 */
	readonly owner: () => Promise<string | null>;
	/** `uploads.restore_max_uploads`, v3's `8` when absent. */
	readonly maxOpen?: number;
	/** "Now" in Unix seconds; a test pins it (`sweep()`'s `$now`). */
	readonly now?: () => number;
	/**
	 * A `Blobs` key's last change. The default is the object's own upload time; a test whose uploads
	 * must have different ages supplies them here, because R2's clock cannot be wound back and two
	 * uploads made in the same second cannot be told apart otherwise.
	 */
	readonly mtime?: (key: string) => Promise<number | null>;
	/**
	 * `RestoreUploads`' `$stage`: the staged restore, when the database is batch-only (v3's D1 branch).
	 * Its `outcome()` is what tells a stopped restore that it was applied, and `sweep()` drops a
	 * stopped restore's leftover copies (N-1705). Optional: S3a's four routes need no stage, and a
	 * request without a database hands none.
	 */
	readonly stage?: () => RestoreStage;
	/**
	 * v3's `$afterLock` seam: runs on the manifest's key once the lease is taken, before the checks
	 * that follow it. It is how v3's tests reach "the manifest changed under the lock"; a test may
	 * answer a promise, which this store awaits before it goes on.
	 */
	readonly afterLock?: (key: string) => void | Promise<void>;
}

/**
 * `RestoreUploads::effectiveChunk()`: the configured chunk, but no more than one request takes
 * (`requestMax` less `MULTIPART_MARGIN`), in whole KiB and at least 1 KiB.
 *
 * **The substituted bound, named.** v3 took the cap from PHP's `upload_max_filesize` and
 * `post_max_size - MULTIPART_MARGIN`. A Worker has neither; `MAX_UPLOAD_MB` is the same number the
 * `posttoolarge` filter already refuses on (`PostTooLargeFilter`), so it is the bound here, and
 * `test/backup/restores-upload.spec.ts` pins the equivalence.
 */
export const effectiveChunk = (configured: number, requestMax: number): number => {
	const limits = [configured];
	if (requestMax > 0) {
		limits.push(requestMax - MULTIPART_MARGIN);
	}
	return Math.max(1024, Math.floor(Math.min(...limits) / 1024) * 1024);
};

/** `RestoreUploads::decode()`: the manifest, or null when it is not one. */
export const decode = (json: string): Manifest | null => {
	let data: unknown;
	try {
		data = JSON.parse(json);
	} catch {
		return null;
	}
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		return null;
	}
	const m = data as Record<string, unknown>;
	const statuses = ["uploading", "ready", "applying", "restored", "failed", "interrupted"];
	if (
		typeof m.owner !== "string" ||
		!statuses.includes(m.status as string) ||
		!["size", "chunk_size", "received", "next"].every((key) => Number.isInteger(m[key])) ||
		!(m.sha256 === undefined || m.sha256 === null || typeof m.sha256 === "string") ||
		!(
			m.result === undefined ||
			m.result === null ||
			(typeof m.result === "object" && !Array.isArray(m.result))
		) ||
		!(m.fingerprint === undefined || m.fingerprint === null || typeof m.fingerprint === "string")
	) {
		return null;
	}
	return {
		owner: m.owner,
		size: m.size as number,
		sha256: (m.sha256 ?? null) as string | null,
		chunk_size: m.chunk_size as number,
		received: m.received as number,
		next: m.next as number,
		status: m.status as RestoreStatus,
		...(Object.hasOwn(m, "fingerprint") ? { fingerprint: m.fingerprint as string | null } : {}),
		...(m.result === null || m.result === undefined ? {} : { result: m.result as Record<string, unknown> }),
		...(Number.isInteger(m.pending) ? { pending: m.pending as number } : {}),
	};
};

/**
 * `RestoreUploads::interruptedManifest()` (`:581-595`): the outcome of a restore found stopped.
 *
 * Without a stage it is v3's default branch — `interrupted`, carrying the fingerprint that was written
 * before the restore started. With one, `restore_marker` tells instead: the run swapped in and is the
 * last one (`APPLIED`) or a later restore replaced it (`REPLACED`) both answer `restored`, because the
 * rows are in and only the steps after them did not run; a run that never swapped is `failed` with
 * "Nothing was changed"; anything the marker cannot say is the default branch. v3 wrapped
 * `outcome()` in a `try` and treated a database error as "cannot say", which is what this does.
 */
export const interruptedManifest = async (
	id: string,
	m: Manifest,
	stage?: RestoreStage,
): Promise<Manifest> => {
	let outcome: string | null = null;
	if (stage !== undefined) {
		try {
			outcome = await stage.outcome(id);
		} catch {
			outcome = null;
		}
	}
	const restored = (warnings: readonly string[]): Manifest => ({
		...m,
		status: "restored",
		result: { tables: [], photos: 0, warnings, token_cleared: false },
	});
	switch (outcome) {
		case APPLIED:
			return restored([APPLIED_AFTER_STOP]);
		case REPLACED:
			return restored([APPLIED_AFTER_STOP, REPLACED_SINCE]);
		case NONE:
			return { ...m, status: "failed", result: { error: NOT_APPLIED } };
		default:
			return {
				...m,
				status: "interrupted",
				result: { error: INTERRUPTED, sha256: m.fingerprint ?? null },
			};
	}
};

/** 32 lowercase hex, v3's `bin2hex(random_bytes(16))`. */
const newId = (): string => {
	const raw = crypto.getRandomValues(new Uint8Array(16));
	return [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
};

/** The upload's bytes, as the zip reader wants them: any window, out of the chunks that hold them. */
class Chunked implements ZipSource {
	constructor(
		private readonly blobs: Blobs,
		private readonly id: string,
		private readonly manifest: Manifest,
	) {}

	get size(): number {
		return this.manifest.size;
	}

	async read(at: number, length: number): Promise<Uint8Array> {
		const out = new Uint8Array(Math.max(0, Math.min(length, this.size - at)));
		let done = 0;
		while (done < out.length) {
			const offset = at + done;
			const index = Math.floor(offset / this.manifest.chunk_size);
			const within = offset - index * this.manifest.chunk_size;
			const want = Math.min(out.length - done, this.manifest.chunk_size - within);
			const bytes = await this.blobs.get(chunkKey(this.id, index));
			if (bytes === null) {
				throw new UserError("The chunk could not be stored.", 500);
			}
			const chunk = new Uint8Array(bytes);
			const expected = Math.min(this.manifest.chunk_size, this.size - index * this.manifest.chunk_size);
			if (chunk.length !== expected) {
				throw new UserError("The chunk could not be stored.", 500);
			}
			out.set(chunk.subarray(within, within + want), done);
			done += want;
		}
		return out;
	}
}

/**
 * `RestoreUploadRemoved`: `finish()` deleted the record and is answering its reason. v3 threw it so
 * that the delete ran under the lease and the answer still carried the original sentence.
 */
class Removed extends Error {
	constructor(readonly reason: UserError) {
		super(reason.message);
	}
}

/**
 * Chunked restore uploads on one `Blobs` store: `DATA_DIR/uploads/restore/<id>/` in v3's words, which is
 * `uploads/restore/<id>/` here. Only this class writes there.
 */
export class RestoreUploads {
	private readonly maxOpen: number;
	private readonly now: () => number;
	private readonly mtime: (key: string) => Promise<number | null>;
	private readonly lease: ObjectLease;

	constructor(
		private readonly blobs: Blobs,
		private readonly options: RestoreUploadsOptions,
	) {
		this.maxOpen = options.maxOpen ?? 8;
		this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
		this.mtime =
			options.mtime ??
			(async (key) => {
				const head = await this.blobs.head(key);
				return head === null ? null : head.uploadedAt;
			});
		this.lease = new ObjectLease(blobs);
	}

	/** `RestoreUploads::chunkBytes()`. */
	get chunkBytes(): number {
		return this.options.chunkBytes;
	}

	/**
	 * Start an upload of `size` bytes (`sha256`: the client's hex digest of the whole file, or null).
	 * Your earlier upload is removed first (409 while a request uses it): one at a time per account.
	 * When `maxOpen` uploads are open, other accounts' unconfirmed ones idle for `IDLE_FULL` seconds are
	 * removed first (N-1592); still full: 503.
	 */
	async create(size: unknown, sha256: unknown): Promise<readonly [string, Manifest]> {
		const owner = await this.me();
		if (typeof size !== "number" || !Number.isInteger(size) || size < 1) {
			throw new UserError("Give the backup's size in bytes.", 422);
		}
		if (size > this.options.maxBytes) {
			throw new UserError(
				`This backup is larger than the restore limit of ${Math.floor(this.options.maxBytes / 1_048_576)} MB.`,
				413,
			);
		}
		const digest = sha256 ?? null;
		if (digest !== null && (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))) {
			throw new UserError("sha256 must be 64 lowercase hex digits.", 422);
		}
		await this.sweep();
		return this.withCreate(() => this.allocate(owner, size, digest as string | null));
	}

	/** Your upload `id`; 404 when it is not there or not yours. */
	async get(id: string): Promise<Manifest> {
		return this.locked(id, async (manifest, etag) => {
			// The write is the point: it is what a request's read does to the object's last change, and
			// so what keeps a request that is still going from being swept (v3's `@touch($file)`).
			return await this.commit(manifestKey(id), etag, manifest);
		});
	}

	/**
	 * Append chunk `index`: `bytes`, `length` long. Out of order, over the chunk size, past the declared
	 * size, or a short chunk that is not the last is refused and changes nothing.
	 *
	 * v3 also compared the copied length and the file's size against `$bytes`; here the bytes *are* the
	 * length, so that check has no subject and no way to fire — named in the spec.
	 */
	async append(id: string, index: number, bytes: Uint8Array, length: number): Promise<Manifest> {
		return this.locked(id, async (manifest, opened) => {
			let etag = opened;
			if (manifest.status !== "uploading" || index !== manifest.next) {
				throw new UserError(
					manifest.status !== "uploading" ? "This upload is complete." : `Send chunk ${manifest.next} next.`,
					409,
				);
			}
			if (length > manifest.chunk_size || manifest.received + length > manifest.size) {
				throw new UserError(
					`This chunk is larger than ${
						length > manifest.chunk_size ? "the chunk size." : "the rest of the backup."
					}`,
					413,
				);
			}
			if (length < 1 || (length !== manifest.chunk_size && manifest.received + length !== manifest.size)) {
				throw new UserError(`Every chunk but the last must be exactly ${manifest.chunk_size} bytes.`, 422);
			}
			// The marker goes down before the chunk, so a lost manifest write leaves something the next
			// request can recognise and clear (`RestoreObjectStore::append()`, which is where this rule
			// is v3's own): a chunk whose write landed while the update did not.
			await this.commit(manifestKey(id), etag, { ...manifest, pending: index });
			const marked = await this.blobs.head(manifestKey(id));
			if (marked === null) {
				throw new UserError(NOT_FOUND, 404);
			}
			etag = marked.etag;
			if (!(await this.blobs.putIf(chunkKey(id, index), bytes, null))) {
				throw new UserError(BUSY, 409);
			}
			const { pending: _pending, ...rest } = manifest;
			return await this.commit(manifestKey(id), etag, {
				...rest,
				received: manifest.received + length,
				next: manifest.next + 1,
			});
		});
	}

	/**
	 * `RestoreObjectStore::finish()`: the upload is checked and then opened (a dry run, nothing is
	 * changed). `open` is the controller's `Restorer::open()`; this method owns the manifest's states.
	 *
	 * v3's order, and every sentence of it:
	 *
	 *   1. a record that is neither `uploading` nor `ready` is 409 `This upload was confirmed already.`
	 *   2. `uploading` with fewer bytes than it declared is 409 `The upload is incomplete: N of M …`
	 *   3. the digest of the assembled bytes is compared with the one the client gave; a mismatch
	 *      **deletes the record** and answers 422, because the bytes cannot be the file the client
	 *      named and keeping them would only invite a second finish on the same bad upload
	 *   4. `ready` is committed **before** `open` runs, so a dry run that refuses still leaves an
	 *      upload a client can re-finish once it has fixed the archive
	 *   5. anything `open` throws **deletes the record** and rethrows, which is how a 422 on the field
	 *      `backup` also ends the upload
	 *
	 * The lease is what a delete happens under, so a concurrent chunk cannot land in a record this
	 * call is removing.
	 */
	async finish<T>(id: string, open: (zip: ZipSource, manifest: Manifest) => Promise<T>): Promise<T> {
		try {
			return await this.locked(id, async (manifest, etag) => {
				if (manifest.status !== "uploading" && manifest.status !== "ready") {
					throw new UserError("This upload was confirmed already.", 409);
				}
				let current = manifest;
				if (current.status === "uploading") {
					if (current.received !== current.size) {
						throw new UserError(
							`The upload is incomplete: ${current.received} of ${current.size} bytes received.`,
							409,
						);
					}
					const sum = await this.hash(id, current);
					if (current.sha256 !== null && sum !== current.sha256) {
						await this.remove(id);
						throw new Removed(
							new UserError("The upload does not match its sha256. Start the upload again.", 422),
						);
					}
					current = await this.commit(manifestKey(id), etag, { ...current, status: "ready" });
				}
				try {
					return await open(new Chunked(this.blobs, id, current), current);
				} catch (error) {
					await this.remove(id);
					throw new Removed(error instanceof UserError ? error : new UserError(String(error), 422));
				}
			});
		} catch (error) {
			if (error instanceof Removed) {
				// v3 also dropped the id from its index here (`forget()`); there is no index (D220).
				throw error.reason;
			}
			throw error;
		}
	}

	/**
	 * The digest of the assembled upload, chunk by chunk (`RestoreObjectStore::spool()`'s
	 * `hash_file()`, without the file). A chunk that is not the length the manifest implies is v3's
	 * `The upload is incomplete:` 409 — the spool would have written a short file and said the same.
	 */
	private async hash(id: string, manifest: Manifest): Promise<string> {
		const sha = new Sha256();
		let produced = 0;
		for (let index = 0; index < manifest.next; index += 1) {
			const bytes = await this.blobs.get(chunkKey(id, index));
			if (bytes === null) {
				throw new UserError("The chunk could not be stored.", 500);
			}
			const chunk = new Uint8Array(bytes);
			const expected = Math.min(manifest.chunk_size, manifest.size - index * manifest.chunk_size);
			if (chunk.length !== expected) {
				throw new UserError(`The upload is incomplete: ${produced} of ${manifest.size} bytes received.`, 409);
			}
			sha.update(chunk);
			produced += chunk.length;
		}
		if (produced !== manifest.size) {
			throw new UserError(`The upload is incomplete: ${produced} of ${manifest.size} bytes received.`, 409);
		}
		return sha.hex();
	}

	/**
	 * `RestoreUploads::confirm()` (`:362-405`), v3's object-storage shape: run `restore` on the checked
	 * upload `id` while it is locked, and keep only the outcome.
	 *
	 *   1. `interrupted`   → 409 `INTERRUPTED` — it may have been applied, so it is never tried twice
	 *   2. `restored`      → the kept answer, unchanged; confirm again never restores twice (N-1588)
	 *   3. `failed`        → `UserError(result.error ?? 'The restore failed.')`
	 *   4. not `ready`     → 409 `Finish the upload first.`
	 *   5. `applying` is committed **with `fingerprint` = the zip's sha256**, and settled before
	 *      `restore` is called (N-1594), so a restore that dies is found as interrupted
	 *   6. a 409 from `restore` (another restore is running, nothing applied) writes the manifest back
	 *      to `ready`, so it is confirmable again
	 *   7. any other throw removes the bytes and keeps `failed` + `{"error"}`, then rethrows
	 *   8. success removes the bytes and keeps `restored` + the answer as `result`
	 *
	 * `restore` receives the upload's bytes as a `ZipSource` and the manifest, where v3 passed a path
	 * and an optional `LeaseHold`; the hold has no v4 subject here — this call holds the upload's lease
	 * for its whole duration, and renewing it from inside a long restore is S3d's question.
	 * `beforeApply` is v3's third parameter, kept with no caller, as `store()`'s `$proceed` was.
	 *
	 * **One v3 inconsistency, and which side is carried.** `RestoreObjectStore::confirm()` turns a
	 * `LeaseDenied` — the fence having moved under the restore — into `UserError(BUSY, 409)` from
	 * *inside* a `catch`, so that error bypasses the `catch (\Throwable)` below it and the manifest is
	 * left `applying` with the bytes still in place. The filesystem implementation has no such branch,
	 * and `testConfirmRestoresOnceAndKeepsOnlyTheOutcome` (:137) pins *its* rule: any 409 makes the
	 * upload ready again. v4 has neither a `LeaseDenied` nor a fence here, so the tested rule is the
	 * one carried, and the special case is named rather than reproduced.
	 */
	async confirm<T extends Record<string, unknown>>(
		id: string,
		restore: (zip: ZipSource, manifest: Manifest) => Promise<T>,
		beforeApply?: () => void | Promise<void>,
	): Promise<T> {
		return await this.locked(id, async (manifest, etag) => {
			if (manifest.status === "interrupted") {
				throw new UserError(INTERRUPTED, 409);
			}
			if (manifest.status === "restored") {
				return (manifest.result ?? {}) as T;
			}
			if (manifest.status === "failed") {
				const kept = manifest.result?.error;
				throw new UserError(typeof kept === "string" && kept !== "" ? kept : "The restore failed.", 422);
			}
			if (manifest.status !== "ready") {
				throw new UserError("Finish the upload first.", 409);
			}
			if (beforeApply !== undefined) {
				await beforeApply();
			}
			const sum = manifest.sha256 ?? (await this.hash(id, manifest));
			const applying: Manifest = { ...manifest, status: "applying", fingerprint: sum };
			await this.commit(manifestKey(id), etag, applying);
			const marked = await this.blobs.head(manifestKey(id));
			if (marked === null) {
				throw new UserError(NOT_FOUND, 404);
			}
			try {
				const out = await restore(new Chunked(this.blobs, id, applying), applying);
				await this.removeChunks(id);
				await this.commit(manifestKey(id), marked.etag, {
					...manifest,
					status: "restored",
					result: out,
				});
				return out;
			} catch (error) {
				if (error instanceof UserError && error.status === 409) {
					// Not applied: ready to confirm again.
					await this.commit(manifestKey(id), marked.etag, manifest);
				} else {
					await this.removeChunks(id);
					await this.commit(manifestKey(id), marked.etag, {
						...manifest,
						status: "failed",
						result: { error: error instanceof UserError ? error.message : "The restore failed." },
					});
				}
				throw error;
			}
		});
	}

	/** Remove the uploaded bytes (v3's `@unlink($zip)` / `deleteBytes()`), keeping the manifest. */
	private async removeChunks(id: string): Promise<void> {
		for (const key of await this.blobs.list(`${ROOT}${id}/chunks/`)) {
			await this.blobs.delete(key);
		}
	}

	/** `RestoreUploads::stage()`: the staged restore, when this store was given one. */
	private stage(): RestoreStage | undefined {
		return this.options.stage?.();
	}

	/**
	 * `RestoreUploads::asOwner($owner)`: the same store for an owner with no session (S4, D240). The
	 * confirm job's payload carries the owner key the request decided with, because a worker has no
	 * cookie to read it from; everything else — the bucket, the bounds, the lease rules — is this
	 * store's, exactly as v3's `asOwner()` returned a store differing only in its owner.
	 */
	asOwner(owner: string): RestoreUploads {
		return new RestoreUploads(this.blobs, { ...this.options, owner: async () => owner });
	}

	/** Cancel upload `id`: its manifest and its chunks are removed. */
	async delete(id: string): Promise<void> {
		await this.locked(id, async () => {
			await this.remove(id);
			return null;
		});
	}

	/**
	 * Remove every upload idle for `IDLE` seconds or more, unless a request holds it (N-1583). v3 also
	 * swept its stage and the leftovers of an interrupted removal here; neither exists on object storage.
	 */
	async sweep(now?: number): Promise<void> {
		const limit = (now ?? this.now()) - IDLE;
		for (const id of await this.ids()) {
			await this.removeFree(id, (modified) => modified !== null && modified <= limit);
		}
		// N-1705: a stopped restore's leftover copies, unless a staged restore holds the lock. v3 swept
		// them here, after the uploads and for the same reason: nothing else ever runs.
		await this.stage()?.sweep();
	}

	/** How many uploads are there (any owner)? */
	async count(): Promise<number> {
		return (await this.ids()).length;
	}

	/** This request's owner key; guests are refused, an account that cannot be read is a server fault. */
	private async me(): Promise<string> {
		let owner: string | null;
		try {
			owner = await this.options.owner();
		} catch (error) {
			if (error instanceof UserError) {
				throw error;
			}
			throw new UserError(OWNER_UNREADABLE, 500);
		}
		if (owner === null || owner === "") {
			throw new UserError(GUEST, 403);
		}
		return owner;
	}

	/** The upload folders under the root, whole ids only (`RestoreUploads::ids()`). */
	private async ids(): Promise<string[]> {
		const keys = await this.blobs.list(ROOT);
		const ids: string[] = [];
		for (const key of keys) {
			// `list()` answers keys with the prefix it was asked for, so the whole key is matched
			// against the upload's own shape — a name that is not 32 hex and a manifest.json is not one.
			const match = /^uploads\/restore\/([a-f0-9]{32})\/manifest\.json$/.exec(key);
			if (match !== null && match[1] !== undefined) {
				ids.push(match[1]);
			}
		}
		return [...new Set(ids)];
	}

	/**
	 * Run `fn` on your upload `id` with its lease held. Not yours, malformed or missing: 404, the same
	 * answer. Another request holding it: 409, not waited for.
	 */
	private async locked<T>(id: string, fn: (manifest: Manifest, etag: string) => Promise<T>): Promise<T> {
		const owner = await this.me();
		if (!ID.test(id)) {
			throw new UserError(NOT_FOUND, 404);
		}
		// A missing manifest is answered before a lease is taken, so a 404 never leaves one behind.
		if ((await this.blobs.head(manifestKey(id))) === null) {
			throw new UserError(NOT_FOUND, 404);
		}
		let token: string;
		try {
			token = await this.lease.acquire(leaseKey(id), this.now(), LEASE_TTL);
		} catch {
			throw new UserError(BUSY, 409);
		}
		try {
			const opened = await this.opened(id);
			if (opened === null || opened.manifest.owner !== owner) {
				throw new UserError(NOT_FOUND, 404);
			}
			let { manifest } = opened;
			let { etag } = opened;
			await this.options.afterLock?.(manifestKey(id));
			if (manifest.pending !== undefined) {
				// A chunk whose manifest write was lost: it is not part of the upload, and the index is
				// free again. v3 deletes it under the same lease (`RestoreObjectStore::locked()`).
				await this.blobs.delete(chunkKey(id, manifest.pending));
				const { pending: _pending, ...rest } = manifest;
				manifest = await this.commit(manifestKey(id), etag, rest);
				const fresh = await this.blobs.head(manifestKey(id));
				if (fresh === null) {
					throw new UserError(NOT_FOUND, 404);
				}
				etag = fresh.etag;
			}
			if (manifest.status === "applying") {
				// Nobody holds this upload's lease but us, so that restore has stopped (N-1594). v3
				// deletes the zip here before it writes the outcome (`:552`), so a stopped restore's
				// bytes are never kept; on object storage the bytes are the chunks.
				await this.removeChunks(id);
				manifest = await this.commit(
					manifestKey(id),
					etag,
					await interruptedManifest(id, manifest, this.stage()),
				);
				const fresh = await this.blobs.head(manifestKey(id));
				if (fresh === null) {
					throw new UserError(NOT_FOUND, 404);
				}
				etag = fresh.etag;
			}
			return await fn(manifest, etag);
		} finally {
			await this.lease.release(leaseKey(id), token);
		}
	}

	/** The manifest and its etag, or null when there is none (v3's `fresh()`). */
	private async opened(id: string): Promise<{ manifest: Manifest; etag: string } | null> {
		const bytes = await this.blobs.get(manifestKey(id));
		const head = await this.blobs.head(manifestKey(id));
		if (bytes === null || head === null) {
			return null;
		}
		const manifest = decode(new TextDecoder().decode(bytes));
		return manifest === null ? null : { manifest, etag: head.etag };
	}

	/** An unlocked read of `id`'s manifest, or null (`RestoreUploads::read()`). */
	private async read(id: string): Promise<Manifest | null> {
		const bytes = await this.blobs.get(manifestKey(id));
		return bytes === null ? null : decode(new TextDecoder().decode(bytes));
	}

	/** Compare-and-swap the manifest: false when another request wrote it first. */
	private async commit(key: string, etag: string, manifest: Manifest): Promise<Manifest> {
		if (!(await this.blobs.putIf(key, JSON.stringify(manifest), etag))) {
			throw new UserError(BUSY, 409);
		}
		return manifest;
	}

	/**
	 * Remove upload `id` only when no request holds its lease and `still` says so — checked before the
	 * lease is taken and again under it (v3's `removeFree()`, N-1582/N-1651/N-1685).
	 */
	private async removeFree(
		id: string,
		still: (modified: number | null) => boolean | Promise<boolean>,
	): Promise<boolean> {
		const key = manifestKey(id);
		const before = await this.mtime(key);
		if (!(await still(before))) {
			// Kept without taking its lease, so a sweep never makes a fresh upload look in use.
			return false;
		}
		let token: string;
		try {
			token = await this.lease.acquire(leaseKey(id), this.now(), LEASE_TTL);
		} catch {
			return false; // in use
		}
		try {
			await this.options.afterLock?.(key);
			if (!(await still(await this.mtime(key)))) {
				return false;
			}
			await this.remove(id);
			return true;
		} finally {
			await this.lease.release(leaseKey(id), token);
		}
	}

	/** Every object this store keeps for `id`: the manifest and its chunks. */
	private async remove(id: string): Promise<void> {
		for (const key of await this.blobs.list(`${ROOT}${id}/`)) {
			await this.blobs.delete(key);
		}
	}

	/** `RestoreObjectStore::withCreate()`: one start at a time, v3's five seconds, then 500. */
	private async withCreate<T>(fn: () => Promise<T>): Promise<T> {
		const deadline = Date.now() + 5000;
		let token = "";
		for (;;) {
			try {
				token = await this.lease.acquire(CREATE_LEASE, this.now(), LEASE_TTL);
				break;
			} catch {
				if (Date.now() >= deadline) {
					throw new UserError(LOCK_UNUSABLE, 500);
				}
				await new Promise((resolve) => setTimeout(resolve, 2));
			}
		}
		try {
			return await fn();
		} finally {
			await this.lease.release(CREATE_LEASE, token);
		}
	}

	/** `RestoreObjectStore::allocate()`, on a prefix listing instead of an index. */
	private async allocate(
		owner: string,
		size: number,
		sha256: string | null,
	): Promise<readonly [string, Manifest]> {
		const open = new Map<string, number>();
		for (const old of await this.ids()) {
			const manifest = await this.read(old);
			if (manifest !== null && manifest.owner === owner) {
				if (!(await this.removeFree(old, () => true))) {
					throw new UserError("Your earlier restore upload is in use. Try again when it has finished.", 409);
				}
				continue;
			}
			if (manifest === null || !DONE.includes(manifest.status as (typeof DONE)[number])) {
				open.set(old, manifest === null ? 0 : Math.max(0, manifest.size - manifest.received));
			}
		}
		if (open.size >= this.maxOpen) {
			const limit = this.now() - IDLE_FULL;
			for (const old of [...open.keys()]) {
				// While the cap is reached, another account's unconfirmed upload idle for IDLE_FULL gives
				// way (N-1592). A stopped restore (`applying` → interrupted) is a record and stays.
				const gave = await this.removeFree(old, async (modified) => {
					if (modified === null || modified > limit) {
						return false;
					}
					const again = await this.read(old);
					return again !== null && ["uploading", "ready"].includes(again.status);
				});
				if (gave) {
					open.delete(old);
				}
			}
		}
		if (open.size >= this.maxOpen) {
			throw new UserError("Too many restore uploads are open. Try again later.", 503);
		}
		const id = newId();
		const manifest: Manifest = {
			owner,
			size,
			sha256,
			chunk_size: this.options.chunkBytes,
			received: 0,
			next: 0,
			status: "uploading",
		};
		if (!(await this.blobs.putIf(manifestKey(id), JSON.stringify(manifest), null))) {
			throw new UserError("The upload could not be stored.", 500);
		}
		return [id, manifest] as const;
	}
}
