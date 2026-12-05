// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The filter chain's filters (plan §5 S0.5): each one a named object, run in `chain.ts`'s order.
//
// Every filter here is a *decision*, ported from its PHP counterpart in `modules/Core/Filters/` and
// `modules/Auth/Filters/` where phase 0 has what the decision needs. Where phase 0 does not — a
// session store, a CSRF token, a consent cookie, the hosted operator console — the filter either
// fails closed (refuses the request) or is listed in `DEFERRED` with the reason, and the request goes
// on to be refused by a filter that *can* decide. Nothing here quietly allows a request whose
// precondition it cannot evaluate:
//
//   session       no session store yet, so it records "no identity" — and `permission` refuses every
//                 route that needs one. It never invents a user.
//   sessioncsrf   real since S1.3: the token lives in the session, the body is parsed before the
//                 chain, and a request without the token answers v3's 419.
//   apicsrf      /api's own CSRF rule (`ApiCsrf`): same-origin (or an allowed CORS origin), a JSON
//                body type, and the token in X-CSRF-Token — real since S1.4.
//   consent      the cookie contract arrives with sessions (P1); the writes it would refuse are
//                 refused by `permission` (401) and `sessioncsrf` (419) or `apicsrf` (403) first.
//   formfields   real since S1.7: a write that sends a field as a list it does not take answers v3's
//                 422 (`FormFields`), for pages and for a client that wants JSON.
//   harness      an environment mark in the PHP process; there is nothing to read in a Worker.
//   requestcleanup, opsbackup, opsaccounts  nothing of theirs exists in phase 0 (no uploads, no hosted
//                 operator console), and the /internal paths they own answer 501 rather than pass.
//
// The refusals answer problem+json with the PHP app's header set for their path — see `problem.ts`.

import { type Actor, refusal as permissionRefusal, SIGN_IN } from "../auth/permission";
import { bodyClasses } from "../html/menu";
import type { PageSettings } from "../html/page";
import { errorPage } from "../html/views";
import { CONSENT_CODE, CONSENT_MESSAGE, CONSENT_STATUS, consentNeeded } from "../session/consent";
import { CSRF_MESSAGE, CSRF_STATUS, csrfApplies, csrfPasses } from "../session/csrf";
import type { SessionRequest } from "../session/request";
import type { Identity } from "../session/store";
import type { UndoBar } from "../undo/tokens";
import { FORM_FIELDS_STATUS, type FormPost, invalidListField, listFieldMessage } from "./form";
import { apiHeaders, html, isApi, PAGE_HEADERS, problem } from "./problem";
import type { RouteRow } from "./route-table";

