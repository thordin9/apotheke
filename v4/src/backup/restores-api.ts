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
// `POST …/confirm` answers **202 and a job** since S4 (D228: `Sql` has no `connection()`, so v3's
// `asynchronous()` is true on every backend v4 ships), and the `Location` it mints is answered by S6a's
// `src/jobs/api.ts`.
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
import { allows } from "../auth/permission";
import { createdAt, UserError } from "../auth/users";
import { KNOWN_VERSIONS } from "../db/migrations";
import type { Sql } from "../db/sql";
import type { Ctx } from "../http/filters";
import { apiHeaders, type ProblemCode, problem } from "../http/problem";
import { type Job, JobQueue, view as jobView } from "../jobs/queue";
import { RestoreConfirmRecovery } from "../jobs/recovery";
import { payload as jobPayload, ONCE, TYPE } from "../jobs/restore-confirm";
import { wake } from "../jobs/trigger";
import { INSTALLATION_ID, R2Blobs } from "../platform/blobs";
import { CONFIG_DEFAULTS } from "../platform/config";
import { restore as applyRestore } from "./restore-apply";
import { openBackup } from "./restore-open";
import { settingsFor } from "./restore-settings";
import { effectiveChunk, GUEST, IDLE, type Manifest, MULTIPART_MARGIN, RestoreUploads } from "./restores";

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

/**
 * The store this Worker's installation writes: `uploads/restore/…` under the prefix `Blobs` applies.
 * Exported since S6a: `GET /api/v1/jobs/{id}` builds the same store, because recovery reconciles a
 * `restore.confirm` row against the manifest in it (`src/jobs/api.ts`).
 */
export const restoreStore = (ctx: Ctx): RestoreUploads =>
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
		const [id, manifest] = await restoreStore(ctx).create(body.size ?? null, body.sha256 ?? null);
		return view(ctx, id, manifest, 201, { Location: `/api/v1/restores/${id}` });
	});
};

