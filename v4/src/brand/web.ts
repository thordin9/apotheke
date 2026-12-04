// Citations (D168/D172): the `modules/`, `tests/` and `app/` paths below are read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// The five public branding paths (plan §5 Phase 2, D200) — `/theme.css`, `/labels.css`,
// `/manifest.webmanifest`, `/favicon.ico` and `/brand/{file}` — as `BrandingController::theme()`,
// `::labels()`, `::manifest()`, `::favicon()` and `::brand()` answer them
// (`modules/Settings/Controllers/BrandingController.php`), over `Branding`
// (`modules/Settings/Branding/Branding.php`).
//
// Public and sessionless by construction: the route table gives all five `permission: none` and no
// filters (`src/http/routes.generated.ts:28-32` for GET, `:112-116` for HEAD), and v3 asserts exactly
// that — `tests/Modules/Settings/BrandingControllerTest.php:122 testBrandingPathsDoNotStartASession`. They are what
// the sign-in page and an install's home screen need before anything is signed in.
//
// Every byte here is v3's, not an improvement on it, and the odd ones are the ones a rewrite loses:
//
//   * `/theme.css` is empty for the default accent (the shell prints no `<link>` for it either,
//     `src/html/page.ts:140`), and its cache header is `immutable` only when the request carries a
//     `v` parameter — any value, `?v` alone included, which is `getGet('v') !== null`.
//   * the manifest's first icon is the *literal* `/assets/icon.svg` when no logo is set, with no `?v=`,
//     while the three PNGs go through `AssetUrl::url()` and carry one. That asymmetry is in v3's own
//     golden and is captured in `test/fixtures/php-branding.json`.
//   * `/favicon.ico` is `public, max-age=86400` (not immutable) and always sends `Content-Length`;
//     `/brand/{file}` sends `immutable` plus a CSP of its own so an SVG opened directly runs nothing.
//   * a name outside `^[a-z0-9.\-]+$` or not in `BrandStore::FILES` is a 404 with **no** Content-Type
//     and **no** Cache-Control — the headers are removed rather than set to something.
//
// What v3 does that this cannot: `Branding::favicon()` falls back to the *bundled* favicon by reading
// the file, and v4's bundle is `src/assets/bundle.generated.ts` — same bytes, `sha1 17f9ffc0…`, which is
// the hash in v3's golden for `/favicon.ico` with no brand file. `logo` is the only setting that
// decides whether the store is consulted at all; an install with no brand files answers the bundled
// icon, which is v3's answer for the same install.

import { env } from "cloudflare:workers";
import { assetBytes, assetUrl } from "../assets/bundle";
import { settingsValues, settingText } from "../branding";
import type { SettingValue } from "../db/settings-schema";
import type { Ctx } from "../http/filters";
import { INSTALLATION_ID, R2Blobs } from "../platform/blobs";
import { ACCENT_DEFAULT, accentCss, variants } from "./accent";
import { BRAND_FILES, BrandStore } from "./store";

/** `BrandingController::IMMUTABLE`. */
const IMMUTABLE = "public, max-age=31536000, immutable";

/** `BrandingController::BRAND_CSP`: a brand file's own policy, so a stored SVG can run nothing. */
export const BRAND_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/** `SettingsService::get()` as a number: `(int)` over the decoded row, the schema's default when absent. */
const settingNumber = (values: Map<string, SettingValue>, key: string): number => {
	const value = values.get(key);
	if (typeof value === "number") {
		return Math.trunc(value);
	}
	if (typeof value === "boolean") {
		return value ? 1 : 0;
	}
	if (typeof value === "string" && value.trim() !== "") {
		return Math.trunc(Number(value));
	}
	return 0;
};

/** `SettingsService::get()` as a flag: v3 tests it for truth, so `false`, `0`, `''` and absent are all no. */
const settingFlag = (values: Map<string, SettingValue>, key: string): boolean => {
	const value = values.get(key);
	return (
		value === true ||
		(typeof value === "number" && value !== 0) ||
		(typeof value === "string" && value !== "")
	);
};

/** The store this Worker's installation reads: `brand/<name>` under the same prefix `Blobs` uses. */
/**
 * The install's own brand store over R2 (`LocalBrandStore`'s v4 subject). Exported since S2.1d-e-b
 * (D364) for the two callers outside this file: the appearance page, which prints `logoUrl()`, and
 * `resetSection('appearance')`, which clears it.
 */