/** What the filters decide on: the request, the resolved route, and what earlier filters set. */
export interface Ctx {
	readonly request: Request;
	readonly url: URL;
	/** The verb as sent. */
	readonly rawMethod: string;
	/** The effective verb: `headasget` turns HEAD into GET. */
	method: string;
	/** The request path as sent, with a leading slash. */
	readonly path: string;
	/** The route this request dispatches on, if any (never the /api catch-all). */
	readonly route: RouteRow | null;
	/** The /api catch-all, when the path is under /api and nothing else matched. */
	readonly catchAll: RouteRow | null;
	/** The verbs this path takes, for a 405's `Allow`. */
	readonly allow: readonly string[];
	readonly config: {
		/** `PUBLIC_URL`, trailing slash removed; empty in a fresh install. */
		readonly publicUrl: string;
		/** Whether the public URL is https — the API's HSTS decision. */
		readonly https: boolean;
		readonly hosted: boolean;
		readonly maxUploadMb: number;
		/** The shell's values, for the error pages a page-path refusal renders (S1.1). */
		readonly page: PageSettings;
		readonly login: {
			readonly registrationOpen: boolean;
			readonly guestBrowsing: boolean;
		};
		/** `SettingsService::signInEnabled()`: `/login` redirects rather than renders when it is off. */
		readonly signInEnabled: boolean;
		readonly signInDeadlineMs?: number;
		/** `uploads.restore_keep_backups`: the `keep` `GET /api/v1/backups` answers (S1, D210). */
		readonly restoreKeepBackups?: number;
		/** `uploads.restore_chunk_kb` (S3a, D218): the chunk a restore upload asks a client to send. */
		readonly restoreChunkKb?: number;
		/** `uploads.restore_max_mb` (S3a): the largest backup a restore upload accepts. */
		readonly restoreMaxMb?: number;
		/** `uploads.restore_max_uploads` (S3a): how many restore uploads may be open at once. */
		readonly restoreMaxUploads?: number;
		/** `APOTHEKE_CLOCK` (S5a): the seam that pins "today" for `export.csv`'s filename. */
		readonly appClock?: string | undefined;
		/** The store `/media/...` reads (S2.2a): unset in production, `MemoryBlobs` in a spec. */
		readonly mediaBlobs?: import("../platform/blobs").Blobs | undefined;
	};
	/** Set by `publicbase`: the origin the app thinks it is served from. */
	baseUrl: string;
	/**
	 * The session this request carries, loaded before the chain (`index.ts`): the filters cannot do
	 * I/O, so the round trips happen at the edge and every decision below is taken on the result.
	 */
	readonly session: SessionRequest;
	/** Set by `session`: the account this request is signed in as, or null. */
	identity: Identity | null;
	/**
	 * The account a *permission* check sees (`src/auth/permission.ts`): the session's role and what
	 * the roles table allows it, or v3's anonymous admin while sign-in is off, or nobody. Resolved
	 * once before the chain, because a filter cannot await and this is a database read.
	 */
	actor: Actor | null;
	/**
	 * The form fields this request carries, read once before the chain (`src/http/form.ts`), because
	 * `sessioncsrf` is a filter and a filter cannot await. Empty for a safe method.
	 */
	post: FormPost;
	/**
	 * The files a multipart body carried, by field name (S6b.3): the router parses the body once, for
	 * `sessioncsrf`, so this is where an upload lands rather than a second `formData()` in the handler.
	 */
	readonly files: Map<string, File>;
	/** Filter names in the order they ran — the order test reads this. */
	readonly trace: string[];
	/** Filters that declared themselves deferred on this request. */
	readonly deferred: Set<string>;
	/**
	 * `Page::undoBar()`'s data for this request's `?undo=` token, or `null`. Resolved once, before the
	 * chain, and only when the query carries the parameter — v3's layout closure reads
	 * `$_GET['undo']` lazily, so a request without it never reads `undo_tokens` either.
	 */
	undoBar: UndoBar | null;
}

export interface Filter {
	/** Returns a refusal, or null to continue. A refusal skips every later filter and the handler. */
	readonly before?: (ctx: Ctx) => Response | null;
	/** Rewrites a response every request gets, routed or not. */
	readonly after?: (ctx: Ctx, response: Response) => Response;
	/** Why this filter does not do its PHP work in phase 0, and what closes the gap. */
	readonly deferred?: string;
}

const SAFE_METHODS: readonly string[] = ["GET", "HEAD", "OPTIONS"];

const isSafe = (method: string): boolean => SAFE_METHODS.includes(method.toUpperCase());

const contentLength = (request: Request): number => {
	const raw = request.headers.get("content-length");
	const value = raw === null ? 0 : Number.parseInt(raw, 10);
	return Number.isFinite(value) && value > 0 ? value : 0;
};

/* ------------------------------------------------------------------------------------------------
 * Host (HostFilter): IP literals, localhost and *.localhost always pass; anything else must be
 * PUBLIC_URL's host. `ALLOWED_HOSTS` is not in v4's environment contract (§11), so it is not read
 * here — the walkthrough documents that limit.
 * ---------------------------------------------------------------------------------------------- */

/** Legacy `request_host_refuse()`, verbatim; it never repeats the name that was sent. */
export const HOST_REFUSAL =
	"Unknown host name. Open the app by its address, or add this name to ALLOWED_HOSTS (or PUBLIC_URL).\n";

const HOST_NAME = /^([a-z0-9_.-]+)(?::(\d{1,5}))?$/;
const HOST_LITERAL = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/;

const validPort = (port: string | undefined): boolean =>
	port === undefined || (Number(port) >= 1 && Number(port) <= 65535);

/** The host name of a `Host` header (port dropped), or null when it is not `name[:port]`. */
export const splitHost = (header: string): string | null => {
	const value = header.trim().toLowerCase();
	if (value === "") {
		return null;
	}
	const literal = HOST_LITERAL.exec(value);
	if (literal !== null) {
		const name = literal[1];
		if (name === undefined || !name.includes(":") || !validPort(literal[2]) || !/^[0-9a-f:.]+$/.test(name)) {
			return null;
		}
		return name;
	}
	const match = HOST_NAME.exec(value);
	const raw = match?.[1];
	if (raw === undefined || !validPort(match?.[2])) {
		return null;
	}
	const name = raw.replace(/\.+$/, "");
	if (name === "" || name.startsWith(".") || name.startsWith("-") || name.includes("..")) {
		return null;
	}
	return name;
};

