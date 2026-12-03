// Citations (D168/D172): every `modules/` and `app/Config` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// `GET /settings/export.json` and `HEAD /settings/export.json` (plan §5 Phase 2 S2.1d-a, D310): v3's
// `ControlPanelController::export()` `:94-104`, and the two route rows that name it —
// `routes.generated.ts:55` (GET) and `:131` (HEAD), both `permission: settings`, `filters: 0`.
// `POST settings/import` names the same controller and stays 501 (S2.1d-c).
//
// v3's answer, header for header:
//
//   200 · Content-Type: application/json; charset=utf-8
//       · Cache-Control: no-store                       (`removeHeader` then `setHeader`, `:101`)
//       · Content-Disposition: attachment; filename="apotheke-settings-<Y-m-d>.json"
//
// The body is `json_encode($settings->export(), JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES |
// JSON_UNESCAPED_UNICODE)` `:103` — four-space indent, no escaped `/`, no escaped `\u`, envelope keys
// then `settings` in definition order, no trailing newline. `JSON.stringify(value, null, 4)` is the
// same document, which is also how `src/brand/web.ts` answers the manifest.
//
// `today` is `Calendar::today()` (`modules/Catalog/Calendar.php:42-45`): the clock's instant in the
// `timezone` setting's zone, `Y-m-d` — the same seam `export.csv` uses (`src/import-export/api.ts:75`).
//
// **No CSRF token is read and nothing is written.** The rows' `filters: 0`; `sessioncsrf` is a global
// before filter, so it does run, but it answers a safe method at once (`src/http/filters.ts:586-593`)
// — which is why a GET with no token is not a 419. A signed-out request is the chain's 303, not this
// handler's, so nothing here opens a session.
//
// **HEAD** is answered by the router's `headasget` rule (`src/http/router.ts:288-296`): HEAD resolves
// to this same GET route and the body is dropped on the way out, so its headers are this answer's
// byte for byte and its body is empty — that is D285's measured property of v3's own answers.

import { env } from "cloudflare:workers";
import { listed } from "../auth/roles";
import type { Ctx } from "../http/filters";
import { todayIn } from "../platform/calendar";
import { clockFrom } from "../platform/clock";
import { loadConfig } from "../platform/config";
import { Secrets } from "../platform/secrets";
import { openSettings } from "../settings/service";

/**
 * `ControlPanelController::export()` `:94-104`: every readable setting as a JSON download.
 *
 * The values are the *read* ones, not the stored rows: `values()` validates as it reads (`:505-521`),
 * so an invalid row exports as its default and a missing one as its `cfg:` default — which is why the
 * export and `import()` agree on what a key can hold.
 */
export const settingsExport = async (ctx: Ctx): Promise<Response> => {
	const sql = ctx.session.sql;
	const clock = clockFrom(ctx.config.appClock);
	const settings = openSettings({
		sql,
		config: loadConfig(env),
		roles: Object.fromEntries((await listed(sql)).map((role) => [role.key, role.name])),
		now: clock.stamp(),
		secrets: Secrets.create(env.APP_KEY),
		actor: ctx.actor,
	});
	// `service('calendar')` reads the `timezone` setting; `values()` is the same read `export()` does,
	// and it is cached on the service, so the two do not cost two round trips.
	const values = await settings.values();
	const today = todayIn(String(values.timezone ?? ""), clock.now());
	const document = await settings.export();

	return new Response(JSON.stringify(document, null, 4), {
		status: 200,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
			"Content-Disposition": `attachment; filename="apotheke-settings-${today}.json"`,
		},
	});
};