export const brandStore = (): BrandStore => new BrandStore(new R2Blobs(env.BLOBS, INSTALLATION_ID));

/** `BrandingController::plain()`: status, type, one cache header, the body. */
const plain = (
	type: string,
	cache: string,
	body: string | Uint8Array,
	extra: Record<string, string> = {},
): Response =>
	new Response(body, {
		status: 200,
		headers: { "Content-Type": type, "Cache-Control": cache, ...extra },
	});

/** `BrandingController::css()`: `immutable` only for a versioned request, `no-cache` without one. */
const css = (ctx: Ctx, body: string): Response =>
	plain("text/css; charset=utf-8", ctx.url.searchParams.has("v") ? IMMUTABLE : "no-cache", body);

/** `Branding::themeCss()` / `Accent::css()`: the generated accent, `''` for the default. */
export const theme = async (ctx: Ctx): Promise<Response> => {
	const values = await settingsValues(ctx.session.sql);
	return css(ctx, accentCss(settingText(values, "accent")));
};

/**
 * `Branding::labelsCss()`: the print grid for the QR label sheet, from seven settings. `qr` is
 * `max(8, min(w - 6, h - (show_sub ? 18 : 12) - (show_url ? 4 : 0)))` — millimetres, and the reason a
 * 40 mm label with a subtitle still prints a 24 mm code.
 */
export const labels = async (ctx: Ctx): Promise<Response> => {
	const values = await settingsValues(ctx.session.sql);
	const w = settingNumber(values, "label_width_mm");
	const h = settingNumber(values, "label_height_mm");
	const columns = settingNumber(values, "label_columns");
	const gap = settingNumber(values, "label_gap_mm");
	const showSub = settingFlag(values, "label_show_sub");
	const showUrl = settingFlag(values, "label_show_url");
	const border = settingFlag(values, "label_border");
	const qr = Math.max(8, Math.min(w - 6, h - (showSub ? 18 : 12) - (showUrl ? 4 : 0)));
	const body =
		"/* QR label grid from Settings > QR labels */\n@media print{\n" +
		`.labels{grid-template-columns:repeat(${columns},${w}mm)!important;gap:${gap}mm!important;justify-content:start}\n` +
		`.label{width:${w}mm;height:${h}mm;overflow:hidden;padding:2mm!important;box-sizing:border-box;justify-content:center${
			border ? "" : ";border:0!important"
		}}\n` +
		`.label .qr{width:${qr}mm!important;max-width:${qr}mm!important;height:${qr}mm!important}\n}\n`;
	return css(ctx, body);
};

/**
 * `Branding::logoUrl()`: the stored logo when `logo` names one the store holds, else the bundled
 * icon. Exported since S2.1d-e-b (D364): the appearance page prints the same answer in
 * `img#logo-current`, and one derivation is what keeps the card and the manifest from disagreeing.
 */
/**
 * `Branding::logoUrl()` for a caller that already holds the settings: the appearance card's
 * `img#logo-current`. One derivation with the manifest's, so a logo that is stored but missing (or
 * missing but stored) reads the same in both places.
 */
export const logoUrlFor = async (values: Map<string, SettingValue>): Promise<string> =>
	logoUrl(values, brandStore(), settingText(values, "logo"));

export const logoUrl = async (
	values: Map<string, SettingValue>,
	brand: BrandStore,
	logo: string,
): Promise<string> => {
	if (logo !== "" && (await brand.has(`logo.${logo}`))) {
		return `/brand/logo.${logo}?v=${await brand.version(logo, settingText(values, "icon_background"))}`;
	}
	return assetUrl("icon.svg");
};

/** `Branding::iconUrl()`: an icon generated from a raster logo, else the bundled one of that size. */
const iconUrl = async (
	values: Map<string, SettingValue>,
	brand: BrandStore,
	logo: string,
	size: "192" | "512" | "maskable-512",
): Promise<string> => {
	const bundled: Readonly<Record<"192" | "512" | "maskable-512", string>> = {
		"192": assetUrl("icon-192.png"),
		"512": assetUrl("icon-512.png"),
		"maskable-512": assetUrl("icon-maskable-512.png"),
	};
	const own = `icon-${size}.png`;
	if (logo === "png" && (await brand.has(own))) {
		return `/brand/${own}?v=${await brand.version(logo, settingText(values, "icon_background"))}`;
	}
	return bundled[size];
};

