// Citations (D168/D172): every `modules/` and `app/Config` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// The CSV import's web seam (plan §5 Phase 5 S5c-1, D496): `modules/ImportExport/Controllers/
// ImportController.php` `index()` `:29-50` and `import()` `:53-91`, on nine route rows —
// `GET|HEAD|POST /import`, `/import/{id}` and `/import/{id}/(preview|commit)`, all `permission: import`.
// `HEAD` is answered from the `GET` handler by the router's `headasget` rule, which is v3's
// `HeadAsGet` filter, so one handler per row's path is all there is.
//
// v3's order is the port, and every step of it is visible in the capture:
//
//   index()   sweep(), then either the upload (a 303 to the new import, or the page with the
//             refusal at its own status) or the home page, whose toast comes from `?done=` and only
//             for an import this request may see (`mine()`).
//   import()  the import's row, then `mine()` — a stranger's import and an unknown id are the SAME
//             answer, `Import not found.` at 404 — then a done import's 303, then the stored file
//             (410 when it is gone), then the act: `''` + GET is the mapping page, anything else
//             without a POST is `Page not found.` at 404, `preview` saves the mapping and dry-runs it,
//             `commit` saves it and commits. A `UserError` re-renders the mapping page with the
//             sentence at its status — and a `commit`'s refusal re-runs the dry run, so the page shows
//             what is still wrong (v3's `$imports->run($imp, false)` in the catch).
//
// Three v3 things are the caller's here rather than the view's: the CSRF token (`ensureToken()`), the
// summary sentence (`summaryText()`), and the formatted time a history row prints
// (`ActivityView::time()` — the `timezone` and `time_format` settings).
//
// The cache headers are v3's three, and they are not the same on these answers: a rendered page is
// `no-store` (`html()`'s default, which is `no_store()` in PHP), a page re-rendered after a refusal is
// `no-store, no-cache, must-revalidate` (`sessionPage()`), and a thrown refusal's error page is
// `no-store, max-age=0, no-cache`.

import { pageSettings, REDIRECT_CACHE_CONTROL, redirectTo } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { viewerOf } from "../control-panel/sections";
import { decodeSetting } from "../db/settings-schema";
import { type Row, type Sql, statement } from "../db/sql";
import { importHome, importMap, type MapView, type RecentImport } from "../html/import-view";
import { bodyClasses } from "../html/menu";
import { formatTime } from "../html/security-view";
import { errorPage } from "../html/views";
import type { Ctx } from "../http/filters";
import type { FormPost } from "../http/form";
import { html } from "../http/problem";
import { importsFor, uploadedFileFrom } from "./api";
import { MAX_ROWS } from "./cells";
import {
	fields,
	GUEST_UPLOAD,
	type ImportRecord,
	type MappingPost,
	PREVIEW_ROWS,
	type Run,
	summaryText,
} from "./imports";

/** What legacy's started session sends where it does not call `no_store()` (PHP's "nocache" limiter). */
const SESSION_CACHE = "no-store, no-cache, must-revalidate";

/** The page a request renders, with `html()`'s `no-store`. */
const page = (body: string, status = 200): Response => html(body, status);

/** v3's `sessionPage()`: a page legacy draws without `no_store()`. */
const sessionPage = (body: string, status = 200): Response =>
	html(body, status, { "Cache-Control": SESSION_CACHE });

/** The exception handler's page for a thrown `UserError` (v3's `Handler::render()`). */
const refusedPage = (ctx: Ctx, status: number, message: string): Response =>
	html(errorPage(shell(ctx), message), status, { "Cache-Control": REDIRECT_CACHE_CONTROL });

/** `(int)$v` for a query string or a path segment: PHP's cast reads a leading integer, else 0. */
const castInt = (value: string | null): number => {
	if (value === null) {
		return 0;
	}
	const match = /^[+-]?[0-9]+/.exec(value.trim());
	return match === null ? 0 : Number(match[0]);
};

/**
 * `Page::start()`'s body classes: the page's own plus `Viewer::bodyClass()`'s role and missing
 * permissions — so an editor's page reads `page-import role-editor no-settings no-users` and the
 * admin's just `page-import`, which is what the capture pins.
 */
const shell = (ctx: Ctx) => ({ ...pageSettings(ctx), bodyClasses: bodyClasses(viewerOf(ctx)) });

/** The two time settings a history row prints in (`ActivityView::time()`). */
const timeSettings = async (sql: Sql): Promise<{ timezone: string; timeFormat: string }> => {
	const rows = await sql.all(
		statement("SELECT name, value FROM settings WHERE name IN ('timezone','time_format')"),
	);
	const values = new Map<string, string>();
	for (const row of rows) {
		const value = decodeSetting(typeof row.value === "string" ? row.value : null);
		if (typeof value === "string") {
			values.set(String(row.name), value);
		}
	}
	return { timezone: values.get("timezone") ?? "UTC", timeFormat: values.get("time_format") ?? "H:i" };
};

/**
 * The form's mapping fields as `Imports::mapping()` reads them: PHP's `$post['col']` is an ARRAY built
 * from `col[0]=…&col[1]=…`, so the bracket-indexed fields are gathered back into one object. `create`
 * and `skip_errors` are the checkbox fields, absent when unticked (which is `!empty()` false).
 */
const mappingPost = (post: FormPost): MappingPost => {
	const col: Record<number, string> = {};
	for (const [name, value] of post) {
		const at = /^col\[([0-9]+)\]$/.exec(name);
		if (at !== null) {
			col[Number(at[1])] = value;
		}
	}
	return { col, create: post.get("create"), skip_errors: post.get("skip_errors") };
};

