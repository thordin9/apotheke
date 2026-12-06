# Performance sanity: v4's p95 against PHP's (P7.5)

Plan §5's Phase 7 asks for one thing here: **the list and the item detail answer within 1.5× of PHP's
p95 on the same data**. This page records the measurement, the environment it was taken in, and the
answer.

**The claim does not hold on this machine.** Measured on 2026-12-06 at `bb0ee499`, with both apps
booted here and both reading one seeded catalogue of 200 items:

| request | PHP p95 | v4 p95 | ratio |
|---|---|---|---|
| `GET /` (list, 60 cards of 200) | 12.7 ms | 68.3 ms | **5.36×** |
| `GET /item/100` (detail) | 6.8 ms | 42.3 ms | **6.18×** |

That is the result, not a draft: the threshold was not moved, the dataset was not shrunk, and the
request counts were not chosen after seeing the numbers (200 timed requests per page per side, after
20 warm-up requests, serial, one client, both sides measured in the same session).

## This is merge evidence, not a gate

The numbers are taken **once**, on one machine, because PHP leaves this branch at cutover — after the
merge there is no second side to compare with. A wall-clock ratio asserted on shared CI runners is
noise: two runs of the same build move by more than the 1.5× boundary. So **nothing in CI asserts a
duration**.

What CI keeps is the arithmetic that turns measurements into the numbers above: the percentile
function's self-test at `test/perf/percentile.spec.ts`, which pins nearest-rank (no interpolation), the
rank's off-by-one, the sort, the even-count choice at p50, the saturation at small n, and the two
refusals (empty sample, percentile outside `(0, 100]`):

- a single sample is its own p50 and p95;
- 1..100 reads p50 as 50 and p95 as 95;
- 1..20 reads p95 as 19 — nearest rank, not interpolation;
- sorts an unsorted sample before taking the rank;
- an even count takes the lower-middle value at p50;
- two samples: p95 is the larger, because the rank saturates at n;
- refuses an empty sample by name;
- refuses a percentile outside `(0, 100]`;
- summary reports the p50, the p95 and the two extremes.

The function itself is `test/perf/percentile.mjs` — one implementation, imported by both the spec and
the harness, so the number this page quotes and the number CI tests cannot drift apart.

## Running it

```sh
cd v4
PHP=/path/to/php-8.4 node scripts/p95-harness.mjs \
    --items 200 --warmup 20 --requests 200 --json /tmp/p95.json
```

The harness needs PHP 8.4 CLI with `intl`, `sqlite3` and `gd`, and `v4/node_modules` installed
(it boots v4 through the G1 seam, `tests/visual/v4-server.cjs`, which runs `wrangler dev`). It exits
non-zero when a ratio is over the threshold, and prints the numbers either way. `--keep` leaves the
temp directory (both databases) in place.

It boots **both** sides: v3 through `php -S` after its own `spark apotheke:migrate` + `apotheke:seed`,
and v4 through workerd after its own `/readyz`. It then signs in on both with the same three requests
(consent, the login page's CSRF token, the sign-in POST) and times the same two paths.

## The dataset

`scripts/p95-fixture-state.php` writes it, and it writes the *same* rows into whichever SQLite file it
is given — v3's `catalog.sqlite`, then v4's Durable Object database between two boots. One catalogue,
not two seeds:

- **200 items**, deterministic attributes (every fifth expiring, every sixth lent, every thirteenth a
  favourite, timestamps spread over the year before the frozen clock at `2026-06-15T09:00:00Z`);
- a **five-location** tree three deep (Garage › Shelf 2 › Box 10, plus Attic and Cellar) and **six
  categories**, both written by the script rather than taken from either app's seed;
- **four tags**, linked to every fourth item.

Before timing anything the harness proves the two sides agree: the script's own JSON is compared
across both databases, and the rendered list and detail pages must have **identical byte lengths**
(147,433 bytes for the list, 11,658 for the detail item at this dataset) — a mismatch stops the run
rather than producing a table.

v4 is booted twice on purpose: its storage is written by workerd while it runs, so the dataset goes in
between a boot that has run the app's migrations and the boot that serves the measurement.

## The environment

A number without its environment is not a measurement (D549), so this is what the table above was
taken in — printed by the harness on the same run:

| | |
|---|---|
| machine | Intel Xeon E3-1270 v6 @ 3.80 GHz, **4 vCPU**, 8,333,320,192 B RAM |
| platform | linux 6.12.118 (Debian 13 container, unprivileged), x86-64 |
| PHP | **8.4.4** CLI, `php -S` (v3's dev server) |
| v3 driver | sqlite, v3's own |
| runtime | Node **v22.14.0** |
| v4 | workerd **1.20261117.1** via `wrangler dev` **4.164.0** |
| v4 driver | `DB_DRIVER=sqlite` — the Durable Object storage behind v4's `Sql` |
| clock | `2026-06-15T09:00:00Z`, frozen on both sides |
| load at start | 0.61 / 0.31 / 0.31 |

Two honest limits on that table: `php -S` is a development server rather than PHP-FPM, and
`wrangler dev` puts a Node proxy in front of workerd that the deployed Worker does not have. Neither
side is a production measurement, which is why the numbers are evidence for a merge decision rather
than an operations figure.

## Why: what the extra time is

A second, coarse decomposition was taken in the same session, from requests whose statement counts the
statement budget already pins (`docs/statement-budget.md`), each against v4's own zero-statement floor
(`/healthz` answers without touching `Sql`) and PHP's (`/health`):

| request | statements | v4 p50 above its floor | PHP p50 above its floor |
|---|---|---|---|
| `GET /healthz` / `/health` (floor) | 0 | 0.0 ms (4.8 ms total) | 0.0 ms (3.6 ms total) |
| `GET /api/v1/me` | 11 | 8.8 ms | 0.9 ms |
| `GET /api/v1/users` | 12 | 9.9 ms | 0.7 ms |
| `GET /item/20` | 24 | 29.5 ms | 2.0 ms |
| `GET /` | 37 | 56.9 ms | 4.2 ms |

The transport floor is nearly the same on both sides (4.8 ms against 3.6 ms), so the ratio is not the
dev proxy. The cost tracks the **statement count**: v4 pays roughly 0.8–1.5 ms per statement where
v3's in-process PDO pays about 0.05–0.11 ms, because each of v4's reads is its own statement through
the storage binding — one interface, no per-driver paths, and no request-scoped response cache.

That is **D538's trade, now with a number on it**: it is the same fact as the budget's 37 statements
where v3's retired `RoundTripBudgetTest` allowed 36 statements and 12 round trips, and it belongs in
the merge proposal beside the chain's 37 round trips.

What this page does **not** claim: that the whole difference is statements. The per-statement cost is
not constant across those four requests (0.8 ms at 11–12 statements, ~1.2 ms at 24, ~1.5 ms at 37),
and the list renders 147 KB of HTML where the detail item renders 11 KB. The residual is not
attributed here; anyone who needs that split should measure a page whose statement count is held fixed
and whose body is not.

## If this is re-run

Re-run the harness rather than quoting this page: a table is only true for the build and the machine
it was taken on. If a run comes out over the threshold, **report the numbers** — do not tune the
dataset, the request counts or the threshold (D556). If v4's per-statement cost changes materially
(a different storage driver, a batching layer, a response cache), that is a real finding and belongs in
its own slice with its own numbers.