const isIpv4 = (name: string): boolean =>
	/^\d{1,3}(?:\.\d{1,3}){3}$/.test(name) && name.split(".").every((part) => Number(part) <= 255);

const publicUrlHost = (publicUrl: string): string | null => {
	if (publicUrl === "") {
		return null;
	}
	try {
		const host = new URL(publicUrl).hostname.toLowerCase();
		return host.replace(/^\[|\]$/g, "");
	} catch {
		return null;
	}
};

const hostAllowed = (hostHeader: string, publicUrl: string): boolean => {
	const name = splitHost(hostHeader);
	if (name === null) {
		return false;
	}
	if (isIpv4(name) || name.includes(":")) {
		return true;
	}
	if (name === "localhost" || name.endsWith(".localhost")) {
		return true;
	}
	const configured = publicUrlHost(publicUrl);
	return configured !== null && name === configured;
};

const hostcheck: Filter = {
	before: (ctx) => {
		const host = ctx.request.headers.get("host") ?? ctx.url.host;
		if (hostAllowed(host, ctx.config.publicUrl)) {
			return null;
		}
		return new Response(HOST_REFUSAL, {
			status: 421,
			headers: { ...PAGE_HEADERS, "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" },
		});
	},
};

/* ------------------------------------------------------------------------------------------------
 * The rest of the before chain
 * ---------------------------------------------------------------------------------------------- */

/**
 * The hosted operator console (C2) answers `POST /internal/…` before every other filter. Phase 0 has
 * no console, so the paths it owns refuse instead of falling through to a route that does not exist.
 */
const operatorConsole = (owns: string, note: string): Filter => ({
	before: (ctx) => {
		const path = ctx.path.replace(/^\/+/, "").toLowerCase();
		if (path !== "internal" && !path.startsWith("internal/")) {
			return null;
		}
		return problem(
			ctx.path,
			ctx.config.https,
			501,
			"route.not_implemented",
			`${owns} is the hosted operator console (C2), which phase 0 does not have; ${note}`,
		);
	},
	deferred: "the hosted operator console is C2; the paths it owns answer 501 rather than pass",
});

const headasget: Filter = {
	before: (ctx) => {
		if (ctx.method === "HEAD") {
			ctx.method = "GET";
		}
		return null;
	},
};

const originalsguard: Filter = {
	before: (ctx) => {
		let path = ctx.path;
		try {
			path = decodeURIComponent(path);
		} catch {
			// A malformed escape cannot spell /originals/ in any case the guard would miss.
		}
		if (!/(?:^|\/)originals(?:\/|$)/i.test(path)) {
			return null;
		}
		// No security headers on purpose: v3 answers this before them (OriginalsGuardFilter).
		return new Response("Not found", {
			status: 404,
			headers: { "Content-Type": "text/plain; charset=UTF-8" },
		});
	},
};

const publicbase: Filter = {
	before: (ctx) => {
		ctx.baseUrl = ctx.config.publicUrl === "" ? `${ctx.url.protocol}//${ctx.url.host}` : ctx.config.publicUrl;
		return null;
	},
};

const api: Filter = {
	before: (ctx) => {
		// A CORS preflight is answered before the session and permission filters, as ApiFilter does.
		if (!isApi(ctx.path) || ctx.method !== "OPTIONS") {
			return null;
		}
		return new Response(null, { status: 204 });
	},
	after: (ctx, response) => {
		if (!isApi(ctx.path)) {
			return response;
		}
		const headers = new Headers(response.headers);
		headers.delete("X-Frame-Options"); // the HTML set's; frame-ancestors covers it
		for (const [name, value] of Object.entries(apiHeaders(ctx.config.https))) {
			headers.set(name, value);
		}
		// No CORS headers: `CORS_ALLOWED_ORIGINS` is not in v4's environment contract (§11), so the
		// list is empty and the PHP side sends none either — the self-hosted default.
		return new Response(response.body, { status: response.status, headers });
	},
	deferred: "CORS_ALLOWED_ORIGINS is not in v4's env contract; the list is empty as it is by default",
};

/**
 * `RouteMethodFilter`: the verbs a 405 lists, with `HEAD` spliced in after `GET` exactly once. The
 * table carries explicit `HEAD` rows (the PHP side declares them), and the filter's own list does
 * not — it inserts one — so both inputs must land on the same header.
 */
