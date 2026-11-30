// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The restore upload store (plan §5 Phase 5 S3a, D218): `src/backup/restores.ts` against v3's own case
// file, `tests/Modules/Backup/RestoreUploadsTest.php` — **one case per method this slice can carry**,
// named after it. The oracle is that file, not a summary: the statuses, the sentences and the rules
// below are copied from it (`GUEST`, `OWNER_UNREADABLE`, `NOT_FOUND`, the 409/413/422 sentences).
//
// Eight of v3's twenty-nine methods have no v4 subject, and each is named rather than dropped quietly:
//
//   :88  testALinkedUploadFolderIsRefused      — object storage has no folders, links or modes
//   :248 testADataFileThatIsALinkIsRefused     — the same; its "a path that ends in the id" half is
//                                                carried in `:62`'s case below
//   :403 testALinkedCreateLockIsAServerFault   — there is no lock file to be a link. `LOCK_UNUSABLE`
//                                                still covers a lease that cannot be taken in five
//                                                seconds, which no test can reach inside one second
//   :509 testTheFreeDiskCountsWhatOpenUploadsStillExpect — `disk_free_space()`; no free bytes is v3's
//                                                own hosted branch, and the 507 has no subject
//   :602 testTheSweepClearsRemovalLeftovers    — a removal is a delete of the keys this store wrote
//   :124 :137 :352 — `finish()` and `confirm()`: S3b reads a zip, S3c applies one.
//
// The cap/disk method (`:294`) is carried for its cap half only, and the outcome-record method (`:524`)
// seeds its three records, because nothing in S3a writes one — `confirm()` does, and that is S3c's.

import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { UserError } from "../../src/auth/users";
import {
	BUSY,
	CREATE_LEASE,
	chunkKey,
	DONE,
	decode,
	effectiveChunk,
	GUEST,
	IDLE,
	IDLE_FULL,
	INTERRUPTED,
	leaseKey,
	type Manifest,
	manifestKey,
	NOT_FOUND,
	OWNER_UNREADABLE,
	RestoreUploads,
	ROOT,
} from "../../src/backup/restores";
import { type Blobs, INSTALLATION_ID, R2Blobs } from "../../src/platform/blobs";
import { ObjectLease } from "../../src/platform/lease";

let n = 0;

/** A store under its own installation prefix, so one test's bucket is not another's. */
const fresh = (): R2Blobs => {
	n += 1;
	return new R2Blobs(env.BLOBS, `${INSTALLATION_ID}-s3a-${n}`);
};

interface Over {
	readonly owner: () => Promise<string | null>;
	readonly now?: () => number;
	/**
	 * Pinned ages. An upload's last change is the object's own upload time, which R2 will not wind back
	 * and which cannot separate two uploads made in the same second — so a case that needs two different
	 * ages names them here and falls back to the store's own clock for everything else.
	 */
	readonly times?: Map<string, number>;
	readonly maxOpen?: number;
	readonly chunkBytes?: number;
	readonly maxBytes?: number;
	readonly afterLock?: (key: string) => void | Promise<void>;
}

const uploadsOver = (bucket: Blobs, over: Over): RestoreUploads =>
	new RestoreUploads(bucket, {
		chunkBytes: over.chunkBytes ?? 4,
		maxBytes: over.maxBytes ?? 100,
		maxOpen: over.maxOpen ?? 8,
		owner: over.owner,
		now: over.now ?? (() => Math.floor(Date.now() / 1000)),
		mtime: async (key: string) => over.times?.get(key) ?? (await bucket.head(key))?.uploadedAt ?? null,
		...(over.afterLock === undefined ? {} : { afterLock: over.afterLock }),
	});

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** v3's `assertRefused()`: the status, and where the method names one, the sentence. */
const refused = async (call: () => Promise<unknown>, status: number, message?: string): Promise<void> => {
	try {
		await call();
	} catch (error) {
		expect(error).toBeInstanceOf(UserError);
		expect((error as UserError).status).toBe(status);
		if (message !== undefined) {
			expect((error as UserError).message).toBe(message);
		}
		return;
	}
	throw new Error(`expected a refusal of ${status}`);
};

