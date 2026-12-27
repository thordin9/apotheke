# Worker checks

`v4.yml` runs on pull requests to and pushes to `experimental-v4` and `main`, and the W1 verification branch. The jobs are:

- `workspace present` — require the Worker manifest and lock.
- `Typecheck, lint, unit (workerd)` — types, module boundaries, generated files, fixture hashes, ledger, citations and parity suite.
- `workerd smoke` — dry run, fail-closed production template, two local D1 installations, login, item write and backup download.
- `d1 (emulated binding, parity, workerd boot)` — D1/R2 restore alarm, parity suite with explicit historical driver skips, clean boot, migration count, FTS and DO storage checks.
- `Secret scan (working tree)` — pinned gitleaks with redaction. This is not a history scan.

`visual-v4.yml` runs `Worker browser and pixel control` on Ubuntu using Playwright and the D1 Worker. Its narrow comparator control does not replace the full unchanged-baseline acceptance matrix. Worker checks have read-only repository permissions. Neither successful CI nor merging publishes or deploys anything.

## Dependency scope

The console manifest and lock pin Vite 8.4.6 for GHSA-p4f5-76q4-ffq7. The Worker production audit excludes development tools and blocks high or critical findings. The full v4 audit also covers Wrangler, the Vitest Workers pool and Miniflare. Their transitive sharp, undici, ws and zod advisories apply to local or CI tooling, not Worker request handling. Keep local preview on loopback; do not give CI live bindings or feed untrusted input to the emulator. Track compatible toolchain upgrades separately.