/** `GET /api/v1/restores/{id}` */
export const apiRestoreShow = async (ctx: Ctx): Promise<Response> =>
	answer(ctx, async () => {
		const id = ctx.path.replace(/^\/api\/v1\/restores\//, "");
		return view(ctx, id, await restoreStore(ctx).get(id));
	});

/** `POST /api/v1/restores/{id}/chunks/{n}` */
export const apiRestoreChunk = async (ctx: Ctx): Promise<Response> =>
	answer(ctx, async () => {
		const match = /^\/api\/v1\/restores\/([^/]+)\/chunks\/([0-9]+)$/.exec(ctx.path);
		const id = match?.[1] ?? "";
		const index = match?.[2] ?? "";
		const uploads = restoreStore(ctx);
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
		await restoreStore(ctx).delete(id);
		return new Response(null, { status: 204 });
	});

/** `Backups::columns($t)`, from the live schema, with v3's own guard on the interpolation. */
export const columnsOf = async (sql: Sql, table: string): Promise<readonly string[]> => {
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
			const uploads = restoreStore(ctx);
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

/* --------------------------------------------------------------------------------------------------
 * POST /api/v1/restores/{id}/confirm (S4, D228/D232/D240)
 *
 * v3's `RestoresController::confirm()` and its `queued()`/`accepted()`/`confirmed()` helpers, in v3's
 * order. On every backend v4 ships the answer is **202 and a job** (`asynchronous()` is true where
 * `Sql` has no `connection()`), and the body is `Job::view()`'s six fields, with
 * `Location: /api/v1/jobs/<id>`, answered since S6a by `src/jobs/api.ts` — S4 mints the header and does
 * not answer it itself (D241).
 *
 * **The coercion is this route's, not the store's (D232).** v3's store throws `UserError` with no code
 * for a `failed` record; `answer()` above turns any status outside `CODES` into 422 with the sentence on
 * `errors.upload` — the same map `create`/`show`/`chunk`/`finish` use. S4 reproduces that rather than
 * passing a store's status through, which is why `confirm` is wrapped by the same `answer()`.
 * ------------------------------------------------------------------------------------------------- */

/** `RestoresController::actor()`: the signed-in account's name, or null — the job's actor. */
const actorName = (ctx: Ctx): string | null => {
	const actor = ctx.actor;
	return actor !== null && !actor.guest && actor.username !== "" ? actor.username : null;
};

/** `RestoresController::may()`: whether this request holds `permission`. */
const may = (ctx: Ctx, permission: string): boolean => allows(ctx.actor, permission);

/** The restore closure `confirm()` hands the store, wired as S3d's `restore()` expects it. */
const restorer =
	(ctx: Ctx) =>
	async (
		zip: import("./zip-read").ZipSource,
		manifest: Manifest,
		options: { readonly settings: boolean; readonly upload: string; readonly by: string | null },
	): Promise<Record<string, unknown>> => {
		const out = await applyRestore(
			zip,
			{
				sql: ctx.session.sql,
				known: KNOWN_VERSIONS,
				columns: (table) => columnsOf(ctx.session.sql, table),
				media: { data: new R2Blobs(env.BLOBS, INSTALLATION_ID), originals: null },
				// S3f: the request's own actor, which is what v3's `Services::settings()` gave the restorer
				// here (`CurrentUser`), so the sign-in section's keys are the caller's to restore (SEC-M1).
				settings: settingsFor(ctx.session.sql, () => ctx.actor),
			},
			{
				settings: options.settings,
				run: options.upload,
				sha256: manifest.fingerprint ?? manifest.sha256 ?? "",
				by: options.by,
			},
		);
		return { ...out };
	};

/** `RestoresController::accepted()`: the row is re-read and reconciled before it is shown (D242). */
const accepted = async (ctx: Ctx, job: Job, queue: JobQueue): Promise<Response> => {
	const row = await queue.find(job.id);
	const recovery = new RestoreConfirmRecovery(queue, restoreStore(ctx));
	const shown = row === null ? jobView(job) : jobView(await recovery.recover(row));
	return new Response(JSON.stringify(shown), {
		status: 202,
		headers: {
			...apiHeaders(ctx.config.https),
			"Content-Type": "application/json; charset=utf-8",
			Location: `/api/v1/jobs/${job.id}`,
		},
	});
};

/** `RestoresController::confirmed()`'s body: the outcome already kept on the upload; no second restore. */
const confirmNow = async (ctx: Ctx, id: string, settings: boolean): Promise<Record<string, unknown>> => {
	const done = await restoreStore(ctx).confirm(id, (zip, manifest) =>
		restorer(ctx)(zip, manifest, { settings, upload: id, by: actorName(ctx) }),
	);
	return {
		restored: true,
		tables: done.tables ?? {},
		photos: done.photos ?? 0,
		warnings: done.warnings ?? [],
		token_cleared: done.token_cleared ?? false,
	};
};

/**
 * What a confirm produced, before it is an HTTP answer: the job to follow, or the outcome the upload
 * already carried. `queued()` and the `/backup` page (S6b.3) both take this decision, which is why it
 * is a function rather than a branch inside the API's answer.
 */
export type ConfirmOutcome =
	| { readonly kind: "job"; readonly job: Job }
	| { readonly kind: "done"; readonly result: Readonly<Record<string, unknown>> };

/** v3's `queued()` decision, shared by the API's 202 and the page's redirect (S6b.3). */
export const beginRestore = async (ctx: Ctx, id: string, settings: boolean): Promise<ConfirmOutcome> => {
	const uploads = restoreStore(ctx);
	const queue = new JobQueue(ctx.session.sql);
	const owner = await ownerKey(ctx)();
	if (owner === null) {
		throw new UserError(GUEST, 403);
	}
	const one = jobPayload(id, owner, settings);
	const other = jobPayload(id, owner, !settings);
	const running = (await queue.active(TYPE, one)) ?? (await queue.active(TYPE, other));
	let manifest: Manifest;
	try {
		manifest = await uploads.get(id);
	} catch (error) {
		if (error instanceof UserError && error.status === 409 && running !== null) {
			return { kind: "job", job: running };
		}
		throw error;
	}
	if (manifest.status !== "ready" || running !== null) {
		return running !== null && manifest.status === "ready"
			? { kind: "job", job: running }
			: { kind: "done", result: await confirmNow(ctx, id, settings) };
	}
	const created = await queue.find(await queue.enqueue(TYPE, one, actorName(ctx), ONCE));
	if (created === null) {
		throw new UserError("The restore could not be stored.", 500);
	}
	// The row is committed; the alarm is only what looks at it (D240). Awaited, so the 202 is answered
	// after the alarm is set.
	await wake();
	return { kind: "job", job: created };
};

/** `RestoresController::queued()`: 202 and the job (or the upload's own outcome when it was applied). */
const queued = async (ctx: Ctx, id: string, settings: boolean): Promise<Response> => {
	const outcome = await beginRestore(ctx, id, settings);
	if (outcome.kind === "job") {
		return await accepted(ctx, outcome.job, new JobQueue(ctx.session.sql));
	}
	return new Response(JSON.stringify(outcome.result), {
		status: 200,
		headers: { ...apiHeaders(ctx.config.https), "Content-Type": "application/json; charset=utf-8" },
	});
};

/** `POST /api/v1/restores/{id}/confirm` `{"confirm": true}`. */
export const apiRestoreConfirm = async (ctx: Ctx): Promise<Response> => {
	const body = await jsonBody(ctx.request);
	if (body === null) {
		return problem(ctx.path, ctx.config.https, 400, "bad_request", "The body is not valid JSON.");
	}
	return await answer(ctx, async () => {
		const id = ctx.path.replace(/^\/api\/v1\/restores\//, "").replace(/\/confirm$/, "");
		const uploads = restoreStore(ctx);
		// v3 reads the upload first, and tolerates a 409 only when a job is already holding it — the
		// store's own lock, not this route's (RestoresController::confirm(), `:106-112`).
		try {
			await uploads.get(id);
		} catch (error) {
			const held = error instanceof UserError && error.status === 409;
			if (!held) {
				throw error;
			}
		}
		if (body.confirm !== true) {
			throw new UserError(
				'Set "confirm": true to replace the whole catalog, for everyone, with this backup.',
				422,
			);
		}
		// N-443: the backup's settings only for a user who may change them.
		const settings = may(ctx, "settings");
		return await queued(ctx, id, settings);
	});
};
