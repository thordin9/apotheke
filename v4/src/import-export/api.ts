// Citations (D168/D172): every `modules/` and `app/Config` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// `GET /export.csv` and `HEAD /export.csv` (plan §5 Phase 5 S5a, D248): v3's
// `modules/ImportExport/Controllers/ImportController::export()` `:94-106`, and the two route rows that
// name it — `routes.generated.ts:81` (GET) and `:157` (HEAD), both `permission: export`. Until this
// landing both fell through to `notPorted` (501); they now answer v3's own headers and body.
//
// v3's answer, header for header (`ImportController.php:99-106`):
//
//   200 · Content-Type: text/csv; charset=utf-8
//       · Cache-Control: no-store, no-cache, must-revalidate   (SESSION_CACHE, `:26`)
//       · Content-Disposition: attachment; filename="apotheke-<today>.csv"
//
// The four security headers are not set here: `securityheaders` is an after-filter and adds the page
// set to every non-problem answer (`src/http/filters.ts:683-703`), which is where v3's
// `SecurityHeaders` filter puts them too — the capture in `php-export.json` pins the result.
//
// `today` is `Calendar::today()` (`modules/Catalog/Calendar.php:42-45`): the clock's instant in the
// `timezone` setting's zone, `Y-m-d`. The `timezone` and `currency` settings are read in one query and
// fall back to the config defaults (`db/settings-schema.ts`'s `cfg:` entries) only when a row is
// missing — an install is seeded with every key, so the fallback is for a database migrated but never
// seeded.
//
// **A read that fails after the first byte ends the stream, as v3's does.** The status and headers are
// sent before any row, so a page after the first that cannot be read leaves a truncated download rather
// than a 500 — that is `StreamedResponse`'s behaviour too, and the reason the *first* page is read
// before the response exists.
//
// **Two deltas, named.** HEAD is answered from this handler by the router's `headasget` rule (the
// body is dropped after the handler returns, `src/http/router.ts:259-263`), so a HEAD costs the first
// page's read and nothing after it — the stream is never pulled again. And `StreamedResponse::from()`
// (`modules/Core/Http/StreamedResponse.php`, 76 lines) has no v4 countertype: the body is a
// `ReadableStream` built here, which is the same property (chunks as they are produced, no whole file
// in memory) without PHP's flush behaviour, because workerd does the flushing.

import { env } from "cloudflare:workers";
import { UserError } from "../auth/users";
import { decodeSetting } from "../db/settings-schema";
import { type Sql, statement } from "../db/sql";
import type { Ctx } from "../http/filters";
import { apiHeaders, problem } from "../http/problem";
import { admits } from "../jobs/api";
import { IMPORT_COMMIT_TYPE } from "../jobs/import-commit";
import { type Job, JobQueue, view as jobView } from "../jobs/queue";
import { wake } from "../jobs/trigger";
import { INSTALLATION_ID, R2Blobs } from "../platform/blobs";
import { todayIn } from "../platform/calendar";
import { clockFrom } from "../platform/clock";
import { CONFIG_DEFAULTS, loadConfig } from "../platform/config";
import { formulaLike } from "./cells";
import { lines } from "./export";
import {
	fields,
	type ImportOptions,
	type ImportRecord,
	Imports,
	importSettings,
	mapping,
	type UploadFile,
} from "./imports";

/** `SESSION_CACHE` (`ImportController.php:26`): the header v3 puts on every page-ish answer. */
const SESSION_CACHE = "no-store, no-cache, must-revalidate";

/** One settings read, decoded: the two rows this route needs, each falling back to its `cfg:` default. */
const settingsFor = async (sql: Sql): Promise<{ currency: string; timezone: string }> => {
	const rows = await sql.all(
		statement("SELECT name, value FROM settings WHERE name IN ('currency', 'timezone')"),
	);
	let currency: string = CONFIG_DEFAULTS.currency;
	let timezone: string = CONFIG_DEFAULTS.timezone;
	for (const row of rows) {
		const value = decodeSetting(typeof row.value === "string" ? row.value : null);
		if (typeof value !== "string") continue;
		if (row.name === "currency" && value !== "") currency = value;
		if (row.name === "timezone" && value !== "") timezone = value;
	}
	return { currency, timezone };
};

