// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// Five of the restore upload's six routes (plan §5 Phase 5 S3a and S3b, D218 and D223): v3's
// `modules/Backup/Controllers/Api/RestoresController.php`, ported.
//
//   POST   /api/v1/restores                 → 201, `Location: /api/v1/restores/<id>`, the upload's view
//   GET    /api/v1/restores/{id}            → the same view
//   POST   /api/v1/restores/{id}/chunks/{n} → the same view, after the chunk is stored
//   POST   /api/v1/restores/{id}/finish     → the same view, plus `backup`: the dry run (S3b)
//   DELETE /api/v1/restores/{id}            → 204, no body
//
// `POST …/confirm` still answers 501: D228 moves the route to S4, because v4 has no synchronous
// confirm at all (`Sql` has no `connection()`, so v3's `asynchronous()` is true on every backend it
// ships). S3c landed the store's side of it — `RestoreUploads.confirm()` and its protocol — with no
// route to call it, the same way S2 landed a writer with no route.
//
// **`finish` is the first route whose refusal is on the field `backup` rather than `upload`.** v3
// calls `answer($run, true)` for it, so a 422 from the archive itself carries `errors.backup` while the
// upload's own refusals (an incomplete upload, a digest that does not match) stay on `upload`. The
// distinction is `answer()`'s second argument here, and both are pinned by the capture.
//
// Three shapes are v3's and are copied rather than designed:
//
//   * **the view** — `id, status, size, chunk_size, received, next_chunk, idle_seconds`, in that order,
//     with `next_chunk` null unless the upload is `uploading`, plus `result` when the manifest carries
//     one. `idle_seconds` is `RestoreUploads::IDLE`, not a per-upload number.
//   * **the refusal map** (`RestoresController::CODES`): 403 `permission.denied`, 404 `not_found`,
//     409 `restore.conflict`, 413 `upload.too_large`, 422 `validation.failed`, 503 `restore.busy`
//     (with `Retry-After: 60`), 507 `storage.insufficient`; a status outside it is a 422 on the field
//     `upload`, and a 5xx outside it rethrows into the fixed 500 the API answers (`server_error`).
//   * **the owner** — `user:<id>:<sha256 of the account's created_at>`, or `local` with sign-in off; a
//     guest, or an account that is gone, has none and gets 403. The sha256 is of the stored string,
//     exactly as `Services::restoreOwner()` hashes it, because it is an identity rather than a secret.
//
// Two deltas, named:
//
//   * **the chunk body is multipart** and `src/http/form.ts` reads urlencoded bodies only, so this file
//     reads it with `request.formData()` — workerd's own reader. The field is `chunk`; a body without
//     it is v3's 422, and one whose chunk is larger than a request may carry is v3's 413 ("larger than
//     the server accepts"), where v3 learned that from `upload_max_filesize`.
//   * **the id is checked before the body is read** — v3 calls `get($id)` before looking at the upload,
//     so a client that sends a bad multipart body to an id that is not its own gets 404, not 422.

import { env } from "cloudflare:workers";
import { createdAt, UserError } from "../auth/users";
import { KNOWN_VERSIONS } from "../db/migrations";
import type { Ctx } from "../http/filters";
import { apiHeaders, type ProblemCode, problem } from "../http/problem";
import { INSTALLATION_ID, R2Blobs } from "../platform/blobs";
import { CONFIG_DEFAULTS } from "../platform/config";
import { openBackup } from "./restore-open";
import { effectiveChunk, IDLE, type Manifest, MULTIPART_MARGIN, RestoreUploads } from "./restores";

/** `RestoresController::CODES`: the HTTP status of a refusal => its problem code. */
const CODES: Readonly<Record<number, ProblemCode>> = {
	403: "permission.denied",
	404: "not_found",
	409: "restore.conflict",
	413: "upload.too_large",
	422: "validation.failed",
	503: "restore.busy",
	507: "storage.insufficient",
};

/** The request body's ceiling: `MAX_UPLOAD_MB`, the same bound the `posttoolarge` filter refuses on. */
const requestMax = (ctx: Ctx): number => ctx.config.maxUploadMb * 1_048_576;