const allowHeader = (allow: readonly string[]): string => {
	const verbs = allow.filter((verb) => verb !== "HEAD");
	const at = verbs.indexOf("GET");
	return (at === -1 ? verbs : [...verbs.slice(0, at + 1), "HEAD", ...verbs.slice(at + 1)]).join(", ");
};

/** `WantsJson`: a fetch (`X-Requested-With: fetch`) or an `Accept` that names JSON. */
const wantsJson = (request: Request): boolean =>
	request.headers.get("x-requested-with") === "fetch" ||
	(request.headers.get("accept") ?? "").includes("application/json");

/**
 * CI4's error response for a page path, as the PHP app sends it: `Cache-Control: no-store,
 * max-age=0, no-cache` on top of the page header set, which a before-filter refusal must carry
 * itself because the globals after filters do not run for it.
 */
const ERROR_PAGE_CACHE: Readonly<Record<string, string>> = {
	"Cache-Control": "no-store, max-age=0, no-cache",
};

/**
 * `Services::errorPage()->html($status, $message)`: the app's error page, with the page headers.
 *
 * The shell is the REQUEST's, not the static config's: the 419 arm below has always built it from
 * the session (`csrf`, `consent`), and v3's error page prints the session's token in its meta tag
 * (`php-filters.json`, `createViewer`). Until S2.2c this arm passed `ctx.config.page`, whose `csrf`
 * is `""`, so every refusal page carried an empty token — invisible until a capture compared one.
 */
const pageError = (
	ctx: Ctx,
	status: number,
	message: string,
	extra: Readonly<Record<string, string>>,
	cache: Readonly<Record<string, string>>,
): Response =>
	html(
		errorPage(
			{
				...ctx.config.page,
				csrf: ctx.session.csrf,
				consent: ctx.session.consent,
				requestUri: ctx.path,
				// v3's error page is the app's page, so it carries the viewer's body classes too
				// (`php-filters.json`, `createViewer`: `role-viewer no-create …`).
				bodyClasses:
					ctx.actor === null
						? ""
						: bodyClasses({
								username: ctx.actor.username,
								role: ctx.actor.role,
								roleName: ctx.actor.roleName,
								guest: ctx.actor.guest,
								anon: ctx.actor.anon,
								allows: (key: string) => ctx.actor !== null && ctx.actor.perms.includes(key),
							}),
			},
			message,
		),
		status,
		{ ...cache, ...extra },
	);

/**
 * `json_out()`: v3's refusal for a client that wants JSON (`WantsJson`) — `{"ok":false,"error":…}`
 * at the refusal's status, `application/json; charset=utf-8` and exactly `no-store`. Not
 * problem+json: problem+json is `/api`'s shape (`ApiResponse::problem()`), and a page-path fetch
 * gets this legacy body from `CsrfFilter`, `SameOriginFilter`, `PostTooLargeFilter` and
 * `PermissionCheck`, each of which sets the page headers itself because a before-filter refusal
 * skips the globals.
 */
