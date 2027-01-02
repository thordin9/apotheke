// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `SecurityController`'s write side (plan §5 S1.8, D474–D476): the section's settings form and its
// reset, and `/settings/password`. The page those three answer with is `securityPage()`, already
// ported (S1.3, `security-routes.ts`), so every refusal here re-renders THAT page with v3's message
// under its section — never an error page of its own.
//
// v3 at `785fc514`:
//   save()     `:57-70`  every `sectionKeys('security')` field as posted, `save()`, a 422 re-render
//                         with the per-field errors and the posted values echoed, else 303 ?done=saved
//   reset()    `:73-78`  `resetSection('security')`, 303 ?done=reset
//   password() `:81-132` three arms, and the catch that turns a refusal into the page
//
// The first two are the same two steps every other section's form takes, so they are
// `sectionSave('security')` and `sectionReset('security')` rather than a second copy (D343's reason:
// one save, one reset, one redirect helper).
//
// `password()`'s three arms:
//
//   * `mode=disable` — check the current password unless the visitor is a guest, then
//     `SignInSwitch::off()`.
//   * signed in — check the current password, `setPassword()`, then sign THIS session back in with
//     the new epoch (`keepSignIn: true`, so `session_days` does not start again) and answer ?done=pw.
//   * guest — v3 finds or creates the admin by the posted name and turns sign-in back on. Measured at
//     `785fc514`, this arm is UNREACHABLE over HTTP: the route needs the `users` permission, only the
//     `admin` role holds it, and the guest visitor's role is `guest` (with `view` alone), so the
//     permission filter answers 303 `/login` before the handler — the slice's capture records exactly
//     that answer. The arm is ported whole anyway, and unit-tested, because v3's order inside it is
//     what a later CLI reader would inherit; what is NOT claimed is a captured answer for it
//     (D448's rule, one route along).

import { POST_PAGE_CACHE_CONTROL, settingsFor, viewerOf } from "../control-panel/sections";
import type { SettingValue } from "../db/settings-schema";
import { securityPage } from "../html/security-view";
import type { Ctx } from "../http/filters";
import { html } from "../http/problem";
import { verifyPassword } from "../platform/passwords";
import { cleanLine } from "../platform/text";
import { sessionEpoch } from "../session/epoch";
import { padSignIn, startSignIn } from "../session/sign-in-pace";
import { hit, succeeded } from "../session/throttle";
import { checkCurrent } from "./account";
import { listed } from "./roles";
import { securityState } from "./security-routes";
import { pageSettings, redirectTo } from "./session-routes";
import { clientAddress, DUMMY_HASH } from "./sign-in";
import { switchOff, switchOn } from "./sign-in-switch";
import {
	accountKey,
	accountRoles,
	create,
	find,
	findByName,
	setPassword,
	USERNAME_MAX,
	UserError,
} from "./users";

/**
 * `POST /settings/security`: every `sectionKeys('security')` field as posted, then v3's all-or-none
 * save. The 422 re-renders `securityPage()` with the field messages AND the posted values echoed
 * (`securityPage($raw, $errors, null)` `:66`), which is why the state's values are overridden here
 * rather than re-read — the page must show what was typed, not what is stored.
 *
 * The page is not `sectionSave('security')`: the security section's page is `SecurityView`'s, drawn
 * by `securityPage()`, and `control-panel/pages.ts` refuses a section it does not draw. The three
 * steps are v3's; only the renderer differs.
 */
export const securitySaveHandler = async (ctx: Ctx): Promise<Response> => {
	await ctx.session.ensureToken();
	const settings = await settingsFor(ctx);
	const raw: Record<string, unknown> = {};
	for (const key of settings.schema().sectionKeys("security")) {
		raw[key] = ctx.post.all(key).at(-1) ?? "";
	}
	const errors = await settings.save(raw);
	if (Object.keys(errors).length > 0) {
		const state = await securityState(ctx);
		const echoed =
			state.fields === undefined
				? state
				: {
						...state,
						fields: state.fields.map((field) =>
							Object.hasOwn(raw, field.key) ? { ...field, value: raw[field.key] as SettingValue } : field,
						),
					};
		return html(securityPage(pageSettings(ctx), echoed, errors, null, viewerOf(ctx)), 422, {
			"Cache-Control": POST_PAGE_CACHE_CONTROL,
		});
	}
	return redirectTo(ctx, "/settings/security?done=saved");
};

/** `POST /settings/security/reset`: the section's defaults, then its own toast. */
export const securityResetHandler = async (ctx: Ctx): Promise<Response> => {
	const settings = await settingsFor(ctx);
	await settings.resetSection("security");
	return redirectTo(ctx, "/settings/security?done=reset");
};

/** v3's `status(UserError)`: the code it carries, or 422 when it carries none. */
const statusOf = (error: UserError): number => (Number.isFinite(error.status) ? error.status : 422);

