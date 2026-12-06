// Citations (D168/D172): the `modules/` paths below are read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `GET /health` (plan §5 Phase 7, P7.3; D545): `HealthController::health()` `:30-39`, with the
// database-down branch at `:53-60`.
//
// It is the legacy alias of `/healthz`, and it is *not* the same probe: `/healthz` (`src/index.ts`)
// says the process is up and never touches a database, while `/health` answers v3's JSON document —
// and, when the database cannot be reached, the refusal v3 answers when `service('apothekeDb')`
// throws: 500, an empty body, and the two headers it had already set.
//
// The two headers are set before the probe on purpose, because v3 sets them before its own; a 500
// then carries `Cache-Control: no-store` and loses only its `Content-Type`, which is `EmptyBody`'s
// rule for a bodiless answer (`filters.ts`'s `securityheaders`, the same rule).
//
// The probe itself is one `SELECT 1` through the request's `Sql`. v3's `databaseUp()` only asks for
// the connection service and catches `DatabaseUnavailable`; a Worker has no connection to fail before
// it speaks, so the cheapest statement that must reach the driver is what stands in for it. Only the
// class goes to the log (`logServerError`), never the text into the body — v3's `error_log()` line.

import { APP_VERSION } from "../platform/version";
import type { Ctx } from "./filters";
import { logServerError } from "./server-error";

/** v3's body: `json_encode(['status' => 'ok', 'version' => Version::current()])`. */
export const HEALTH_BODY = (): string => JSON.stringify({ status: "ok", version: APP_VERSION });

/** `HealthController::health()`: the document, or the bodiless 500 `databaseDown()` answers. */
export const healthHandler = async (ctx: Ctx): Promise<Response> => {
	const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
	try {
		await ctx.session.sql.all({ sql: "SELECT 1 AS up" });
	} catch (error) {
		logServerError("health", error);
		return new Response(null, { status: 500, headers });
	}
	return new Response(HEALTH_BODY(), { status: 200, headers });
};