/** `hash('sha256', $made)`, lowercase hex. */
const sha256Hex = async (text: string): Promise<string> => {
	const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
	return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
};

/**
 * `Services::restoreOwner()`: the owner key of the request's actor. Null for a guest, and for an account
 * whose row is gone (deleted after this request signed in, N-1642) — both are v3's 403.
 */
const ownerKey = (ctx: Ctx) => async (): Promise<string | null> => {
	const actor = ctx.actor;
	if (actor === null || actor.anon) {
		return null;
	}
	if (actor.id === null) {
		// The anonymous admin with sign-in off: `CurrentUser` resolves it with no id, and v3 keys its
		// uploads `local`.
		return "local";
	}
	// `UserRepository::createdAt()`: null once the row is gone (deleted after this request signed in),
	// which is v3's "no account" and therefore the same 403 as a guest (N-1642).
	const made = await createdAt(ctx.session.sql, actor.id);
	return made === null ? null : `user:${actor.id}:${await sha256Hex(made)}`;
};

/** The store this Worker's installation writes: `uploads/restore/…` under the prefix `Blobs` applies. */
const store = (ctx: Ctx): RestoreUploads =>
	new RestoreUploads(new R2Blobs(env.BLOBS, INSTALLATION_ID), {
		chunkBytes: effectiveChunk(
			(ctx.config.restoreChunkKb ?? CONFIG_DEFAULTS.uploads.restoreChunkKb) * 1024,
			requestMax(ctx),
		),
		maxBytes: (ctx.config.restoreMaxMb ?? CONFIG_DEFAULTS.uploads.restoreMaxMb) * 1_048_576,
		maxOpen: ctx.config.restoreMaxUploads ?? CONFIG_DEFAULTS.uploads.restoreMaxUploads,
		owner: ownerKey(ctx),
	});

/** `RestoresController::view()`: the seven keys, in v3's order, then `result`, then the caller's. */
const view = (
	ctx: Ctx,
	id: string,
	m: Manifest,
	status = 200,
	extra: Record<string, string> = {},
	bodyExtra: Record<string, unknown> = {},
): Response => {
	const body: Record<string, unknown> = {
		id,
		status: m.status,
		size: m.size,
		chunk_size: m.chunk_size,
		received: m.received,
		next_chunk: m.status === "uploading" ? m.next : null,
		idle_seconds: IDLE,
	};
	if (m.result !== undefined) {
		body.result = m.result;
	}
	Object.assign(body, bodyExtra);
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			...apiHeaders(ctx.config.https),
			"Content-Type": "application/json; charset=utf-8",
			...extra,
		},
	});
};

/**
 * `RestoresController::answer()`: a `UserError` becomes v3's problem+json, anything else a 500.
 * `backup` puts a 422's message on the field `backup` instead of `upload` — v3's second argument.
 */
const answer = async (ctx: Ctx, run: () => Promise<Response>, backup = false): Promise<Response> => {
	try {
		return await run();
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		if (error.status >= 500 && CODES[error.status] === undefined) {
			throw error; // the API's fixed 500 server_error
		}
		const status = CODES[error.status] === undefined ? 422 : error.status;
		return problem(ctx.path, ctx.config.https, status, CODES[status] as ProblemCode, error.message, {
			...(status === 422 ? { errors: { [backup ? "backup" : "upload"]: error.message } } : {}),
			...(status === 503 ? { extra: { "Retry-After": "60" } } : {}),
		});
	}
};

/** `RestoresController::json()`: the body as an object, `{}` for an empty or non-object one, null for
 * a body that is not JSON at all. */
const jsonBody = async (request: Request): Promise<Record<string, unknown> | null> => {
	const raw = await request.text();
	if (raw === "") {
		return {};
	}
	let body: unknown;
	try {
		body = JSON.parse(raw);
	} catch {
		return null;
	}
	return typeof body === "object" && body !== null && !Array.isArray(body)
		? (body as Record<string, unknown>)
		: {};
};

