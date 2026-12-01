// Citations (D168/D172): every `modules/` and `tests/Modules` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// `RestoreUploads::confirm()` (plan §5 Phase 5 S3c) against v3's own cases,
// `tests/Modules/Backup/RestoreUploadsTest.php` — the two methods S3a and S3b left open, named after
// them, plus the half of the stopped-restore protocol that only exists now that a stage does:
//
//   `:137 testConfirmRestoresOnceAndKeepsOnlyTheOutcome`
//   `:352 testAConfirmThatStopsIsInterruptedNotRestoredAgain`
//   `RestoreUploads::interruptedManifest()` (:581-595) — the staged branches. S3a answered only the
//   default branch and said S3c would carry the rest; this is the rest.
//
// **What confirms and what does not.** `confirm()` is dead code until S4: on every backend v4 ships,
// `RestoreConfirmJob::asynchronous()` is true (`Sql` has no `connection()`), so v3's controller answers
// 202 and queues the job instead of restoring in the request, and the route here still answers 501.
// This file therefore drives the store directly, with the restore it is handed standing in for the
// job's call — which is exactly how v3's own case drives it (a `Closure` that records what it got).
//
// The restore's signature is v4's: `(zip: ZipSource, manifest: Manifest)`, where v3 passed a file path
// and an optional `LeaseHold`. The hold has no v4 subject here — this call holds the upload's own
// lease for its whole duration — and the manifest is handed over because a staged restore needs the
// digest the manifest carries.
//
// v3's `:352` proves "the marker was on disk first" by killing a PHP process with `SIGKILL`
// mid-restore. A Worker has no such process, so the state that process left behind is **seeded**: the
// manifest at `applying` with its `fingerprint`, and the chunks still in place. The assertions are then
// v3's own, on what the next request answers.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { UserError } from "../../src/auth/users";
import { APPLIED, NONE, REPLACED, type RestoreStage } from "../../src/backup/restore-stage";
import {
	APPLIED_AFTER_STOP,
	chunkKey,
	decode,
	INTERRUPTED,
	type Manifest,
	manifestKey,
	NOT_APPLIED,
	REPLACED_SINCE,
	RestoreUploads,
	ROOT,
} from "../../src/backup/restores";
import { type Blobs, INSTALLATION_ID, R2Blobs } from "../../src/platform/blobs";

let n = 0;

/** A store under its own installation prefix, so one case's bucket is not another's. */
const fresh = (): R2Blobs => {
	n += 1;
	return new R2Blobs(env.BLOBS, `${INSTALLATION_ID}-s3c-confirm-${n}`);
};

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const sha256 = async (text: string): Promise<string> => {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", text ? bytes(text) : new Uint8Array()));
	return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
};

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

const uploadsOver = (bucket: Blobs, over: { readonly stage?: () => RestoreStage } = {}): RestoreUploads =>
	new RestoreUploads(bucket, {
		chunkBytes: 4,
		maxBytes: 100,
		maxOpen: 8,
		owner: async () => "user:1",
		now: () => Math.floor(Date.now() / 1000),
		mtime: async (key: string) => (await bucket.head(key))?.uploadedAt ?? null,
		...(over.stage === undefined ? {} : { stage: over.stage }),
	});

/** An upload of `abc` with every chunk in, not yet `finish()`ed: v3's `$ready()` returns this. */
const uploaded = async (uploads: RestoreUploads): Promise<string> => {
	const [id] = await uploads.create(3, null);
	await uploads.append(id, 0, bytes("abc"), 3);
	return id;
};

/** The same upload, `finish()`ed with an `open` that accepts it. */
const ready = async (uploads: RestoreUploads): Promise<string> => {
	const id = await uploaded(uploads);
	await uploads.finish(id, async () => []);
	return id;
};

const manifestOf = async (bucket: Blobs, id: string): Promise<Manifest> => {
	const raw = await bucket.get(manifestKey(id));
	expect(raw).not.toBeNull();
	return decode(new TextDecoder().decode(raw as ArrayBuffer)) as Manifest;
};

const keysOf = async (bucket: Blobs, id: string): Promise<string[]> =>
	(await bucket.list(`${ROOT}${id}/`)).map((key) => key.slice(`${ROOT}${id}/`.length)).sort();

