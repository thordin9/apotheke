// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The list and its overview, end to end (plan §5 S2.2b): `modules/Catalog/Controllers/
// ListController.php`, 82 lines — `index()` `:22-76` and `stats()` `:78-81` — over the pieces this
// slice ports around them (`catalog/filters.ts`, `catalog/search-index.ts`, `catalog/item-list.ts`,
// `catalog/stats.ts`, `catalog/list-view.ts`).
//
// `index()` has two answers: a fetch (`Accept: application/json` or `X-Requested-With: fetch`,
// `WantsJson` `:10-14`) reads the JSON page of cards, and a page request reads the document. Both do
// the same search and read the same rows; only the last step differs.
//
// The page arm's reads are one per statement here, where v3 batches them (`ReadCache::prefetch()`
// `:29-37`). The values are the same; `Sql` has no batch read (§10.1) and this is the named
// divergence that follows from it.
//
// `recent` is `Favourites::items()` (S2.2f): the strip is the same scope rule the star's class uses
// — `recent_scope` `install` for the whole install, else this device's `apo_dev` cookie — and a
// request that carries no (or a malformed) cookie gets an empty strip, never a new cookie: reading
// never sets one, only `record()` does (`Favourites.php:68-76`).

import { env } from "cloudflare:workers";
import { listed } from "../auth/roles";
import { pageSettings } from "../auth/session-routes";
import { brandStore } from "../brand/web";
import { viewerOf } from "../control-panel/sections";
import type { SettingValue } from "../db/settings-schema";
import { statement } from "../db/sql";
import { COOKIE, Favourites } from "../favourites/favourites";
import { bodyClasses } from "../html/menu";
import type { Ctx } from "../http/filters";
import { html, json } from "../http/problem";
import { clockFrom } from "../platform/clock";
import { loadConfig } from "../platform/config";
import { Secrets } from "../platform/secrets";
import { cleanLine } from "../platform/text";
import { APP_VERSION } from "../platform/version";
import { openSettings, type Settings } from "../settings/service";
import { all as taxonomyAll } from "../taxonomy/repo";
import { Calendar } from "./calendar";
import { active, activeCount, type Filters, from, savedQuery, sort as sortOf } from "./filters";
import { ItemList } from "./item-list";
import { ListView, type RecentItem, type SavedFilter, type TagCount } from "./list-view";
import { SearchIndex } from "./search-index";
import { Stats } from "./stats";

/** `str()` `:29-32`: a repeated parameter reads as PHP's array cast, `"Array"`. */
const str = (params: URLSearchParams, name: string): string => {
	const all = params.getAll(name);
	return all.length > 1 ? "Array" : (all[0] ?? "");
};

/** `int()` `:35-38`: the same, as a number — an array is 1, a missing value 0. */
const int = (params: URLSearchParams, name: string): number => {
	const all = params.getAll(name);
	if (all.length > 1) {
		return 1;
	}
	const raw = all[0] ?? "";
	const n = Number.parseInt(raw, 10);
	return Number.isNaN(n) ? 0 : n;
};

/** `WantsJson::check()` `:10-14`. */
const wantsJson = (ctx: Ctx): boolean =>
	ctx.request.headers.get("X-Requested-With") === "fetch" ||
	(ctx.request.headers.get("Accept") ?? "").includes("application/json");

/** The service for this request: v3's `$this->settings()`, built from the request's own deps. */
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

/** The settings the list's bytes depend on, in the shape `CatalogController::view()` `:78-81` builds. */
const listSettings = (values: Readonly<Record<string, SettingValue>>) => {
	const text = (key: string): string => {
		const v = values[key];
		return v === null || v === undefined ? "" : String(v);
	};
	return {
		defaultSort: text("default_sort"),
		listView: text("list_view"),
		currency: text("currency"),
		currencyPosition: text("currency_position"),
		moneyFormat: text("money_format"),
		appName: text("app_name"),
	};
};

/** The request's `stats_open` cookie, as PHP reads `$_COOKIE` (`ListController.php:70`). */
const cookie = (ctx: Ctx, name: string): string | null => {
	const header = ctx.request.headers.get("Cookie");
	if (header === null) {
		return null;
	}
	for (const part of header.split(";")) {
		const at = part.indexOf("=");
		if (at === -1) {
			continue;
		}
		if (part.slice(0, at).trim() === name) {
			return decodeURIComponent(part.slice(at + 1).trim());
		}
	}
	return null;
};

/** `TagRepository::inUse()` `:64-73`: the tags with at least one item, with counts. */
const tagsInUse = async (ctx: Ctx): Promise<TagCount[]> => {
	const rows = await ctx.session.sql.all(
		statement(`SELECT t.id, t.name, COUNT(it.item_id) AS n FROM tags t JOIN item_tags it ON it.tag_id = t.id
			GROUP BY t.id, t.name, t.sort_key ORDER BY t.sort_key, t.id`),
	);
	return rows.map((row) => ({ id: Number(row.id), name: String(row.name), n: Number(row.n) }));
};

/** `SavedFilters::all()` `:42-51`: every saved filter, in `sort_key` order. */
const savedFilters = async (ctx: Ctx): Promise<SavedFilter[]> => {
	const rows = await ctx.session.sql.all(
		statement("SELECT id, name, query FROM saved_filters ORDER BY sort_key, id"),
	);
	return rows.map((row) => ({ id: Number(row.id), name: String(row.name), query: String(row.query) }));
};

