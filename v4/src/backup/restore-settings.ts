// `Restorer`'s `$this->settings` — the dependencies of the settings import a restore performs (plan §5
// Phase 6 S3f, D523). `Restorer` was constructed with `Services::settings()`, one instance whose actor
// was `Services::currentUser()`: the request's user on the web path, and on the queued path (`spark
// jobs:work`, a CLI process with no session) whatever `CurrentUser::resolve()` answers with an empty
// `$_SESSION` — the guest while guest browsing is allowed, nobody otherwise. Either way it is not an
// admin, so the sign-in section's keys arrive in `import()`'s `ignored` list (SEC-M1) and v3 says
// nothing about them.
//
// The two call sites therefore differ in one thing only, and this is where that difference is written
// down: the request path passes the request's actor, and the queued path passes `null` — v4's `Nobody`,
// which is what a worker has. A `null` actor is not a default: `openSettings()` reads it and the
// security-section keys are ignored, exactly as v3's CLI did.

import { env } from "cloudflare:workers";
import type { Actor } from "../auth/permission";
import { listed } from "../auth/roles";
import { type Sql, utcNow } from "../db/sql";
import { loadConfig } from "../platform/config";
import { Secrets } from "../platform/secrets";
import type { SettingsDeps } from "../settings/service";

/** The factory `RestoreDependencies.settings` takes: built per restore, when one imports settings. */
export const settingsFor =
	(sql: Sql, actor: () => Actor | null) => async (): Promise<Omit<SettingsDeps, "sql">> => ({
		config: loadConfig(env),
		// `Services::settings()` took `static::settings()`'s role list from the table; the Control
		// Panel's export builds it the same way (`control-panel/export.ts`).
		roles: Object.fromEntries((await listed(sql)).map((role) => [role.key, role.name])),
		now: utcNow(),
		secrets: Secrets.create(env.APP_KEY),
		actor: actor(),
	});
