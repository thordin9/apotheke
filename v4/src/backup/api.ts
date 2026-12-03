// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `GET /api/v1/backups` and `GET /api/v1/backups/{id}` (plan §5 Phase 5 S1, D210): v3's
// `modules/Backup/Controllers/Api/BackupsController.php:20-46`, ported.
//
// The list is the stored backups newest first, each with the URL a client downloads it from, and
// `keep` — the number the install keeps, from `uploads.restore_keep_backups` (1–50, default 5), which
// is what v3 prints and is *not* the list's length. The download is the zip itself: the parts the
// manifest names, concatenated, with v3's filename and `Content-Length`; and an id that has no
// manifest, or one this store refuses to read, is v3's `404 not_found "Backup not found."`.
//
// Both routes carry the `backup` permission (`routes.generated.ts:107-108`) — downloading one backup
// is downloading the whole catalogue, so the role needs `backup` itself, not `restore`: v3's
// `PermissionCheck::allows()` treats a literal `backup` need as `backup`, and the
// “Backup” or “Restore” sentence belongs to the HTML page's need (`BACKUP_OR_RESTORE`), not these two.
//
// One delta, recorded rather than papered over: `StoredBackups::bytes()` throws
// `UserError('This backup is no longer complete.', 410)` when a part the manifest names is missing,
// and v3 calls it from a `StreamedResponse` — so the body has already started and the status cannot
// change. v4 assembles the parts before answering (D210 allows it; true streaming is S6's), so a
// missing part is v3's own 410 with v3's own sentence. `test/http/backups-api.spec.ts` names it.
//
// Nothing here writes, prunes or restores. `store()`, `prune()` and `discard()` are S2's, and they
// live on the same class — but they need a `BackupWriter` (a database and the catalogue's settings),
// which is why this file builds the store with the `Blobs` port and the keep count only, and why a
// store built that way refuses `store()` rather than pretending. The restore fence and the `/backup`
// page are S3 and S6's (D210).

import { env } from "cloudflare:workers";
import type { Ctx } from "../http/filters";
import { apiHeaders, json, problem } from "../http/problem";
import { INSTALLATION_ID, R2Blobs } from "../platform/blobs";
import { CONFIG_DEFAULTS } from "../platform/config";
import { IncompleteBackup, StoredBackups } from "./stored";

/** The store this Worker's installation reads: `backups/<id>/…` under the prefix `Blobs` applies. */
export const backupStore = (ctx: Ctx): StoredBackups =>
	new StoredBackups(
		new R2Blobs(env.BLOBS, INSTALLATION_ID),
		// `uploads.restore_keep_backups`, clamped 1–50 by the config loader. A `RouterConfig` built
		// without it (a test that never asks for `keep`) gets v3's own default, so no caller has to
		// repeat the number.
		ctx.config.restoreKeepBackups ?? CONFIG_DEFAULTS.uploads.restoreKeepBackups,
	);

/**
 * `BackupsController::index()`: `{backups: [...], keep}` in that key order. Each entry is
 * `id, kind, created_at, size, sha256, by, download` — the fields the list page and a client need,
 * and nothing about the parts.
 */
export const apiBackups = async (ctx: Ctx): Promise<Response> => {
	const stored = backupStore(ctx);
	const backups = (await stored.all()).map((manifest) => ({
		id: manifest.id,
		kind: manifest.kind,
		created_at: manifest.created_at,
		size: manifest.size,
		sha256: manifest.sha256,
		by: manifest.by,
		download: `/api/v1/backups/${manifest.id}`,
	}));
	return json({ backups, keep: stored.keep() }, 200, ctx.config.https);
};

/** `BackupsController::show($id)`: the zip, or v3's 404. */
export const apiBackup = async (ctx: Ctx): Promise<Response> => {
	const id = ctx.path.replace(/^\/api\/v1\/backups\//, "");
	const stored = backupStore(ctx);
	const manifest = await stored.get(id);
	if (manifest === null) {
		return problem(ctx.path, ctx.config.https, 404, "not_found", "Backup not found.");
	}
	let parts: Uint8Array[];
	try {
		parts = await stored.bytes(manifest);
	} catch (error) {
		if (error instanceof IncompleteBackup) {
			return problem(ctx.path, ctx.config.https, error.status, "request.failed", error.message);
		}
		throw error;
	}
	const body = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
	let at = 0;
	for (const part of parts) {
		body.set(part, at);
		at += part.byteLength;
	}
	return new Response(body, {
		status: 200,
		headers: {
			...apiHeaders(ctx.config.https),
			"Content-Type": "application/zip",
			"Content-Disposition": `attachment; filename="apotheke-backup-${manifest.id}.zip"`,
			"Content-Length": String(manifest.size),
			"Cache-Control": "no-store",
		},
	});
};
