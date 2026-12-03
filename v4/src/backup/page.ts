// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `/backup`, `POST /backup/restore`, `POST /backup/restore/confirm` and `GET|HEAD
// /backup/restore/check` (plan §5 Phase 5 S6b.3, D275): `modules/Backup/Controllers/BackupController.php`
// `:36-160`, ported onto the API's own restore upload.
//
// **The page's restore form is the API's three-step upload, in process (D261/D275).** v3 kept the
// uploaded zip as `DATA_DIR/tmp/restore-<32 hex>.zip` for an hour and named that file with a token;
// v4 has no data directory, so `POST /backup/restore` takes the multipart file the Worker already
// holds, calls S3a's store (`create` → `append` per chunk → `finish`, which is the dry run), and
// renders `finish`'s answer with the upload's **id** in the hidden field where v3 carried the token.
// `POST /backup/restore/confirm` then calls S4's confirm path and answers a redirect to
// `/backup?job=<id>` (a fetch gets the API's 202 and `Location`); the page shows the job and, when it
// is done, sends the browser to the `?restored=` toast. So the protocol has one upload and one
// confirm, and the price is a second screen — D275's trade.
//
// Three v3 things have no v4 subject and are named rather than stubbed:
//   * `@set_time_limit(300)` (`:54`, `:125`) — a Worker has no script time limit to raise; the
//     platform's own limits apply and the job queue is what a long restore runs on (D240).
//   * `is_file()` on the token's path (`:113-116`) — the upload's manifest is the only record, and a
//     missing one is the same 410 with the same sentence.
//   * PHP's `UPLOAD_ERR_*` sentences (`:79-87`) — `formData()` either yields a File or does not, and
//     `posttoolarge` refuses an oversized body before the handler (v3 learned that from
//     `upload_max_filesize`). The one sentence v3 still has is `Choose a backup file.`.
//
// Two answers keep v3's own cache headers, which is not the same header on every route: `index()`
// and the successful upload answer `no-store`, while `fail()`/`sessionPage()` answer
// `no-store, no-cache, must-revalidate` — v3's session page. The captured fixture pins both.
//
// `?restored=token-cleared` renders v3's long sentence, but nothing v4 does produces it: v4's restore
// never puts the settings back yet (S4's decision, `restore-apply.ts`), so `token_cleared` is always
// false and the plain toast is what a real restore shows. The long one stays for a hand-typed URL.

import { allows, resolveActor } from "../auth/permission";
import { pageSettings, redirectTo, wantsJson } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { KNOWN_VERSIONS } from "../db/migrations";
import { decodeSetting } from "../db/settings-schema";
import { type BackupView, backupPage, EXPIRED, RESTORED, TICK_BOX, TOKEN_CLEARED } from "../html/backup-view";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { JobQueue } from "../jobs/queue";
import { backupStore } from "./api";
import { openBackup } from "./restore-open";
import { ID } from "./restores";
import { beginRestore, columnsOf, restoreStore } from "./restores-api";
import { counts } from "./stored";

/** What legacy's started session sends where it does not call `no_store()` (PHP's "nocache"). */
const SESSION_CACHE = "no-store, no-cache, must-revalidate";

/** `BackupController::may()`: does this request's user hold `permission`? */
const may = (ctx: Ctx, permission: string): boolean => allows(ctx.actor, permission);

/** `Page::e()`'s `htmlspecialchars` is the view's job; this is the response, with v3's own headers. */
const page = (body: string, status = 200, cache = "no-store"): Response =>
	html(body, status, { "Cache-Control": cache });

/** v3's `sessionPage()`: a page legacy draws without `no_store()`. */
const sessionPage = (body: string, status = 200): Response => page(body, status, SESSION_CACHE);

/** The zone and time format `ActivityView::time()` formats in, read from the settings table. */
const timeSettings = async (ctx: Ctx): Promise<{ timezone: string; timeFormat: string }> => {
	const rows = await ctx.session.sql.all({
		sql: "SELECT name, value FROM settings WHERE name IN ('timezone','time_format')",
	});
	const values = new Map<string, string>();
	for (const row of rows) {
		const value = decodeSetting(typeof row.value === "string" ? row.value : null);
		if (typeof value === "string") {
			values.set(String(row.name), value);
		}
	}
	return {
		timezone: values.get("timezone") ?? "UTC",
		timeFormat: values.get("time_format") ?? "H:i",
	};
};

