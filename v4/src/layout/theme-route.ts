// Citations (D168/D172): `modules/Layout/Controllers/ThemeController.php:19-33` at `5d65939e^`.
//
// `POST /theme` (plan §5 S1.9, D489) — the menu's Auto / Light / Dark, the last of D475's orphans:
// a route behind a control every page draws was answering 501. The reasoning lives in
// `html/theme.ts` (the class) and in the capture (`test/fixtures/php-theme.json`); this file is the
// handler and its header set.
//
// It is NOT in `html/` because it reads the request context and the session's header constants, and
// `html/menu.ts` is imported by `http/filters.ts` — one import of `Ctx` from a view module closes
// that loop, which dependency-cruiser refuses (it did, in this increment).

import { PHP_SESSION_EXPIRES, REDIRECT_CACHE_CONTROL, wantsJson } from "../auth/session-routes";
import { safeBack, themeCookie, themeValid } from "../html/theme";
import type { Ctx } from "../http/filters";

/**
 * `ThemeController::save()` `:19-33`. The cookie is set UNCONDITIONALLY before either arm — the
 * handler's whole job — and the two arms are the fetch (`{ok, theme}` at 200, `no-store`) and the
 * page's 303 through `safeBack`.
 *
 * The headers on both arms are what the capture shows, and they are the session's, not this
 * handler's invention: v3 removes only `Cache-Control` on the JSON arm, so `Pragma` and the 1981
 * `Expires` survive from the session's cache limiter (`php-theme.json:themeJson`). The 303's set is
 * `AuthPages::redirectTo()`'s, which is what a rendered redirect carries here too.
 */
export const themeSave = (ctx: Ctx): Response => {
	// `getPost('theme') ?? 'auto'`: an absent field is `auto`, and a field sent as a list is not a
	// string at all (`Theme::valid()`'s `is_string`).
	const posted = ctx.post.bracketed().includes("theme") ? null : (ctx.post.get("theme") ?? null);
	const theme = themeValid(posted);
	const cookie = themeCookie(theme, Math.floor(Date.now() / 1000));

	if (wantsJson(ctx)) {
		const headers = new Headers({
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
			Pragma: "no-cache",
			Expires: PHP_SESSION_EXPIRES,
		});
		headers.set("set-cookie", cookie);
		return new Response(JSON.stringify({ ok: true, theme }), { status: 200, headers });
	}

	const back = ctx.post.bracketed().includes("back") ? null : (ctx.post.get("back") ?? null);
	const headers = new Headers({
		"Content-Type": "text/html; charset=UTF-8",
		"Cache-Control": REDIRECT_CACHE_CONTROL,
		Pragma: "no-cache",
		Expires: PHP_SESSION_EXPIRES,
		Location: safeBack(typeof back === "string" ? back : "/"),
	});
	headers.set("set-cookie", cookie);
	return new Response(null, { status: 303, headers });
};