describe("RestoreUploads.confirm", () => {
	/** `:137 testConfirmRestoresOnceAndKeepsOnlyTheOutcome`. */
	it("testConfirmRestoresOnceAndKeepsOnlyTheOutcome", async () => {
		const bucket = fresh();
		const uploads = uploadsOver(bucket);
		const uploadedId = await uploaded(uploads);
		// Before finish: not confirmable (v3's first assertion at `:137`).
		await refused(() => uploads.confirm(uploadedId, async () => ({})), 409, "Finish the upload first.");
		const id = await ready(uploads);

		// A 409 from the restore: nothing was applied, and the upload is confirmable again.
		await refused(
			() =>
				uploads.confirm(id, async () => {
					throw new UserError("busy", 409);
				}),
			409,
			"busy",
		);
		expect((await uploads.get(id)).status).toBe("ready");
		expect(await keysOf(bucket, id)).toStrictEqual(["chunks/0", "manifest.json"]);

		// The restore itself: its answer is what is kept, and the bytes go.
		let calls = 0;
		const restore = async (): Promise<Record<string, unknown>> => {
			calls += 1;
			return { tables: { items: 1 }, photos: 0, warnings: ["abc"], token_cleared: false };
		};
		const done = await uploads.confirm(id, restore);
		expect(done.warnings).toStrictEqual(["abc"]);
		expect(await keysOf(bucket, id)).toStrictEqual(["manifest.json"]);
		const kept = await uploads.get(id);
		expect([kept.status, kept.result]).toStrictEqual(["restored", done]);
		expect(await uploads.confirm(id, restore)).toStrictEqual(done); // a lost answer can be read again
		expect(calls).toBe(1); // restored once
		await refused(() => uploads.finish(id, async () => []), 409);

		// A failed restore keeps its sentence, and says it again rather than restoring twice.
		const failing = await ready(uploads);
		await refused(
			() =>
				uploads.confirm(failing, async () => {
					throw new UserError("failed", 422);
				}),
			422,
			"failed",
		);
		const failed = await uploads.get(failing);
		expect([failed.status, failed.result]).toStrictEqual(["failed", { error: "failed" }]);
		expect(await keysOf(bucket, failing)).toStrictEqual(["manifest.json"]);
		await refused(() => uploads.confirm(failing, restore), 422, "failed");

		// Cancel.
		const cancelled = await ready(uploads);
		await uploads.delete(cancelled);
		expect(await bucket.list(`${ROOT}${cancelled}/`)).toStrictEqual([]);
	});

	/** `:352 testAConfirmThatStopsIsInterruptedNotRestoredAgain`. */
	it("testAConfirmThatStopsIsInterruptedNotRestoredAgain", async () => {
		const bucket = fresh();
		const uploads = uploadsOver(bucket);
		const id = await ready(uploads);
		// What v3's killed process left: the marker written and settled, the bytes still there.
		const fingerprint = await sha256("abc");
		await bucket.put(
			manifestKey(id),
			JSON.stringify({
				...((await manifestOf(bucket, id)) as Manifest),
				status: "applying",
				fingerprint,
			}),
		);
		expect(
			JSON.parse(new TextDecoder().decode((await bucket.get(manifestKey(id))) as ArrayBuffer)),
		).toMatchObject({
			status: "applying",
			fingerprint,
		});

		const seen = await uploads.get(id);
		expect([seen.status, seen.result]).toStrictEqual([
			"interrupted",
			{ error: INTERRUPTED, sha256: fingerprint },
		]);
		expect(await keysOf(bucket, id)).toStrictEqual(["manifest.json"]); // the backup is not kept

		let calls = 0;
		await refused(
			() =>
				uploads.confirm(id, async () => {
					calls += 1;
					return {};
				}),
			409,
			INTERRUPTED,
		);
		expect(calls).toBe(0); // never restored again
		await refused(() => uploads.finish(id, async () => []), 409);
		await uploads.delete(id);
		expect(await bucket.list(`${ROOT}${id}/`)).toStrictEqual([]);
	});

	/**
	 * `RestoreUploads::interruptedManifest()`'s staged branches (`:581-595`): what a stopped restore
	 * becomes when `restore_marker` can say. The stage's `outcome()` is stubbed — the marker itself is
	 * `restore-stage.spec.ts`'s subject — and what is asserted is the sentence and the status v3 chose
	 * for each of its three answers.
	 */
	it("interruptedManifest answers what the marker says (:581)", async () => {
		const answers: ReadonlyArray<readonly [string | null, string, Record<string, unknown> | null]> = [
			[APPLIED, "restored", null],
			[REPLACED, "restored", null],
			[NONE, "failed", { error: NOT_APPLIED }],
		];
		for (const [outcome, status, result] of answers) {
			const bucket = fresh();
			const stage = {
				outcome: async () => outcome,
				sweep: async () => true,
			} as unknown as RestoreStage;
			const uploads = uploadsOver(bucket, { stage: () => stage });
			const id = await ready(uploads);
			const fingerprint = await sha256("abc");
			await bucket.put(
				manifestKey(id),
				JSON.stringify({
					...((await manifestOf(bucket, id)) as Manifest),
					status: "applying",
					fingerprint,
				}),
			);
			const seen = await uploads.get(id);
			expect(seen.status).toBe(status);
			if (result !== null) {
				expect(seen.result).toStrictEqual(result);
			} else {
				// v3's `$restored()`: the rows are in, the steps after them did not run.
				expect(seen.result).toStrictEqual({
					tables: [],
					photos: 0,
					warnings: outcome === APPLIED ? [APPLIED_AFTER_STOP] : [APPLIED_AFTER_STOP, REPLACED_SINCE],
					token_cleared: false,
				});
			}
			expect(await keysOf(bucket, id)).toStrictEqual(["manifest.json"]);
		}
		const unknown = fresh();
		const uploads = uploadsOver(unknown, {
			stage: () => ({ outcome: async () => null, sweep: async () => true }) as unknown as RestoreStage,
		});
		const id = await ready(uploads);
		await unknown.put(
			manifestKey(id),
			JSON.stringify({
				...((await manifestOf(unknown, id)) as Manifest),
				status: "applying",
				fingerprint: null,
			}),
		);
		expect((await uploads.get(id)).result).toStrictEqual({ error: INTERRUPTED, sha256: null });
	});

	/**
	 * The two properties `:137` names but cannot show through its closure: `applying` is written **and
	 * settled** before the restore is called, with the zip's own digest as `fingerprint` when the client
	 * gave none (N-1594). The restore receives the manifest it was called with.
	 */
	it("applying is written first, with the zip's sha256 as fingerprint", async () => {
		const bucket = fresh();
		const uploads = uploadsOver(bucket);
		const id = await ready(uploads);
		const expected = await sha256("abc");
		const seen: { manifest: Manifest | null } = { manifest: null };
		await uploads.confirm(id, async (_zip, manifest) => {
			seen.manifest = manifest;
			// The marker is on disk *now*, before this callback returns: what a kill would leave.
			const stored = JSON.parse(
				new TextDecoder().decode((await bucket.get(manifestKey(id))) as ArrayBuffer),
			) as Manifest;
			expect([stored.status, stored.fingerprint]).toStrictEqual(["applying", expected]);
			return {};
		});
		expect([seen.manifest?.status, seen.manifest?.fingerprint]).toStrictEqual(["applying", expected]);
		expect((await uploads.get(id)).status).toBe("restored");
	});

	/**
	 * `beforeApply` is v3's third parameter and runs while the upload is locked, before `applying` is
	 * written — so a refusal there leaves the upload untouched and ready.
	 */
	it("beforeApply runs before the upload becomes applying", async () => {
		const bucket = fresh();
		const uploads = uploadsOver(bucket);
		const id = await ready(uploads);
		await refused(
			() =>
				uploads.confirm(
					id,
					async () => ({}),
					() => {
						throw new UserError("not now", 409);
					},
				),
			409,
			"not now",
		);
		expect((await uploads.get(id)).status).toBe("ready");
		expect(await keysOf(bucket, id)).toStrictEqual(["chunks/0", "manifest.json"]);
	});
});

/** One chunk key is spelled here so the case fails loudly if the layout moves (D220's hybrid). */
it("a chunk is its own object under the upload (S3a's layout)", async () => {
	const bucket = fresh();
	const uploads = uploadsOver(bucket);
	const id = await ready(uploads);
	expect(await bucket.get(chunkKey(id, 0))).not.toBeNull();
});
