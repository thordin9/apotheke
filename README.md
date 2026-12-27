<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/apotheke-logo-dark.svg">
    <img src="docs/assets/apotheke-logo.svg" alt="Apotheke" width="330">
  </picture>
</p>

# Apotheke

[![Worker checks](https://github.com/thordin9/apotheke/actions/workflows/v4.yml/badge.svg)](https://github.com/thordin9/apotheke/actions/workflows/v4.yml)

Apotheke tracks inventory, locations and expiry dates. The application runs on **Cloudflare Workers** with D1, private R2 and an Installation Durable Object. This migration candidate is not production-ready. The archived v3 branch is the reference for the previous release; PHP sources and edge control-plane code here are historical parity inputs, not runnable deployment targets.

## Run locally

Use Node 22.12+ and npm. From the checkout root:

```sh
npm ci
npm ci --prefix v4
npm run worker:dry-run
npm run dev
```

Open the loopback URL printed by Wrangler. The local configuration contains public test credentials. Use only disposable data. `npm test` runs the workerd suite. See the [Worker runbook](docs/deployment-and-operations.md) for isolation, verification and rollback. A merge does not publish a release or deploy a Worker.
