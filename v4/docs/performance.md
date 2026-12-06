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

## The headroom: what a cache or a batching layer could win (P7.5-a)

D559 left one question open: the ratio says the cost tracks the statement count, but v3's D1 driver
answered the same page in **36 statements in 12 round trips**, so the mechanism behind that gap was
not established. This section measures the ceilings of the two candidate mechanisms on the two pages
that set the claim. It is a **measurement only**: no cache, no batching layer, nothing under `src`.

`test/perf/headroom.spec.ts` runs each request through the same wrapper P7.1's budget uses
(`test/helpers/statement-count.ts`), which now also records what it saw — every statement's SQL text
and parameters in issue order, how many texts repeat one already issued in the **same** request, and
how many statements already ride inside a `batch()`:

| request | statements | calls | distinct | repeats (text) | repeats (same params) | already batched (statements / calls) |
|---|---|---|---|---|---|---|
| `GET /` | 37 | 37 | 30 | 7 | 7 | 0 / 0 |
| `GET /item/{id}` | 24 | 21 | 17 | 7 | 7 | 4 / 1 |

**Identical on rqlite, sqlite and d1**, measured in each driver's own job the way the budget's table
is. The instrument has its own cases before it is trusted: a statement repeated later in the request
counts as one duplicate (an adjacent-only comparison would say zero, and the case reds), a repeat
inside one batch counts too, a batch's statements count as statements and the batch as one call, and
`reset()` forgets the previous request.

### What the seven repeats are

All seven repeat the parameters too, so a request-scoped cache keyed on the prepared statement **and**
its binds — v3's own `ReadCache` was — could answer every one of them. Per request:

| read | times | where it comes from |
|---|---|---|
| `SELECT name, value FROM settings` | 2 | `src/settings.ts:105` (`readPageData`, before the session) and `src/branding.ts:48-49` (`settingsValues`) |
| `SELECT data, expires_at FROM sessions WHERE id = ? AND expires_at > ?` | 4 | `src/session/store.ts:97-99` (`loadSession`) — the sign-in bootstrap runs twice, and the row is read twice inside each pass |
| `SELECT id, password_hash, session_epoch FROM users WHERE id = ?` | 2 | the same bootstrap |
| `SELECT role, COUNT(*) AS n FROM users GROUP BY role` | 2 | `src/auth/roles.ts:58` |
| `SELECT role_key, name, perms, builtin FROM roles ORDER BY builtin DESC, id` | 2 | `src/auth/roles.ts:63` |

That is a **finding, not a fix**: 7 of the list's 37 statements are reads the request already made.
Nothing here changes them.

### The two ceilings, in statements and calls

| mechanism | `GET /` | `GET /item/{id}` |
|---|---|---|
| duplicate-read cache | 7 statements and 7 calls → **30 / 30** | 7 statements and 7 calls → **17 / 14** |
| batching layer | 36 calls → **1 call**, statements unchanged (37) | 19 calls → **2 calls** (the 4 already-batched statements stay one batch), statements unchanged (24) |

The cache's 7 is an upper bound on purpose: a real cache must also invalidate on a write earlier in
the request, so it can only remove less.

### The arithmetic, at the figure this page already measured

The per-statement cost is **0.8–1.5 ms** (`:118-119`, above) and is **not refitted** here. At `1.5×`
the list is allowed **19.05 ms** and the detail **10.2 ms**; above v4's zero-statement floor
(**4.8 ms**) that leaves **14.25 ms** and **5.4 ms** for statements — **9.5–17.8** statements for the
list and **3.6–6.75** for the detail, which is the plan's "about four statements" and "ten to twelve",
confirmed rather than assumed.

| request | statements that fit | today | after the cache | ratio after | verdict |
|---|---|---|---|---|---|
| `GET /` | 9.5–17.8 | 37 | 30 → 57.8–62.7 ms | **4.6–4.9×** | still over |
| `GET /item/{id}` | 3.6–6.75 | 24 | 17 → 31.8–36.7 ms | **4.7–5.4×** | still over |

**So the answer is no: a duplicate-read cache cannot close the gap, and it is not close.** Its whole
ceiling is 5.6–10.5 ms, where the list needs 49.25 ms removed and the detail's entire allowance above
its floor is 5.4 ms — as much as the cache's *best* case. Removing every repeated read still leaves
the detail at ~4.7–5.4× PHP. The gap is the per-statement cost, as measured, not a handful of
repeated reads.

