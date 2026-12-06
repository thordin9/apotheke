// Citations (D168/D172): the `modules/` path below is read at `5d65939e^`, the last commit before the
// PHP app was retired.
//
// `GET|HEAD /upload/check` (plan §5 Phase 7, P7.3; D547, D548): `UploadCheckController::check()`
// `:29-60`. The probe the FrankenPHP image asks before it reads a body over 64 KiB
// (`docker/frankenphp/Caddyfile`, M-1420): 204 when the request is signed in, or when sign-in is off;
// 401 when it is not. Which permission the *upload itself* needs is the target route's business, so a
// signed-in role without `backup` still gets 204 — reproduced from v3's own mapping, where only the
// "Not signed in" refusal becomes 401 and every other `UserError` from the gate is 204.
//
// No session starts here: nothing calls `ensureToken()`, so the answer carries no `Set-Cookie` and
// the route is exactly the "ask before you read the body" probe it exists to be.
//
// For an `/api` request — the path comes in `X-Forwarded-Uri`, which `forward_auth` sets, so the
// forwarded path is what decides, not `/upload/check` — the refusal is the API's problem+json with
// the API's header set: 413 `upload.too_large` when `X-Apotheke-Body-Length` is a decimal of at most
// fifteen digits and over 64 KiB, else 401 `auth.required` (a body without a length).
//
// Two v3 branches are reproduced or named rather than assumed:
//   * the problem answers are built *for the forwarded path*, which is what makes `headersFor()` hand
//     them `ApiSecurityPolicy`'s set — v3 removes `X-Frame-Options` and sets those headers by hand,
//     and `securityheaders` skips a problem+json answer for the same reason (`filters.ts:780-785`);
//   * v3 adds `Vary: Origin` and the CORS headers when a CORS list is configured. v4 has no
//     `CORS_ALLOWED_ORIGINS` in its environment contract (§11), so the list is empty and no origin is
//     a listed one — the same deferral the `api` after-filter records.

import { resolveActor } from "../auth/permission";
import type { Ctx } from "./filters";
import { problem } from "./problem";

/** `UploadCheckController::SMALL_BODY`. */
export const SMALL_BODY = 65_536;

/** `UploadCheckController::API_DETAIL`. */
export const API_DETAIL = "A request body over 64 KiB needs a signed-in session.";

/** `X-Forwarded-Uri`'s path, as v3 builds it: the first `?`-free segment, one leading slash. */
export const forwardedPath = (header: string): string =>
	`/${(header.split("?", 1)[0] ?? "").replace(/^\/+/, "")}`;

/** `preg_match('/^[0-9]{1,15}$/')` over `X-Apotheke-Body-Length`. */
const DECLARED = /^[0-9]{1,15}$/;

/** The actor the gate would judge, resolved without starting a session (as `backupCheck` does). */
const actorOf = async (ctx: Ctx) => {
	if (ctx.actor !== null) {
		return ctx.actor;
	}
	try {
		return await resolveActor(ctx.session.sql, ctx.session.identity, {
			signInEnabled: ctx.config.signInEnabled,
			guestBrowsing: ctx.config.login.guestBrowsing,
		});
	} catch {
		return null;
	}
};

/** `UploadCheckController::check()`. */
export const uploadCheckHandler = async (ctx: Ctx): Promise<Response> => {
	// `$gate->require('backup')`, with v3's mapping: only "Not signed in" is a 401.
	const actor = await actorOf(ctx);
	const status = actor === null ? 401 : 204;
	const path = forwardedPath(ctx.request.headers.get("x-forwarded-uri") ?? "");
	if (status === 401 && (path === "/api" || path.startsWith("/api/"))) {
		const length = ctx.request.headers.get("x-apotheke-body-length") ?? "";
		if (DECLARED.test(length) && Number(length) > SMALL_BODY) {
			return problem(path, ctx.config.https, 413, "upload.too_large", API_DETAIL);
		}
		return problem(path, ctx.config.https, 401, "auth.required", "Sign in first.");
	}
	// The probe's own answer: no body, no `Content-Type` (`EmptyBody::untype()`), and the cache line
	// it sets itself. Whether this actor holds `backup` is deliberately not asked: v3's gate names it,
	// and its answer may not change the status (only "Not signed in" becomes a 401), so asking would
	// be a read whose result is discarded.
	return new Response(null, { status, headers: { "Cache-Control": "no-store" } });
};