const refusalJson = (status: number, error: string): Response =>
	new Response(JSON.stringify({ ok: false, error }), {
		status,
		headers: {
			...PAGE_HEADERS,
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});

const routemethod: Filter = {
	before: (ctx) => {
		if (ctx.route !== null) {
			return null;
		}
		// A doubled slash is not /api to the api filter; under /api it is the JSON 404 as well.
		const collapsed = ctx.path.replace(/\/{2,}/g, "/");
		if (isApi(collapsed) && ctx.path.includes("//")) {
			return problem(ctx.path, ctx.config.https, 404, "not_found", "No such API endpoint.");
		}
		if (ctx.allow.length > 0) {
			if (isApi(collapsed)) {
				return problem(
					ctx.path,
					ctx.config.https,
					405,
					"method_not_allowed",
					"This endpoint does not take this method.",
					{ extra: { Allow: allowHeader(ctx.allow) } },
				);
			}
			// A page path: v3's error page, or legacy JSON for a fetch (`RouteMethodFilter::notAllowed`).
			const allow = allowHeader(ctx.allow);
			if (wantsJson(ctx.request)) {
				return new Response(JSON.stringify({ ok: false, error: "Method not allowed" }), {
					status: 405,
					headers: {
						...PAGE_HEADERS,
						"Content-Type": "application/json; charset=utf-8",
						"Cache-Control": "no-store",
						Allow: allow,
					},
				});
			}
			return pageError(
				ctx,
				405,
				"This page does not take this kind of request.",
				{ Allow: allow },
				ERROR_PAGE_CACHE,
			);
		}
		if (isApi(collapsed)) {
			return problem(ctx.path, ctx.config.https, 404, "not_found", "No such API endpoint.");
		}
		// `PlainHandler`: an unknown page is 404 "Page not found." on the app's own error page.
		return pageError(ctx, 404, "Page not found.", {}, ERROR_PAGE_CACHE);
	},
};

const posttoolarge: Filter = {
	before: (ctx) => {
		const limit = ctx.config.maxUploadMb * 1024 * 1024;
		if (contentLength(ctx.request) <= limit) {
			return null;
		}
		const message = `Upload too large (max ${ctx.config.maxUploadMb} MB).`;
		// `/api` reads a JSON body and goes by the declared length (API plan §2.3): problem+json.
		if (isApi(ctx.path)) {
			return problem(ctx.path, ctx.config.https, 413, "upload.too_large", message);
		}
		// A page path answers as v3 does (`PostTooLargeFilter::before()`): legacy JSON for a fetch,
		// the app's error page otherwise (D136).
		if (wantsJson(ctx.request)) {
			return refusalJson(413, message);
		}
		return pageError(ctx, 413, message, {}, ERROR_PAGE_CACHE);
	},
};

/**
 * `SessionCookie::before()`: the session this request carries, or none. The row is loaded before the
 * chain — a filter cannot await, and the load is a database round trip — so the decision here is the
 * one the filter owns: who this request is, and nothing invented when the answer is nobody.
 */
const session: Filter = {
	before: (ctx) => {
		ctx.identity = ctx.session.identity;
		return null;
	},
};

/** `SameOrigin::ownOrigins()`: this request's own origin, and PUBLIC_URL's when set. */
const ownOrigins = (ctx: Ctx): readonly string[] => {
	const origins = [`${ctx.url.protocol}//${ctx.url.host}`];
	if (ctx.config.publicUrl !== "") {
		try {
			const url = new URL(ctx.config.publicUrl);
			origins.push(`${url.protocol}//${url.host}`);
		} catch {
			// A malformed PUBLIC_URL fails at boot, not here.
		}
	}
	return origins.map((origin) => origin.toLowerCase().replace(/\/+$/, ""));
};

/**
 * `SameOrigin::normalise()`: lower case, no trailing `/`, and one trailing dot of the host dropped
 * (`example.test.` is `example.test`). The page's own check lower-cases the header and stops there,
 * which is why this lives beside it rather than inside it.
 */
const normaliseOrigin = (origin: string): string =>
	origin
		.trim()
		.toLowerCase()
		.replace(/\/+$/, "")
		.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/:[\]]+)\.(:\d+)?$/, "$1$2");

/** The origin of a `Referer`, or "" when there is none. */
const refererOrigin = (referer: string): string => {
	if (referer.trim() === "") {
		return "";
	}
	try {
		const url = new URL(referer.trim());
		return url.protocol === "http:" || url.protocol === "https:"
			? `${url.protocol}//${url.host}`.toLowerCase()
			: "";
	} catch {
		return "";
	}
};

/** `SameOrigin::MESSAGE`: the 403's text in both of its shapes. */
const ORIGIN_REFUSED =
	"This request came from another site and was refused. Open the app directly and try again.";

const sameorigin: Filter = {
	before: (ctx) => {
		if (isSafe(ctx.method) || isApi(ctx.path)) {
			return null;
		}
		const site = (ctx.request.headers.get("sec-fetch-site") ?? "").trim().toLowerCase();
		let origin = (ctx.request.headers.get("origin") ?? "").trim().toLowerCase().replace(/\/+$/, "");
		if (site !== "") {
			if (site === "same-origin" || site === "none") {
				return null;
			}
		} else {
			if (origin === "") {
				origin = refererOrigin(ctx.request.headers.get("referer") ?? "");
				if (origin === "") {
					return null; // curl, scripts, old clients: the CSRF token decides, as in v3
				}
			}
			if (ownOrigins(ctx).includes(origin)) {
				return null;
			}
		}
		// A page path answers as v3 does (`SameOriginFilter::before()`): legacy JSON for a fetch,
		// the app's error page otherwise (D136). `/api` never reaches here — the filter passes it, as
		// v3's does, and `apicsrf` owns the Origin check on that side.
		if (wantsJson(ctx.request)) {
			return refusalJson(403, ORIGIN_REFUSED);
		}
		return pageError(ctx, 403, ORIGIN_REFUSED, {}, ERROR_PAGE_CACHE);
	},
};