Batching is the one mechanism whose ceiling is big enough in calls — 36 of 37 on the list, 19 of 21 on
the detail — and it is the one this arithmetic **cannot** price: the 0.8–1.5 ms was measured with one
statement per call, so it bundles statement execution with trip overhead, and only a batching
prototype can separate them. v3's own numbers are evidence in its favour: on D1 it answered the list
in 36 statements / 12 round trips, and on in-process SQLite in 36 statements / 36 calls at ~0.12 ms
each. Whether a batching layer closes the gap is therefore open and testable; whether a cache closes
it is settled — it does not.

### D559's open question: v3's 36 statements in 12 round trips

Settled from v3's code at `5d65939e^`. Three mechanisms together, none of them a request-scoped
statement cache of the kind measured above:

- **Explicit multi-read batching.** `modules/Core/Database/Writes.php:57` `rowsMany()` sends several
  reads as one bridge call (`:62-63`), and its call sites are hand-placed: `modules/Catalog/ItemList.php:116-117`
  ("The count and the page in one round trip on D1"), `modules/Catalog/Stats.php:56-60` (the rollup
  counts, plus the location tree when the cache lacks it) and
  `modules/Catalog/Items/ItemRepository.php:79-82` (the item row and its tags).
- **A request-scoped read cache.** `modules/Core/Database/ReadCache.php:10-20`: each entry names the
  tables it was read from and is dropped when the connection's `WriteClock` counts a write to one of
  them — the same 7-reads-a-request ceiling this page measures, and v3 had it on D1 only.
- **Write pairs.** `modules/Core/Database/D1/Connection.php:22-27`: outside a transaction a write is
  one batch of *two* statements — the write, then `SELECT changes(), last_insert_rowid()` — which is
  why v3's statement count on D1 ran ahead of its round trips.

v4 has neither the batching nor the cache: every read is its own call, and `batch()` carries write
units only. That is the 37 calls / 37 statements this page's table shows, and it is D538's trade
stated as an inventory rather than as a ratio.

## What a batch costs (P7.5-b)

P7.5-a left exactly one number missing: batching is the only mechanism whose ceiling is big enough in
calls, and the arithmetic could not price it, because the per-statement cost above was measured with
one statement per call — it bundles statement execution with trip overhead. This section prices it
directly. It is a **measurement and a projection**: no batching layer, no cache, and nothing under
`src` for the measurement — the only `src` change in P7.5-b's two slices is `P7.5-b-1`'s request
timer (`src/db/rqlite.ts`, one `AbortController` cleared in `finally`), which removes a platform
ceiling the sweep exposed and holds no batch.

The environment, re-declared for this run (D549): **run `47662628082`**, rqlite job
**`146123425939`**, at commit `48a88668` — GitHub-hosted `ubuntu-latest`, Node **22.23.4** inside
workerd **1.20261117.1** (wrangler **4.164.0**), rqlited **v10.7.4** on loopback for the third driver.
The run does not print its CPU model, so the machine is named by its image and its software rather
than by a CPU, and every number below is that job's own `BATCHPRICE` line rather than a
re-measurement. No PHP is involved: this section prices v4's calls only, and the projection is
against the PHP p95s measured further up — which were measured on the machine that ran the p95
harness, so the projection compares two hosts and says so.

`test/perf/batch-price.spec.ts` issues one real page read (`SELECT name, value FROM settings`) `n`
times, on each driver, twice: as `n` calls, and as one `batch()` of `n`. 20 warm-up iterations, then
**200 timed** ones, per shape per size; the warm-up's counts are discarded and the case asserts that
the sample is exactly 200 iterations, so a timing that silently included the warm-up would red
(`BATCHPRICE` lines in the job log carry the whole grid).

