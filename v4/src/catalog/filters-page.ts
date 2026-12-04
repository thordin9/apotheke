// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// Saved filters, end to end (plan §5 S2.2c): `modules/Catalog/Controllers/FilterController.php`, 100
// lines — `index()` `:15-23`, `create()` `:25-43`, `act()` `:45-59`, `listPage()` `:61-64` and
// `describe()` `:66-99` — over `catalog/saved-filters.ts` (`SavedFilters` 133) and the page
// `ListView::savedFiltersPage()` `:613` renders.
//
// The three answers this controller has, and the header each one carries, are v3's:
//
//   * a page (`index()`, and `act()`'s 409/422 re-render) is `CatalogController::html()` `:57-63`:
//     `no-store` and nothing else;
//   * a redirect is `AuthPages::redirectTo()` `:70-81` — 303 + `Location`, or `{ok, redirect}` for a
//     fetch;
//   * a refusal `create()` does NOT catch (`:32-37`) reaches v3's exception handler, which answers
//     CI4's own `no-store, max-age=0, no-cache` on the app's error page. `act()`'s 404 is rethrown on
//     purpose (`:51-53`) and lands in the same place.
//
// `create()` is the only one of these that answers JSON with a body of its own, and it does so through
// `json()` `:66-72`: `application/json; charset=utf-8`, `no-store`, and the PAGE security headers
// (this is not an `/api` path). `ok:false` carries the sentence and the refusal's status; `ok:true`
// carries the new id and the chips re-rendered by the list page's own `savedChips()`.
//
// `savedQuery()` is read from the POST (`:29`), never from the request URI: the form the list page
// posts carries the whole normalised query as hidden fields, and a client can post any of them.

import { env } from "cloudflare:workers";
import { listed } from "../auth/roles";
import { pageSettings, REDIRECT_CACHE_CONTROL, redirectTo } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { brandStore } from "../brand/web";
import { viewerOf } from "../control-panel/sections";
import type { SettingValue } from "../db/settings-schema";
import { statement } from "../db/sql";
import { bodyClasses } from "../html/menu";
import { errorPage } from "../html/views";
import type { Ctx } from "../http/filters";
import type { FormPost } from "../http/form";
import { html, PAGE_HEADERS } from "../http/problem";
import { clockFrom } from "../platform/clock";
import { loadConfig } from "../platform/config";
import { Secrets } from "../platform/secrets";
import { cleanLine } from "../platform/text";
import { APP_VERSION } from "../platform/version";
import { openSettings, type Settings } from "../settings/service";
import { KINDS, type Kind, all as taxonomyAll } from "../taxonomy/repo";
import type { TreeRow } from "../taxonomy/tree";
import { Calendar } from "./calendar";
import { DEFS, type Filters, from as filtersFrom, SORTS, savedQuery } from "./filters";
import { ListView, type TagCount } from "./list-view";
import {
	all as allSaved,
	create as createSaved,
	remove as removeSaved,
	rename as renameSaved,
} from "./saved-filters";

/** `Kind::get($kind)['none']` `:77`: the label a `?loc=none` filter describes itself with. */
const NONE_LABEL: Readonly<Record<Kind, string>> = { location: "No location", category: "No category" };

/** `str()` `:29-32`: a repeated parameter reads as PHP's array cast, `"Array"`. */
const str = (post: FormPost, name: string): string => {
	const all = post.all(name);
	return all.length > 1 ? "Array" : (all[0] ?? "");
};

/** `WantsJson::check()` `:10-14`. */
const wantsJson = (ctx: Ctx): boolean =>
	ctx.request.headers.get("X-Requested-With") === "fetch" ||
	(ctx.request.headers.get("Accept") ?? "").includes("application/json");

/** The POST as the array `ListFilters::savedQuery()` reads: repeats kept, so a list is not a value. */
const postParams = (post: FormPost): URLSearchParams => {
	const out = new URLSearchParams();
	for (const [name] of post) {
		for (const value of post.all(name)) {
			out.append(name, value);
		}
	}
	return out;
};

/** `CatalogController::json()` `:66-72`: the page headers, a JSON body and `no-store`. */
const pageJson = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: {
			...PAGE_HEADERS,
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});