/**
 * `Accounts::signIn()` (`Accounts.php:57-66`) for this controller's guest arm: one password check,
 * and every failure waits to the deadline. It is `attemptSignIn()`'s verify half without the session
 * write, because v3 writes the session only after `SignInSwitch::on()` has agreed.
 */
const verifyOnly = async (
	ctx: Ctx,
	started: number,
	raw: string,
	who: string,
	password: string,
): Promise<{ readonly id: number; readonly role: string } | null> => {
	const lookup = raw.includes("\0") ? raw : who;
	const user = lookup.includes("\0") ? null : await findByName(ctx.session.sql, accountKey(lookup));
	const matches = await verifyPassword(password, user?.passwordHash ?? DUMMY_HASH);
	if (user === null || !matches) {
		// `Accounts::signIn()`'s `pace->pad($started)`: a failure answers at the deadline.
		await padSignIn(started, ctx.config.signInDeadlineMs);
		return null;
	}
	return { id: user.id, role: user.role };
};

/** `POST /settings/password`: turn sign-in off, change your own password, or turn sign-in on. */
export const passwordHandler = async (ctx: Ctx): Promise<Response> => {
	// `startSignIn()` first, before the actor is even looked at: a failed admin check answers at the
	// sign-in deadline, exactly as a failed sign-in does (`:84`).
	const started = startSignIn();
	const post = ctx.post;
	const field = (name: string): string => post.get(name) ?? "";
	const disable = field("mode") === "disable";
	const me = ctx.actor;
	const sql = ctx.session.sql;
	const address = clientAddress(ctx);
	try {
		if (disable) {
			if (me !== null && !me.guest && me.id !== null) {
				await checkCurrent(ctx, { id: me.id, username: me.username, role: me.role }, field("current"));
			}
			await switchOff(ctx);
		} else if (me !== null && !me.guest && me.id !== null) {
			// Signed in: your own password, and this session stays signed in (`keepSignIn: true`).
			await checkCurrent(ctx, { id: me.id, username: me.username, role: me.role }, field("current"));
			const epoch = await setPassword(sql, me, me.id, field("new"), field("confirm"));
			await ctx.session.signIn({ userId: me.id, authEpoch: epoch, keepSignIn: true });
		} else {
			// v3's guest arm — unreachable over HTTP (see the header). Ported whole.
			const raw = field("username");
			const cleaned = cleanLine(raw, USERNAME_MAX * 2);
			const name = cleaned !== "" ? cleaned : "admin";
			// A NUL anywhere never matches an account and never creates one (N-221): `$nul` is read
			// from the RAW name, before the trim.
			const nul = raw.includes("\0");
			const user = nul ? null : await findByName(sql, name);
			let uid: number;
			if (user !== null || nul) {
				// Limited like a sign-in, both counters, before the password is checked.
				const mine = await hit(sql, { kind: "login_address", client: address, now: ctx.session.now });
				if (!mine.ok) throw new UserError(mine.message, 429, mine.retryAfterSeconds);
				const thisName = await hit(sql, {
					kind: "login",
					client: address,
					account: name,
					now: ctx.session.now,
				});
				if (!thisName.ok) throw new UserError(thisName.message, 429, thisName.retryAfterSeconds);
				// Always one password check, whatever the name (N-304).
				const checked = await verifyOnly(ctx, started, nul ? raw : name, name, field("new"));
				if (checked === null || user === null || user.role !== "admin") {
					if (checked !== null) {
						// A right password for a non-admin waits too (L-330).
						await padSignIn(started, ctx.config.signInDeadlineMs);
					}
					throw new UserError(`Enter the password of the admin “${name}” to turn sign-in on again.`, 403);
				}
				await succeeded(sql, { client: address, account: name, now: ctx.session.now });
				uid = user.id;
			} else {
				// v3 nests `UserAdmin::create()` in `Writes::atomic()`: one account, or nothing.
				uid = await create(
					sql,
					ctx.actor ?? { role: "guest", anon: true },
					{
						username: name,
						password: field("new"),
						confirm: field("confirm"),
						role: "admin",
						roles: accountRoles((await listed(sql)).map((role) => ({ key: role.key, name: role.name }))),
					},
					ctx.session.now,
				);
			}
			await switchOn(ctx);
			const account = await find(sql, uid);
			if (account !== null) {
				await ctx.session.signIn({ userId: uid, authEpoch: await sessionEpoch(account) });
			}
		}
	} catch (error) {
		if (error instanceof UserError) {
			// v3's `page($html, $status)` copies the session's own `Cache-Control`, which is the form's
			// (`ControlPanelController`'s 422 is the same value): measured on all three refusals.
			const state = await securityState(ctx);
			return html(
				securityPage(pageSettings(ctx), state, { password: error.message }, null, viewerOf(ctx)),
				statusOf(error),
				{
					"Cache-Control": POST_PAGE_CACHE_CONTROL,
				},
			);
		}
		throw error;
	}

	return redirectTo(ctx, `/settings/security?done=${disable ? "pw-off" : "pw"}`);
};
