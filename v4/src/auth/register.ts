// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `GET|POST /register` (plan §5 Phase 7 P7.4; D548): `SignInController::register()` `:50-83` and
// `registerPage()` `:120-133`, with `Accounts::register()` and `Accounts::registerRole()`.
//
// v3's order, kept because each step is an answer:
//   1. registration closed → the error page at 404 with v3's sentence, before anything else;
//   2. already signed in → 303 `/`;
//   3. not a POST → the page (a token is minted, which is what makes the form postable);
//   4. the page chain's own CSRF (`checkCsrf()`, a 419 from `CsrfCheck`), then
//   5. the `register` limiter (5 per hour per address), then
//   6. `Accounts::register()` — the name as SENT when it carries a NUL (v3's N-261), the cleaned name
//      otherwise; the configured role falling back to `viewer`; `pending` when approval is on;
//   7. an active account is signed in and 303s to `/?done=welcome`, a pending one to
//      `/login?registered=pending`.
//
// Every refusal re-renders the page with v3's message and the typed name, at the exception's status —
// `self::code($e, 422)`'s rule, which is why the limiter's refusal is a 429 page and not a redirect.
// The page's role name is the *configured* role's, not the one the account gets: `AuthViews::register()`
// prints `RoleRepository::name(auth_register_role)` while `Accounts::registerRole()` may fall back to
// `viewer`, and v3's asymmetry is reproduced rather than tidied.

import { POST_PAGE_CACHE_CONTROL } from "../control-panel/sections";
import { decodeSetting } from "../db/settings-schema";
import { type Sql, statement, utcNow } from "../db/sql";
import { ucfirst } from "../html/escape";
import { errorPage, registerPage } from "../html/views";
import type { Ctx } from "../http/filters";
import { formFields } from "../http/form";
import { html } from "../http/problem";
import { hashPassword } from "../platform/passwords";
import { CSRF_MESSAGE, CSRF_STATUS, csrfPasses } from "../session/csrf";
import { sessionEpoch } from "../session/epoch";
import { hit } from "../session/throttle";
import { listed, type RoleRow } from "./roles";
import { pageSettings, REDIRECT_CACHE_CONTROL, redirectTo } from "./session-routes";
import { cleanLine, clientAddress, USERNAME_MAX } from "./sign-in";
import { accountKey, findByName, PASSWORD_MIN, UserError, validName, validPassword } from "./users";

export { PASSWORD_MIN };

/** v3's sentence for a closed registration (`SignInController::register()` `:54`). */
export const CLOSED = "Registration is closed – ask an admin for an account.";

/** The two settings rows this page decides from. */
export interface RegisterSettings {
	readonly role: string;
	readonly approval: boolean;
}

/** `auth_register_role` and `auth_register_approval`, read in one query. */
export const registerSettings = async (sql: Sql): Promise<RegisterSettings> => {
	const rows = await sql.all(
		statement(
			"SELECT name, value FROM settings WHERE name IN ('auth_register_role', 'auth_register_approval')",
		),
	);
	const values = new Map<string, string | null>();
	for (const row of rows) {
		values.set(String(row.name ?? ""), typeof row.value === "string" ? row.value : null);
	}
	const role = decodeSetting(values.get("auth_register_role") ?? null);
	return {
		role: typeof role === "string" ? role : "viewer",
		approval: decodeSetting(values.get("auth_register_approval") ?? null) === true,
	};
};

/** `AuthViews::register()`'s `roleName`: `RoleRepository::name()`, whose fallback is `ucfirst()`. */
export const configuredRoleName = (roles: readonly RoleRow[], role: string): string =>
	roles.find((row) => row.key === role)?.name ?? ucfirst(role);

/**
 * `Accounts::registerRole()`: the configured key when the roles table has it and it is neither `guest`
 * nor `admin`, else `viewer` — an operator cannot hand out admin through the registration form.
 */
export const registerRole = (roles: readonly RoleRow[], configured: string): string =>
	roles.some((row) => row.key === configured) && configured !== "guest" && configured !== "admin"
		? configured
		: "viewer";