/** The shell this request renders with: the session's values, plus the role's body classes. */
const shellFor = (ctx: Ctx) => ({ ...pageSettings(ctx), bodyClasses: bodyClasses(viewerOf(ctx)) });

/** The exception handler's page (`PlainHandler::render()` `:106-137`), where a rethrown refusal lands. */
const refusedPage = (ctx: Ctx, status: number, message: string): Response =>
	html(errorPage(shellFor(ctx), message), status, { "Cache-Control": REDIRECT_CACHE_CONTROL });

/** The service for this request: v3's `$this->settings()`. */
const settingsFor = async (ctx: Ctx): Promise<Settings> => {
	const sql = ctx.session.sql;
	return openSettings({
		sql,
		config: loadConfig(env),
		roles: Object.fromEntries((await listed(sql)).map((role) => [role.key, role.name])),
		now: clockFrom(ctx.config.appClock).stamp(),
		secrets: Secrets.create(env.APP_KEY),
		actor: ctx.actor,
		brand: brandStore(),
	});
};

/**
 * `CatalogController::view()` `:74-83`, for the saved-filters page's shell and chips. The calendar is
 * the list's, built from the same settings; this page prints no date, so nothing it answers depends
 * on the instant beyond the request's own clock.
 */
const viewFor = (ctx: Ctx, values: Readonly<Record<string, SettingValue>>): ListView => {
	const text = (key: string): string => {
		const v = values[key];
		return v === null || v === undefined ? "" : String(v);
	};
	const calendar = new Calendar(
		clockFrom(ctx.config.appClock).now(),
		String(values["timezone"] ?? "UTC"),
		Number(values["expiry_soon_days"] ?? 30),
	);
	return new ListView(
		{
			defaultSort: text("default_sort"),
			listView: text("list_view"),
			currency: text("currency"),
			currencyPosition: text("currency_position"),
			moneyFormat: text("money_format"),
			appName: text("app_name"),
		},
		shellFor(ctx),
		viewerOf(ctx),
		calendar,
		APP_VERSION,
	);
};

/** `TagRepository::inUse()` `:64-73`: the tags with at least one item. */
const tagsInUse = async (ctx: Ctx): Promise<TagCount[]> => {
	const rows = await ctx.session.sql.all(
		statement(`SELECT t.id, t.name, COUNT(it.item_id) AS n FROM tags t JOIN item_tags it ON it.tag_id = t.id
			GROUP BY t.id, t.name, t.sort_key ORDER BY t.sort_key, t.id`),
	);
	return rows.map((row) => ({ id: Number(row.id), name: String(row.name), n: Number(row.n) }));
};

/** `TaxonomyRepository::locationPath()` `:84-87`: `Garage › Shelf 2`, `''` when the location is gone. */
const locationPath = (locs: readonly TreeRow[], id: number): string =>
	locs.find((l) => l.id === id)?.path ?? "";

/**
 * `describe()` `:66-99`: `“drill” · Garage › Shelf · Tools · #winter · Running low · sorted by Name`.
 *
 * The tag is looked up in `inUse()` rather than read from the row, because v3 does (`:82-88`): a tag
 * nothing carries is not named. A location or category that no longer exists prints `?` (`:79`), and
 * that is the branch a saved filter outliving its location takes — not an error.
 */
