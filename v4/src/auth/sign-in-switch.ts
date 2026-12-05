// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// `modules/Auth/SignInSwitch.php` (40 lines), ported whole: turning sign-in on needs an active admin
// account, turning it off needs an admin (never the guest-browsing visitor) and a self-hosted
// installation. Both write `auth_enabled`, which is the row `readPageData()` turns into
// `ctx.config.signInEnabled` (`src/settings.ts:126-138`) — the read `/login`, the API's
// `sign_in_enabled` and this page's own `on` all come from. A switch that wrote anywhere else would
// turn sign-in off for nobody (plan §5 S1.8, D476).
//
// Reachability, measured at `785fc514` and not assumed: both refusals below are unit-only, because
// the route needs the `users` permission and only an `admin` account holds it — a guest-browsing
// visitor (`role: 'guest'`, `anon: true`) is refused by the permission filter with 303 `/login`
// before the handler, so `AdminGuard::signInOff()`'s 403 and `on()`'s "no admin" 422 are ported and
// tested rather than captured. That is the capture's finding, recorded in the slice's report.

import { settingsFor } from "../control-panel/sections";
import type { Ctx } from "../http/filters";
import { activeAdmins, UserError } from "./users";

/**
 * `CurrentUser::admits()` (`CurrentUser.php:68-77`): an admin account, never nobody and never the
 * guest-browsing visitor, whose role is `guest` whatever the roles table says. The same rule
 * `settings/service.ts` keeps privately for the security section's store, and `jobs/api.ts` exports
 * for the job endpoints.
 */
const admits = (actor: Ctx["actor"]): boolean => actor !== null && !actor.anon && actor.role === "admin";

/** `SignInSwitch::on()`: a 422 while no admin account is active, else `auth_enabled = true`. */
export const switchOn = async (ctx: Ctx): Promise<void> => {
	if ((await activeAdmins(ctx.session.sql)) === 0) {
		throw new UserError("Create an admin account first.", 422);
	}
	await (await settingsFor(ctx)).store({ auth_enabled: true });
};

/** `SignInSwitch::off()`: a hosted install keeps sign-in on; a non-admin actor is refused 403. */
export const switchOff = async (ctx: Ctx): Promise<void> => {
	if (ctx.config.hosted) {
		throw new UserError("Sign-in stays on for a hosted Apotheke.", 422);
	}
	if (!admits(ctx.actor)) {
		throw new UserError("Only an admin can turn sign-in off.", 403);
	}
	await (await settingsFor(ctx)).store({ auth_enabled: false });
};
