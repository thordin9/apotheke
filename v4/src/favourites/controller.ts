// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The star and "Clear recently viewed" (plan §5 S2.2f): `modules/Favourites/Controllers/
// FavouriteController.php`, 77 lines — `star()` `:17-35`, `clearRecent()` `:37-42`, `str()`
// `:45-48`, `wantsJson()` `:50-55` and `redirectTo()` `:57-68` — over `favourites/favourites.ts`.
//
// The two rows are `routes.generated.ts:181` (`POST item/([0-9]+)/fav`, `edit`) and `:182`
// (`POST recent/clear`, `view`), both `filters: 0`.
//
// `star()`'s toggle is v3's and looks like a bug until it is read twice:
// `on` is `raw !== null ? str(raw) === '1' : !item.favourite` (`:23-24`) — an ABSENT field toggles,
// `1` stars, and everything else (`0`, `yes`, a list, which reads as `"Array"`) unstars. A missing
// item is a 404 on both arms, thrown before the JSON question is asked (`:20`).
//
// The two arms answer differently: a fetch gets `200 {"ok":true,"favourite":…,"count":…}`, a form
// post gets a 303 and a `Location` — the posted `back` when it is this app's own
// (`#^/(\?[^\r\n]*)?$|^/item/\d+$#D` `:33`), else `/item/<id>`. `clearRecent()` redirects to `/` on
// both arms (`:40`).

import { env } from "cloudflare:workers";
import { listed } from "../auth/roles";
import { pageSettings, REDIRECT_CACHE_CONTROL, redirectTo } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { brandStore } from "../brand/web";
import { Calendar } from "../catalog/calendar";
import { ItemList } from "../catalog/item-list";
import { SearchIndex } from "../catalog/search-index";
import { viewerOf } from "../control-panel/sections";
import type { SettingValue } from "../db/settings-schema";
import { bodyClasses } from "../html/menu";
import { errorPage } from "../html/views";
import type { Ctx } from "../http/filters";
import type { FormPost } from "../http/form";
import { html, PAGE_HEADERS } from "../http/problem";
import { clockFrom } from "../platform/clock";
import { loadConfig } from "../platform/config";
import { Secrets } from "../platform/secrets";
import { openSettings } from "../settings/service";
import { COOKIE, Favourites } from "./favourites";

/** `str()` `:45-48`: the POST value as legacy `(string)` read it; a list reads as `"Array"`. */
const str = (post: FormPost, name: string): string => {
	const all = post.all(name);
	return all.length > 1 ? "Array" : (all[0] ?? "");
};

/** The same for a field that may be absent: `null` when the form did not send it at all. */
const orNull = (post: FormPost, name: string): string | null => {
	const all = post.all(name);
	if (all.length === 0) {
		return null;
	}
	return all.length > 1 ? "Array" : (all[0] ?? "");
};

/** `WantsJson::check()` `:10-14`. */
const wantsJson = (ctx: Ctx): boolean =>
	ctx.request.headers.get("X-Requested-With") === "fetch" ||
	(ctx.request.headers.get("Accept") ?? "").includes("application/json");

/** The request's cookie, as PHP reads `$_COOKIE[COOKIE]`; `null` when the request carries none. */
export const deviceCookie = (ctx: Ctx): string | null => {
	const header = ctx.request.headers.get("Cookie");
	if (header === null) {
		return null;
	}
	for (const part of header.split(";")) {
		const at = part.indexOf("=");
		if (at === -1) {
			continue;
		}
		if (part.slice(0, at).trim() === COOKIE) {
			return decodeURIComponent(part.slice(at + 1).trim());
		}
	}
	return null;
};

/** The shell this request renders with: the session's values, plus the role's body classes. */
const shellFor = (ctx: Ctx) => ({ ...pageSettings(ctx), bodyClasses: bodyClasses(viewerOf(ctx)) });

