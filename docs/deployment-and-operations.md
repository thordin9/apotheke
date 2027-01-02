# Worker installation runbook — pre-cutover

The only supported target is one Worker per installation. Local workerd emulates Cloudflare; no application server, database daemon or background process is needed. `v4/wrangler.jsonc` is a **dry-run template**, not live resource configuration. Never publish the local `v4/local.jsonc` or reuse its credentials.

## Offline acceptance

From a clean checkout with Node 22.12+:

```sh
npm ci
npm ci --prefix v4
npm run worker:dry-run
npm --prefix v4 run visual-boot:check
bash v4/scripts/gates.sh
npm run test:e2e -- --update-snapshots=none
```

Check the bundle names `DB` (D1), `BLOBS` (R2), `IMAGES` (Cloudflare Images), `INSTALLATION` (Durable Object), and `DB_DRIVER=d1`. The dry run uploads nothing. The boot probe creates disposable local installations, logs into one, checks account and inventory pages, and rejects its session in the other. The D1 CI boot checks schema 0036, seed completion, FTS objects and absence of application tables in the DO. The historical parity suite also tests other drivers; these are not deployment options. For a signed-in admin, `/settings/autofill` answers 501 and is not a supported workflow. Verify that `/labels` renders printable QR labels. Skips are not evidence of browser coverage.

## Before any production work

Confirm Cloudflare Images is available on the target account and review transformation charges before enabling uploads. The Worker uses the IMAGES binding for display photos, thumbnails and editing. Keep the originals and their mapping keys private in R2.

1. Obtain separate release approval, an account with Workers, D1, Durable Objects and R2 enabled, capacity and data-residency review, and narrowly scoped operator credentials. No live resources are provisioned by the repository or by CI.
2. Allocate a unique Worker name, D1 database, **private dedicated R2 bucket** and Installation namespace for each installation. Never bind two installations to the same storage: the application uses `installations/default/` within its bucket and a constant DO name within its namespace. Record and verify resource IDs against the owner before boot. No shared host router or automatic tenant discovery exists.
3. In an operator-owned copy of the template beside the Worker sources replace the placeholder names and D1 UUID; set the canonical HTTPS `PUBLIC_URL`. Keep previews, workers.dev and traffic disabled. Configure unique `APP_KEY` (base64 of 32 random bytes) and `APP_PASSWORD` as Worker secrets before first boot. Escrow the key securely for restore. Never store secrets in source, logs or vars. Provision explicit quota policy before enabling hosted writes.
4. Require `/healthz` to report `d1` and `/readyz` to report schema `0036` and seed `done`. Readiness can migrate and seed: never probe an unapproved database. Verify the admin login, an inventory write, a background job via the Installation alarm, and sign-out. No external cron runner is needed. Repeat isolation checks with distinct accounts, bytes and sessions. Validate actual platform limits and alarms on an approved staging installation; local results cannot establish these.
5. Before routing traffic, take a consistent D1 export and a private R2 snapshot with writers and alarms quiesced. Retain the Worker version, binding map and key references. Restore a backup into **new isolated resources**, compare records and attachment bytes and verify login, job completion and cross-installation denial. Require upload and quota acceptance, unchanged-baseline E2E, secret scans and operator approval. Until these pass, do not cut over.

## Hosted quota provisioning (D591)

For each installation, prepare an operator-owned JSON file with `ok` set to true and a `limits` object. From `v4/`, run `node --experimental-strip-types scripts/provision-limits.mjs /path/to/policy.json`. Merge the resulting **object** into that Worker's `vars` alongside `APOTHEKE_HOSTED`. Keep the separate private bindings described above. This command only validates and prints the binding. The production template deliberately omits it and cannot boot as supplied.

Use only the keys `items`, `photos`, `users` and `import_file_bytes`. Each takes an object with optional `hard` and `soft` fields. The following illustrates the shape of one entry using a placeholder for the operator's decision.

```text
{"ok":true,"limits":{"items":{"hard":<approved integer>}}}
```

An omitted resource or a null or absent hard value in a valid policy means unlimited. Zero permits no additions. Use nonnegative safe integers for hard values. Fractional soft thresholds round up and are informational. No plan defaults are supplied. Missing or invalid hosted policy prevents boot and returns 503. Local non-hosted emulation ignores the binding.

On boot the Installation object replaces the dedicated D1 database's quota triggers atomically after migration and before seed. The seed admin needs a user slot. Keep writers and alarms quiesced across changes, restart with the new binding, and verify readiness before resuming. Never overlap versions with different policies on the same D1. A downgrade preserves existing rows and blocks inserts above the new maximum. Check the installed triggers in `sqlite_master` after a database recovery. Always boot with the destination policy.

Counts include pending accounts and all item photo rows. A failed insert rolls back its batch, including a restore's table replacement. CSV jobs retain earlier committed lines and report the rejected row. The import byte ceiling also applies to stored CSV files when resumed. Photo and attachment settings use whole MiB rounded down. The backup ZIP itself uses the separate restore limits. Validate large restores against platform execution limits on approved staging before rollout.

Run `node v4/scripts/check-hosted-quotas.mjs` from the repository root after both npm installs. It uses disposable local resources to verify readiness refusal, item and user requests, and a policy change across restarts.

## Rollback

Stop writes and background work, preserve failure evidence without secrets and remove traffic from the candidate. Revert the routing decision to the previously verified installation only if its data remains current. For incompatible schemas restore the matched D1/R2 snapshot and key references into separate resources with the prior Worker version; verify readiness, inventory, media and accounts before routing. Reconcile writes made since the snapshot first. Do not roll back code alone over changed data. The archived `v3` ref is a source recovery point, not a data rollback or an automated deploy path.