/**
 * `Branding::manifest()`, `BrandingController::manifest()`'s JSON: `JSON_UNESCAPED_SLASHES |
 * JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT` — four-space indent, no escaped `/`, no escaped `\u`,
 * key order as v3 builds it, and no trailing newline.
 */
export const manifest = async (ctx: Ctx): Promise<Response> => {
	const values = await settingsValues(ctx.session.sql);
	const brand = brandStore();
	const accent = settingText(values, "accent");
	const logo = settingText(values, "logo");
	const iconBackground = settingText(values, "icon_background");
	const name = settingText(values, "app_name");
	const icons: Record<string, string>[] = [];
	if (logo === "svg") {
		icons.push({
			src: await logoUrl(values, brand, logo),
			sizes: "any",
			type: "image/svg+xml",
			purpose: "any",
		});
	} else if (logo === "") {
		icons.push({ src: "/assets/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" });
	}
	icons.push({
		src: await iconUrl(values, brand, logo, "192"),
		sizes: "192x192",
		type: "image/png",
		purpose: "any",
	});
	icons.push({
		src: await iconUrl(values, brand, logo, "512"),
		sizes: "512x512",
		type: "image/png",
		purpose: "any",
	});
	icons.push({
		src: await iconUrl(values, brand, logo, "maskable-512"),
		sizes: "512x512",
		type: "image/png",
		purpose: "maskable",
	});
	const document = {
		name,
		// `mb_substr($name, 0, 12)`: twelve *characters*, not bytes - the Greek default truncates mid-word
		// in v3 too, and the fixture carries that.
		short_name: Array.from(name).slice(0, 12).join(""),
		description: `${name}, ${settingText(values, "app_tagline")}`,
		start_url: "/",
		scope: "/",
		display: "standalone",
		background_color: logo !== "" ? iconBackground : "#FBF1E3",
		theme_color:
			accent.toLowerCase() === ACCENT_DEFAULT.toLowerCase() ? "#fdfcfa" : variants(accent).light.accent,
		icons,
	};
	return plain("application/manifest+json", "no-cache", JSON.stringify(document, null, 4));
};

/**
 * `Branding::favicon()`: the stored `favicon.ico` when the logo is a raster one and the file is there,
 * else the bundled icon — the same bytes in both runtimes, which is why v3's golden pins the bundled
 * answer at `sha1 17f9ffc0…` and v4's bundle answers the same hash. `Content-Length` is explicit
 * because v3 sets it and the cache header is 86,400 s, not `immutable`: a favicon may change.
 */
export const favicon = async (ctx: Ctx): Promise<Response> => {
	const values = await settingsValues(ctx.session.sql);
	const icon = (bytes: Uint8Array): Response =>
		plain("image/vnd.microsoft.icon", "public, max-age=86400", bytes, {
			"Content-Length": String(bytes.byteLength),
		});
	if (settingText(values, "logo") === "png") {
		const own = await brandStore().read("favicon.ico");
		if (own !== null) {
			return icon(new Uint8Array(own));
		}
	}
	return icon(assetBytes("favicon.ico"));
};

/**
 * `BrandingController::brand()`: one of the eight stored names, or a 404 that says nothing about itself.
 * The name must match `^[a-z0-9.\-]+$` **and** be in `BrandStore::FILES`; v3 removes `Content-Type` and
 * `Cache-Control` on the refusal rather than setting them to something, so the answer carries only the
 * page security set (and `no-store` from the consent filter when the client has not consented).
 */
export const brand = async (ctx: Ctx): Promise<Response> => {
	const name = ctx.path.replace(/^\/brand\//, "");
	if (!/^[a-z0-9.-]+$/.test(name) || BRAND_FILES[name] === undefined) {
		return new Response(null, { status: 404 });
	}
	const bytes = await brandStore().read(name);
	if (bytes === null) {
		// The name is allowed and the store has no file: the same 404, not an empty 200.
		return new Response(null, { status: 404 });
	}
	const body = new Uint8Array(bytes);
	return plain(BRAND_FILES[name] ?? "application/octet-stream", IMMUTABLE, body, {
		"Content-Length": String(body.byteLength),
		"Content-Security-Policy": BRAND_CSP,
	});
};