/** The view's arguments a page that is not a preview needs, from the request. */
const baseView = async (ctx: Ctx): Promise<Omit<BackupView, "error" | "preview" | "toast" | "kept">> => ({
	counts: await counts(ctx.session.sql),
	hosted: ctx.config.hosted,
	restore: may(ctx, "restore"),
	settings: true,
	download: may(ctx, "backup"),
	...(await timeSettings(ctx)),
});

/** `GET|HEAD /backup`: counts, the kept list when `backup`, the restore section when `restore`. */
export const backupPageHandler = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const restored = ctx.url.searchParams.get("restored");
	const toast = restored !== null ? (restored === "token-cleared" ? TOKEN_CLEARED : RESTORED) : null;
	// v3's confirm restores inline; v4 answered 202 and a job (D275), so `?job=<id>` is where the
	// browser lands afterwards. A job that is done sends it on to the toast; a failed one shows its
	// sentence; a running one shows the panel.
	const jobParam = ctx.url.searchParams.get("job");
	let job: { id: number; status: string } | null = null;
	let jobError: string | null = null;
	if (jobParam !== null && /^[0-9]{1,18}$/.test(jobParam)) {
		const row = await new JobQueue(ctx.session.sql).find(Number(jobParam));
		if (row !== null) {
			if (row.status === "done") {
				return redirectTo(ctx, "/backup?restored=1");
			}
			if (row.status === "failed") {
				jobError = row.error ?? "The restore failed.";
			} else {
				job = { id: row.id, status: row.status };
			}
		}
	}
	const base = await baseView(ctx);
	const kept = base.download
		? (await backupStore(ctx).all()).map((manifest) => ({
				id: manifest.id,
				created_at: manifest.created_at,
				size: manifest.size,
				by: manifest.by,
			}))
		: [];
	return page(backupPage(pageSettings(ctx), { ...base, error: jobError, preview: null, toast, kept, job }));
};

/** `POST /backup/restore`: the upload checked, then the dry run's page. */
export const backupUpload = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const file = ctx.files.get("backup") ?? null;
	if (file === null) {
		return failPage(ctx, "Choose a backup file.");
	}
	const uploads = restoreStore(ctx);
	let id = "";
	try {
		[id] = await uploads.create(file.size, null);
		const size = uploads.chunkBytes;
		let index = 0;
		for (let offset = 0; offset < file.size; offset += size, index += 1) {
			const bytes = new Uint8Array(await file.slice(offset, offset + size).arrayBuffer());
			await uploads.append(id, index, bytes, bytes.byteLength);
		}
		const opened = await uploads.finish(id, (zip) =>
			openBackup(zip, {
				known: KNOWN_VERSIONS,
				columns: (table) => columnsOf(ctx.session.sql, table),
			}),
		);
		const base = await baseView(ctx);
		return page(
			backupPage(pageSettings(ctx), {
				...base,
				error: null,
				toast: null,
				kept: [],
				// v3's `$settings` here is `may('settings')`, not `true` as on `index()`.
				settings: may(ctx, "settings"),
				preview: {
					id,
					tables: opened.tables,
					photos: opened.photos,
					created_at: opened.created_at,
					driver: opened.driver,
					warnings: opened.warnings,
				},
			}),
		);
	} catch (error) {
		if (id !== "") {
			// v3 unlinks the upload on every refusal here; the store's `finish()` has already removed
			// the record when ITS check failed, and this is idempotent for those.
			await uploads.delete(id).catch(() => undefined);
		}
		if (error instanceof UserError) {
			return failPage(ctx, error.message);
		}
		throw error;
	}
};

