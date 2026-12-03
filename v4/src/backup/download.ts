// Citations (D168/D172): every `modules/` and `app/Config` path below is read at `5d65939e^`, the last
// commit before the PHP app was retired.
//
// `GET|HEAD /backup.zip` (plan §5 Phase 5 S6b.1, D259): v3's
// `modules/Backup/Controllers/BackupController::download()` (`:52-73`), `chunks()` (`:185-203`) and
// `may()`/`fail()` (`:171-176`, `:205-209`), ported.
//
// The answer is v3's: 200, `Content-Type: application/zip`,
// `Content-Disposition: attachment; filename="apotheke-backup-<Y-m-d-His>.zip"` in the app's zone,
// `Content-Length` and `Cache-Control: no-store`.
//
// **The property D262 names, and the shape that keeps it.** v3 writes a complete zip to
// `DATA_DIR/tmp/dl-<hex>.zip`, sets `Content-Length` from `filesize()`, streams the file in `CHUNK`
// (65,536-byte) reads and unlinks it in a `finally`. So a 200 with half an archive cannot exist. v4 has
// no disk, and `Backups::create()` (S2) writes the zip into a sink as it goes — serving that sink
// directly would answer 200 and *then* fail, and a browser saves the truncated file. The shape here is
// the one D262 allows: the archive is **spooled into temporary objects** (`tmp/dl-<hex>/part-00001…`,
// cut every `PART_BYTES` as it fills, exactly as `StoredBackups::store()` cuts a kept backup), and only
// once `create()` has returned is a `Response` built. A failure while generating therefore answers the
// app's error page with no archive bytes, and the parts written so far are deleted.
//
// The parts are deleted when the stream ends, when the client cancels, and after a failure — v3's
// `finally` on `unlink()` — and for `HEAD` immediately, because the body there is never pulled (see
// `download()` below). A process that dies mid-spool leaves the parts behind, as v3 leaves its temp
// file; nothing sweeps them, and that is v3's behaviour rather than an oversight to fix here.
//
// **What is not carried, named:**
//   * `may('backup')` and `fail()`. Neither is reached on this route in v3: the route carries the
//     `backup` permission (`routes.generated.ts:83`), so `PermissionFilter` refuses before the
//     controller runs — measured, 403 with the page that names the permission — and v3's own
//     `fail()` is for a `UserError` thrown by `create()`, which on v4 has no source: it is the
//     disk-full 422 (`Backups::create()`'s `NO_SPACE`), and v4 has no disk to fill. A failure here is
//     an internal error and answers the app's 500 page.
//   * `@set_time_limit(300)` — no CPU clock to extend; the Worker's own limit applies.
//   * `Calendar::now()`'s object — `stampIn()` (`platform/calendar.ts`) formats the same instant in
//     the app's zone with v3's `Y-m-d-His`.
//
// **`HEAD` builds the archive, as v3 does.** Measured on the bulk binary: `HEAD /backup.zip` answers
// the GET's headers exactly — `Content-Length` included, 1,543 bytes — because CI4 runs the handler
// and drops the body. The router here drops the body the same way, so the handler builds and spools,
// then deletes the parts without streaming them. That is one full build per HEAD, and it is v3's
// answer rather than a waste this slice chose; omitting `Content-Length` would answer a header set v3
// never sent.

import { env } from "cloudflare:workers";
import { decodeSetting } from "../db/settings-schema";
import type { Ctx } from "../http/filters";
import { streamOf } from "../http/stream";
import { type Blobs, INSTALLATION_ID, R2Blobs } from "../platform/blobs";
import { stampIn } from "../platform/calendar";
import { type Clock, clockFrom } from "../platform/clock";
import { type AppConfig, CONFIG_DEFAULTS, loadConfig, loadDatabaseConfig } from "../platform/config";
import { Backups } from "./create";
import { partName } from "./stored";

/** Where a spooled download lives: `tmp/dl-<hex>/part-00001`. Nothing else starts with `tmp/dl-`. */
export const TMP_PREFIX = "tmp/";

/** One temporary object's size: `StoredBackups::PART_BYTES`, 8 MiB. */
export const PART_BYTES = 8 * 1024 * 1024;

/** Everything the archive is made of. `create.ts`'s `BackupSources` minus the originals view. */
export interface DownloadSources {
	readonly sql: import("../db/sql").Sql;
	readonly blobs: Blobs;
	readonly config: AppConfig;
	readonly clock: Clock;
	readonly driver: "d1" | "sqlite";
}

/** A complete archive in temporary objects: what to serve, and how to forget it. */
export interface Spooled {
	/** The prefix the parts live under, without the installation prefix. */
	readonly prefix: string;
	/** The zip's size: the sum of its parts, which is `Content-Length`. */
	readonly size: number;
	readonly parts: number;
	/** The parts, in order, read one at a time. */
	chunks(): AsyncIterable<Uint8Array>;
	/** Delete every part. Idempotent: a missing part is not an error. */
	discard(): Promise<void>;
}