/** `Permissions::NONE` and the API's `public`: both answer before a permission check. */
const NO_PERMISSION: readonly string[] = ["none", "public"];

/**
 * `PermissionCheck::refusal()`'s answers, as `PermissionFilter` writes them: problem+json under
 * `/api`, legacy JSON for a fetch, and for a page either 303 to `/login` (nobody) or v3's 403 page.
 */
const permissionRefused = (ctx: Ctx, verdict: string): Response => {
	if (isApi(ctx.path)) {
		return verdict === SIGN_IN
			? problem(ctx.path, ctx.config.https, 401, "auth.required", "Sign in first.")
			: problem(ctx.path, ctx.config.https, 403, "permission.denied", verdict);
	}
	const json = wantsJson(ctx.request);
	if (verdict === SIGN_IN) {
		if (json) {
			return new Response(JSON.stringify({ ok: false, error: "Not signed in", redirect: "/login" }), {
				status: 401,
				headers: {
					...PAGE_HEADERS,
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
				},
			});
		}
		// v3's exception: media is fetched by the page, so it answers 401 with no body and no redirect.
		// The cache header is CI4's own for a 401 and is in the capture
		// (`test/fixtures/php-media.json`, the `signedOut` answer): v3 sends it, this arm did not.
		//
		// No `Content-Type` at all, which is the same capture's other half: v3 drops it for this answer
		// (`MediaController.php:30`), and a header sent with an empty value is still a header. The
		// both-directions comparison in `test/http/media.spec.ts` names it (D406/D408).
		if (ctx.path.startsWith("/media/")) {
			return new Response(null, {
				status: 401,
				headers: {
					...PAGE_HEADERS,
					"Cache-Control": "no-store, max-age=0, no-cache",
				},
			});
		}
		// Since S1.1 there is a `/login` to send them to, so v3's answer is the real one again.
		//
		// `Content-Type: text/html; charset=UTF-8` is CI4's own default on a 303 and is in the capture
		// (`php-filters.json`, `filtersSignedOut`): v3 sends it, this arm did not until S2.2c, and a
		// 303 with no body is exactly where a missing type is invisible until someone compares headers.
		return new Response(null, {
			status: 303,
			headers: {
				...PAGE_HEADERS,
				"Content-Type": "text/html; charset=UTF-8",
				Location: "/login",
				"Cache-Control": "no-store, max-age=0, no-cache",
			},
		});
	}
	if (json) {
		return refusalJson(403, verdict);
	}
	return pageError(ctx, 403, verdict, {}, ERROR_PAGE_CACHE);
};

/**
 * `RoutePermission::need()`'s one post-dependent rule (`:97-102`): `POST /save` is `create` for a NEW
 * item and `edit` for an existing one, read from the posted `id` through PHP's `(int)` cast — an
 * empty array is 0, a one-member array is 1. The route table records `create` (the route's own
 * option, `app/Config/Routes.php:84`), so this is the half the table cannot hold, and the capture
 * proves it: a role with `create` and not `edit` is refused (`php-save.json:saveMakerEdits`, 403).
 */
const routeNeed = (ctx: Ctx): string | null => {
	const need = ctx.route?.permission ?? null;
	if (need !== "create" || ctx.route?.path !== "save") {
		return need;
	}
	const all = ctx.post.all("id");
	// `id[]=5` is a one-member array to PHP, so `(int)` reads 1 and an existing item is edited (D464).
	const id = all.length > 1 || ctx.post.bracketed().includes("id") ? 1 : Number.parseInt(all[0] ?? "", 10);
	return (Number.isNaN(id) ? 0 : id) > 0 ? "edit" : "create";
};

const permission: Filter = {
	before: (ctx) => {
		if (ctx.route === null) {
			return null;
		}
		const need = routeNeed(ctx);
		if (need === null) {
			// `PermissionFilter` refuses a route without the option to everyone (fail closed).
			return problem(
				ctx.path,
				ctx.config.https,
				403,
				"permission.denied",
				"This route has no permission recorded.",
			);
		}
		if (NO_PERMISSION.includes(need)) {
			return null;
		}
		// S1.3: the role's own permissions decide (`PermissionCheck`), not the phase-0 401. The actor
		// was resolved before the chain; a read that failed left it null, which refuses here.
		const verdict = permissionRefusal(ctx.actor, need);
		return verdict === null ? null : permissionRefused(ctx, verdict);
	},
};

