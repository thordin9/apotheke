// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The item page (plan §5 S2.2e-1, D443): `modules/Catalog/Controllers/ItemController.php` —
// `show()` `:56-80` and `missing()` `:329-335` — over `catalog/item-repo.ts` (ItemRepository's reads),
// `activity/log.ts` and `activity/view.ts` (ActivityLog/ActivityView) and `catalog/item-view.ts`.
//
// The two rows are `routes.generated.ts:50` (GET `item/([0-9]+)`) and `:126` (HEAD), `permission:
// "view"`, `filters: 0`. The item surface's other rows landed after this one — the forms (`:49`/`:51`
// /`:125`/`:127`, S2.2e-2), save (`:183`, S2.2e-3) and delete/undo (`:184`/`:185`, S2.2e-4) — while
// every photo and attachment POST stays 501 until S2.2g's decoder (D436).
//
// `show()`'s three decisions, in v3's order:
//
//   * a missing item is `missing()` `:329-335` — the ERROR PAGE with `Content-Type: text/html;
//     charset=UTF-8` and "Item not found.", even when the request asks for JSON. That is personal
//     `ItemController` behaviour, not the exception handler's: `star()` throws a `UserError` and the
//     handler chooses the shape, but `show()` RETURNS the page. DoD(6) expected both shapes; the
//     capture (`itemMissing`, `itemMissingJson`) is the oracle and both are HTML — the JSON arm exists
//     where a `UserError` is thrown, and nothing here throws one;
//   * the view is recorded only when the request does NOT want JSON and carries consent
//     (`CookieConsent::request()`), and the `Set-Cookie` it answers with is APPENDED to the session's,
//     never replacing it (`Favourites::record()` `:89-130`, `ItemController.php:77-79`);
//   * the four toasts are v3's, in v3's order: `undone`, `edited`, `reordered`, `merged` (the last one
//     `Text::cleanLine(…, 200)`).
//
// `?p=` is `max(0, self::int($get['p'] ?? 0))` and `ItemView::item()` clamps it to the last photo, so
// `?p=99` shows the last one and `?p=-3` the first — both captured.

import { env } from "cloudflare:workers";
import { listActivity } from "../activity/log";
import { ActivityView } from "../activity/view";
import { listed } from "../auth/roles";
import { pageSettings } from "../auth/session-routes";
import { brandStore } from "../brand/web";
import { Calendar } from "../catalog/calendar";
import { ItemList } from "../catalog/item-list";
import { getItem, itemAttachments, itemPhotos } from "../catalog/item-repo";
import { ItemView } from "../catalog/item-view";
import { listSettings } from "../catalog/list-settings";
import { ListView } from "../catalog/list-view";
import { SearchIndex } from "../catalog/search-index";
import { viewerOf } from "../control-panel/sections";
import type { SettingValue } from "../db/settings-schema";
import { deviceCookie } from "../favourites/controller";
import { Favourites } from "../favourites/favourites";
import { bodyClasses } from "../html/menu";
import { errorPage } from "../html/views";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { clockFrom } from "../platform/clock";
import { loadConfig } from "../platform/config";
import { Secrets } from "../platform/secrets";
import { cleanLine } from "../platform/text";
import { APP_VERSION } from "../platform/version";
import { openSettings } from "../settings/service";
import { locationsById } from "../taxonomy/repo";

/** `str()` `:29-32`: a repeated parameter reads as PHP's array cast, `"Array"`. */
export const str = (params: URLSearchParams, name: string): string => {
	const all = params.getAll(name);
	return all.length > 1 ? "Array" : (all[0] ?? "");
};

/** `int()` `:35-38`: the same, as a number — an array is 1, a missing value 0. */
export const int = (params: URLSearchParams, name: string): number => {
	const all = params.getAll(name);
	if (all.length > 1) {
		return 1;
	}
	const parsed = Number.parseInt(all[0] ?? "", 10);
	return Number.isNaN(parsed) ? 0 : parsed;
};

/** `WantsJson::check()` `:10-14`. */
const wantsJson = (ctx: Ctx): boolean =>
	ctx.request.headers.get("X-Requested-With") === "fetch" ||
	(ctx.request.headers.get("Accept") ?? "").includes("application/json");

/** The shell this request renders with: the session's values, plus the role's body classes (D441). */
export const shellFor = (ctx: Ctx) => ({ ...pageSettings(ctx), bodyClasses: bodyClasses(viewerOf(ctx)) });