/** `ImportController::export()`: the CSV, streamed page by page, with v3's four headers. */
export const exportCsv = async (ctx: Ctx): Promise<Response> => {
	const sql = ctx.session.sql;
	const { currency, timezone } = await settingsFor(sql);
	const today = todayIn(timezone, clockFrom(ctx.config.appClock).now());

	// **The first page is read before the response exists** (D249): `lines()` does its first read
	// before its first yield, so this `next()` either returns the header line or throws — and a throw
	// here is v3's 500 page, not a 200 whose body stops half way.
	const chunks = lines(sql, { currency });
	const head = await chunks.next();
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start: (controller) => {
			if (!head.done) controller.enqueue(encoder.encode(head.value));
		},
		pull: async (controller) => {
			const next = await chunks.next();
			if (next.done) controller.close();
			else controller.enqueue(encoder.encode(next.value));
		},
	});

	return new Response(body, {
		status: 200,
		headers: {
			"Content-Type": "text/csv; charset=utf-8",
			"Cache-Control": SESSION_CACHE,
			"Content-Disposition": `attachment; filename="apotheke-${today}.csv"`,
		},
	});
};

/* --------------------------------------------------------------------------------------------------
 * POST /api/v1/imports · GET /api/v1/imports/{id} · GET /api/v1/imports/{id}/preview (S5b, D255)
 * · POST /api/v1/imports/{id}/commit (S5c-2, D508)
 *
 * v3's `modules/ImportExport/Controllers/Api/ImportsController.php`, all four methods. The routes are
 * `routes.generated.ts:243` (POST, 201 + `Location`), `:104` (GET, the upload with its columns and a
 * sample), `:105` (the dry run, page by page) and `:244` (the commit, 202 + `Location: /api/v1/jobs/<id>`),
 * all `permission: import`, two filters (API auth + CSRF) — so a signed-out client is the chain's 401
 * and a viewer its 403 before a handler runs.
 *
 * Every answer is the controller's, key for key:
 *
 *   create   201, `Location: /api/v1/imports/<id>`, and `show()`'s body (v3 returns that response
 *            with a 201 status, so the two are one body, not two)
 *   show     200, or 404 "Import not found." for a missing id **or someone else's**; 410
 *            `import.gone` when the stored file is gone; no columns/sample/formula for a `done`
 *            import; `sample_formula` is `CsvCells::formulaLike()`'s cell indexes and the cells stay
 *            raw (L-1361); `result` is `{}`-able, never `[]`
 *   preview  200 with `summary`, `data`, `meta`, `links` and a `Link` header built from the
 *            **rewritten** mapping; 409 `import.done` for a done import and again for `done_before`;
 *            410 when the file is gone; 422 on the field `map` when a mapping is refused
 *   commit   202, the job's six fields and `Location: /api/v1/jobs/<id>` — the same job when one is
 *            already queued or running for this import; 409 `import.done`; 404 for a missing id or
 *            someone else's; 410 `import.gone`; 400 `bad_request` for a body that is not JSON; 422 on
 *            the field `map` for a refused mapping, and 422 on the field `rows` for a file with
 *            errors and no `skip_errors` — v3's own two sentences, different from the page's
 *
 * Two deltas, named:
 *   * the upload is multipart and `http/form.ts` reads urlencoded bodies only, so it is read with
 *     `request.formData()` — workerd's reader, exactly as `restores-api.ts` reads a chunk. The field
 *     is `file`; anything that is not a `File` is v3's "none".
 *   * `posttoolarge` (`http/filters.ts:397-414`) refuses a body over `uploads.maxMb` *before* this
 *     handler, so v3's 5 MB sentence is reachable only while that setting is above 5 MB — the fixture
 *     pins it with the filter's default of 20 MB, and the case says so.
 * -------------------------------------------------------------------------------------------------- */