Sizes 1, 2, 4, 8, 16 and 37 are timed in **both** shapes; the group sizes 3, 17 and 30 are timed in
the batch shape only, because the projection needs their batch price and the call curve is already
established — timing them one call at a time as well would have been 50 of every 118 calls for no new
information. A batch cell is the **minimum of three** runs of its 200 iterations (its latency is small
enough that one run's noise is a third of it); a call cell is one run. This job is also the one that
runs all **nine** assertions: the unit job skips the rqlite arm, so its grid carries sqlite and d1
only (`9 tests | 2 skipped`, 86,296 ms there), and this one carries all three (`9 tests`, 102,823 ms,
nothing skipped).

### The measurement

Per statement, and per batch: `ms/call` is the per-statement cost of issuing `n` separate `all()`
calls, `ms/batch` the per-statement cost inside one `batch()` carrying `n` statements.

| n | sqlite call | sqlite batch | d1 call | d1 batch | rqlite call | rqlite batch |
|---|---|---|---|---|---|---|
| 1 | 1.335 | 1.585 | 1.050 | 0.805 | 0.655 | 0.910 |
| 2 | 1.235 | 0.623 | 1.015 | 0.560 | 0.647 | 0.460 |
| 3 | — | 0.437 | — | 0.330 | — | 0.310 |
| 4 | 1.299 | 0.328 | 0.941 | 0.250 | 0.651 | 0.236 |
| 8 | 1.978 | 0.187 | 1.017 | 0.186 | 0.639 | 0.131 |
| 16 | 1.726 | 0.098 | 1.029 | 0.140 | 0.654 | 0.067 |
| 17 | — | 0.299 | — | 0.122 | — | 0.064 |
| 30 | — | 0.147 | — | 0.102 | — | 0.041 |
| 37 | 2.244 | 0.237 | 0.764 | 0.069 | 0.634 | 0.034 |

A batch's own latency is the `ms/batch` cell times `n` — the group sizes the projection uses are
4, 3, 30 and 17 — so on d1 that is **1.000 / 0.990 / 3.050 / 2.080 ms**, on rqlite **0.945 / 0.930 /
1.220 / 1.095 ms**, and on the Durable Object **1.310 / 1.310 / 4.400 / 5.075 ms**. The Durable
Object's column is the unstable one (see the note below the projection), and at `n = 37` the same run
proves it: **8.785 ms** batched in this job against **3.940 ms** in the unit job, both from run
`47662628082`.

One statement costs 1.050 ms on d1 at `n = 1`, and a batch of 37 costs **2.565 ms**, i.e. **0.069 ms
a statement**, against **28.285 ms** for the same 37 statements issued one at a time. The floor under
a batch is real and flat: one statement in a batch costs about the same as a lone call (0.805 against
1.050 ms on d1), and the batch's cost is nearly constant from 8 to 37 statements. The one-at-a-time
figure here reads the ten settings rows, so it sits at the high end of the `0.8-1.5 ms` per statement
the decomposition above measured across four pages — the same quantity, measured on one query rather
than averaged over a page's mix.

The three drivers rank as their transport does — rqlite's loopback HTTP is the cheapest per call
(0.655 ms at `n = 1`), d1's emulated binding next (1.050 ms) and the Durable Object's RPC last
(1.335 ms) — but **batching flattens them**: at 37 statements, 2.565 / 1.255 ms on the two stable
drivers, against 28.285 / 23.455 ms one statement at a time.

### The dependency-constrained grouping

A batching layer cannot merge reads whose binds come from an earlier result. `test/perf/batch-price.spec.ts`
runs each request through the same wrapper P7.1's budget uses, then groups the trace: a batch closes
when the next statement's binds are not yet available. The declared edges are only these —
`SELECT id, password_hash, session_epoch FROM users WHERE id = ?` (`src/session/store.ts:214-219`) and
`SELECT id, username, role, status, password_hash, session_epoch FROM users WHERE id = ?`
(`src/auth/users.ts:122`) both read by the uid that comes out of the session row:

| request | statements | groups | calls | dependency edges | forced single-statement groups |
|---|---|---|---|---|---|
| `GET /` | 37 | **4, 3, 30** | **3** | 4←3, 7←6, 10←6 | 0 |
| `GET /item/{id}` | 24 | **4, 3, 17** | **3** | 4←3, 7←6, 10←6 | **0** |

**Identical on all three drivers.** Three calls, not one: the session row is read twice because the
sign-in bootstrap runs twice (P7.5-a's finding), and the second pass's uid reader waits on the
*second* session read, so the first group closes after the session pair and the second after the
second pair. That is the honest ceiling of a dependency-constrained layer over this trace — the
headroom section's "36 calls → 1" was the ceiling without that constraint, and this is the one with it.

### The projection, and its verdict

Floor (**4.8 ms**, v4's zero-statement `/healthz` through `wrangler dev`) plus each group at its own
measured batch latency, against PHP's `12.7` ms (list) and `6.8` ms (detail). **This is a projection,
not a measurement**: it assumes the page's non-database work is the floor and that batches add on top
of it, and it uses the sqlite floor for all three drivers because that is the only floor a page was
measured with. Every batch latency in the first grid is a `BATCHPRICE` cell from run `47662628082`,
rqlite job `146123425939`, and every cell of the second is the same line in run `47665920614`, rqlite
job `146133777841` — no number is carried over from an earlier machine.

| request | driver | floor | groups (batch ms) | projected | PHP | ratio | 1.5× (19.05 / 10.2 ms) |
|---|---|---|---|---|---|---|---|
| `GET /` | sqlite (unstable) | 4.8 | 1.310 + 1.310 + 4.400 | **11.82 ms** | 12.7 | **0.93×** | inside |
| `GET /` | d1 | 4.8 | 1.000 + 0.990 + 3.050 | **9.84 ms** | 12.7 | **0.77×** | inside |
| `GET /` | rqlite | 4.8 | 0.945 + 0.930 + 1.220 | **7.90 ms** | 12.7 | **0.62×** | inside |
| `GET /item/{id}` | sqlite (unstable) | 4.8 | 1.310 + 1.310 + 5.075 | **12.50 ms** | 6.8 | **1.84×** | **over** |
| `GET /item/{id}` | d1 | 4.8 | 1.000 + 0.990 + 2.080 | **8.87 ms** | 6.8 | **1.30×** | inside |
| `GET /item/{id}` | rqlite | 4.8 | 0.945 + 0.930 + 1.095 | **7.77 ms** | 6.8 | **1.14×** | inside |

**A second grid, from the run that signs this work off.** Run `47665920614`, rqlite job
`146133777841`, at head `ebdea675` — GitHub-hosted `ubuntu-latest`, Node **22.23.4**, the same
workerd and the same database code as `48a88668` (the commits between the two heads touch
documentation only) — prints the same `BATCHPRICE` lines and the same groups, `[4,3,30]` and
`[4,3,17]` with `calls=3` and `forced-singletons=0` on every driver. Re-projected the same way, at
the same `4.8` ms floor and against the same PHP p95s:

| request | driver | floor | groups (batch ms) | projected | PHP | ratio | 1.5× (19.05 / 10.2 ms) |
|---|---|---|---|---|---|---|---|
| `GET /` | sqlite (unstable) | 4.8 | 0.930 + 0.975 + 2.460 | **9.17 ms** | 12.7 | **0.72×** | inside |
| `GET /` | d1 | 4.8 | 1.225 + 1.180 + 2.650 | **9.86 ms** | 12.7 | **0.78×** | inside |
| `GET /` | rqlite | 4.8 | 1.020 + 0.930 + 1.370 | **8.12 ms** | 12.7 | **0.64×** | inside |
| `GET /item/{id}` | sqlite (unstable) | 4.8 | 0.930 + 0.975 + 1.910 | **8.62 ms** | 6.8 | **1.27×** | inside |
| `GET /item/{id}` | d1 | 4.8 | 1.225 + 1.180 + 1.845 | **9.05 ms** | 6.8 | **1.33×** | inside |
| `GET /item/{id}` | rqlite | 4.8 | 1.020 + 0.930 + 1.220 | **7.97 ms** | 6.8 | **1.17×** | inside |

**The two grids agree on the list and disagree on the detail by exactly one cell** — the Durable
Object's batch of 17, which reads **5.075 ms** in run `47662628082` and **1.910 ms** in run
`47665920614`. That cell is the unstable column documented below, not a different code path, so
neither grid is swapped for the other and neither is averaged with it: both stand here, each labelled
with its run and its host (D574), and the verdict below is stated as the band they span rather than as
the better grid's word.

So the list lands inside 1.5× on every driver in **both** grids (`0.62×`–`0.93×` and
`0.64×`–`0.78×`), and the **detail is where the grids part**: inside on all three drivers in the
sign-off grid (`1.17×`–`1.33×`) and over on the Durable Object in the first (`1.84×`), whose batched
cost is the unstable column (see below). Quoted as a band by both ends — the `1.14×` and the `1.84×`
— the detail spans **`1.14×`–`1.84×`** across these two runs, and the end that decides is the
`1.84×`: a 1.5× promise cannot rest on a cell that reads 5.075 ms in one run and 1.910 ms in the next
against the same code. The earlier runs read `1.17×`–`1.71×` (up to `4e6c53d5`); adding these two
grids keeps the band `1.14×`–`1.84×` and does not narrow it. So the honest answer to "does batching
land inside 1.5×?" is: **yes for the two stable drivers on either host, and for the Durable Object
only when its unstable cell happens to be cheap.** One grid reads every driver inside, the other
reads the Object at `1.84×`, and nothing in these numbers chooses between them. Batching therefore
**clearly** closes the list half of §5's claim and leaves the detail half decided by the host, the
driver and the sample — which means the claim is **not demonstrated**: a projection that reads
`1.27×` for the Durable Object in one run and `1.84×` for the same driver in another cannot carry a
1.5× promise, and §5's claim is both pages. Nothing here is tuned: the sizes are the groups' sizes,
the cost is the measured cost of those groups, and the threshold is the plan's.

**About the sqlite column.** The Durable Object's batched latency is not stable under sustained load:
one run of 500 consecutive batches of 37 rose from 6.45 ms to 27.64 ms, and a batch of 17 read 2.55 ms
back-to-back in one sample and 12.10 ms when paced with a 2 ms gap in another — its storage keeps
working after the batch returns, so back-to-back batches queue and an idle one pays a wake-up. Run
`47662628082` carries the cleanest evidence: a batch of 37 read **3.940 ms** in the unit job and
**8.785 ms** in the rqlite job — the same commit, the same runner image, two jobs minutes apart, a
factor of two — which is why the sqlite rows are marked **unstable** rather than treated as a bound
in either direction.

The detail is the hard half for a reason the numbers state: PHP answers it in 6.8 ms, and v4's own
zero-statement floor is 4.8 ms, so 1.5× leaves 5.4 ms for *everything* the request does with the
database — and the three dependency-constrained groups cost **2.97 ms (rqlite) and 4.07 ms (d1)** on
their own, against the Durable Object's **7.70 ms**.

Two limits on the projection, stated rather than buried. `Sql.batch()` returns `StatementResult[]`
(`changes`, `lastRowId`), not rows, so this prices the **trip** a rows-returning batch would need (v3's
`Writes::rowsMany()` is the shape); the interface would have to grow before a layer could use it. And
the floor is one driver's, in one environment — the projection is evidence for a decision, not an
operations figure.

**What this settles.** Two mechanisms have now been priced against §5's claim: a duplicate-read cache
cannot reach it (P7.5-a, by arithmetic), and batching closes the list and leaves the detail decided by
the host it runs on (this section, by measurement plus projection). Performance is therefore a
**post-merge project** with one mechanism refuted and one that would pay for the list only, and
whether to build the layer is Stathis's call, not this slice's.

**The timer ceiling P7.5-b found, and its fix.** The sweep's rqlite leg went red on the first run
because `send()` armed an `AbortSignal.timeout()` per request — a workerd timer the platform held
until it fires — and 10,000 live timers exhausted the isolate's quota, on a healthy server. `P7.5-b-1`
removed it: one `AbortController`, cleared in `finally`. The record and the runs that prove it are
below.

### The finding this measurement hit first

The rqlite job's first run of this slice (`47651062669`, at head `55f36317`; job `146087029427`)
died with `QuotaExceededError: You have exceeded the number of active timeouts you may set. max active
timeouts: 10000, current active timeouts: 10000, finished timeouts: 75`, from `RqliteSql.all` through
`request` to the driver's own `sleep`. The cause was one line up the stack: every rqlite request armed
`AbortSignal.timeout(this.timeoutMs)` (`src/db/rqlite.ts:298` at that commit, default **5,000 ms**),
and that timer could not be cleared early — it stayed active until its deadline. workerd caps an
isolate at **10,000 active timers**, so more than 10,000 rqlite statements inside one 5-second window
failed the next request outright.

It mattered beyond the harness: the list is 37 statements, so roughly **270 rqlite requests in 5
seconds in one isolate** reached the cap — `10,000 ÷ 5 s` = 2,000 reads per second per isolate was the
production ceiling, on a healthy server, and it was never a harness limit dressed up as one.

**It is fixed, not pending** (P7.5-b-1, `48a88668`): `send()` now builds one `AbortController`, arms
`setTimeout(() => controller.abort(), this.timeoutMs)`, and clears it in `finally`, so at most one
timer is live at a time. The abort is still classified as a lost answer — retryable for a read, never
`beforeSend` — and a never-settling `fetch` still aborts at `timeoutMs` and retries to `RqliteError`.
The sweep then ran unchanged, with nothing skipped: run `47665920614`, rqlite job `146133777841`,
steps 7, 8 and 9 green with all nine of `batch-price.spec.ts`'s assertions, and run `47662628082` on
the fix commit with the same nine on the same job. The timer is gone from the path.

## If this is re-run

Re-run the harness rather than quoting this page: a table is only true for the build and the machine
it was taken on. If a run comes out over the threshold, **report the numbers** — do not tune the
dataset, the request counts or the threshold (D556). If v4's per-statement cost changes materially
(a different storage driver, a batching layer, a response cache), that is a real finding and belongs in
its own slice with its own numbers.
