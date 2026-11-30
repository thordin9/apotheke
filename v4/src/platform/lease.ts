// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `ObjectLease`, ported to the `Blobs` port (plan §5 Phase 5 S3a, D218).
//
// v3 has two restore-upload stores: one on the filesystem, which serialises with `flock()`, and one on
// a versioned object storage (`modules/Backup/RestoreObjectStore.php`), which serialises with a lease
// object and conditional writes. v4 has no `flock` and no second store — `Blobs` is R2 hosted and the
// disk bucket self-host — so the object-storage shape is the one that carries over, and this is its
// lock:
//
//   * **acquire** writes a body `{"token":…,"expires":…}` only when the key is absent
//     (`putIf(key, body, null)`), or, when a lease is already there and has expired, only when its
//     etag is still the one that was read — so a stale holder cannot replace a newer one.
//   * **release** writes an expired body back rather than deleting the key, and only while the etag
//     still matches and the token is still this holder's. That is v3's reason too: a `delete()` has no
//     condition, so a holder that lost its lease could delete the one that replaced it.
//   * a lease that is never released (a request that died) expires by itself after its lifetime, which
//     is why the TTL is part of the body rather than the object's age.
//
// One delta, named rather than papered over: v3's `release()` retries a lost compare-and-swap up to
// five times and re-reads; here a lost swap re-reads once and, when the body is no longer this
// holder's, returns quietly (that is what v3 does on the re-read too).

import type { Blobs } from "./blobs";

/** A lease that could not be taken: another holder, or a lost compare-and-swap. */
export class LeaseDenied extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LeaseDenied";
	}
}

interface LeaseBody {
	readonly token: string;
	readonly expires: number;
}

/** `ObjectLease::read()`: the body, or null when it is not one (a corrupt or foreign object). */
const read = (bytes: ArrayBuffer): LeaseBody | null => {
	let data: unknown;
	try {
		data = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return null;
	}
	if (typeof data !== "object" || data === null) {
		return null;
	}
	const { token, expires } = data as Record<string, unknown>;
	return typeof token === "string" && typeof expires === "number" ? { token, expires } : null;
};

/** `ObjectLease::body()`: the same two keys, in the same order, as JSON. */
const body = (token: string, expires: number): string => JSON.stringify({ token, expires });

/** A short lease on one key of a `Blobs` store. */
export class ObjectLease {
	constructor(private readonly blobs: Blobs) {}

	/** A new random holder token (v3: `bin2hex(random_bytes(16))`). */
	static token(): string {
		const raw = crypto.getRandomValues(new Uint8Array(16));
		return [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
	}

	/**
	 * Take the lease for `ttl` seconds from `now`, and answer the holder token. Another live holder —
	 * or a lost compare-and-swap — refuses.
	 */
	async acquire(key: string, now: number, ttl: number): Promise<string> {
		if (!Number.isInteger(ttl) || ttl < 1) {
			throw new Error("A lease needs a positive lifetime.");
		}
		const token = ObjectLease.token();
		const next = body(token, now + ttl);
		const head = await this.blobs.head(key);
		if (head === null) {
			if (await this.blobs.putIf(key, next, null)) {
				return token;
			}
			const again = await this.blobs.head(key);
			if (again === null) {
				throw new LeaseDenied("The lease could not be taken.");
			}
			return this.take(key, again.etag, next, await this.content(key), now, token);
		}
		return this.take(key, head.etag, next, await this.content(key), now, token);
	}

	private async take(
		key: string,
		etag: string,
		next: string,
		current: LeaseBody | null,
		now: number,
		token: string,
	): Promise<string> {
		if (current !== null && current.expires > now) {
			throw new LeaseDenied("The lease is held.");
		}
		if (!(await this.blobs.putIf(key, next, etag))) {
			throw new LeaseDenied("The lease changed before it could be taken.");
		}
		return token;
	}

	/**
	 * Drop this holder's lease: the body becomes an expired one with no token. A lost compare-and-swap
	 * is read again, and when the body is no longer this holder's it is left as it is.
	 */
	async release(key: string, token: string): Promise<void> {
		const head = await this.blobs.head(key);
		if (head === null) {
			return;
		}
		const current = await this.content(key);
		if (current === null || current.token !== token) {
			return;
		}
		await this.blobs.putIf(key, body("", 0), head.etag);
	}

	/** Whether `token` holds the lease at `now` — the assertion v3's tests make. */
	async holds(key: string, token: string, now: number): Promise<boolean> {
		const current = await this.content(key);
		return current !== null && current.token === token && current.expires > now;
	}

	/** The body under `key`, or null when there is none (or it is not a lease). */
	async content(key: string): Promise<LeaseBody | null> {
		const bytes = await this.blobs.get(key);
		return bytes === null ? null : read(bytes);
	}
}
