// Citations (D168/D172): every `modules/`, `tests/Modules` and `app/Config` path below is read at
// `5d65939e^`, the last commit before the PHP app was retired.
//
// The seed phase (plan §5 S0.3, decision 2 of the phase-0 report).
//
// The schema steps deliberately did not write configuration rows: those read configuration and, in
// one case, a password hash. They are replayed here, in one unit of work, in the order PHP applied
// them, so a fresh v4 install ends with the same rows a fresh PHP install has:
//
//   0013 settings_seed()      every settings key that is missing, with its default
//   0018's adopt path         settings.password_hash → the account "admin", then the key is cleared
//   0022 FreshInstallRoles    the editor and viewer permission lists
//   0023 settings_seed()      (autofill keys — covered by the pass above, which uses current defaults)
//   0024–0027 row writes      (their values are current defaults on a fresh install, so no-op here)
//   seed_defaults()           the sixteen starter locations and categories, when `seed_defaults` is on
//                             (PHP runs it inside the fresh migration run, `PdoMigrationRunner.php:224`)
//
// Two rules that are not obvious:
//   - The replay is gated on `fresh`. A v3.72 database already owes none of it, and 0025's
//     "force autofill_auto off" would otherwise overrule an admin's choice on every upgrade. Only
//     the idempotent half — insert the keys that are missing — runs everywhere, which is what
//     PHP's settings_seed() does at its last settings migration.
//   - A short APP_PASSWORD refuses the seed (PHP's `appPasswordProblem()`), which the readiness
//     gate turns into a 503 with the reason: louder than seeding a password nobody can type.

import type { AppConfig } from "../platform/config";
import { hashPassword } from "../platform/passwords";
import { SEED_DONE, SEED_STAMP } from "./migration-runner";
import { fold, natKey } from "./natural-key";
import { allSettingDefaults, decodeSetting, encodeSetting } from "./settings-schema";
import type { Sql, Statement } from "./sql";

/** `Accounts::PASSWORD_MIN`. */
export const PASSWORD_MIN = 8;

/** The PHP message, verbatim, so an operator sees the same line on both runtimes. */
export const appPasswordProblem = (password: string): string | null => {
	if (password.includes("\0")) {
		return "APP_PASSWORD cannot contain a null character.";
	}
	if (password === "" || (password.trim() !== "" && [...password].length >= PASSWORD_MIN)) {
		return null;
	}
	return `APP_PASSWORD is too short: use at least ${PASSWORD_MIN} characters (not only spaces), or leave it empty.`;
};

/** `FreshInstallRoles::PERMS`, in `Permissions::stored()` form. */
export const FRESH_INSTALL_ROLE_PERMS: Readonly<Record<string, readonly string[]>> = {
	editor: [
		"view",
		"create",
		"edit",
		"delete",
		"move",
		"bulk",
		"lend",
		"import",
		"export",
		"stocktake",
		"labels",
		"backup",
	],
	viewer: ["view", "export", "labels", "backup-only"],
};

/**
 * v3's starter taxonomy: `SEED_LOCATIONS` (`modules/Migrations/LegacyFunctions.php:64`),
 * `SEED_CATEGORIES` (`:67`) and the two defaults (`:70`, `:73`), in the order v3 inserts them.
 * Those constants are `define()`d inside the migration helpers, which is why they are restated
 * here rather than read: the PHP app is not present at a Worker's runtime.
 */
export const SEED_LOCATIONS = ["Box 1", "Living room", "Kitchen", "Garage", "Basement", "Attic"] as const;
export const SEED_CATEGORIES = [
	"General",
	"Tools",
	"Electronics",
	"Kitchen",
	"Documents",
	"Hobby",
	"Clothing",
	"Shoes",
	"Books",
	"Lighting",
] as const;
export const SEED_DEFAULT_LOCATION = "Box 1";
export const SEED_DEFAULT_CATEGORY = "General";

/**
 * The marker `seed_defaults()` writes (`LegacyFunctions.php:265`) and checks (`:247`): once it
 * exists, a run without `force` adds nothing, which is what keeps an upgrade from restoring the
 * rows an operator deleted. It lives in `app_settings`, next to the seed stamp — v3's `setting_set()`.
 */