/** `hash('sha256', $text)`, hex — the owner key's second half. */
const sha256 = async (text: string): Promise<string> => {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
	return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
};

const manifestOf = async (bucket: Blobs, id: string): Promise<Manifest> => {
	const raw = await bucket.get(manifestKey(id));
	expect(raw).not.toBeNull();
	return decode(new TextDecoder().decode(raw as ArrayBuffer)) as Manifest;
};

it("an upload is made only under the restore folder (:41)", async () => {
	// v3 `:41`: the id is 32 hex, the manifest is the array v3 writes (same keys, same order, same
	// values), and nothing else was written. Its `fileperms()` half has no v4 subject.
	const bucket = fresh();
	const uploads = uploadsOver(bucket, { owner: async () => "user:1" });
	const [id, manifest] = await uploads.create(10, null);
	expect(id).toMatch(/^[a-f0-9]{32}$/);
	expect(JSON.stringify(manifest)).toBe(
		JSON.stringify({
			owner: "user:1",
			size: 10,
			sha256: null,
			chunk_size: 4,
			received: 0,
			next: 0,
			status: "uploading",
		}),
	);
	expect(await bucket.list(`${ROOT}${id}/`)).toEqual([manifestKey(id)]);
	expect((await uploads.create(10, null))[0]).not.toBe(id);
});

it("the size and checksum are checked (:51)", async () => {
	const bucket = fresh();
	const uploads = uploadsOver(bucket, { owner: async () => "user:1" });
	// Every tuple v3 `:51` lists, with v3's own sentence for the two it names.
	for (const [size, sha, status] of [
		[null, null, 422],
		["10", null, 422],
		[0, null, 422],
		[101, null, 413],
		[10, "ABC", 422],
		[10, "A".repeat(64), 422],
		[10, 5, 422],
	] as ReadonlyArray<readonly [unknown, unknown, number]>) {
		await refused(() => uploads.create(size, sha), status);
	}
	await refused(() => uploads.create(null, null), 422, "Give the backup's size in bytes.");
	await refused(
		() => uploads.create(101, null),
		413,
		"This backup is larger than the restore limit of 0 MB.",
	);
	await refused(() => uploads.create(10, "ABC"), 422, "sha256 must be 64 lowercase hex digits.");
	expect((await uploads.create(100, "a".repeat(64)))[1].size).toBe(100);

	const guest = uploadsOver(bucket, { owner: async () => null });
	await refused(() => guest.create(10, null), 403, GUEST);
	expect(await guest.count(), "the guest made nothing: one upload, the owner's").toBe(1);
});

it("a malformed or other user's id is not found (:62)", async () => {
	const bucket = fresh();
	const mine = uploadsOver(bucket, { owner: async () => "user:1" });
	const [id] = await mine.create(10, null);
	// Every id v3 `:62` lists, plus its trailing-slash and newline forms: the pattern is anchored.
	for (const tryto of [
		"",
		"..",
		`../${id}`,
		`${id}/..`,
		id.toUpperCase(),
		id.slice(1),
		`${id}a`,
		`${id}\n`,
		`${id}/`,
	]) {
		await refused(() => mine.get(tryto), 404, NOT_FOUND);
	}
	// Another account, on the same store: every operation answers 404, its own 404.
	const other = uploadsOver(bucket, { owner: async () => "user:2" });
	for (const call of [
		() => other.get(id),
		() => other.append(id, 0, bytes("abcd"), 4),
		() => other.delete(id),
	]) {
		await refused(call, 404, NOT_FOUND);
	}
	expect((await mine.get(id)).received).toBe(0);
});