/** `Imports::summaryText()` of a stored result, or null when the import has none yet. */
const resultSentence = (imp: ImportRecord): string | null =>
	imp.result === null ? null : summaryText(imp.result);

/** `ImportView::home()`'s five arguments, from the request. */
const homePage = async (
	ctx: Ctx,
	imports: Awaited<ReturnType<typeof importsFor>>,
	error: string | null,
	toast: string | null,
): Promise<string> => {
	const { timezone, timeFormat } = await timeSettings(ctx.session.sql);
	const recent: RecentImport[] = (await imports.recent()).map((row: Row): RecentImport => {
		const result = row.result === null || row.result === undefined ? null : String(row.result);
		const decoded = result === null ? null : (JSON.parse(result) as Record<string, unknown>);
		return {
			id: Number(row.id),
			file_name: String(row.file_name ?? ""),
			status: String(row.status ?? ""),
			total_rows: Number(row.total_rows ?? 0),
			when: formatTime(String(row.finished_at ?? row.created_at ?? ""), timeFormat, timezone),
			actor: row.actor === null || row.actor === undefined ? "" : String(row.actor),
			summary: decoded === null ? null : summaryText(decoded),
		};
	});
	return importHome(shell(ctx), viewerOf(ctx), {
		error,
		toast,
		recent,
		guest: imports.guest(),
		csrf: ctx.session.csrf,
		maxRows: MAX_ROWS.toLocaleString("en-US"),
		guestSentence: GUEST_UPLOAD,
	});
};

/** `ImportView::map()`'s arguments, from the import, its file and a preview (or none). */
const mapPage = (
	ctx: Ctx,
	imp: ImportRecord,
	header: readonly string[],
	rows: readonly (readonly string[])[],
	preview: Run | null,
	error: string | null,
): string =>
	importMap(shell(ctx), viewerOf(ctx), {
		id: imp.id,
		file_name: imp.file_name,
		header,
		rows,
		mapping: imp.mapping,
		options: imp.options,
		preview,
		error,
		csrf: ctx.session.csrf,
		fields: fields(),
		previewRows: PREVIEW_ROWS,
	} satisfies MapView);

/**
 * `ImportController::index()`: `GET|HEAD` the upload form and the history, `POST` an upload.
 *
 * The sweep runs on every upload and every listing (N-374), and it runs BEFORE the guest's refusal in
 * v3 too — `sweep()` is the first statement of the method.
 */
export const importIndex = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const imports = await importsFor(ctx);
	await imports.sweep();
	if (ctx.method === "POST") {
		try {
			const id = await imports.upload(await uploadedFileFrom(ctx, "csv"));
			return redirectTo(ctx, `/import/${id}`);
		} catch (error) {
			if (!(error instanceof UserError)) {
				throw error;
			}
			return sessionPage(await homePage(ctx, imports, error.message, null), error.status || 422);
		}
	}
	const done = ctx.url.searchParams.get("done");
	const imp = done === null ? null : await imports.get(castInt(done));
	const toast =
		imp !== null && imports.mine(imp) && imp.result !== null ? `Imported · ${resultSentence(imp)}` : null;
	return page(await homePage(ctx, imports, null, toast));
};

/**
 * `ImportController::import()`: the mapping page, its dry run and the commit.
 *
 * The checks are v3's order exactly, because the answers differ: a done import redirects BEFORE its
 * file is read (so a swept done import is still a 303), a missing file is 410, and `Page not found.`
 * is the answer for an act that is not a POST — not the import's 404.
 */
export const importPage = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const imports = await importsFor(ctx);
	const rest = ctx.path.replace(/^\/import\//, "");
	const id = Number.parseInt(rest, 10);
	const found = await imports.get(id);
	if (found === null || !imports.mine(found)) {
		return refusedPage(ctx, 404, "Import not found.");
	}
	if (found.status === "done") {
		return redirectTo(ctx, `/import?done=${found.id}`);
	}
	let header: readonly string[];
	let rows: readonly (readonly string[])[];
	try {
		({ header, rows } = await imports.rows(found));
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		return refusedPage(ctx, error.status || 422, error.message);
	}
	const act = /\/(preview|commit)$/.exec(ctx.path)?.[1] ?? "";
	const post = ctx.method === "POST";
	if (act === "" && !post) {
		return page(mapPage(ctx, found, header, rows, null, null));
	}
	if (act === "" || !post) {
		return refusedPage(ctx, 404, "Page not found.");
	}
	let current = found;
	try {
		const [mapped, options] = await imports.setMapping(found.id, header, mappingPost(ctx.post));
		current = { ...found, mapping: mapped, options };
		if (act === "commit") {
			// v3: `commit()` nulls when another submit imported it first, and the answer is the same.
			await imports.commit(current);
			return redirectTo(ctx, `/import?done=${current.id}`);
		}
		const preview = await imports.preview(current);
		if (preview.done_before) {
			// N-373: it waited for a submit that imported it.
			return redirectTo(ctx, `/import?done=${current.id}`);
		}
		return sessionPage(mapPage(ctx, current, header, rows, preview, null));
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		// The catch re-runs the dry run for a commit, so the page shows what is still wrong.
		let preview: Run | null = null;
		if (act === "commit") {
			try {
				preview = await imports.preview(current);
			} catch {
				preview = null;
			}
		}
		return sessionPage(mapPage(ctx, current, header, rows, preview, error.message), error.status || 422);
	}
};
