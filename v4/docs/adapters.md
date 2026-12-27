# Worker platform adapters

Apotheke ships as a Cloudflare Worker. Use the [Worker runbook](../../docs/deployment-and-operations.md) for provisioning and operational checks. The retired rqlite and disk-backed container configurations are not supported deployment options.

| Adapter | File | Contract |
|---|---|---|
| `Sql` | `src/db/sql.ts`, `src/db/d1.ts` | Application data lives in D1. Reads use `all()`; atomic writes use `batch()`, not explicit `BEGIN`/`COMMIT`. |
| `Blobs` | `src/platform/blobs.ts` | Files live in a dedicated private R2 bucket. `list()` follows pagination until complete (D210). `putIf()` supports create-if-absent and ETag-conditional replacement for restore coordination (D218). |
| `Clock` | `src/platform/clock.ts` | `stamp()` returns a UTC timestamp; tests can pin the clock. |
| `Secrets` | `src/platform/secrets.ts` | Handles the stored secret format. Follow the runbook for private Worker secret bindings. |
| Config | `src/platform/config.ts` | Loads Worker configuration and supplies the settings seed defaults. |

Each installation requires a dedicated Worker, D1 database, Installation Durable Object namespace, and private R2 bucket. The internal R2 prefix is always `installations/default/`; it does **not** separate installations in a shared bucket. The Installation Durable Object coordinates boot and background alarms; it does not replace D1 as the application database.

## Liveness and readiness

- `/healthz` confirms the Worker answers and reports the configured driver (`d1`). It does not probe D1, R2, or installation readiness.
- `/readyz` checks Installation boot, which can migrate and seed D1. Probe only an approved database. A successful response reports the schema and seed completion; a failed check is not a liveness failure. Readiness does not replace the runbook's write, alarm, and restore checks.

These are Worker endpoints, not Compose health checks or container startup dependencies.