/**
 * `CsrfFilter` (S1.3): every non-safe method carries the session's token in `csrf` or
 * `X-CSRF-Token`, and a request without it answers v3's 419 — the error page for a page, and
 * `{"ok":false,"error":"Your session expired."}` for a client that wants JSON. The token itself is in
 * the session, so this reads `ctx.session.csrf` and the body the router parsed before the chain.
 */
const sessioncsrf: Filter = {
	before: (ctx) => {
		if (isSafe(ctx.request.method)) {
			return null;
		}
		if (csrfPasses(ctx.session.csrf, ctx.post, ctx.request.headers.get("x-csrf-token"))) {
			return null;
		}
		if (wantsJson(ctx.request)) {
			return refusalJson(CSRF_STATUS, "Your session expired.");
		}
		// CI4's session cache limiter is what a refusal inherits: `no-store, max-age=0, no-cache`, the
		// same triple `ERROR_PAGE_CACHE` carries for the permission refusals. v4 answered a bare
		// `no-store` here until S1.9 and the divergence was named (D136/D431); the theme capture put
		// the triple beside a 419 and it is closed now rather than restated.
		return html(
			errorPage(
				{ ...ctx.config.page, csrf: ctx.session.csrf, consent: ctx.session.consent, requestUri: ctx.path },
				CSRF_MESSAGE,
			),
			CSRF_STATUS,
			ERROR_PAGE_CACHE,
		);
	},
};

/**
 * `FormFieldsFilter`: a write that sends a field as a list the app's forms never send as one is a 422
 * — the error page, or `{"ok":false,"error":…}` for a client that wants JSON. It is a validation
 * rule, not an access decision: `permission` and `sessioncsrf` have already refused the writes they
 * own, which is the order `$globals['before']` runs in. Safe methods take lists (`GET` filters do),
 * and `/api` is excepted because it reads JSON and validates it itself.
 */
const formfields: Filter = {
	before: (ctx) => {
		if (isSafe(ctx.request.method)) {
			return null;
		}
		const field = invalidListField(ctx.post);
		if (field === null) {
			return null;
		}
		const message = listFieldMessage(field);
		if (wantsJson(ctx.request)) {
			return refusalJson(FORM_FIELDS_STATUS, message);
		}
		// The same triple as the 419: this refusal happens after the session's limiter ran, and the
		// capture (`php-theme.json:themeArray`) is the answer that says so.
		return html(
			errorPage(
				{ ...ctx.config.page, csrf: ctx.session.csrf, consent: ctx.session.consent, requestUri: ctx.path },
				message,
			),
			FORM_FIELDS_STATUS,
			ERROR_PAGE_CACHE,
		);
	},
};

/**
 * `ApiCsrf::DETAIL`: one sentence for every refusal on this surface, as v3 sends it.
 */
export const API_CSRF_DETAIL = "The request was refused: reload and try again.";