/** `bin2hex(random_bytes($n))`. */
const randomHex = (n: number): string =>
	[...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Make the archive in temporary objects. Throws whatever `create()` threw, after deleting the parts it
 * had written — so a caller never sees a half archive and never has to clean up after a failure.
 */
export const spool = async (sources: DownloadSources, partBytes: number = PART_BYTES): Promise<Spooled> => {
	const prefix = `${TMP_PREFIX}dl-${randomHex(8)}/`;
	const store = {
		get: (key: string): Promise<ArrayBuffer | null> => sources.blobs.get(`${prefix}${key}`),
		put: (key: string, bytes: Uint8Array): Promise<void> => sources.blobs.put(`${prefix}${key}`, bytes),
		delete: (key: string): Promise<void> => sources.blobs.delete(`${prefix}${key}`),
	};
	const written: string[] = [];
	let size = 0;
	let pending: Uint8Array[] = [];
	let pendingLength = 0;

	const emit = async (bytes: Uint8Array): Promise<void> => {
		const name = partName(written.length + 1);
		await store.put(name, bytes);
		written.push(name);
		size += bytes.length;
	};
	// One part every `partBytes`, exactly as `StoredBackups::store()` cuts its own zip.
	const drain = async (): Promise<void> => {
		while (pendingLength >= partBytes) {
			const out = new Uint8Array(partBytes);
			let filled = 0;
			while (filled < partBytes) {
				const head = pending[0] as Uint8Array;
				const take = Math.min(head.length, partBytes - filled);
				out.set(head.subarray(0, take), filled);
				filled += take;
				if (take === head.length) {
					pending.shift();
				} else {
					pending[0] = head.subarray(take);
				}
			}
			pendingLength -= partBytes;
			await emit(out);
		}
	};

	const discard = async (): Promise<void> => {
		for (const name of written) {
			await store.delete(name);
		}
	};

	let parts: number;
	try {
		const writer = new Backups({ ...sources, originals: null });
		await writer.create(async (chunk) => {
			pending.push(chunk);
			pendingLength += chunk.length;
			await drain();
		});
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
		parts = written.length;
	} catch (error) {
		await discard();
		throw error;
	}

	return {
		prefix,
		size,
		parts,
		chunks: async function* (): AsyncIterable<Uint8Array> {
			for (const name of written) {
				const bytes = await store.get(name);
				if (bytes === null) {
					throw new Error(`the spooled archive lost ${prefix}${name}`);
				}
				yield new Uint8Array(bytes);
			}
		},
		discard,
	};
};

/** `uploads.timezone` / `cfg:timezone`: the zone the filename is stamped in. One query, no cache. */
const timezoneOf = async (sql: import("../db/sql").Sql): Promise<string> => {
	const rows = await sql.all({
		sql: "SELECT value FROM settings WHERE name = 'timezone'",
	});
	// The stored form is JSON (`"UTC"`), decoded the way `settings.ts` and the CSV export decode it.
	const value = decodeSetting(typeof rows[0]?.value === "string" ? (rows[0]?.value as string) : null);
	return typeof value === "string" && value.trim() !== "" ? value : CONFIG_DEFAULTS.timezone;
};

/**
 * `BackupController::download()`: the whole catalogue as a zip.
 *
 * The archive is complete before a `Response` exists (D262), so this either returns a 200 whose bytes
 * are on hand or throws, and `index.ts` answers the 500 page.
 */
export const backupZip = async (ctx: Ctx): Promise<Response> => {
	const sql = ctx.session.sql;
	const clock = clockFrom(ctx.config.appClock);
	const timezone = await timezoneOf(sql);
	const archive = await spool({
		sql,
		blobs: new R2Blobs(env.BLOBS, INSTALLATION_ID),
		config: loadConfig(env),
		clock,
		driver: loadDatabaseConfig(env).mode === "d1" ? "d1" : "sqlite",
	});
	const headers: Record<string, string> = {
		"Content-Type": "application/zip",
		"Content-Disposition": `attachment; filename="apotheke-backup-${stampIn(timezone, clock.now())}.zip"`,
		"Content-Length": String(archive.size),
		"Cache-Control": "no-store",
	};
	if (ctx.rawMethod === "HEAD") {
		// The body is never pulled for a HEAD, so the `done` hook cannot run: delete now.
		await archive.discard();
		return new Response(null, { status: 200, headers });
	}
	return new Response(streamOf(archive.chunks(), { done: () => archive.discard() }), {
		status: 200,
		headers,
	});
};