it("chunks come in order within the caps (:101)", async () => {
	// v3 `:101`, without its `finish()` tail (S3b): the order, the two 413s, the two 422s, and every
	// refusal leaving the upload exactly as it was. v3's "a length that is not the file's" has no
	// subject here — the bytes are the length.
	const bucket = fresh();
	const uploads = uploadsOver(bucket, { owner: async () => "user:1" });
	const [id] = await uploads.create(10, null);
	await refused(() => uploads.append(id, 1, bytes("abcd"), 4), 409, "Send chunk 0 next.");
	expect(await uploads.append(id, 0, bytes("abcd"), 4)).toMatchObject({ received: 4, next: 1 });
	await refused(() => uploads.append(id, 0, bytes("abcd"), 4), 409, "Send chunk 1 next.");
	await refused(
		() => uploads.append(id, 1, bytes("efghi"), 5),
		413,
		"This chunk is larger than the chunk size.",
	);
	await refused(
		() => uploads.append(id, 1, bytes("ef"), 2),
		422,
		"Every chunk but the last must be exactly 4 bytes.",
	);
	await refused(() => uploads.append(id, 1, bytes(""), 0), 422);
	await uploads.append(id, 1, bytes("efgh"), 4);
	await refused(
		() => uploads.append(id, 2, bytes("ijk"), 3),
		413,
		"This chunk is larger than the rest of the backup.",
	);
	// Every refused chunk changed nothing: 8 bytes accounted for, two chunk objects and no third.
	expect((await uploads.get(id)).received).toBe(8);
	expect(await bucket.list(`${ROOT}${id}/chunks/`)).toEqual([chunkKey(id, 0), chunkKey(id, 1)]);
	const done = await uploads.append(id, 2, bytes("ij"), 2);
	expect([done.received, done.next, done.status]).toEqual([10, 3, "uploading"]);
	// No `finish()` in this slice, so the upload is still `uploading` and the next chunk is past the size.
	await refused(() => uploads.append(id, 3, bytes("k"), 1), 413);
});

it("a busy upload is refused, not waited for (:176)", async () => {
	const bucket = fresh();
	const uploads = uploadsOver(bucket, { owner: async () => "user:1" });
	const lease = new ObjectLease(bucket);
	const [id] = await uploads.create(3, null);
	const token = await lease.acquire(leaseKey(id), Math.floor(Date.now() / 1000), 60);
	try {
		await refused(() => uploads.append(id, 0, bytes("abc"), 3), 409, BUSY);
	} finally {
		await lease.release(leaseKey(id), token);
	}
	expect((await uploads.append(id, 0, bytes("abc"), 3)).received).toBe(3);
});

it("idle uploads are swept, and a new upload replaces your old one (:190)", async () => {
	// v3 `:190`. The sweep reads the manifest's last change; `now` moves the clock, and the last checks
	// are the "a request restarts the idle time" half: `get()` writes the manifest, so its age resets.
	const bucket = fresh();
	const times = new Map<string, number>();
	const now = Math.floor(Date.now() / 1000);
	const mine = uploadsOver(bucket, { owner: async () => "user:1", now: () => now, times });
	const [old] = await mine.create(3, null);
	const [kept] = await mine.create(3, null);
	// One upload per account: making a second removed the first.
	expect(await bucket.list(`${ROOT}${old}/`)).toEqual([]);

	const theirs = uploadsOver(bucket, { owner: async () => "user:2", now: () => now, times });
	const [other] = await theirs.create(3, null);
	expect(await bucket.list(`${ROOT}${kept}/`), "another account's upload stays").toEqual([manifestKey(kept)]);
	// A key that is not an upload must never be touched by the sweep.
	await bucket.put(`${ROOT}not-an-upload`, "x");

	expect(await mine.count()).toBe(2);
	times.set(manifestKey(other), now - IDLE - 5);
	times.set(manifestKey(kept), now - IDLE + 60);
	await mine.sweep();
	expect(await bucket.list(`${ROOT}${other}/`), "idle for an hour").toEqual([]);
	expect(await bucket.list(`${ROOT}${kept}/`)).toEqual([manifestKey(kept)]);
	expect(await bucket.get(`${ROOT}not-an-upload`)).not.toBeNull();

	// A request restarts the idle time.
	times.delete(manifestKey(kept));
	await mine.get(kept);
	const start = Math.floor(Date.now() / 1000);
	await mine.sweep(start + IDLE - 5);
	expect(await bucket.list(`${ROOT}${kept}/`), "a request restarts the idle time").toEqual([
		manifestKey(kept),
	]);
	await mine.sweep(start + IDLE + 5);
	expect(await bucket.list(`${ROOT}${kept}/`)).toEqual([]);
});