/** `fail()`: 422 and the page with the message — the defaults `page()` gets, hosted included. */
const failPage = async (ctx: Ctx, message: string): Promise<Response> => {
	const base = await baseView(ctx);
	return sessionPage(
		backupPage(pageSettings(ctx), {
			...base,
			error: message,
			preview: null,
			toast: null,
			kept: [],
			hosted: false,
		}),
		// v3's `fail()` is always 422, and it draws the page without `hosted` (its own default), which is
		// why the CLI hint can appear on a hosted install's refusal page. Carried, not tidied.
		422,
	);
};

/** `POST /backup/restore/confirm`: the dry run's form, answered. */
export const backupConfirm = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const uploads = restoreStore(ctx);
	const token = (ctx.post.get("token") ?? "").trim();

	// v3: the token must be 32 hex digits AND name a file; either failing is the same 410.
	let exists = ID.test(token);
	if (exists) {
		try {
			await uploads.get(token);
		} catch {
			exists = false;
		}
	}
	if (!exists) {
		const base = await baseView(ctx);
		return sessionPage(
			backupPage(pageSettings(ctx), { ...base, error: EXPIRED, preview: null, toast: null, kept: [] }),
			410,
		);
	}

	const confirm = ctx.post.get("confirm") ?? "";
	if (confirm === "" || confirm === "0") {
		// v3 re-opens the archive and asks again with a 422. `finish()` on a `ready` upload re-runs the
		// dry run, which is the same read (D223's step 4: the state is committed before `open`).
		try {
			const opened = await uploads.finish(token, (zip) =>
				openBackup(zip, { known: KNOWN_VERSIONS, columns: (table) => columnsOf(ctx.session.sql, table) }),
			);
			const base = await baseView(ctx);
			return sessionPage(
				backupPage(pageSettings(ctx), {
					...base,
					error: TICK_BOX,
					toast: null,
					kept: [],
					settings: may(ctx, "settings"),
					preview: {
						id: token,
						tables: opened.tables,
						photos: opened.photos,
						created_at: opened.created_at,
						driver: opened.driver,
						warnings: opened.warnings,
					},
				}),
				422,
			);
		} catch (error) {
			if (error instanceof UserError) {
				return failPage(ctx, error.message);
			}
			throw error;
		}
	}

	const outcome = await beginRestore(ctx, token, may(ctx, "settings"));
	if (outcome.kind === "job") {
		// A fetch (the page's progressive enhancement) gets the API's own answer; a plain form post is
		// sent to the page that follows the job (D275).
		if (wantsJson(ctx)) {
			return new Response(JSON.stringify({ id: outcome.job.id, status: outcome.job.status }), {
				status: 202,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					Location: `/api/v1/jobs/${outcome.job.id}`,
					"Cache-Control": "no-store",
				},
			});
		}
		return redirectTo(ctx, `/backup?job=${outcome.job.id}`);
	}
	const cleared = outcome.result.token_cleared === true;
	return redirectTo(ctx, `/backup?restored=${cleared ? "token-cleared" : "1"}`);
};

/** `GET|HEAD /backup/restore/check`: 204 may restore, 401 nobody signed in, 403 refused. No session. */
export const backupCheck = async (ctx: Ctx): Promise<Response> => {
	let status = 204;
	// v3 asks the gate; v4 resolves the same actor the permission filter would, but does NOT start a
	// session for it (`ensureToken()` is what starts one, and this route never calls it).
	let actor = ctx.actor;
	if (actor === null) {
		try {
			actor = await resolveActor(ctx.session.sql, ctx.session.identity, {
				signInEnabled: ctx.config.signInEnabled,
				guestBrowsing: ctx.config.login.guestBrowsing,
			});
		} catch {
			actor = null;
		}
	}
	// v3's mapping is the sentence the gate threw: "Not signed in" is 401, anything else 403. `actor`
	// is null exactly when nobody could be resolved (no session and guest browsing off), and a
	// guest-browsing visitor is an actor whose role lacks `restore` — so it is 403, as v3's is.
	if (actor === null) {
		status = 401;
	} else if (!allows(actor, "restore")) {
		status = 403;
	}
	return new Response(null, { status, headers: { "Cache-Control": "no-store" } });
};
