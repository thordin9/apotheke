import { env } from "cloudflare:workers";
import { BrandStore } from "./brand/store";
import { INSTALLATION_ID, R2Blobs } from "./platform/blobs";
// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `GET /api/v1/branding` (plan §5 Phase 2, D181): v3's
// `modules/Settings/Controllers/Api/BrandingController.php:23-41`, ported. It is the app's public
// face for a client that is not looking at a page: the name, the tagline, the accent and the default
// theme, plus three *absolute* icon URLs — the one caller of `PublicBase::absolute()` v3 had, which
// is why the eight data rows of `PublicBaseTest::testAbsoluteUsesTheOriginOfTheBase` are asserted in
// this endpoint's spec (`test/http/branding.spec.ts`).
//
// Public, like `/manifest.webmanifest`: every page's <head> and the sign-in page already show these
// values to anyone, so the route's permission is `public` and the answer is written with no session.
// What it deliberately is not: a settings read. No row that only the Control Panel shows appears
// here, and `additionalProperties: false` in `docs/api/openapi.yaml`'s `Branding` schema is what
// says so. The seven keys, in the document's order: name, tagline, accent, theme_default,
// logo_url, favicon_url, touch_icon_url.
//
// The base is v3's: the `public_url` row — `PUBLIC_URL` only where that row is *absent*, the schema
// default — else this request's scheme and Host (`RequestScheme::publicBase()`,
// `modules/Core/Http/RequestScheme.php`).
// v4's `hostcheck` filter has already refused a Host that fails the allow-list with 421 before this
// handler runs, so v3's `else localhost` branch has no path here (D181) — nothing is invented in its
// place, because a refused host never reaches this code.

import { assetUrl } from "./assets/bundle";
import { decodeSetting, SETTING_SPECS, type SettingValue } from "./db/settings-schema";
import type { Sql } from "./db/sql";
import type { Ctx } from "./http/filters";
import { json } from "./http/problem";
import { absolute } from "./http/public-base";
import { isHttps } from "./session/cookie";

/**
 * `SettingsService::get()`'s answer for a row that is not there: the schema's own default. A `cfg:`
 * spec resolves to the environment instead, which only `public_url` uses among the keys read here,
 * and that one is resolved where the base is built.
 */
const literalDefault = (key: string): string => {
	const spec = SETTING_SPECS.find(([name]) => name === key)?.[1];
	return typeof spec === "string" && !spec.startsWith("cfg") ? spec : "";
};

/**
 * Every settings row, decoded, in one query: v3 reads four keys and v4 pays one round trip for all.
 * Exported because the five web branding paths (`src/brand/web.ts`) read eleven keys the same way
 * and a second reader of `settings` would be a second place for `SettingsService::get()` to differ.
 */
export const settingsValues = async (sql: Sql): Promise<Map<string, SettingValue>> => {
	const rows = await sql.all({ sql: "SELECT name, value FROM settings" });
	const values = new Map<string, SettingValue>();
	for (const row of rows) {
		if (typeof row.name === "string") {
			values.set(row.name, decodeSetting(typeof row.value === "string" ? row.value : null));
		}
	}
	return values;
};

/**
 * `SettingsService::get()` as a string: the row's JSON-decoded value, or the schema's default when the
 * row is absent. The four keys read here are written as JSON strings by `SettingsSchema`, so a row of
 * another type is empty rather than a cast — PHP's `(string)` would print `1` for a numeric row, and no
 * writer for these four produces one.
 */
export const settingText = (values: Map<string, SettingValue>, key: string): string => {
	if (!values.has(key)) {
		return literalDefault(key);
	}
	const value = values.get(key);
	return typeof value === "string" ? value : "";
};