it("only real upload folders are swept (:220)", async () => {
	// v3 `:220` as far as object storage has a subject for it: a name that is not a whole id is not an
	// upload, and the sweep leaves it alone. (A link, a file and a name's spelling are v3's filesystem
	// concerns and have no v4 subject.)
	const bucket = fresh();
	const uploads = uploadsOver(bucket, { owner: async () => "user:1", times: new Map() });
	const names = [`${"e".repeat(32)}x`, `x${"e".repeat(32)}`];
	for (const name of names) {
		await bucket.put(`${ROOT}${name}/manifest.json`, "{}");
	}
	await bucket.put(`${ROOT}${"d".repeat(32)}`, "x");
	await uploads.sweep();
	expect((await bucket.list(ROOT)).sort(), "not idle long enough").toEqual(
		[`${ROOT}${"d".repeat(32)}`, ...names.map((name) => `${ROOT}${name}/manifest.json`)].sort(),
	);
	expect(await uploads.count()).toBe(0);
});

it("parallel creates leave one upload per account (:271)", async () => {
	// v3 `:271`, which forks eight processes; here eight calls interleave at every await, which is what
	// the create lease has to survive. Every one answers ok, and one upload is left.
	const bucket = fresh();
	const uploads = uploadsOver(bucket, { owner: async () => "user:1" });
	const results = await Promise.allSettled(Array.from({ length: 8 }, async () => uploads.create(3, null)));
	expect(results.map((r) => r.status)).toEqual(Array.from({ length: 8 }, () => "fulfilled"));
	expect(await uploads.count()).toBe(1);
});

it("the open upload cap (:294, its cap half)", async () => {
	// v3 `:294`'s cap half; its free-disk half is `:509`, which has no subject. Replacing your own
	// upload is not over the cap.
	const bucket = fresh();
	const me = { who: "user:1" };
	const uploads = uploadsOver(bucket, { owner: async () => me.who, maxOpen: 2 });
	for (const who of ["user:1", "user:2"]) {
		me.who = who;
		await uploads.create(3, null);
	}
	me.who = "user:3";
	await refused(() => uploads.create(3, null), 503, "Too many restore uploads are open. Try again later.");
	me.who = "user:2";
	await uploads.create(3, null);
	expect(await uploads.count()).toBe(2);
});

it("the sweep skips an upload in use (:314)", async () => {
	const bucket = fresh();
	const times = new Map<string, number>();
	const now = Math.floor(Date.now() / 1000);
	const lease = new ObjectLease(bucket);
	const uploads = uploadsOver(bucket, { owner: async () => "user:1", now: () => now, times });
	const [id] = await uploads.create(3, null);
	times.set(manifestKey(id), now - IDLE - 5);
	const token = await lease.acquire(leaseKey(id), now, 60);
	try {
		await uploads.sweep();
		expect(await bucket.list(`${ROOT}${id}/`), "in use").toEqual([manifestKey(id)]);
	} finally {
		await lease.release(leaseKey(id), token);
	}
	await uploads.sweep();
	expect(await bucket.list(`${ROOT}${id}/`), "swept once free").toEqual([]);
});