export const SEEDED_DEFAULTS = "seeded_defaults";

/** One table's starter names and its default entry, in the order v3's loop visits them (`:251`). */
const STARTER_TABLES: readonly {
	readonly table: "locations" | "categories";
	readonly names: readonly string[];
	readonly byDefault: string;
}[] = [
	{ table: "locations", names: SEED_LOCATIONS, byDefault: SEED_DEFAULT_LOCATION },
	{ table: "categories", names: SEED_CATEGORIES, byDefault: SEED_DEFAULT_CATEGORY },
];

export interface StarterDataOptions {
	/**
	 * `seed_defaults($pdo, true)` — `Services::starterData()` (`app/Config/Services.php:923`), the
	 * `apotheke:seed` command's path. v4 has no CLI, so this arm is exercised by a test and by
	 * nothing else: it ignores the marker, and still skips names that already exist.
	 */
	readonly force?: boolean;
	/** The stored UTC form, from the injected clock. */
	readonly now: string;
}

export interface StarterDataRun {
	/** Rows this run inserts — v3's `$n` (`:245`). */
	readonly inserted: number;
	/**
	 * The statements that do it. They join the seed phase's own `batch()` so the phase stays one
	 * unit of work: v3 seeds inside the migration transaction (`PdoMigrationRunner.php:224-229`),
	 * and a second batch here would leave a window where the marker exists and the rows do not.
	 */
	readonly statements: readonly Statement[];
	/** True when the marker was there and `force` was not: v3 returns 0 without touching anything. */
	readonly marked: boolean;
}

/**
 * `seed_defaults()` (`modules/Migrations/LegacyFunctions.php:245-268`), read as SQL.
 *
 * Per table, v3 walks its names in `SEED` order and inserts only the ones whose folded name is not
 * there yet (`:252-259`), then marks the table's default **only when no row is default already**
 * (`:261-263`) — so an operator who made `Kitchen` the default keeps `Kitchen`, and a fresh install
 * gets `Box 1` / `General`. Finally it writes the marker (`:265`) whether or not it inserted
 * anything.
 *
 * `sort_key` is `natKey(name)` and `name_key` is `fold(name)`, exactly as v3's `db_insert()` call
 * computes them (`:258`). Both come from `db/natural-key.ts`, the same pair migration 0002 uses.
 */
export const seedStarterData = async (sql: Sql, options: StarterDataOptions): Promise<StarterDataRun> => {
	const { force = false, now } = options;
	if (!force) {
		const marker = await sql.all({
			sql: "SELECT value FROM app_settings WHERE name = ?",
			params: [SEEDED_DEFAULTS],
		});
		if (marker.length > 0) {
			return { inserted: 0, statements: [], marked: true };
		}
	}

	const statements: Statement[] = [];
	let inserted = 0;
	for (const { table, names, byDefault } of STARTER_TABLES) {
		const rows = await sql.all({ sql: `SELECT name_key, is_default FROM ${table}` });
		const have = new Set(rows.map((row) => String(row.name_key)));
		const anyDefault = rows.some((row) => Number(row.is_default) === 1);
		for (const name of names) {
			const key = fold(name);
			if (have.has(key)) {
				continue;
			}
			statements.push({
				sql: `INSERT INTO ${table} (name, name_key, sort_key, created_at) VALUES (?,?,?,?)`,
				params: [name, key, natKey(name), now],
			});
			inserted += 1;
		}
		if (!anyDefault) {
			statements.push({
				sql: `UPDATE ${table} SET is_default = 1 WHERE name_key = ?`,
				params: [fold(byDefault)],
			});
		}
	}
	statements.push({
		sql: "INSERT INTO app_settings (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
		params: [SEEDED_DEFAULTS, now],
	});

	return { inserted, statements, marked: false };
};

/** The seed refused to run; the message is shown to the operator on `/readyz`. */
export class SeedRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SeedRefusedError";
	}
}

export interface SeedOptions {
	readonly config: AppConfig;
	/** The stored UTC form, from the injected clock. */
	readonly now: string;
	/** True when `schema_migrations` was empty before this install's migration run. */
	readonly fresh: boolean;
	/** Test seam for the hash function; production uses bcryptjs. */
	readonly hash?: (plain: string) => Promise<string>;
}