/** `Accounts::register()`: the new account's row, as its own write leaves it. */
export const registerAccount = async (
	sql: Sql,
	input: {
		readonly name: string;
		readonly password: string;
		readonly confirm: string;
		readonly role: string;
		readonly approval: boolean;
		readonly now: number;
	},
): Promise<{
	readonly id: number;
	readonly status: string;
	readonly passwordHash: string;
	readonly sessionEpoch: string;
}> => {
	// The role is resolved first, as v3 does: an unknown configured key is not an error.
	const roles = await listed(sql);
	const role = registerRole(roles, input.role);
	const name = await validName(sql, input.name);
	const password = validPassword(input.password, input.confirm);
	const hash = await hashPassword(password);
	const status = input.approval ? "pending" : "active";
	await sql.batch([
		statement(
			"INSERT INTO users (username, username_key, password_hash, role, status, created_at) VALUES (?,?,?,?,?,?)",
			[name, accountKey(name), hash, role, status, utcNow(new Date(input.now * 1000))],
		),
	]);
	const created = await findByName(sql, name);
	if (created === null || created.passwordHash !== hash) {
		throw new UserError("The account was not saved.", 503);
	}
	return {
		id: created.id,
		status: created.status,
		passwordHash: created.passwordHash,
		sessionEpoch: created.sessionEpoch,
	};
};

/**
 * The page again, with what was typed and v3's message, at the status the refusal carries.
 *
 * `cache` is v3's own line for each answer, and it differs by answer on the same box: a 200 page
 * sets `no-store` itself (`page(..., 200, true)`), a 422 renders a page that takes the session's
 * `no-store, no-cache, must-revalidate` (`POST_PAGE_CACHE_CONTROL`), and a 419 out of `checkCsrf()`
 * arrives through `PlainHandler` with the redirect set (`REDIRECT_CACHE_CONTROL`). All three are in
 * `test/fixtures/php-register.json`, captured rather than guessed.
 */
const answered = async (
	ctx: Ctx,
	settings: RegisterSettings,
	error: string | null,
	username: string,
	status = 200,
	cache = "no-store",
): Promise<Response> => {
	const roles = await listed(ctx.session.sql);
	return html(
		registerPage(pageSettings(ctx), {
			error,
			username,
			approval: settings.approval,
			roleName: configuredRoleName(roles, settings.role),
		}),
		status,
		{ "Cache-Control": cache },
	);
};

/** `SignInController::register()`. */
export const registerHandler = async (ctx: Ctx): Promise<Response> => {
	if (!ctx.config.login.registrationOpen) {
		return html(errorPage(pageSettings(ctx), CLOSED), 404);
	}
	if (ctx.identity !== null) {
		return redirectTo(ctx, "/");
	}
	const settings = await registerSettings(ctx.session.sql);
	if (ctx.method !== "POST") {
		await ctx.session.ensureToken();
		return answered(ctx, settings, null, "");
	}

	const post = await formFields(ctx.request);
	if (!csrfPasses(ctx.session.csrf, post, ctx.request.headers.get("x-csrf-token"))) {
		// `checkCsrf()` throws before the limiter, so a tokenless POST costs no attempt.
		return html(errorPage(pageSettings(ctx), CSRF_MESSAGE), CSRF_STATUS, {
			"Cache-Control": REDIRECT_CACHE_CONTROL,
		});
	}

	const raw = post.get("username") ?? "";
	const who = cleanLine(raw, USERNAME_MAX * 2);
	try {
		const tried = await hit(ctx.session.sql, {
			kind: "register",
			client: clientAddress(ctx),
			now: ctx.session.now,
		});
		if (!tried.ok) {
			throw new UserError(tried.message, 429, tried.retryAfterSeconds);
		}
		const user = await registerAccount(ctx.session.sql, {
			// A name with a NUL reaches `nameValid()` untrimmed, as v3 passes it (N-261).
			name: raw.includes("\0") ? raw : who,
			password: post.get("new") ?? "",
			confirm: post.get("confirm") ?? "",
			role: settings.role,
			approval: settings.approval,
			now: ctx.session.now,
		});
		if (user.status === "active") {
			const epoch = await sessionEpoch({
				id: user.id,
				passwordHash: user.passwordHash,
				sessionEpoch: user.sessionEpoch,
			});
			await ctx.session.signIn({ userId: user.id, authEpoch: epoch });
			return redirectTo(ctx, "/?done=welcome");
		}
		return redirectTo(ctx, "/login?registered=pending");
	} catch (error) {
		if (error instanceof UserError) {
			return answered(ctx, settings, error.message, who, error.status, POST_PAGE_CACHE_CONTROL);
		}
		throw error;
	}
};