it("a sweep leaves a fresh upload unlocked (:332)", async () => {
	// v3 `:332`: the sweep takes no lock on an upload it is going to keep, so an owner replacing it
	// meanwhile is not told it is in use. Here: no lease is left behind, and none was made.
	const bucket = fresh();
	// The real clock: this case is about a sweep that must *not* take a lock, so nothing may look idle.
	const uploads = uploadsOver(bucket, { owner: async () => "user:1", times: new Map() });
	const lease = new ObjectLease(bucket);
	const [id] = await uploads.create(3, null);
	await uploads.sweep();
	expect(await lease.content(leaseKey(id))).toBeNull();
	expect(await bucket.list(`${ROOT}${id}/`)).toEqual([manifestKey(id)]);
	expect(await uploads.count()).toBe(1);
	// The create's own lease is released as an expired body with no token, which is v3's release.
	expect(await lease.content(CREATE_LEASE)).toMatchObject({ token: "", expires: 0 });
});

it("another account with the same id is not the owner (:391)", async () => {
	// v3 `:391`: the owner key is the account's identity, not its id — `user:1:<sha256 of created_at>`.
	const bucket = fresh();
	const me = { who: `user:1:${await sha256("2026-01-01 00:00:00")}` };
	const uploads = uploadsOver(bucket, { owner: async () => me.who });
	const [id] = await uploads.create(3, null);
	me.who = `user:1:${await sha256("2026-02-02 00:00:00")}`;
	await refused(() => uploads.get(id), 404, NOT_FOUND);
	await refused(() => uploads.delete(id), 404, NOT_FOUND);
	me.who = `user:1:${await sha256("2026-01-01 00:00:00")}`;
	expect((await uploads.get(id)).status).toBe("uploading");
});

it("a full cap removes uploads idle for the shorter time (:415)", async () => {
	// v3 `:415`: once the cap is reached, another account's unconfirmed upload idle for IDLE_FULL gives
	// way; one that is not idle long enough stays, and a stopped restore keeps its record.
	const bucket = fresh();
	const times = new Map<string, number>();
	const now = Math.floor(Date.now() / 1000);
	const me = { who: "user:1" };
	const uploads = uploadsOver(bucket, { owner: async () => me.who, now: () => now, times, maxOpen: 3 });
	const ids: Record<string, string> = {};
	for (const who of ["user:1", "user:2", "user:5"]) {
		me.who = who;
		ids[who] = (await uploads.create(3, null))[0];
	}
	// user:5's upload stopped inside a restore: `applying`, which no request has turned into a record.
	const stopped = await manifestOf(bucket, ids["user:5"] as string);
	await bucket.put(manifestKey(ids["user:5"] as string), JSON.stringify({ ...stopped, status: "applying" }));
	for (const [who, by] of [
		["user:2", -5],
		["user:5", -5],
		["user:1", 60],
	] as ReadonlyArray<readonly [string, number]>) {
		times.set(manifestKey(ids[who] as string), now - IDLE_FULL + by);
	}
	me.who = "user:3";
	await uploads.create(3, null);
	expect(await bucket.list(`${ROOT}${ids["user:2"]}/`), "idle while the cap is full").toEqual([]);
	expect(await bucket.list(`${ROOT}${ids["user:1"]}/`), "not idle long enough").toEqual([
		manifestKey(ids["user:1"] as string),
	]);
	expect(await bucket.list(`${ROOT}${ids["user:5"]}/`), "a stopped restore keeps its record").toEqual([
		manifestKey(ids["user:5"] as string),
	]);
	me.who = "user:4";
	await refused(() => uploads.create(3, null), 503, "Too many restore uploads are open. Try again later.");
});