/** `Services::imports()`'s three closures, from this request's actor. */
export const importsFor = async (ctx: Ctx): Promise<Imports> => {
	const { createMissing, zone } = await importSettings(ctx.session.sql);
	const actor = ctx.actor;
	return new Imports({
		fileLimit: loadConfig(env).limits?.import_file_bytes?.hard,
		sql: ctx.session.sql,
		blobs: new R2Blobs(env.BLOBS, INSTALLATION_ID),
		now: clockFrom(ctx.config.appClock).now(),
		zone,
		createMissing,
		// `current_actor()`: the account's name, or null for a guest (and for the anonymous admin).
		actor: actor !== null && !actor.guest && actor.username !== "" ? actor.username : null,
		admin: admits(actor),
		// `CurrentUser::resolve()['anon']`: guest browsing — not the anonymous admin of a sign-in-off
		// install, which is `guest` but not `anon` and may upload.
		guest: actor?.anon === true,
	});
};

/** `(int)$v` for a query string, where PHP's cast reads a leading integer and answers 0 otherwise. */
const castInt = (value: string | null, fallback: number): number => {
	if (value === null) {
		return fallback;
	}
	const m = /^[+-]?[0-9]+/.exec(value.trim());
	return m === null ? 0 : Number(m[0]);
};

/** `ImportsController::notFound()`. */
const importNotFound = (ctx: Ctx): Response =>
	problem(ctx.path, ctx.config.https, 404, "not_found", "Import not found.");

/** `ImportsController::formulaCells()` (L-1361): the cells a spreadsheet would run as a formula. */
export const formulaCells = (cells: readonly string[]): number[] =>
	cells.flatMap((cell, index) => (formulaLike(cell) ? [index] : []));

/** `ApiResponse::json()` with extra headers: `Location` on a 201, `Link` on a paged preview. */
const jsonWith = (
	body: unknown,
	status: number,
	https: boolean,
	extra: Readonly<Record<string, string>>,
): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { ...apiHeaders(https), "Content-Type": "application/json; charset=utf-8", ...extra },
	});

/** `ImportsController::show()`'s body — one body for both the 200 and the create's 201. */
const showBody = async (imports: Imports, imp: ImportRecord): Promise<Record<string, unknown>> => {
	const columns: { index: number; header: string; field: string }[] = [];
	let sample: (readonly string[])[] = [];
	let formula: number[][] = [];
	if (imp.status !== "done") {
		const { header, rows } = await imports.rows(imp);
		for (const [i, h] of header.entries()) {
			columns.push({ index: i, header: h, field: imp.mapping[i] ?? "" });
		}
		sample = rows.slice(0, SAMPLE_ROWS);
		formula = sample.map((row) => formulaCells(row));
	}
	const listed = fields().map(([key, label]) => ({ key, label }));
	return {
		id: imp.id,
		file_name: imp.file_name,
		status: imp.status,
		total_rows: imp.total_rows,
		options: { create: imp.options.create, skip_errors: imp.options.skip_errors },
		columns,
		sample,
		sample_formula: formula,
		fields: listed,
		// `(object)$imp['result']`: an empty result is `{}`, never `[]` — `null` stays `null`.
		result: imp.result,
		created_at: imp.created_at,
		finished_at: imp.finished_at,
	};
};

/** `ImportsController::SAMPLE_ROWS`. */
const SAMPLE_ROWS = 5;

/** `ImportsController::PER_PAGE` / `PER_PAGE_MAX`. */
const PER_PAGE = 50;
const PER_PAGE_MAX = 200;

/**
 * The page's multipart field (`ImportController::index()`'s `getFile('csv')`), from the body the
 * router already parsed: `ctx.files` is where an upload lands, so the page does not read the body a
 * second time (`http/filters.ts`'s `Ctx.files`).
 */
