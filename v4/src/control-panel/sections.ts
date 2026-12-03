// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The seven plain settings sections, end to end (plan §5 Phase 2 S2.1d-d, D343): v3's
// `ControlPanelController::show()` `:37-42`, `save()` `:45-83` and `reset()` `:85-92` at the cited
// commit, over the page S2.1d-b ported (`control-panel/pages.ts`) and the service S2.1c ported
// (`settings/service.ts`).
//
// Why one handler per verb and not seven: v3's `save()` has no per-section branch for these seven.
// Its two branches are `items` `:62-74` (the taxonomy defaults) and `autofill` `:75-77`
// (`primeInfo()`), and `sectionPage()` gives an extra only to `appearance` `:49-53`, `items` `:54-66`,
// `system` `:67-72` and `autofill` `:73-79`. Those four sections need a reader v4 does not have, so
// they stay 501 (D343's `e`), and what is left is uniform: a page, one `save()`, one `reset()`.
//
// v3's `save()` `:45-83`, as this file answers it:
//
//   $raw = [key => getPost(key) ?? ''] for each sectionKeys(section), in the section's order
//   $errors = $settings->save($raw, [])            (no `extra`: that arm is autofill's)
//   $errors !== [] → 422, the page, $raw first and the per-field messages
//   else → redirectTo('/settings/<section>?done=' . ($cleared ? 'saved-token-cleared' : 'saved'))
//
// `reset()` `:85-92` is `resetSection()` then the same redirect with `reset` / `reset-token-cleared`.
// `show()` `:37-42` is the page with `TOASTS[?done]` as its toast and nothing else.
//
// `redirectTo()` is TWO answers (`AuthPages::redirectTo()` `:71-86`): 303 + `Location` for a page
// request, and `{ok:true, redirect}` at 200 with `no-store` for a fetch (`WantsJson` `:9-17`). A form
// the menu's own script posts is read by the second, so both are answered here rather than the first
// alone (D343).
//
// The value type is the posted string, exactly as v3 keeps it: `getPost()` answers a string and a
// missing field is `''`, which is what makes an unchecked switch's hidden `0` and a cleared text box
// the same shape to `SettingsService::save()`. The service validates; nothing here re-validates.
//
// CSRF is `sessioncsrf`'s, before the handler (v3's global filter), and the permission is the route
// row's (`settings`). A render needs the session's token, so `show()` and a refused `save()` ask the
// session for it; a redirect does not.

import { env } from "cloudflare:workers";
import { allows } from "../auth/permission";
import { listed } from "../auth/roles";
import { pageSettings } from "../auth/session-routes";
import { publicBase } from "../branding";
import type { SettingValue } from "../db/settings-schema";
import type { MenuViewer } from "../html/menu";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { clockFrom } from "../platform/clock";
import { loadConfig } from "../platform/config";
import { Secrets } from "../platform/secrets";
import { openSettings, type Settings } from "../settings/service";
import { TIMEZONES } from "../settings/timezones";
import { type SectionPageArgs, type SectionPageDeps, sectionPage } from "./pages";
import { TOASTS } from "./toasts";

/**
 * The sections this slice answers: v3's eleven minus the four that need a reader v4 does not have
 * (`appearance`, `items`, `system`, `autofill` — `ControlPanelPages.php:49-79`). `data` is here with
 * the rest: it had its page in S2.1d-b and gets its own save and reset here.
 */
export const PLAIN_SECTIONS: readonly string[] = [
	"general",
	"locale",
	"list",
	"limits",
	"labels",
	"uploads",
	"data",
];

/**
 * `AuthPages::page()` `:88-103` copies the `Cache-Control` line PHP's session sent when `noStore` is
 * false — which is what `save()`'s 422 and `import()`'s answers do (only `show()` passes `true`,
 * `:42`). PHP's session cache limiter (`session.cache_limiter = nocache`) sent
 * `no-store, no-cache, must-revalidate`, and the capture carries it (`settingsRefused` in
 * `test/fixtures/php-html.json`). The same request also sent `Pragma: no-cache` and the 1981
 * `Expires`, which v4's `html()` has never emitted on any page; they are recorded in the fixture
 * rather than reproduced here, so the difference stays named (D337).
 */
export const POST_PAGE_CACHE_CONTROL = "no-store, no-cache, must-revalidate";

/** The service for this request: v3's `$this->settings()`, built from the request's own deps. */
export const settingsFor = async (ctx: Ctx): Promise<Settings> => {
	const sql = ctx.session.sql;
	const clock = clockFrom(ctx.config.appClock);
	return openSettings({
		sql,
		config: loadConfig(env),
		roles: Object.fromEntries((await listed(sql)).map((role) => [role.key, role.name])),
		now: clock.stamp(),
		secrets: Secrets.create(env.APP_KEY),
		actor: ctx.actor,
	});
};