export interface SeedRun {
	/** Settings keys this run inserted, in definition order. */
	readonly inserted: readonly string[];
	/** Starter locations/categories this run inserted (`seedStarterData()`), 0 on an upgrade. */
	readonly starterInserted: number;
	/** Roles whose permission list was re-applied (fresh installs only). */
	readonly rolesUpdated: readonly string[];
	/** Whether this run created the first `admin` account. */
	readonly adminCreated: boolean;
}

const ENVELOPE = (now: string): Statement => ({
	sql: "INSERT INTO _write_log (id, created_at) VALUES (?, ?)",
	params: [crypto.randomUUID(), now],
});

export const runSeeds = async (sql: Sql, options: SeedOptions): Promise<SeedRun> => {
	const { config, now, fresh } = options;

	const rows = await sql.all({ sql: "SELECT name, value FROM settings" });
	const have = new Map(rows.map((r) => [String(r.name), String(r.value ?? "")]));
	const defaults = allSettingDefaults(config);
	const missing = [...defaults.keys()].filter((key) => !have.has(key));

	const storedHash = have.has("password_hash") ? decodeSetting(have.get("password_hash") ?? null) : null;
	const passwordHash = typeof storedHash === "string" ? storedHash : "";
	if (!have.has("password_hash")) {
		const problem = appPasswordProblem(config.appPassword);
		if (problem !== null) {
			throw new SeedRefusedError(problem);
		}
	}

	// Hashing is async and the row is written from this value, so it happens before planning.
	const seededHash =
		!have.has("password_hash") && config.appPassword !== ""
			? await (options.hash ?? hashPassword)(config.appPassword)
			: "";

	const statements: Statement[] = [ENVELOPE(now)];

	for (const key of missing) {
		const value = key === "password_hash" ? seededHash : (defaults.get(key) ?? null);
		statements.push({
			sql: "INSERT INTO settings (name, value, updated_at) VALUES (?,?,?)",
			params: [key, encodeSetting(value), now],
		});
	}

	// 0018's adopt path, performed here because on a fresh v4 install that migration ran before any
	// settings row existed. On an upgrade the key is already '' and there is nothing to adopt.
	const users = await sql.all({ sql: "SELECT COUNT(*) AS n FROM users" });
	const authEnabled = have.has("auth_enabled")
		? decodeSetting(have.get("auth_enabled") ?? null) === true
		: defaults.get("auth_enabled") === true;
	const adoptable = passwordHash !== "" ? passwordHash : seededHash;
	let adminCreated = false;
	if (Number(users[0]?.n ?? 0) === 0 && authEnabled && adoptable !== "") {
		statements.push({
			sql: "INSERT INTO users (username, username_key, password_hash, role, created_at) VALUES (?,?,?,?,?)",
			params: ["admin", "admin", adoptable, "admin", now],
		});
		statements.push({
			sql: "UPDATE settings SET value = ? WHERE name = 'password_hash'",
			params: [encodeSetting("")],
		});
		adminCreated = true;
	}

	if (fresh) {
		for (const [role, perms] of Object.entries(FRESH_INSTALL_ROLE_PERMS)) {
			statements.push({
				sql: "UPDATE roles SET perms = ? WHERE role_key = ? AND builtin = 1",
				params: [JSON.stringify(perms), role],
			});
		}
	}

	// v3's starter taxonomy, inside the same batch: `PdoMigrationRunner.php:224-229` seeds when the
	// database is fresh and `seed_defaults` is on, and the marker it writes is what keeps the rows
	// from coming back after an operator deletes them. An upgrade never reaches this arm, because
	// `fresh` is false — which is also why the flag is read only here.
	let starterInserted = 0;
	if (fresh && config.seedDefaults) {
		const starter = await seedStarterData(sql, { now });
		statements.push(...starter.statements);
		starterInserted = starter.inserted;
	}

	statements.push({
		sql: "INSERT INTO app_settings (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
		params: [SEED_STAMP, SEED_DONE],
	});

	await sql.batch(statements);

	return {
		inserted: missing,
		starterInserted,
		rolesUpdated: fresh ? Object.keys(FRESH_INSTALL_ROLE_PERMS) : [],
		adminCreated,
	};
};
