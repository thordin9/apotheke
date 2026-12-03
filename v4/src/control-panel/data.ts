// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The settings page and its import (plan §5 Phase 2 S2.1d-c, D336): v3's `ControlPanelController`
// `show()` for the `data` section and `import()` `:106-129`, over the page S2.1d-b ported
// (`control-panel/pages.ts`) and the service S2.1c ported (`settings/service.ts`).
//
// Three route rows, and no others: `settings/data` GET (`routes.generated.ts:65`) and HEAD (`:141`)
// both name `ControlPanelController::show/data`, and `POST settings/import` (`:190`) names
// `import`. The section's write family — `POST settings/data` `:214` (`save/data`) and
// `POST settings/data/reset` `:215` (`reset/data`) — is deliberately NOT wired: it stays 501, and
// `test/http/settings-import.spec.ts` proves it through the router.
//
// v3's `import()` `:106-129`, as this file answers it:
//
//   $file = getFile('file'); $tmp = ok ? tempName : ''
//   $json = $tmp !== '' ? SettingsService::readImportFile($tmp) : post('json')
//   try $r = import($json)
//   catch UserError → 422, the page, errors['_'] = the sentence
//   200, the page, toast "Imported N setting(s)", notes:
//     "Skipped <key>: <message>" per error, in the file's order;
//     "Ignored unknown or protected keys: a, b" — one note, once;
//     the token-cleared note, verbatim from `:124-126`.
//
// `readImportFile()` `:394-402` is not ported (D301): there is no filesystem in a Worker and the
// upload arrives as a `File` in `ctx.files` (the router's multipart parse, `src/http/form.ts`). What
// is ported is its bound: it read at most `IMPORT_MAX_BYTES + 1` bytes, and `import()` `:414-416`
// then refused a delivered length over the cap. So the upload is sliced to that many bytes and the
// cap is decided by `import()` on the delivered length — one code path for the file and for the
// `json` field, and v3's sentence is the service's own, never re-spelled here.
//
// The actor is the request's (`ctx.actor`, resolved by `resolveActor` for the route's permission),
// never a caller's: `import()` asks it the one question it has — is this the `admin` account — for
// SEC-M1's sign-in section. Sign-in off resolves the anonymous admin (`role: admin`, `anon: false`,
// `guest: true`), which admits, exactly as v3's `CurrentUser::admits()` does and as D300 records.
//
// CSRF is `sessioncsrf`'s, before the handler (v3's global filter): nothing here re-checks a token.

import { env } from "cloudflare:workers";
import { allows } from "../auth/permission";
import { listed } from "../auth/roles";
import { pageSettings } from "../auth/session-routes";
import { UserError } from "../auth/users";
import { publicBase } from "../branding";
import type { SettingValue } from "../db/settings-schema";
import type { MenuViewer } from "../html/menu";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { clockFrom } from "../platform/clock";
import { loadConfig } from "../platform/config";
import { Secrets } from "../platform/secrets";
import { IMPORT_MAX_BYTES, openSettings, type Settings } from "../settings/service";
import { TIMEZONES } from "../settings/timezones";
import { type SectionPageArgs, type SectionPageDeps, sectionPage } from "./pages";

/** `ControlPanelController::import()` `:124-126`, verbatim — appended to the notes when it applies. */
/**
 * `AuthPages::page()` `:91-103` copies the `Cache-Control` line PHP's session sent when `noStore` is
 * false — which is what `import()` `:114-128` does (only `show()` passes `true`, `:42`). On these
 * answers PHP's session cache limiter (`session.cache_limiter = nocache`) sent
 * `no-store, no-cache, must-revalidate`, and the capture carries it: `importOk` and `importRefused`
 * in `test/fixtures/php-html.json`. The same request also sent `Pragma: no-cache` and the 1981
 * `Expires`, which v4's `html()` has never emitted on any page (the login page has the same gap);
 * they are recorded in the fixture rather than reproduced here, so the difference stays named.
 */
const IMPORT_CACHE_CONTROL = "no-store, no-cache, must-revalidate";

export const TOKEN_CLEARED_NOTE =
	"The AI autofill token was cleared because the service address changed: enter it again under AI autofill.";

/** The service for this request: v3's `$this->settings()`, built from the request's own deps. */
const settingsFor = async (ctx: Ctx): Promise<Settings> => {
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

/** `sectionPage('data', …)` as the controller calls it, with the request's own reads. */
const renderDataPage = async (ctx: Ctx, settings: Settings, args: SectionPageArgs): Promise<string> => {
	const values = await settings.values();
	const deps: SectionPageDeps = {
		schema: settings.schema(),
		values,
		config: loadConfig(env),
		page: pageSettings(ctx),
		viewer: viewerOf(ctx),
		timezones: TIMEZONES,
		// `public_url('')`: the `url` field's placeholder. The `data` section prints no `url` field, so
		// it reaches no byte of this page — it is passed the value the other sections will need.
		publicBase: publicBase(ctx, new Map(Object.entries(values) as [string, SettingValue][])),
	};
	return sectionPage(deps, "data", args);
};

/** `GET|HEAD settings/data` (`:65`/`:141`): the section page, no notes and no errors. */
export const settingsDataPage = async (ctx: Ctx): Promise<Response> => {
	// The page prints the session's token in its meta tag and in five hidden fields; v3's session
	// start did the same, which is why the capture carries six `name="csrf"` occurrences.
	await ctx.session.ensureToken();
	const settings = await settingsFor(ctx);
	return html(await renderDataPage(ctx, settings, {}));
};

/** `POST settings/import` (`:190`): the upload (or the `json` field), then the page it answers. */
export const settingsImport = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const file = ctx.files.get("file") ?? null;
	let json: string;
	if (file !== null) {
		// `readImportFile()` `:394-402`'s bounded read: `maxBytes + 1` bytes, never the whole upload,
		// so a huge file costs one buffer and `import()`'s own size check says why it is refused.
		const bytes = new Uint8Array(await file.slice(0, IMPORT_MAX_BYTES + 1).arrayBuffer());
		json = new TextDecoder().decode(bytes);
	} else {
		json = ctx.post.get("json") ?? "";
	}

	const settings = await settingsFor(ctx);
	try {
		const result = await settings.import(json);
		const notes: string[] = [];
		for (const [key, message] of Object.entries(result.errors)) {
			notes.push(`Skipped ${key}: ${message}`);
		}
		if (result.ignored.length > 0) {
			notes.push(`Ignored unknown or protected keys: ${result.ignored.join(", ")}`);
		}
		if (result.token_cleared) {
			notes.push(TOKEN_CLEARED_NOTE);
		}
		const toast = `Imported ${result.applied} setting${result.applied === 1 ? "" : "s"}`;
		// A POST that renders, never redirects: v3's `page($this->sectionPage(…))` at 200.
		return html(await renderDataPage(ctx, settings, { toast, notes }), 200, {
			"Cache-Control": IMPORT_CACHE_CONTROL,
		});
	} catch (error) {
		if (!(error instanceof UserError)) {
			throw error;
		}
		// `:114-116`: the same page at 422, the sentence in `errors['_']`, no toast.
		return html(await renderDataPage(ctx, settings, { errors: { _: error.message } }), 422, {
			"Cache-Control": IMPORT_CACHE_CONTROL,
		});
	}
};