/** `Page::menu()`'s viewer for the request's actor; `null` only when there is no actor at all. */
const viewerOf = (ctx: Ctx): MenuViewer | null => {
	const actor = ctx.actor;
	if (actor === null) {
		return null;
	}
	return {
		username: actor.username,
		role: actor.role,
		roleName: actor.roleName,
		guest: actor.guest,
		anon: actor.anon,
		allows: (permission) => allows(actor, permission),
	};
};

/** `sectionPage($section, …)` as the controller calls it, with the request's own reads. */
export const renderSectionPage = async (
	ctx: Ctx,
	settings: Settings,
	section: string,
	args: SectionPageArgs,
): Promise<string> => {
	const values = await settings.values();
	const deps: SectionPageDeps = {
		schema: settings.schema(),
		values,
		config: loadConfig(env),
		page: pageSettings(ctx),
		viewer: viewerOf(ctx),
		timezones: TIMEZONES,
		// `public_url('')`: the `url` field's placeholder. `general` is the one of the seven that prints
		// a `url` field, and its placeholder is this string — the capture is what pins it.
		publicBase: publicBase(ctx, new Map(Object.entries(values) as [string, SettingValue][])),
	};
	return sectionPage(deps, section, args);
};

/** `show()` `:37-42`: the section page, the `?done=` toast, no notes and no errors. */
export const sectionShow =
	(section: string) =>
	async (ctx: Ctx): Promise<Response> => {
		// The page prints the session's token in its meta tag and in its hidden fields.
		await ctx.session.ensureToken();
		const settings = await settingsFor(ctx);
		const toast = TOASTS[ctx.url.searchParams.get("done") ?? ""] ?? null;
		return html(await renderSectionPage(ctx, settings, section, { toast }));
	};

/** `save()` `:45-83`: every field as the form sent it, then v3's all-or-none save. */
export const sectionSave =
	(section: string) =>
	async (ctx: Ctx): Promise<Response> => {
		await ctx.session.ensureToken();
		const settings = await settingsFor(ctx);
		// `getPost(key) ?? ''`: a missing field is the empty string, never `null` — an unchecked
		// switch posts its hidden `0`, and a text field the form did not carry posts nothing at all.
		const raw: Record<string, unknown> = {};
		for (const key of settings.schema().sectionKeys(section)) {
			raw[key] = ctx.post.get(key) ?? "";
		}
		const errors = await settings.save(raw);
		if (Object.keys(errors).length > 0) {
			// `:56`: the same page at 422, the submitted values first and the per-field messages; the
			// alert line is the view's own (`ControlPanelView.php:71`, singular/plural and the `_`).
			return html(await renderSectionPage(ctx, settings, section, { values: raw, errors }), 422, {
				"Cache-Control": POST_PAGE_CACHE_CONTROL,
			});
		}
		const done = settings.tokenCleared() ? "saved-token-cleared" : "saved";
		return sectionRedirect(ctx, `/settings/${section}?done=${done}`);
	};

/** `reset()` `:85-92`: the section's defaults from config.php, then the same redirect. */
export const sectionReset =
	(section: string) =>
	async (ctx: Ctx): Promise<Response> => {
		const settings = await settingsFor(ctx);
		await settings.resetSection(section);
		const done = settings.tokenCleared() ? "reset-token-cleared" : "reset";
		return sectionRedirect(ctx, `/settings/${section}?done=${done}`);
	};

/** `WantsJson::check()` `:9-17`: a form the menu's script posts reads the second answer. */
const wantsJson = (ctx: Ctx): boolean =>
	(ctx.request.headers.get("x-requested-with") ?? "") === "fetch" ||
	(ctx.request.headers.get("accept") ?? "").includes("application/json");

/**
 * `AuthPages::redirectTo()` `:71-86`: 303 + `Location`, or `{ok, redirect}` at 200 for a fetch.
 *
 * Deliberately local rather than `session-routes.ts`'s `redirectTo()`: that one answers a fetch
 * through `json()`, which carries the API's `apiHeaders()` — five headers v3's page redirect does not
 * send. The page path below is v3's own two: `Content-Type` and `no-store`.
 */
export const sectionRedirect = (ctx: Ctx, to: string): Response => {
	if (!wantsJson(ctx)) {
		return new Response(null, {
			status: 303,
			headers: { Location: to, "Cache-Control": "no-store" },
		});
	}
	return new Response(JSON.stringify({ ok: true, redirect: to }), {
		status: 200,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});
};