it("idle uploads are kept below the cap (:438)", async () => {
	// v3 `:438`: other accounts' idle uploads give way only once the cap is reached, never on every start.
	const bucket = fresh();
	const times = new Map<string, number>();
	const now = Math.floor(Date.now() / 1000);
	const me = { who: "user:1" };
	const uploads = uploadsOver(bucket, { owner: async () => me.who, now: () => now, times, maxOpen: 3 });
	const ids: Record<string, string> = {};
	for (const who of ["user:1", "user:2"]) {
		me.who = who;
		ids[who] = (await uploads.create(3, null))[0];
		times.set(manifestKey(ids[who] as string), now - IDLE_FULL - 60);
	}
	me.who = "user:3";
	await uploads.create(3, null);
	for (const who of ["user:1", "user:2"]) {
		expect(await bucket.list(`${ROOT}${ids[who]}/`), `${who}: idle, but the cap of 3 is not reached`).toEqual(
			[manifestKey(ids[who] as string)],
		);
	}
	me.who = "user:4";
	await uploads.create(3, null);
	for (const who of ["user:1", "user:2"]) {
		expect(await bucket.list(`${ROOT}${ids[who]}/`), `${who}: the cap reached, idle ones give way`).toEqual(
			[],
		);
	}
	expect(await uploads.count()).toBe(2);
});

it("an unreadable account is a server fault, not a guest (:461)", async () => {
	// v3 `:461`: a read that fails is 500 (`OWNER_UNREADABLE`), a guest is 403 (`GUEST`), and neither
	// stores anything.
	const broken = uploadsOver(fresh(), {
		owner: async () => {
			throw new Error("Database read failed");
		},
	});
	await refused(() => broken.create(3, null), 500, OWNER_UNREADABLE);
	await refused(() => broken.get("a".repeat(32)), 500, OWNER_UNREADABLE);
	expect(await broken.count()).toBe(0);
});

it("outcome records do not count toward the cap (:524)", async () => {
	// v3 `:524`. Its three records are made by `confirm()` — S3c's — so they are seeded here as the
	// manifests v3 writes for them; the rule under test is the count.
	const bucket = fresh();
	const me = { who: "user:1" };
	const uploads = uploadsOver(bucket, { owner: async () => me.who, maxOpen: 1 });
	for (const status of DONE) {
		await bucket.put(
			manifestKey((await sha256(status)).slice(0, 32)),
			JSON.stringify({
				owner: `user:${status}`,
				size: 3,
				sha256: null,
				chunk_size: 4,
				received: 3,
				next: 1,
				status,
				result: { error: "x" },
			}),
		);
	}
	me.who = "user:new";
	await uploads.create(3, null);
	expect(await uploads.count()).toBe(4);
	me.who = "user:other";
	await refused(() => uploads.create(3, null), 503, "Too many restore uploads are open. Try again later.");
});

it("your earlier upload in use is not replaced (:552)", async () => {
	// v3 `:552`: a start does not remove your earlier upload while a request uses it.
	const bucket = fresh();
	const lease = new ObjectLease(bucket);
	const uploads = uploadsOver(bucket, { owner: async () => "user:1" });
	const [old] = await uploads.create(3, null);
	const token = await lease.acquire(leaseKey(old), Math.floor(Date.now() / 1000), 60);
	try {
		await refused(() => uploads.create(3, null), 409);
	} finally {
		await lease.release(leaseKey(old), token);
	}
	expect(await bucket.list(`${ROOT}${old}/`)).toEqual([manifestKey(old)]);
	expect(await uploads.count()).toBe(1);
});

it("a manifest that changes under a request is not written over (:567)", async () => {
	// v3 `:567` swapped the manifest's inode under the lock and answered 404. There is no inode here; the
	// same hazard is a manifest written between this request's read and its write, and the conditional
	// write refuses (409 `BUSY`) instead. The mechanism differs, the property does not: the bytes this
	// request did not read are the ones that survive.
	const bucket = fresh();
	let first = true;
	const uploads = uploadsOver(bucket, {
		owner: async () => "user:1",
		afterLock: async (key) => {
			if (!first) {
				return;
			}
			first = false;
			const current = decode(new TextDecoder().decode((await bucket.get(key)) as ArrayBuffer)) as Manifest;
			await bucket.put(key, JSON.stringify({ ...current, received: 99 }));
		},
	});
	const [id] = await uploads.create(3, null);
	await refused(() => uploads.get(id), 409, BUSY);
	expect((await manifestOf(bucket, id)).received).toBe(99);
});