export const uploadedFileFrom = async (ctx: Ctx, field: string): Promise<UploadFile | null> => {
	const file = ctx.files.get(field);
	if (file === undefined) {
		return null;
	}
	return { error: 0, size: file.size, name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
};

/** The multipart `file` field, or null when there is none — v3's `getFile('file')`. */
const uploadedFile = async (request: Request): Promise<UploadFile | null> => {
	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return null;
	}
	const field = form.get("file");
	if (!(field instanceof File)) {
		return null;
	}
	return { error: 0, size: field.size, name: field.name, bytes: new Uint8Array(await field.arrayBuffer()) };
};

/** `POST /api/v1/imports`: sweep, store the upload, and answer 201 with `show()`'s body. */
export const apiImportCreate = async (ctx: Ctx): Promise<Response> => {
	const imports = await importsFor(ctx);
	try {
		await imports.sweep(); // N-374: on every upload, as the page does
		const id = await imports.upload(await uploadedFile(ctx.request));
		const imp = await imports.get(id);
		// `show()` re-reads the row it just wrote; a row that is not there would be a store bug, and
		// v3 answers it as its 404 rather than inviting a retry.
		if (imp === null) {
			return importNotFound(ctx);
		}
		return jsonWith(await showBody(imports, imp), 201, ctx.config.https, {
			Location: `/api/v1/imports/${id}`,
		});
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		// `create()`'s own map: a guest's refusal is `permission.denied`, everything else is a 422 on
		// the field `file`.
		if (error.status === 403) {
			return problem(ctx.path, ctx.config.https, 403, "permission.denied", error.message);
		}
		return problem(ctx.path, ctx.config.https, 422, "validation.failed", error.message, {
			errors: { file: error.message },
		});
	}
};