/** `ApiCsrf::refusal()`, with the body-type half v3 answers as 415. */
const apiCsrfRefusal = (ctx: Ctx): Response | null => {
	const method = ctx.request.method.toUpperCase();
	if (!csrfApplies(method) || method === "OPTIONS") {
		return null;
	}
	const refuse = (): Response => problem(ctx.path, ctx.config.https, 403, "csrf.invalid", API_CSRF_DETAIL);

	// `Sec-Fetch-Site`, when the browser sends it: same-origin or same-site only.
	const site = (ctx.request.headers.get("sec-fetch-site") ?? "").trim().toLowerCase();
	if (site !== "" && site !== "same-origin" && site !== "same-site") {
		return refuse();
	}
	// `Origin` is required here (unlike the pages, where its absence leaves the token to decide):
	// it must be this request's own origin or `PUBLIC_URL`'s. `CORS_ALLOWED_ORIGINS` is not in v4's
	// environment contract (§11), so the list is empty and no third origin is allowed.
	const origin = normaliseOrigin(ctx.request.headers.get("origin") ?? "");
	if (origin === "" || !ownOrigins(ctx).includes(origin)) {
		return refuse();
	}
	// A body must be JSON, or multipart for a file: v3 answers 415 rather than 403, so a client that
	// sent a form body learns which rule it broke.
	const type = (ctx.request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	const hasBody =
		contentLength(ctx.request) > 0 || (ctx.request.headers.get("transfer-encoding") ?? "").trim() !== "";
	if ((hasBody || type !== "") && type !== "application/json" && type !== "multipart/form-data") {
		return problem(
			ctx.path,
			ctx.config.https,
			415,
			"unsupported_media_type",
			"Send application/json, or multipart/form-data for a file upload.",
		);
	}
	// The token, from the header only: the pages' `csrf` form field does not count on this surface.
	const token = (ctx.request.headers.get("x-csrf-token") ?? "").trim();
	if (!csrfPasses(ctx.session.csrf, new Map(), token)) {
		return refuse();
	}
	return null;
};

const apicsrf: Filter = { before: apiCsrfRefusal };

/* ------------------------------------------------------------------------------------------------
 * The after chain
 * ---------------------------------------------------------------------------------------------- */

const securityheaders: Filter = {
	after: (_ctx, response) => {
		const headers = new Headers(response.headers);
		// A problem+json answer carries its own set (SecurityHeaders::after).
		if ((headers.get("content-type") ?? "").startsWith("application/problem+json")) {
			return response;
		}
		for (const [name, value] of Object.entries(PAGE_HEADERS)) {
			if (name === "Content-Security-Policy" && headers.has(name)) {
				continue; // a route that sets its own, stricter CSP keeps it (legacy brand_serve())
			}
			headers.set(name, value);
		}
		// EmptyBody::untype(): an answer with no body has no Content-Type (204, 304, every error).
		const bodyless = response.body === null || response.status === 204 || response.status === 304;
		if (bodyless && (response.status === 204 || response.status === 304 || response.status >= 400)) {
			headers.delete("Content-Type");
		}
		return new Response(response.body, { status: response.status, headers });
	},
};

const requestcleanup: Filter = {
	after: (_ctx, response) => response,
	deferred: "it frees an unfinished PHP upload's files; there are no uploads in phase 0 (P2)",
};

/**
 * `ConsentFilter` (plan §5 S1.2, D20). Without the consent cookie:
 * - a state-changing request is refused `403 consent_required` — problem+json under /api, the app's
 *   error page elsewhere (which is where the notice the user must answer is already printed);
 * - no session is loaded or started: `SessionRequest.load()` returns before it reads anything, and
 *   the only `Set-Cookie` values that survive are the consent cookie's own and a session's expiry
 *   (`SessionRequest.cookieLines()` applies `keepOnlyConsentCookies()`);
 * - an answer without `Cache-Control` gets `no-store`, because no session sent its own.
 *
 * POST /consent is exempt: it is how a browser without JavaScript answers the notice.
 */
const consent: Filter = {
	before: (ctx) => {
		if (ctx.session.consent || !consentNeeded(ctx.method) || ctx.path === "/consent") {
			return null;
		}
		if (isApi(ctx.path)) {
			return problem(ctx.path, ctx.config.https, CONSENT_STATUS, CONSENT_CODE, CONSENT_MESSAGE);
		}
		return html(errorPage(ctx.config.page, CONSENT_MESSAGE), CONSENT_STATUS);
	},
	after: (ctx, response) => {
		if (ctx.session.consent || response.headers.has("Cache-Control")) {
			return response;
		}
		const headers = new Headers(response.headers);
		headers.set("Cache-Control", "no-store");
		return new Response(response.body, { status: response.status, headers });
	},
};

/* ------------------------------------------------------------------------------------------------
 * The registry
 * ---------------------------------------------------------------------------------------------- */

export const FILTERS: Readonly<Record<string, Filter>> = {
	opsbackup: operatorConsole("POST /internal/backup", "an /internal path never falls through"),
	opsaccounts: operatorConsole(
		"POST /internal/accounts/{claim,reset-admins}",
		"an /internal path never falls through",
	),
	headasget,
	harness: {
		before: () => null,
		deferred: "APOTHEKE_HARNESS marks a PHPUnit request in the PHP process; a Worker has no such mark",
	},
	originalsguard,
	hostcheck,
	publicbase,
	api,
	routemethod,
	posttoolarge,
	consent,
	session,
	sameorigin,
	permission,
	sessioncsrf,
	formfields,
	apicsrf,
	securityheaders,
	requestcleanup,
};

/** Every filter that declares itself deferred, with the reason. The tests assert this list by name. */
export const DEFERRED: Readonly<Record<string, string>> = Object.fromEntries(
	Object.entries(FILTERS)
		.filter(([, filter]) => filter.deferred !== undefined)
		.map(([name, filter]) => [name, filter.deferred as string]),
);
