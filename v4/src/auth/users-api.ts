// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// `GET /api/v1/users`, `/api/v1/roles` and `/api/v1/security` (plan §5 Phase 2, D191): v3's
// `modules/Auth/Controllers/Api/UsersController.php:20-65`, ported. What Control Panel → Users &
// sign-in shows, for the `users` permission — read-only, because the three writes that page has are
// the page's POSTs, and this release answers 405 on them (`Allow: GET, HEAD`) from the generated
// route table, which is v3's answer too.
//
// Every answer is built field by field, which is the point of the controller's own docblock: an
// account is `id, name, role, status, created_at, last_login_at` (2.6.x stores no e-mail address), and
// the security read is the sign-in policy — so a password hash, a session epoch or any other stored
// value never reaches a client. `test/http/users-api.spec.ts` scans every answer's keys and bodies for
// exactly that.
//
// Two sources, no second implementation:
//
//   * the accounts are `users.all()` — `UserAdmin::all()`, `ORDER BY username_key, id`, which is v3's
//     "sorted by name, case-insensitive";
//   * the roles are `roles.listed()` — `RoleAdmin::all()` / `RoleRepository::listed()`, built-in rows
//     first, each with its account count. The API renames the stored `perms` to `permissions`.
//
// The security read is the one place that needs raw settings rather than `readPageData`'s derived
// decisions: v3 asks `SettingsService::get()` for each `POLICY` key, so the answer is the stored value
// and, for a key with no row, the schema's default (`SETTING_SPECS`' literal). `sign_in_enabled` is
// `SettingsService::signInEnabled()`, which `readPageData` already decided once per request and the
// router carries as `config.signInEnabled` — the same value `/login` redirects on.
//
// One delta, recorded rather than papered over: v3 validates a *stored* row on read
// (`SettingsService::values()`, `SettingsService.php:497-534` — `SettingsSchema::validate()` throws on
// an out-of-range number or an unknown role and the key falls back to its default), and v4 has no
// settings validator yet — it arrives with the Control Panel's form (P1), which validates on write as
// v3 does. So a hand-corrupted row would be echoed here where v3 answers the default. Nothing v4 can
// write today produces one: the row is seeded from `SETTING_SPECS` and this release has no settings
// write path at all. The eight methods do not cover the case either way; the delta is named so the
// validator's landing can close it deliberately.

import {
	decodeSetting,
	SECURITY_SECTION_FIELDS,
	SETTING_SPECS,
	type SettingValue,
} from "../db/settings-schema";
import type { Sql } from "../db/sql";
import type { Ctx } from "../http/filters";
import { json } from "../http/problem";
import { listed } from "./roles";
import { all as allUsers } from "./users";

/**
 * `UsersController::POLICY`: the security section's settings this API reads — the sign-in policy,
 * never a secret. The order is the answer's key order.
 */
export const POLICY: readonly string[] = [
	"auth_guest_disabled",
	"auth_register_disabled",
	"auth_register_role",
	"auth_register_approval",
	"session_days",
	"session_idle_hours",
];

/**
 * `UsersController::NOT_POLICY`: readable security-section settings left out on purpose —
 * `trust_proxy` is server set-up, not sign-in policy.
 */
export const NOT_POLICY: readonly string[] = ["trust_proxy"];

/**
 * The security section's editable keys, in the schema's order. `POLICY` and `NOT_POLICY` together are
 * this list: v3's `testThePolicyIsTheSecuritySectionsReadableKeys` asserts the same thing against
 * `SettingsSchema::sectionKeys('security')`, and the spec asserts it here against the schema itself —
 * so a new security key that lands in neither list fails until it is put in one.
 */
export const SECURITY_SECTION_KEYS: readonly string[] = SECURITY_SECTION_FIELDS.map((field) => field.key);

/** Every settings row, decoded, in one query: v3 reads six keys and v4 pays one round trip for all. */
const settingsValues = async (sql: Sql): Promise<Map<string, SettingValue>> => {
	const values = new Map<string, SettingValue>();
	for (const row of await sql.all({ sql: "SELECT name, value FROM settings" })) {
		if (typeof row.name === "string") {
			values.set(row.name, decodeSetting(typeof row.value === "string" ? row.value : null));
		}
	}
	return values;
};

/**
 * `SettingsService::get()` for a key with no row: the schema's own default. Every `POLICY` key is a
 * literal in `SETTING_SPECS` (no `cfg:` form), so this needs no configuration — and a key that grew
 * one would answer `null` here rather than guessing, which is what `settingDefault()` does with an
 * unknown key.
 */
const literalDefault = (key: string): SettingValue => {
	const spec = SETTING_SPECS.find(([name]) => name === key)?.[1];
	return spec === undefined || (typeof spec === "string" && spec.startsWith("cfg")) ? null : spec;
};

/** `UsersController::listUsers()`: every account, sorted by name. */
export const apiUsers = async (ctx: Ctx): Promise<Response> => {
	const rows = await allUsers(ctx.session.sql);
	return json(
		{
			data: rows.map((user) => ({
				id: user.id,
				name: user.username,
				role: user.role,
				status: user.status,
				created_at: user.createdAt,
				last_login_at: user.lastLoginAt,
			})),
		},
		200,
		ctx.config.https,
	);
};

/** `UsersController::listRoles()`: every role, built-in first, with its permissions and its accounts. */
export const apiRoles = async (ctx: Ctx): Promise<Response> => {
	const rows = await listed(ctx.session.sql);
	return json(
		{
			data: rows.map((role) => ({
				key: role.key,
				name: role.name,
				builtin: role.builtin,
				permissions: role.perms,
				users: role.users,
			})),
		},
		200,
		ctx.config.https,
	);
};

/** `UsersController::policy()`: whether sign-in is on, and the sign-in policy. */
export const apiSecurity = async (ctx: Ctx): Promise<Response> => {
	const values = await settingsValues(ctx.session.sql);
	const policy: Record<string, SettingValue> = {};
	for (const key of POLICY) {
		const value = values.has(key) ? values.get(key) : undefined;
		policy[key] = value === undefined ? literalDefault(key) : value;
	}
	return json({ sign_in_enabled: ctx.config.signInEnabled, policy }, 200, ctx.config.https);
};