/** `POST /api/v1/restores` */
export const apiRestoreCreate = async (ctx: Ctx): Promise<Response> => {
	const body = await jsonBody(ctx.request);
	if (body === null) {
		return problem(ctx.path, ctx.config.https, 400, "bad_request", "The body is not valid JSON.");
	}
	return answer(ctx, async () => {
		const [id, manifest] = await store(ctx).create(body.size ?? null, body.sha256 ?? null);
		return view(ctx, id, manifest, 201, { Location: `/api/v1/restores/${id}` });
	});
};

/** `GET /api/v1/restores/{id}` */
export const apiRestoreShow = async (ctx: Ctx): Promise<Response> =>
	answer(ctx, async () => {
		const id = ctx.path.replace(/^\/api\/v1\/restores\//, "");
		return view(ctx, id, await store(ctx).get(id));
	});

/** `POST /api/v1/restores/{id}/chunks/{n}` */
export const apiRestoreChunk = async (ctx: Ctx): Promise<Response> =>
	answer(ctx, async () => {
		const match = /^\/api\/v1\/restores\/([^/]+)\/chunks\/([0-9]+)$/.exec(ctx.path);
		const id = match?.[1] ?? "";
		const index = match?.[2] ?? "";
		const uploads = store(ctx);
		// Not found before anything about the body (v3 does the same, and `:62` pins it).
		await uploads.get(id);
		let file: File | null = null;
		try {
			const form = await ctx.request.formData();
			const field = form.get("chunk");
			file = field instanceof File ? field : null;
		} catch {
			file = null;
		}
		if (file === null) {
			throw new UserError('Send the chunk as the multipart field "chunk".', 422);
		}
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (bytes.byteLength > requestMax(ctx) - MULTIPART_MARGIN) {
			throw new UserError("This chunk is larger than the server accepts.", 413);
		}
		const n = index.length > 9 ? -1 : Number(index);
		return view(ctx, id, await uploads.append(id, n, bytes, bytes.byteLength));
	});

/** `DELETE /api/v1/restores/{id}` */
export const apiRestoreDelete = async (ctx: Ctx): Promise<Response> =>
	answer(ctx, async () => {
		const id = ctx.path.replace(/^\/api\/v1\/restores\//, "");
		await store(ctx).delete(id);
		return new Response(null, { status: 204 });
	});

/** `Backups::columns($t)`, from the live schema, with v3's own guard on the interpolation. */
const columnsOf = async (sql: import("../db/sql").Sql, table: string): Promise<readonly string[]> => {
	if (!/^[a-z_]+$/.test(table)) {
		return [];
	}
	const rows = await sql.all({ sql: `PRAGMA table_info(${table})` });
	return rows.map((row) => String(row.name));
};

/**
 * `POST /api/v1/restores/{id}/finish`: the upload is checked, then the archive is opened as a dry run.
 * Nothing is restored — v3's `Restorer::open()` touches no row — and the upload is left `ready`.
 */
export const apiRestoreFinish = async (ctx: Ctx): Promise<Response> =>
	answer(
		ctx,
		async () => {
			const id = ctx.path.replace(/^\/api\/v1\/restores\//, "").replace(/\/finish$/, "");
			const uploads = store(ctx);
			const sql = ctx.session.sql;
			const opened = await uploads.finish(id, (zip) =>
				openBackup(zip, {
					known: KNOWN_VERSIONS,
					columns: (table) => columnsOf(sql, table),
				}),
			);
			// v3 re-reads the record after the dry run (`$this->uploads()->get($id)`), which is one more
			// write and therefore one more "this request is alive" for the sweep.
			const manifest = await uploads.get(id);
			// v3's key order, which is not the order `Opened` happens to build them in.
			return view(
				ctx,
				id,
				manifest,
				200,
				{},
				{
					backup: {
						created_at: opened.created_at,
						driver: opened.driver,
						tables: opened.tables,
						photos: opened.photos,
						warnings: opened.warnings,
					},
				},
			);
		},
		true,
	);