/** `GET /api/v1/imports/{id}`. */
export const apiImportShow = async (ctx: Ctx): Promise<Response> => {
	const imports = await importsFor(ctx);
	const id = Number.parseInt(ctx.path.replace(/^\/api\/v1\/imports\//, ""), 10);
	const imp = await imports.get(id);
	if (imp === null || !imports.mine(imp)) {
		return importNotFound(ctx);
	}
	try {
		return jsonWith(await showBody(imports, imp), 200, ctx.config.https, {});
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		return problem(ctx.path, ctx.config.https, 410, "import.gone", error.message);
	}
};

/** `GET /api/v1/imports/{id}/preview?map=&create=&skip_errors=&page=&per_page=`. */
export const apiImportPreview = async (ctx: Ctx): Promise<Response> => {
	const imports = await importsFor(ctx);
	const id = Number.parseInt(ctx.path.replace(/^\/api\/v1\/imports\//, "").replace(/\/preview$/, ""), 10);
	const imp = await imports.get(id);
	if (imp === null || !imports.mine(imp)) {
		return importNotFound(ctx);
	}
	if (imp.status === "done") {
		return problem(ctx.path, ctx.config.https, 409, "import.done", "This file was imported already.");
	}
	let header: readonly string[];
	let rows: readonly (readonly string[])[];
	try {
		({ header, rows } = await imports.rows(imp));
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		return problem(ctx.path, ctx.config.https, 410, "import.gone", error.message);
	}
	const q = (key: string): string | null => {
		const value = ctx.url.searchParams.get(key);
		return value === null ? null : value;
	};
	const map = q("map");
	/** `$flag`: an absent query keeps the stored option; `"1"`/`"true"` sets it, anything else clears. */
	const flag = (value: string | null, stored: boolean): boolean =>
		value === null ? stored : value === "1" || value === "true";
	let mapped: [string[], ImportOptions];
	try {
		// A mapping given in the query is checked and used, not saved.
		mapped = mapping(header, {
			col: map === null ? imp.mapping : map.split(","),
			create: flag(q("create"), imp.options.create),
			skip_errors: flag(q("skip_errors"), imp.options.skip_errors),
		});
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		return problem(ctx.path, ctx.config.https, 422, "validation.failed", error.message, {
			errors: { map: error.message },
		});
	}
	const [rewritten, options] = mapped;
	const page = Math.max(1, castInt(q("page"), 1));
	const per = Math.min(PER_PAGE_MAX, Math.max(1, castInt(q("per_page"), PER_PAGE)));
	const run = await imports.preview({ ...imp, mapping: rewritten, options });
	if (run.done_before) {
		return problem(ctx.path, ctx.config.https, 409, "import.done", "This file was imported already.");
	}
	const total = run.rows.length;
	const base =
		`/api/v1/imports/${imp.id}/preview?` +
		(map === null ? "" : `map=${encodeURIComponent(rewritten.join(","))}&`) +
		`create=${options.create ? 1 : 0}&skip_errors=${options.skip_errors ? 1 : 0}&per_page=${per}&page=`;
	const links = {
		next: page * per < total ? `${base}${page + 1}` : null,
		prev: page > 1 ? `${base}${page - 1}` : null,
	};
	const data = run.rows.slice((page - 1) * per, (page - 1) * per + per).map((row) => ({
		...row,
		formula: formulaCells(rows[row.line - 2] ?? []),
	}));
	const body = {
		import_id: imp.id,
		mapping: rewritten,
		options,
		summary: {
			rows: total,
			created: run.created,
			updated: run.updated,
			unchanged: run.unchanged,
			errors: run.errors,
			made: run.made,
		},
		data,
		meta: { page, per_page: per, total },
		links,
	};
	const link = [
		links.next === null ? null : `<${links.next}>; rel="next"`,
		links.prev === null ? null : `<${links.prev}>; rel="prev"`,
	]
		.filter((part): part is string => part !== null)
		.join(", ");
	return jsonWith(body, 200, ctx.config.https, link === "" ? {} : { Link: link });
};

/**
 * `POST /api/v1/imports/{id}/commit`: v3's `ImportsController::commit()` `:149-196` and
 * `::accepted()` `:199-202`, in v3's order — every step before the next one on purpose:
 *
 *   1. not there, or not mine            404 `not_found` "Import not found."      (`:152-155`)
 *   2. already `done`                    409 `import.done`                        (`:156-158`)
 *   3. a queued or running job for it    202 with THAT job, imported nothing      (`:161-164`)
 *   4. the stored file is gone           410 `import.gone`                        (`:166-170`)
 *   5. the body is not JSON              400 `bad_request`                        (`:171-177`)
 *   6. a refused mapping                 422, `errors: {map}`                     (`:179-189`)
 *   7. rows with errors, no `skip_errors` 422, `errors: {rows}`                   (`:190-196`)
 *   8. otherwise                         enqueue, read back, 202 + `Location`     (`:195-197`, `:199-202`)
 *
 * **The running check comes before the body is read**, so a second submit of the same import answers
 * the first one's job even with a different mapping: v3's `active()` is keyed by type and payload, and
 * a job is one import's whole commit. And the check is `find(active(...))` rather than a second
 * enqueue, because `ONE_ACTIVE_TYPE` covers only `restore.confirm` — two submits that both enqueued
 * would both import.
 *
 * **The two 422s are the API's, not the page's.** The mapping refusal is `setMapping()`'s
 * `UserError` on the field `map`; the row-errors refusal is the controller's own sentence —
 * "N row(s) have errors. Fix the file, or set skip_errors." — where the page says "tick “Skip rows
 * with errors”" (`Imports::rowErrors()`), because the page has a tick box and the API has a flag.
 *
 * `wake()` is v4's hand-off and not v3's line: the row is committed before the 202 is answered, and
 * the alarm is only what looks at it (D240). Awaiting it here is what makes the `Location` readable
 * straight after the answer on this platform.
 */
export const apiImportCommit = async (ctx: Ctx): Promise<Response> => {
	const imports = await importsFor(ctx);
	const id = Number.parseInt(ctx.path.replace(/^\/api\/v1\/imports\//, "").replace(/\/commit$/, ""), 10);
	const imp = await imports.get(id);
	if (imp === null || !imports.mine(imp)) {
		return importNotFound(ctx);
	}
	if (imp.status === "done") {
		return problem(ctx.path, ctx.config.https, 409, "import.done", "This file was imported already.");
	}
	// The queue's own clock is v3's `Clock`: the same `APOTHEKE_CLOCK` the page path reads, so a
	// pinned install stamps the job's row with the pinned instant (`JobQueue` defaults to the wall
	// clock, which is right for a deployment and wrong for a capture).
	const clock = clockFrom(ctx.config.appClock);
	const queue = new JobQueue(ctx.session.sql, { now: () => Math.floor(clock.now().getTime() / 1000) });
	const payload = { import_id: imp.id };
	const running = await queue.active(IMPORT_COMMIT_TYPE, payload);
	if (running !== null) {
		// A second submit follows the first one's job (`:161-164`).
		return accepted(ctx, running);
	}
	let header: readonly string[];
	try {
		({ header } = await imports.rows(imp));
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		return problem(ctx.path, ctx.config.https, 410, "import.gone", error.message);
	}
	const raw = await ctx.request.text();
	let body: unknown = {};
	if (raw !== "") {
		try {
			body = parseJson(raw);
		} catch {
			return problem(ctx.path, ctx.config.https, 400, "bad_request", "The body is not valid JSON.");
		}
	}
	// `is_array($body) ? $body : []`: a body that is a scalar ("5", "null") is no fields at all.
	const fields: Record<string, unknown> =
		body !== null && typeof body === "object" && !Array.isArray(body)
			? (body as Record<string, unknown>)
			: {};
	const has = (key: string): boolean => Object.hasOwn(fields, key);
	let mapped: [string[], ImportOptions];
	try {
		mapped = await imports.setMapping(imp.id, header, {
			col: has("map") ? fields.map : imp.mapping,
			create: has("create") ? fields.create === true : imp.options.create,
			skip_errors: has("skip_errors") ? fields.skip_errors === true : imp.options.skip_errors,
		});
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		return problem(ctx.path, ctx.config.https, 422, "validation.failed", error.message, {
			errors: { map: error.message },
		});
	}
	const run = await imports.preview({ ...imp, mapping: mapped[0], options: mapped[1] });
	if (run.errors > 0 && !mapped[1].skip_errors) {
		const msg = `${run.errors} ${run.errors === 1 ? "row has" : "rows have"} errors. Fix the file, or set skip_errors.`;
		return problem(ctx.path, ctx.config.https, 422, "validation.failed", msg, { errors: { rows: msg } });
	}
	const job = await queue.find(await queue.enqueue(IMPORT_COMMIT_TYPE, payload, imports.actor()));
	// The row is committed; the alarm is only what looks at it (D240). Awaited, so the 202 is answered
	// after the alarm is set — the `Location` is readable straight away.
	await wake();
	return accepted(ctx, job);
};

/** `ImportsController::accepted()`: the job's six fields, 202, and where to follow it. */
const accepted = (ctx: Ctx, job: Job | null): Response =>
	jsonWith(job === null ? null : jobView(job), 202, ctx.config.https, {
		Location: `/api/v1/jobs/${job === null ? 0 : job.id}`,
	});

/**
 * `json_decode($raw, true, 8, JSON_THROW_ON_ERROR)`: the depth limit is PHP's eighth nesting level,
 * so a body deeper than that is the 400 as well. `JSON.parse` has no depth, and a body is read from
 * the client, so the limit is measured rather than dropped.
 */
const parseJson = (raw: string): unknown => {
	const value: unknown = JSON.parse(raw);
	const depth = (v: unknown): number => {
		if (v === null || typeof v !== "object") {
			return 0;
		}
		let max = 0;
		for (const child of Object.values(v as Record<string, unknown>)) {
			max = Math.max(max, depth(child));
		}
		return max + 1;
	};
	if (depth(value) > 8) {
		throw new Error("too deep");
	}
	return value;
};