export const settingsFor = async (ctx: Ctx) => {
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

export const text = (values: Readonly<Record<string, SettingValue>>, key: string): string => {
	const value = values[key];
	return value === null || value === undefined ? "" : String(value);
};

/**
 * The view `item()` and the forms both render through: one `ItemView` over this request's shell,
 * list, calendar, activity view and the ten settings it prints from (`Services.php:826-829`).
 */
export const itemViewFor = (
	ctx: Ctx,
	values: Readonly<Record<string, SettingValue>>,
	calendar: Calendar,
): ItemView => {
	const shell = shellFor(ctx);
	return new ItemView(
		shell,
		new ListView(listSettings(values), shell, viewerOf(ctx), calendar, APP_VERSION),
		calendar,
		new ActivityView(
			text(values, "currency"),
			text(values, "time_format"),
			String(values["timezone"] ?? "UTC"),
		),
		{
			currency: text(values, "currency"),
			dateFormat: text(values, "date_format"),
			maxPhotos: Number(values["max_photos"] ?? 12),
			maxUpload: Number(values["max_upload_mb"] ?? loadConfig(env).uploads.maxMb) * 1024 * 1024,
			undoSeconds: Number(values["undo_seconds"] ?? 30),
			attachMaxPerItem: Number(values["attach_max_per_item"] ?? 10),
			attachTypes: text(values, "attach_types"),
			attachMaxMb: Number(values["attach_max_mb"] ?? 10),
			lendDueDays:
				values["lend_due_days"] === null || values["lend_due_days"] === undefined
					? null
					: Number(values["lend_due_days"]),
		},
	);
};

/** `ItemController::show()` `:56-80`. */
export const itemShow = async (ctx: Ctx): Promise<Response> => {
	const matched = /^\/item\/(\d+)$/.exec(ctx.path);
	if (matched === null) {
		return missing(ctx);
	}
	const id = Number(matched[1]);
	const sql = ctx.session.sql;
	const it = await getItem(sql, id);
	if (it === null) {
		return missing(ctx);
	}

	const values = await (await settingsFor(ctx)).values();
	const config = loadConfig(env);
	const clock = clockFrom(ctx.config.appClock);
	const timezone = String(values["timezone"] ?? "UTC");
	const soonDays = Number(values["expiry_soon_days"] ?? 30);
	const calendar = new Calendar(clock.now(), timezone, soonDays);

	// `:69`: no cookie consent — no device cookie, so nothing is recorded under a scope no one can
	// read back; and a fetch never records either.
	let device: string | null = null;
	if (!wantsJson(ctx) && ctx.session.consent) {
		const search = new SearchIndex(sql, values["search_typos"] !== false);
		const items = new ItemList(sql, search, calendar, Number(values["page_size"] ?? config.pageSize));
		const favourites = new Favourites(
			sql,
			items,
			String(values["recent_scope"] ?? "device"),
			Number(values["recent_limit"] ?? 8),
			deviceCookie(ctx),
		);
		device = await favourites.record(id, clock.stamp());
	}

	const hist = await listActivity(sql, id, 1, 10);
	const params = ctx.url.searchParams;
	let toast: string | null = null;
	if (params.has("undone")) {
		toast = "Undone";
	}
	if (toast === null && params.has("edited")) {
		toast = "Photo saved as a new version";
	}
	if (toast === null && params.has("reordered")) {
		toast = "Photo order saved";
	}
	if (toast === null && params.has("merged")) {
		toast = `Merged “${cleanLine(str(params, "merged"), 200)}” into this item`;
	}

	await ctx.session.ensureToken();
	const view = itemViewFor(ctx, values, calendar);

	const body = view.item(
		it,
		await itemPhotos(sql, id),
		Math.max(0, int(params, "p")),
		hist.slice(0, 10),
		hist.length > 10,
		await itemAttachments(sql, id),
		toast,
		await locationsById(sql),
	);

	const response = html(body);
	if (device === null) {
		return response;
	}
	// `$response->setCookie($cookie)` `:79`: appended to the session's own `Set-Cookie` lines, which
	// the entrypoint adds after the handler (`index.ts`), so the device cookie comes first.
	const headers = new Headers(response.headers);
	headers.append("set-cookie", device);
	return new Response(response.body, { status: response.status, headers });
};

/** `missing()` `:329-335`: the error page at 404, even for a fetch. */
export const missing = (ctx: Ctx): Response =>
	html(errorPage(shellFor(ctx), "Item not found."), 404, {
		"Cache-Control": "no-store, max-age=0, no-cache",
	});
