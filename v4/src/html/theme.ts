// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `Theme` (`modules/Layout/Theme.php` 48 lines) and its one route, `ThemeController::save()`
// (`modules/Layout/Controllers/ThemeController.php:19-33`) — the menu's Auto / Light / Dark, plan §5
// S1.9, D489.
//
// One class, two decisions, and they are NOT the same function (D489's DoD(2) assumed they were):
//
//   * `Theme::pref()` `:19-22` — the `theme` cookie when it is one of the three, else the
//     `theme_default` setting. That is what a page renders from, and `settings.ts` already had it
//     as a private `themePref()`; it moves here unchanged, including its one DELTA: v4 clamps a bad
//     `theme_default` row to `auto` where v3 returned it verbatim (the ledger's `LayoutTest` row).
//   * `Theme::valid()` `:25-28` — what may be WRITTEN to the cookie: one of the three, else `auto`,
//     never the setting's fallback. Folding the two together would send a hand-edited
//     `theme_default` back into the browser as if it were a preference.
//
// `Theme::safeBack()` `:44-47` is `#^/(?![/\\])[^\s\x00-\x1F\x7F]*$#D`; it lives here because it is
// `Theme`'s own (it guarded the redirect this route answers), and `page.ts` and `menu.ts` import it
// from here now. `Theme::cookie()` `:31-37` is legacy `setcookie()`'s line — 400 days, `path=/`,
// `SameSite=Lax`, and deliberately NOT `Secure` and NOT `HttpOnly`: `theme.js` reads it before the
// server sees the next request.

/** `Theme::THEMES` `:14`: the three values a stored preference or a cookie may hold. */
export const THEMES: readonly string[] = ["auto", "light", "dark"];

/** `Theme::COOKIE_SECONDS` `:17`: 400 days, as legacy wrote it. */
export const COOKIE_SECONDS = 60 * 60 * 24 * 400;

/** The cookie's name, written by this route and read by `settings.ts` and `theme.js`. */
export const THEME_COOKIE = "theme";

/**
 * `Theme::pref()` `:19-22`: the cookie when it is one of the three, compared exactly (v3's strict
 * `in_array`), else the setting. See the header for the one delta.
 */
export const themePref = (cookie: string | null, fallback: string): string => {
	if (cookie !== null && THEMES.includes(cookie)) return cookie;
	return THEMES.includes(fallback) ? fallback : "auto";
};

/**
 * `Theme::valid()` `:25-28`: `is_string($theme) && in_array($theme, THEMES, true)`, else `auto`.
 *
 * `mixed` is the PHP signature and it matters: `getPost('theme')` answers an ARRAY for
 * `theme[]=light`, and an array is not a string, so v3 writes `auto` — the first value would be a
 * port's invention. (A bracketed field never reaches here on this route: the `formfields` filter
 * refuses it at 422 first, which is the capture's `themeArray` answer. The guard is what keeps the
 * function honest on its own.)
 */
export const themeValid = (theme: unknown): string =>
	typeof theme === "string" && THEMES.includes(theme) ? theme : "auto";

const DAY_NAMES: readonly string[] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES: readonly string[] = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];

/** `gmdate('D, d M Y H:i:s', $seconds)`: English names, UTC, zero-padded — no locale, no `Intl`. */
export const gmdate = (seconds: number): string => {
	const d = new Date(seconds * 1000);
	const pad = (n: number): string => String(n).padStart(2, "0");
	return (
		`${DAY_NAMES[d.getUTCDay()]}, ${pad(d.getUTCDate())} ${MONTH_NAMES[d.getUTCMonth()]} ` +
		`${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} GMT`
	);
};

/**
 * `Theme::cookie()` `:31-37`, byte for byte: `theme=<rawurlencode>; expires=<gmdate> GMT;
 * Max-Age=34560000; path=/; SameSite=Lax`. `rawurlencode` and `encodeURIComponent` differ on five
 * characters (`!*'()`); the three values have none of them, so the call is the same string — and
 * this comment is why that is a measurement and not a guess.
 *
 * `now` is `time()`, v3's wall clock: `ThemeController::save()` `:23` passes `time()`, not
 * `Clock::now()`, so `APOTHEKE_CLOCK` does not pin this date. The capture stores
 * `expires=<expires>` for that reason and the spec checks the format and the distance separately.
 */
export const themeCookie = (theme: string, nowSeconds: number): string =>
	`${THEME_COOKIE}=${encodeURIComponent(theme)}; expires=${gmdate(nowSeconds + COOKIE_SECONDS)}; ` +
	`Max-Age=${COOKIE_SECONDS}; path=/; SameSite=Lax`;

/**
 * `Theme::safeBack()` `:44-47`: a same-site, path-absolute target and nothing else (`//host` and
 * `/\host` are other sites). Control characters give `/` too, because CI4 refuses one in a
 * `Location` header. Written as a loop rather than the character class so the bytes stay readable.
 */
export const safeBack = (back: string): string => {
	if (!back.startsWith("/") || back.startsWith("//") || back.startsWith("/\\")) {
		return "/";
	}
	for (const ch of back) {
		const code = ch.codePointAt(0) ?? 0;
		// PCRE's `\s` in the C locale (space, \t, \n, \v, \f, \r) plus every C0 control and DEL.
		if (code <= 0x20 || code === 0x7f) {
			return "/";
		}
	}
	return back;
};