/**
 * `RequestScheme::publicBase()`: the configured base, else this request's scheme and Host.
 *
 * The configured base is the `public_url` **row**, read the way `SettingsService::get()` reads it:
 * a row that is there supplies its value, and only a row that is *not* there falls back to the
 * schema's `cfg:public_url` default, which is `PUBLIC_URL`. The distinction matters, and v3 spells
 * it out in the field's own help — "Empty = the address you are using right now" — so an emptied row
 * hands the base to the request and does not bring `PUBLIC_URL` back in. `readPageData`'s
 * `public_url || config.publicUrl` (`src/settings.ts`) answers a different question, the session
 * cookie's Secure bit (D20), and is deliberately not reused here.
 *
 * The request branch is `RequestScheme::isHttps()`: a direct `https:`, a port-443 URL, or a trusted
 * proxy's first `X-Forwarded-Proto` — so a self-hoster behind TLS termination gets `https` URLs with
 * `trust_proxy` on and `http` ones with it off, as v3 does. The Host is taken as sent and lower-cased,
 * port included: v3 lower-cases `$server['HTTP_HOST']`.
 */
export const publicBase = (ctx: Ctx, values: Map<string, SettingValue>): string => {
	const stored = values.has("public_url") ? values.get("public_url") : ctx.config.publicUrl;
	const configured = typeof stored === "string" ? stored.replace(/\/+$/, "") : "";
	if (configured !== "") {
		return configured;
	}
	const host = ctx.request.headers.get("host") ?? ctx.url.host;
	const scheme = isHttps({
		url: ctx.url,
		host,
		forwardedProto: ctx.request.headers.get("x-forwarded-proto") ?? "",
		trustedProxy: values.get("trust_proxy") === true,
		publicUrl: ctx.config.publicUrl,
	})
		? "https"
		: "http";
	return `${scheme}://${host.toLowerCase()}`;
};

/**
 * `Branding::logoUrl()`, `::faviconSvgUrl()` and `::iconUrl('180')`
 * (`modules/Settings/Branding/Branding.php:95-119`): v3 answers `/brand/…?v=<version>` only when the
 * `logo` row names a file the *brand store* holds, and the bundled asset otherwise.
 *
 * v4 has no brand store yet — the rows that build it are `LocalBrandStoreTest` (3 methods) and
 * `LogoInstallerTest` (4), both `scheduled` P2 — so `has()` is false for every install and the
 * bundled asset is the whole answer, which is exactly what v3 answers for an install with no brand
 * files. When the store lands, these three become file-or-asset lookups and `logo`/`icon_background`
 * join the settings this handler reads; the URLs' shape (`/brand/<file>?v=<8 hex>`) does not change.
 *
 * The three asset names are v3's fallbacks: `icon.svg` for the header logo, `favicon.svg` for the
 * `<link rel="icon" type="image/svg+xml">`, and `apple-touch-icon.png` for the 180-pixel icon — the
 * same three v4's own shell prints (`src/html/page.ts:74,136-137`).
 */
export const logoUrl = (): string => assetUrl("icon.svg");
export const faviconSvgUrl = (): string => assetUrl("favicon.svg");
export const touchIconUrl = (): string => assetUrl("apple-touch-icon.png");

/** `BrandingController::show()`: the seven keys, in the OpenAPI document's order. */
export async function brandLinks(
	values: Map<string, SettingValue>,
): Promise<{ logo?: string; favicon?: string; touch?: string }> {
	const type = values.get("logo");
	if (type !== "png" && type !== "svg") return {};
	const brand = new BrandStore(new R2Blobs(env.BLOBS, INSTALLATION_ID));
	const version = await brand.version(type, settingText(values, "icon_background"));
	if (version === "0") return {};
	const logo = `/brand/logo.${type}?v=${version}`;
	return { logo, ...(type === "png" ? { touch: `/brand/icon-180.png?v=${version}` } : { favicon: logo }) };
}

export const apiBranding = async (ctx: Ctx): Promise<Response> => {
	const values = await settingsValues(ctx.session.sql);
	const links = await brandLinks(values);
	const base = publicBase(ctx, values);
	return json(
		{
			name: settingText(values, "app_name"),
			tagline: settingText(values, "app_tagline"),
			accent: settingText(values, "accent"),
			theme_default: settingText(values, "theme_default"),
			logo_url: absolute(base, links.logo ?? logoUrl()),
			favicon_url: absolute(base, links.favicon ?? faviconSvgUrl()),
			touch_icon_url: absolute(base, links.touch ?? touchIconUrl()),
		},
		200,
		ctx.config.https,
	);
};
