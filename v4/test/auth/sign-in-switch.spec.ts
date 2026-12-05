// `SignInSwitch`'s two refusals (plan §5 S1.8, D476), which the HTTP capture cannot reach: the route
// needs the `users` permission, only an `admin` account holds it, and the two states these branches
// answer in are a hosted installation (`off()`'s 422) and an actor that is not an admin (`off()`'s
// 403, after `AdminGuard::signInOff()` `:37-42`). Both are checked here, and the capture's own
// `pwGuestWrong` is the proof that the route-level answers are the permission filter's.
//
// v3's `modules/Auth/SignInSwitch.php` `:24-39`, read at `5d65939e^` (D168/D172).

import { describe, expect, it } from "vitest";
import { switchOff, switchOn } from "../../src/auth/sign-in-switch";
import type { Ctx } from "../../src/http/filters";

/** Only the three fields the refusals read; every one of them throws before a database is touched. */
const ctxWith = (hosted: boolean, actor: Ctx["actor"]): Ctx =>
	({ config: { hosted }, actor }) as unknown as Ctx;

const ADMIN: Ctx["actor"] = {
	id: 1,
	role: "admin",
	anon: false,
	guest: false,
	username: "admin",
	roleName: "Admin",
	perms: ["users"],
};
const VIEWER: Ctx["actor"] = {
	...ADMIN,
	id: 2,
	role: "viewer",
	username: "viewer",
	roleName: "Viewer",
	perms: [],
};
const GUEST: Ctx["actor"] = {
	id: null,
	role: "guest",
	anon: true,
	guest: true,
	username: "",
	roleName: "Guest",
	perms: ["view"],
};

describe("SignInSwitch", () => {
	it("keeps sign-in on for a hosted Apotheke, whatever the actor", async () => {
		await expect(switchOff(ctxWith(true, ADMIN))).rejects.toThrow("Sign-in stays on for a hosted Apotheke.");
		await expect(switchOff(ctxWith(true, VIEWER))).rejects.toThrow("Sign-in stays on for a hosted Apotheke.");
	});

	it("refuses a non-admin actor with the 403, the guest-browsing visitor included", async () => {
		// `CurrentUser::admits()`: a guest is never an admin, whatever its role carries.
		for (const actor of [VIEWER, GUEST]) {
			const refused = switchOff(ctxWith(false, actor)).catch((error: unknown) => error);
			const error = (await refused) as { message: string; status: number };
			expect(error.message).toBe("Only an admin can turn sign-in off.");
			expect(error.status).toBe(403);
		}
	});

	it("answers 422 while no admin account is active", async () => {
		// `on()`'s guard is a count of ACTIVE admins, so it is read from the rows — a stub Sql with the
		// one query it makes.
		const sql = {
			all: async () => [{ n: 0 }],
			batch: async () => undefined,
		};
		const ctx = {
			config: { hosted: false },
			actor: ADMIN,
			session: { sql, now: 0 },
			post: { get: () => undefined },
			url: new URL("http://x/settings/password"),
		} as unknown as Ctx;
		await expect(switchOn(ctx)).rejects.toThrow("Create an admin account first.");
	});
});