it("a sweep rechecks idle after taking the lock (:589)", async () => {
	// v3 `:589`: an upload made fresh between the idle check and the lock is not swept.
	const bucket = fresh();
	const times = new Map<string, number>();
	const now = Math.floor(Date.now() / 1000);
	const uploads = uploadsOver(bucket, { owner: async () => "user:1", now: () => now, times });
	const [id] = await uploads.create(3, null);
	times.set(manifestKey(id), now - IDLE - 5);
	const locked: string[] = [];
	const sweeper = uploadsOver(bucket, {
		owner: async () => "user:2",
		now: () => now,
		times,
		afterLock: (key) => {
			locked.push(key);
			times.set(key, now); // a new request is using this upload again
		},
	});
	await sweeper.sweep();
	expect(locked).toEqual([manifestKey(id)]);
	expect(await bucket.list(`${ROOT}${id}/`)).toEqual([manifestKey(id)]);
});

it("the chunk size follows the request limit (:615)", async () => {
	// v3 `:615`'s `effectiveChunk()` half. `iniBytes()` has no subject — there is no php.ini — and the
	// substituted bound is `MAX_UPLOAD_MB`, the number `posttoolarge` already refuses on.
	const margin = 65_536;
	expect(effectiveChunk(8_388_608, 20 * 1_048_576)).toBe(8_388_608);
	expect(effectiveChunk(8_388_608, 2 * 1_048_576)).toBe(2 * 1_048_576 - margin);
	expect(effectiveChunk(65_536, 20 * 1_048_576)).toBe(65_536);
	expect(effectiveChunk(8_388_608, 0)).toBe(8_388_608);
	expect(effectiveChunk(8_388_608, 1024), "never below 1 KiB").toBe(1024);
});

it("a chunk left by a lost manifest write is cleared, and an applying upload becomes a record", async () => {
	// The two rules of v3's object store that S3a inherits and no other case reaches: the `pending`
	// marker, and `applying` (a restore that stopped). Both are handled under the lease, by the next
	// request, as `RestoreObjectStore::locked()` does.
	const bucket = fresh();
	const uploads = uploadsOver(bucket, { owner: async () => "user:1" });
	const [id] = await uploads.create(10, null);
	await bucket.put(chunkKey(id, 0), "abcd");
	await bucket.put(
		manifestKey(id),
		JSON.stringify({
			owner: "user:1",
			size: 10,
			sha256: null,
			chunk_size: 4,
			received: 0,
			next: 0,
			status: "uploading",
			pending: 0,
		}),
	);
	expect(await bucket.list(`${ROOT}${id}/chunks/`)).toEqual([chunkKey(id, 0)]);
	expect((await uploads.get(id)).pending).toBeUndefined();
	expect(await bucket.list(`${ROOT}${id}/chunks/`)).toEqual([]);
	expect((await uploads.append(id, 0, bytes("abcd"), 4)).received).toBe(4);

	const [stopped] = await uploads.create(10, null);
	await bucket.put(
		manifestKey(stopped),
		JSON.stringify({
			owner: "user:1",
			size: 10,
			sha256: null,
			chunk_size: 4,
			received: 4,
			next: 1,
			status: "applying",
			fingerprint: "b".repeat(64),
		}),
	);
	const found = await uploads.get(stopped);
	expect(found.status).toBe("interrupted");
	expect(found.result).toEqual({ error: INTERRUPTED, sha256: "b".repeat(64) });
});