export const describe =
	(locs: readonly TreeRow[], cats: readonly TreeRow[], tags: readonly TagCount[]) =>
	(query: string): string => {
		const p = new URLSearchParams(query);
		const f: Filters = filtersFrom(p);
		const parts: string[] = [];
		const q = p.getAll("q");
		if ((q[0] ?? "") !== "" || q.length > 1) {
			parts.push(`\u201c${q.length > 1 ? "Array" : (q[0] ?? "")}\u201d`);
		}
		for (const kind of KINDS) {
			const key = kind === "location" ? "loc" : "cat";
			const value = f[key] ?? "";
			if (value === "none") {
				parts.push(NONE_LABEL[kind]);
			} else if (value !== "") {
				const id = Number(value);
				parts.push(
					kind === "location" ? locationPath(locs, id) || "?" : (cats.find((c) => c.id === id)?.name ?? "?"),
				);
			}
		}
		if ((f.tag ?? "") !== "") {
			for (const tag of tags) {
				if (String(tag.id) === f.tag) {
					parts.push(`#${tag.name}`);
				}
			}
		}
		for (const [key, def] of DEFS) {
			const value = f[key] ?? "";
			const label = def.opts.find(([option]) => option === value)?.[1];
			if (label !== undefined) {
				parts.push(label);
			}
		}
		const sort = p.getAll("sort");
		const sortLabel = sort.length === 1 ? SORTS.find(([key]) => key === sort[0])?.[1] : undefined;
		if (sortLabel !== undefined) {
			parts.push(`sorted by ${sortLabel}`);
		}
		return parts.join(" \u00b7 ");
	};

/** `listPage()` `:61-64`: the page with an error line, or with a toast, or with neither. */
const listPage = async (
	ctx: Ctx,
	error: string | null,
	toast: string | null,
	status = 200,
): Promise<Response> => {
	const settings = await settingsFor(ctx);
	const values = await settings.values();
	const view = viewFor(ctx, values);
	const list = await allSaved(ctx.session.sql);
	const locs = await taxonomyAll(ctx.session.sql, "location");
	const cats = await taxonomyAll(ctx.session.sql, "category");
	const tags = await tagsInUse(ctx);
	return html(view.savedFiltersPage(list, describe(locs, cats, tags), error, toast), status);
};

/** `index()` `:15-23`: the page, with its `?done=` toast and nothing else. */
export const filtersIndex = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const done = ctx.url.searchParams.getAll("done");
	const which = done.length > 1 ? "Array" : (done[0] ?? "");
	const toast = which === "renamed" ? "Filter renamed" : which === "deleted" ? "Filter deleted" : null;
	return listPage(ctx, null, toast);
};

/** `create()` `:25-43`. */
export const filtersCreate = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const settings = await settingsFor(ctx);
	const values = await settings.values();
	const defaultSort = String(values["default_sort"] ?? "");
	const query = savedQuery(postParams(ctx.post), defaultSort, cleanLine);
	const max = Number(values["saved_filters_max"] ?? 50);
	const now = clockFrom(ctx.config.appClock).stamp();
	let sid: number;
	try {
		sid = await createSaved(ctx.session.sql, { name: str(ctx.post, "name"), query, max, now });
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		const status = Number.isFinite(error.status) ? error.status : 422;
		return wantsJson(ctx)
			? pageJson({ ok: false, error: error.message }, status)
			: refusedPage(ctx, status, error.message);
	}
	if (wantsJson(ctx)) {
		const view = viewFor(ctx, values);
		return pageJson({ ok: true, id: sid, html: view.savedChips(await allSaved(ctx.session.sql), query) });
	}
	return redirectTo(ctx, `/?${query !== "" ? `${query}&` : ""}filter_saved=${sid}`);
};

/** `act()` `:45-59`: rename or delete. A 404 is the exception handler's; anything else re-renders the page. */
export const filtersAct = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const matched = /^\/filters\/(\d+)\/(rename|delete)$/.exec(ctx.path);
	if (matched === null) {
		return refusedPage(ctx, 404, "Page not found.");
	}
	const id = Number(matched[1]);
	const act = matched[2] ?? "";
	try {
		if (act === "rename") {
			await renameSaved(ctx.session.sql, id, str(ctx.post, "name"));
		} else {
			await removeSaved(ctx.session.sql, id);
		}
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		if (error.status === 404) {
			return refusedPage(ctx, 404, error.message);
		}
		// `html($this->listPage($e->getMessage(), null), $e->getCode() ?: 422)` `:55`: the PAGE, at the
		// refusal's status — and `html()`'s own `no-store` is what the capture shows for it, not the
		// exception handler's stricter set.
		return listPage(ctx, error.message, null, Number.isFinite(error.status) ? error.status : 422);
	}
	return redirectTo(ctx, `/filters?done=${act === "rename" ? "renamed" : "deleted"}`);
};
