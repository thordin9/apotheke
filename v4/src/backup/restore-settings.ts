// `Restorer`'s `$this->settings` — the dependencies of the settings import a restore performs (plan §5
// Phase 6 S3f, D523; S3f-a, D529). `Restorer` was constructed with `Services::settings()`, one instance
// whose actor was `Services::currentUser()`: the request's user on the web path, and on the queued path
// (`spark jobs:work`, a CLI process with no session) whatever `CurrentUser::resolve()` answers with an
// empty `$_SESSION` — the guest while guest browsing is allowed, nobody otherwise. v3 differed by
// backend, not by intent: `RestoreConfirmJob`'s docblock says a PDO database still confirms **inside
// the request**, so on self-host the admin's own session was the actor and the sign-in section's keys
// were imported; on D1 the CLI job answered nobody.
//
// v4 is the queue on every backend, so the queued path must not inherit the hosted answer. It resolves
// the requester **at run time** from the job row's `actor` (`restores-api.ts` enqueues
// `actorName(ctx)`), through the account's role as it is now — `auth/permission.ts`'s `actorNamed()`.
// An unknown account, or one that is no longer an admin, answers an actor that is not an admin, and
// `settings/service.ts:342` then ignores the sign-in section's keys exactly as v3's CLI did: the check
// only ever narrows, and there is no new sentence.
//
// The request path is unchanged and is v3's: the caller's own actor, from the session.

import { env } from "cloudflare:workers";
import type { Actor } from "../auth/permission";
import { listed } from "../auth/roles";
import { type Sql, utcNow } from "../db/sql";
import { loadConfig } from "../platform/config";
import { Secrets } from "../platform/secrets";
import type { SettingsDeps } from "../settings/service";

/** The factory `RestoreDependencies.settings` takes: built per restore, when one imports settings. */
export const settingsFor =
	(sql: Sql, actor: () => Actor | null | Promise<Actor | null>) =>
	async (): Promise<Omit<SettingsDeps, "sql">> => ({
		config: loadConfig(env),
		// `Services::settings()` took `static::settings()`'s role list from the table; the Control
		// Panel's export builds it the same way (`control-panel/export.ts`).
		roles: Object.fromEntries((await listed(sql)).map((role) => [role.key, role.name])),
		now: utcNow(),
		secrets: Secrets.create(env.APP_KEY),
		// A thunk, and awaited: the queued path resolves the account when the factory is called, which
		// is when a restore that may import settings asks for one — not when the job was wired.
		actor: await actor(),
	});
