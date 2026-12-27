# Run the Worker locally

Install Node 22.12+ and npm, then from the repository root:

```sh
npm ci
npm ci --prefix v4
npm run worker:dry-run
npm run dev
```

Use the loopback address printed by Wrangler. The local bindings in `v4/local.jsonc` are public fixtures. Never publish that configuration or attach production data. The first request initializes the local D1 schema and seeds the installation. Local state persists under `v4/.wrangler/`.

See [Worker operations](deployment-and-operations.md) and [CI](ci.md). No PHP, database service or container runtime is needed.