/** The exception handler's page (`PlainHandler::render()`), where a thrown `UserError` lands. */
const refusedPage = (ctx: Ctx, status: number, message: string): Response =>
	html(errorPage(shellFor(ctx), message), status, { "Cache-Control": REDIRECT_CACHE_CONTROL });

/**
 * The same refusal for a client that wants JSON: v3's exception handler prints `{ok:false, error}`
 * when `WantsJson` is true (`starMissingJson`, captured), with `no-store` and the page's security
 * headers — the shape `http/filters.ts`' own `refusalJson()` uses for a before-filter.
 */
const refusedJson = (status: number, message: string): Response =>
	new Response(JSON.stringify({ ok: false, error: message }), {
		status,
		headers: {
			...PAGE_HEADERS,
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});

/** The exception handler's answer, whichever arm this request asked for. */
const refused = (ctx: Ctx, status: number, message: string): Response =>
	wantsJson(ctx) ? refusedJson(status, message) : refusedPage(ctx, status, message);

/** The service for this request: v3's `$this->settings()`. */
const settingsFor = async (ctx: Ctx) => {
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

/** `service('favourites')`: the class, over this request's row, settings and cookie. */
const favouritesFor = async (
	ctx: Ctx,
	values: Readonly<Record<string, SettingValue>>,
): Promise<{ readonly favourites: Favourites; readonly items: ItemList }> => {
	const config = loadConfig(env);
	const clock = clockFrom(ctx.config.appClock);
	const calendar = new Calendar(
		clock.now(),
		String(values["timezone"] ?? "UTC"),
		Number(values["expiry_soon_days"] ?? 30),
	);
	const search = new SearchIndex(ctx.session.sql, values["search_typos"] !== false);
	const items = new ItemList(
		ctx.session.sql,
		search,
		calendar,
		Number(values["page_size"] ?? config.pageSize),
	);
	const favourites = new Favourites(
		ctx.session.sql,
		items,
		String(values["recent_scope"] ?? "device"),
		Number(values["recent_limit"] ?? 8),
		deviceCookie(ctx),
	);
	return { favourites, items };
};

/** `star()` `:17-35`. */
export const favouriteStar = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const matched = /^\/item\/(\d+)\/fav$/.exec(ctx.path);
	if (matched === null) {
		return refused(ctx, 404, "Page not found.");
	}
	const id = Number(matched[1]);
	const values = await (await settingsFor(ctx)).values();
	const { favourites, items } = await favouritesFor(ctx, values);
	const it = await items.find(id);
	if (it === null) {
		// `starMissingJson`, captured: a fetch gets `{"ok":false,"error":"Item not found."}` at 404.
		return refused(ctx, 404, "Item not found.");
	}
	const raw = orNull(ctx.post, "on");
	const on = raw !== null ? raw === "1" : !it.favourite;
	try {
		await favourites.set(id, on);
	} catch (error) {
		if (error instanceof UserError) {
			return refused(ctx, error.status, error.message);
		}
		throw error;
	}
	if (wantsJson(ctx)) {
		return new Response(JSON.stringify({ ok: true, favourite: on, count: await favourites.count() }), {
			status: 200,
			headers: {
				"Content-Type": "application/json; charset=utf-8",
				"Cache-Control": "no-store",
			},
		});
	}
	const back = str(ctx.post, "back");
	// `#^/(\?[^\r\n]*)?$|^/item/\d+$#D` `:33`: this app's own pages only, or the item's own page.
	const to = /^\/(\?[^\r\n]*)?$|^\/item\/\d+$/.test(back) ? back : `/item/${id}`;
	return redirectTo(ctx, to);
};

/** `clearRecent()` `:37-42`: both arms answer the redirect to `/`. */
export const favouriteClearRecent = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const values = await (await settingsFor(ctx)).values();
	const { favourites } = await favouritesFor(ctx, values);
	await favourites.clearRecent();
	return redirectTo(ctx, "/");
};
