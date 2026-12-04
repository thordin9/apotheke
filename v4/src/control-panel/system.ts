// Citations (D168/D172): every `modules/` path below is read at `5d65939e^`, the last commit before
// the PHP app was retired.
//
// The System page's facts (plan §5 S2.1d-e-d, D387): `SystemInfo::rows()` `:33-61` and
// `SystemInfo::migrations()` `:110-122` (`modules/ControlPanel/SystemInfo.php`), redesigned rather
// than ported because most of v3's rows describe a runtime v4 does not have — a data directory, a
// `config.php`, `PHP_VERSION`, a database user and a password. The decided row set is D387's:
//
//   kept      `Database driver`, `Starter data on a new database`, `Database schema`
//   replaced  `Data directory` → `Storage` (d1 / sqlite / the rqlite host)
//             `Config file` → `Configuration` (Worker vars and secrets; the app cannot tell them apart)
//             `PHP` → `Runtime` (`workerd`, the compatibility date and the flags)
//   dropped   `SQLite file`, `Database`, `Database user`, `Schema`, `Database password`
//   absent    `Search engine` — there is no search subsystem before P3/P4, and a row reading "none"
//             would describe a defect rather than the state (D276)
//
// The one row this file would have to invent is `Search engine`; it is absent on purpose, and
// `test/http/settings-system.spec.ts` asserts its absence by label and by id.
//
// Every value here is read, not written: the driver comes from `loadDatabaseConfig()` — the one place
// that decides (§10), so this page cannot disagree with the connection a request actually uses — the
// starter-data flag from `loadConfig()`, and the schema from `schema_migrations`. The version and the
// compatibility date are constants (`platform/version.ts`) with a spec that ties them to `VERSION` and
// `v4/wrangler.jsonc`.

import type { ConfigVars, DatabaseVars } from "../env";
import type { SystemInfo, SystemRow } from "../html/settings-view";
import { loadConfig, loadDatabaseConfig } from "../platform/config";
import { APP_VERSION, COMPATIBILITY_DATE, COMPATIBILITY_FLAGS } from "../platform/version";

/** The vars this page reads: the database's wiring and the one config flag it prints. */
export type SystemVars = DatabaseVars & ConfigVars;

/**
 * `RQLITE_URL`'s `host:port`, never its credentials. `loadDatabaseConfig()` has already refused a URL
 * it cannot parse, so the fallback is unreachable on a booted Worker; it strips the scheme and any
 * `user:password@` anyway, because a page must never print a secret even on a path it believes dead.
 */
const rqliteHost = (url: string): string => {
	try {
		return new URL(url).host;
	} catch {
		return url
			.trim()
			.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
			.replace(/^.*@/, "");
	}
};

/**
 * `Storage`'s value and source, per driver. v3's `Data directory` row is a filesystem path; a Worker
 * has no filesystem, so the row names the storage the installation actually uses and the binding or
 * variable that names it.
 */
const storage = (mode: "d1" | "sqlite" | "rqlite", url: string): SystemRow => {
	if (mode === "d1") {
		return { label: "Storage", value: "D1 (one database per installation)", source: "binding DB" };
	}
	if (mode === "sqlite") {
		return { label: "Storage", value: "Installation Durable Object storage", source: "binding INSTALLATION" };
	}
	return { label: "Storage", value: `rqlite at ${rqliteHost(url)}`, source: "env RQLITE_URL" };
};

/**
 * `SystemInfo::rows()` `:33-61`, as D387 decides it. `applied` is `migrations()` `:110-122`: the
 * versions `schema_migrations` holds, in version order.
 *
 * The driver row's *source* is the one place this differs from `loadDatabaseConfig()`'s answer, which
 * reports the resolved mode and not how it was resolved — and "how" is what an operator reading this
 * page needs, so the fallback chain is restated here exactly as `platform/config.ts:257` has it
 * (a named driver, else rqlite when `RQLITE_URL` is set, else d1), and a case in the spec ties the two
 * together for all three modes.
 */
export const systemInfo = (vars: SystemVars, applied: readonly string[]): SystemInfo => {
	const named = (vars.DB_DRIVER ?? "").trim();
	const url = (vars.RQLITE_URL ?? "").trim();
	// The resolved mode: the loader validates the pair, so this is the connection a request uses.
	const { mode } = loadDatabaseConfig(vars);
	const source = named !== "" ? "env DB_DRIVER" : url !== "" ? "inferred from RQLITE_URL" : "default";

	return {
		version: APP_VERSION,
		rows: [
			storage(mode, url),
			{ label: "Database driver", value: mode, source },
			// `:54`: `!empty($c['seed_defaults']) ? 'yes' : 'no'`, with v3's spellings through the
			// config loader — an unreadable value reads `yes` (`config-functions.php:111`, D381).
			{
				label: "Starter data on a new database",
				value: loadConfig(vars).seedDefaults ? "yes" : "no",
				source: "env SEED_DEFAULTS",
			},
			// v3's `Config file`: there is no file to name, and the app cannot tell a var from a secret.
			{ label: "Configuration", value: "environment variables", source: "Worker vars and secrets" },
			// v3's `PHP`: the runtime, its compatibility date and what it turns on.
			{
				label: "Runtime",
				value: "workerd",
				source: `compatibility date ${COMPATIBILITY_DATE} · ${COMPATIBILITY_FLAGS.join(", ")}`,
			},
		],
		schema: applied.length === 0 ? "" : String(applied[applied.length - 1]),
		migrations: applied.length,
	};
};