/** `SavedFilters::get()`: one saved filter, or `null`. */
const savedFilter = async (ctx: Ctx, id: number): Promise<SavedFilter | null> => {
	const rows = await ctx.session.sql.all(
		statement("SELECT id, name, query FROM saved_filters WHERE id = ?", [id]),
	);
	const row = rows[0];
	return row === undefined ? null : { id: Number(row.id), name: String(row.name), query: String(row.query) };
};

/**
 * `index()` `:22-76`. The list page, or its JSON arm.
 */
export const listIndex = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const settings = await settingsFor(ctx);
	const values = await settings.values();
	const config = loadConfig(env);
	const params = ctx.url.searchParams;
	const defaultSort = String(values["default_sort"] ?? "");
	const rawQ = str(params, "q");
	const q = cleanLine(str(params, "q"), 200);
	const f: Filters = from(params);
	const sort = sortOf(params.getAll("sort").length > 1 ? "Array" : (params.get("sort") ?? null), defaultSort);
	const page = ItemList.clampPage(int(params, "page"));
	// `ListController.php:38`: the page size is the SETTING, whose default is `cfg:page_size`.
	const pageSize = Number(values["page_size"] ?? config.pageSize);
	const clock = clockFrom(ctx.config.appClock);
	const expirySoonDays = Number(values["expiry_soon_days"] ?? 30);
	const calendar = new Calendar(clock.now(), String(values["timezone"] ?? "UTC"), expirySoonDays);
	const locs = await taxonomyAll(ctx.session.sql, "location");
	const cats = await taxonomyAll(ctx.session.sql, "category");
	const tags = await tagsInUse(ctx);
	const search = new SearchIndex(ctx.session.sql, values["search_typos"] !== false);
	const items = new ItemList(ctx.session.sql, search, calendar, pageSize);
	const res = await items.search(q, f, sort, defaultSort, page, pageSize);
	const stats = new Stats(ctx.session.sql, calendar, locs);
	// The shell is the REQUEST's: a viewer's page carries its role's deny classes, as v3's does
	// (`listNoRecent`: `page-list role-viewer no-create …`). The admin's is bare because it denies
	// nothing — not because the classes are missing.
	const view = new ListView(
		listSettings(values),
		{ ...pageSettings(ctx), bodyClasses: bodyClasses(viewerOf(ctx)) },
		viewerOf(ctx),
		calendar,
		APP_VERSION,
	);
	const select = str(params, "select") === "1";

	if (wantsJson(ctx)) {
		return json({
			ok: true,
			html: view.cards(res.items, select),
			total: res.total,
			count: ListView.countText(res.total, q !== "" || active(f)) + ListView.fixedNote(res.fixed),
			more: res.more,
			page,
			chips: view.activeChips(f, sort, locs, cats, tags, rawQ),
			nfilters: activeCount(f, sort, defaultSort),
			query: savedQuery(params, defaultSort, cleanLine),
		});
	}

	const brief = await items.stats();
	const nFav = await items.favouriteCount();
	const saved = await savedFilters(ctx);
	// `ListController.php:70`: the strip's rows, from the request's own device (or the install's list).
	const favourites = new Favourites(
		ctx.session.sql,
		items,
		String(values["recent_scope"] ?? "device"),
		Number(values["recent_limit"] ?? 8),
		cookie(ctx, COOKIE),
	);
	const recent: RecentItem[] = await favourites.itemsList();
	let toast: string | null = null;
	if (params.has("saved")) {
		const found = await items.find(int(params, "saved"));
		if (found !== null) {
			toast = `Saved “${found.name}”`;
		}
	}
	if (params.has("deleted")) {
		toast = "Item deleted";
	}
	if (params.has("undone")) {
		toast = "Undone";
	}
	if (params.has("bulk_done")) {
		toast = ListView.bulkToast(int(params, "bulk_done"), str(params, "bulk_act"));
	}
	if (params.has("filter_saved")) {
		const sf = await savedFilter(ctx, int(params, "filter_saved"));
		if (sf !== null) {
			toast = `Saved filter “${sf.name}”`;
		}
	}
	const statsOpen = cookie(ctx, "stats_open") ?? (values["overview_open"] === true ? "1" : "0");
	const body = await view.page({
		q,
		rawQ,
		f,
		sort,
		res,
		locs,
		cats,
		brief,
		stats,
		tags,
		nFav,
		saved,
		recent,
		toast,
		statsOpen: statsOpen !== "0",
		select,
		all: str(params, "all") === "1",
	});
	return html(body);
};

/** `stats()` `:78-81`: `GET /stats`, the overview's body on its own, with its own content type. */
export const listStats = async (ctx: Ctx): Promise<Response> => {
	const settings = await settingsFor(ctx);
	const values = await settings.values();
	const clock = clockFrom(ctx.config.appClock);
	const expirySoonDays = Number(values["expiry_soon_days"] ?? 30);
	const calendar = new Calendar(clock.now(), String(values["timezone"] ?? "UTC"), expirySoonDays);
	const locs = await taxonomyAll(ctx.session.sql, "location");
	const stats = new Stats(ctx.session.sql, calendar, locs);
	const view = new ListView(listSettings(values), pageSettings(ctx), viewerOf(ctx), calendar, APP_VERSION);
	return html(await view.statsBody(stats), 200, { "Content-Type": "text/html; charset=utf-8" });
};

/** Re-exported so the router's handler table reads as the controller's own method names. */
export type { Filters as ListFilters };
