# Tests

`npm test` runs the suite in real workerd (`vitest.config.ts`). Everything under `test/` is one of two
kinds, and the second kind declares its own deadline (D34).

## Cheap tests keep vitest's default 5 s

That default is not a budget, it is a hang detector: a test that stalls should fail fast rather than sit
in the runner. Most of the suite is cheap and should stay on the default.

## Expensive setup passes `SLOW_TEST_MS` and says why

`test/helpers/deadline.ts` exports `SLOW_TEST_MS` (60 s). A test belongs in that class when its *setup*,
not its assertions, is seconds of machine-dependent work: booting an installation (the 36-migration chain
plus the seed), driving repeated bcrypt verifies at PHP's default cost, or sweeping the route table.
Three tests were red on CI for exactly this in two hours — four red job runs, since the account replay
failed in two jobs of the same run — and each had passed locally first, which is why the rule is a rule
rather than an opinion. A fourth, `test/http/api-session.spec.ts`'s eleventh-attempt
replay, timed out here at 5078 ms on the first run that carried this ledger — same class, found off CI.

A test in the class passes it as the third argument and puts the measured number in a comment:

```ts
it("…", async () => {
	// Two fresh installations: 5069 ms on CI's runner, 1709 ms here.
}, SLOW_TEST_MS);
```

Specs that carry it today: `test/readiness.spec.ts` (double `prepareInstallation`), `test/seed-parity.spec.ts`
(install on the emulated D1 binding), `test/html/account.spec.ts`, `test/session/signin.spec.ts` and
`test/http/api-session.spec.ts` (eleven bcrypt verifies plus two sign-ins), `test/http/probes.spec.ts`
(a request per route in the table), `test/http/saved-filters.spec.ts` (S2.2c: each case replays a PREFIX
of a 25-request capture, and each replayed request may be a fresh installation — the heaviest case,
five replays, timed out at 5093 ms on run 47451628288's unit job against the 5000 ms default) and
`test/http/undo.spec.ts` (S2.2e-4: eleven cases, most of them replaying 30+ requests of a 35-answer
capture, each against a fresh installation — the same class as the filters spec, and the same reason)
and `test/schema-parity.spec.ts` (D494: one case runs two full PHP replays plus two dumps — the work
`seed-parity.spec.ts` carries it for — and on run 47570162060's own bytes that case took 13,651 ms in
attempt 1, where it timed out at the 5,000 ms default, and 4,089 ms in attempt 2; in the failing
attempt the same file read 4,980 ms on sqlite and 5,697 ms on rqlite, within a second of the default
on a healthy runner) `test/perf/statement-budget.spec.ts` (P7.1, D534: a fresh installation — the
36-migration chain plus the seed — per driver, and three drivers in one case; 1.3 s per case here) and
`test/perf/headroom.spec.ts` (P7.5-a, D559: the same fresh installation and seed per driver, one case
each — 1.3 s on sqlite and 0.6 s on d1 here; its four instrument cases touch no database) and
`test/perf/batch-price.spec.ts` (P7.5-b, D564: the same fresh installation and seed per driver,
then 200 timed iterations of every shape and size — 86,296 ms in the unit job (run `47662628082`,
job `146123425927`: sqlite and d1, the rqlite arm skipped) and 102,823 ms in the rqlite job
(`146123425939`: all three drivers, nothing skipped, which is the whole point of the timer fix in
`src/db/rqlite.ts`), which is why it takes six deadlines; its three instrument cases touch no
database).
Add yours here with the rest when you join the class.

The line is a measurement, not a rule of thumb: the numbers above are from the runner itself, and the
other specs that boot an installation were measured in the same run and stay on the default because they
are nowhere near it — `test/seed.spec.ts` 1221 ms for its heaviest test, `test/migrations.spec.ts`
940 ms. `test/schema-parity.spec.ts` was measured at 2,123 ms for six in that run and was named here
as considered; it has since joined the class on a later measurement (D494), which is the reason this
paragraph is a record of runs rather than a list of verdicts. They are named so a later reader can see they were
considered rather than missed, and so the next one to creep past ~2.5 s on the runner is an obvious edit
rather than a red run.

The three S1.7 ports joined that group, not the class, on measurement rather than on shape: each booted
an installation, so each was given `SLOW_TEST_MS` first, and the run that landed them showed the
assumption was wrong — `test/settings.spec.ts` 678 ms, `test/auth/users.spec.ts` 767 ms and
`test/auth/roles.spec.ts` 756 ms for each one's first case (run 45604858171's unit job). 0.7 s against
a 5 s default is not the class, and a 60 s deadline there would be slack; the declaration came off in
the next commit. They were slow here (3.2 s, 1.6 s, 1.2 s), which is why the rule is the runner's
number and not this box's.

S5c-1's two files joined the class on the same measurement, because each boots an installation and the
replay carries the import's whole sequence: `test/http/import-web.spec.ts` (five cases, 3.5 s, 2.7 s,
2.2 s, 2.9 s and 3.1 s here) and `test/import-export/import-engine.spec.ts` (eight cases, 2.4 s for the
sweep and under a second for the rest). These are this box's numbers, not the runner's — the runner's is
the one that counts, and the slice's first CI run is what confirms the classification.

S5c-2's two joined for the same reason, on this box's numbers: `test/http/import-job.spec.ts` (two
cases that boot the captured install, seed it, replay eighteen answers and run the job — 3.8 s and
4.4 s here) and `test/import-export/import-job.spec.ts` (eight cases, 4.5 s for the first and 0.7–2.7 s
for the rest). The first of those compares every header of every answer and then nine tables, so the
wall time is the work, not the shape; the slice's first CI run is what confirms the classification, as
it was for S5c-1.

## Where the oracles come from (D36)

The fixtures under `test/fixtures/` are v3's own answers, captured over HTTP. Thirty-five generators make
them — the set is `package.json`'s `fixtures:check`, compared with `fixtures-capture.sh` by
`scripts/check-capture-list.mjs` so the two lists cannot drift (D296, D345), and the older list this
paragraph used to carry had drifted to "eleven" — including:
the golden pages, the session, claim and security fixtures, permissions, `/api/v1`, the account page,
branding, the stored backups, the restore uploads — since S3a, `gen-restores-fixture.sh`, which pins the
chunk size with the server's own ini so the fixture does not record this box's `php.ini` — and the restore
dry run (`gen-restore-finish-fixture.sh`, S3b, which also carries the archives as base64 so the reader
meets v3's writer). `npm run fixtures:check` is
the gate: it recomputes the SHA-256 of every source each fixture recorded and never boots v3, so it needs
no PHP and it runs in CI.

Regenerating them is the one step that does need PHP:

```bash
cd v4 && npm run fixtures:capture
```

It needs **PHP 8.4 CLI with `intl` and `sqlite3`** (v3's own driver), **`curl`** and **`jq`**, and it runs
**by hand, never in CI**: each generator starts v3 on a temp data dir and captures what it answers, which is
reproducible only against the PHP major the captures were taken with, and a runner would need a PHP
toolchain for a step whose output is committed. The script refuses to run when `CI` or `GITHUB_ACTIONS` is
set, and it ends by running `fixtures:check` — a capture that cannot reproduce its own source hashes is not
a capture. Point `PHP` at the binary when `php` is not on PATH.

The v3 PHPUnit suite left this branch at `5d65939e` (D36b, 231 `.php` files, 1,435 test methods); it stays
on `main` until cutover, and nothing in this gate ever depended on it. What it asserted is not lost:
`test/php-ledger.json` gives every retired path one destination, and names the 14 `.php` that survive
under `tests/` plus the 10 capture-side ones under `v4/` (D37, below).

## A third target: the recorder, not a page and not a route (P7.2, D540)

The golden pages answer *what one screen renders*; `php-api.json` answers *what one route answers*.
Neither says whether a **session** behaves the same, and that is what `test/parity/parity-recorder.spec.ts`
measures: v3's `tests/parity/recorder.php` (`5d65939e^`) run as a sequence, against PHP and against v4,
differenced.

`test/parity/recorder.ts` is the instrument — v3's allowlist parser and its refusals, its CSRF
normalisation, its header filter and its recursive diff — and `test/parity/allowlist.yml` is v3's own
file, four entries, unchanged. `php-parity.json` is the PHP app's answers to the same steps
(`gen-parity-fixture.sh`, four sources hashed).

Every difference that remains is in `DECLARED`, with its kind and its reason: a `decision` is v4
answering something else on purpose and a document saying so, a `transport` is a header the PHP
development server adds and no application can, and a `finding` is a difference that looks like a defect
and is reported to the plan. An entry that stops being true **fails** the case, so the list can only
shrink by being read — and it is not a widened allowlist: v3's four quirks stay exactly as v3 wrote them.

Two findings stand in that list at the head this was written on, and both are the plan's to bind:
`/health` is still the 501 refusal (`src/http/routes.generated.ts:27` names the handler and
`src/http/router.ts` has none), and the empty list's filter block is indented ten spaces more than
PHP's (`install.html`, one run of spaces at offset 10,558, and nothing else — the case proves that by
collapsing whitespace runs).

## The gate is PHP-free, and stays that way (D36)

`npm run workflows:check` fails if any workflow that can gate `experimental-v4` gains
`actions/setup-php`, a `composer` command, `phpunit` or a `php` step. It is a step of `v4.yml`'s unit job
and it reads each workflow's own `on:` block rather than a hand-kept list. It runs its own self-test first,
so a parser change that stops reading a trigger fails there rather than passing quietly. Path-filtered
pull-request workflows — the v3 edge and frontend deploys — are not gates for this branch and are named in
the output on every run, so the exclusion is visible rather than silent. It also **loads every**
`.github/workflows/*.yml` as YAML before it reads any of them: a file Actions cannot parse runs no job
at all and fails with zero jobs, which `45699752450` at `d7fe8363` did because a step name carried
": " inside a plain scalar (D91). Text scanning cannot see that, so the load is a case of its own in
the self-test.

## Every PHP path in this line is accounted for (D37, revision 43)

`5d65939e` removed 231 `.php` files carrying 1,435 `public function test*` methods and 388
`#[DataProvider]` attributes — counted with the pattern `check-php-ledger.mjs`'s `providerCountsAt()`
uses, because a narrower `#\[DataProvider` misses the nine fully-qualified spellings. Fourteen `.php`
still live under `tests/` (13 v3 tools, plus `tests/visual/ci4-fixtures.php`), and ten under `v4/` are
the only PHP the line keeps on purpose — P7.5's capture-side `p95-fixture-state.php` is the newest. `test/php-ledger.json` names all of them, so "no PHP in the v4
branch" is checkable rather than a claim.

| rows | means | the check enforces |
| --- | --- | --- |
| `retired`, `ported` | a TypeScript spec already asserts the same behaviour | the named file exists and carries `it()`/`test()` |
| `retired`, `scheduled` | the slice that builds the behaviour will port it | the target is a slice or gate `docs/v4-migration.md` defines |
| `retired`, `dropped` | v4 makes it meaningless (PHP harness, CI4, Postgres-only rows) | a written reason, and no target |
| `surviving`, `scheduled` | the PHP file is here until the harness slice replaces it | the file exists, and it is not one `5d65939e` deleted |
| `surviving`, `dropped` | it serves v3 runs that stay on `main` | the same, plus a reason |

The `exceptions` list is the other half: the ten capture-side files under `v4/` (`gen-*-fixture.php`,
`api-fixture-state.php`, `php-schema-dump.php`, branding's `branding-fixture-state.php` with
`branding-fixture-png.php`, the stored-backup capture's `backups-fixture-store.php`, and the
restore-finish capture's `restore-finish-fixture.php`), each with the
reason it is allowed to be PHP — they run
by hand, never in CI, and `fixtures:capture` refuses under `CI`.

`npm run ledger:check` is a step of `v4.yml`'s unit job. It runs a self-test first — seventeen synthetic
ledgers, each with exactly one rule broken — so a validator that stops catching a missing row, a duplicate,
a dangling `ported` target, an unknown kind, an undefined slice, or an unaccounted `.php` fails there
instead of passing quietly.
It also refuses a ledger whose retired totals do not add up to the recorded 1,435 / 388 — `METHODS` and
`DATA_PROVIDERS` in `check-php-ledger.mjs`, which is what pins them — which catches an edit that drops
a row without anyone noticing.

When git history is present it reconciles the retired rows against `git show --name-status 5d65939e` in
both directions — no row for a path that commit did not delete, no deleted path without a row — and
requires every surviving or exception file to exist. The unit job checks out at full depth
(`.github/workflows/v4.yml:56`, that job only) so the reconciliation always runs in CI; on a shallow clone
without the commit the recorded totals are the fallback and the check says which mode it ran in.

It also looks forward, not just back: every `.php` the branch commits under `tests/` or `v4/` must be
accounted for — a row if it is under `tests/`, a named exception if it is under `v4/`. The rule is
Stathis's "no php in the v4 branch", and a check that only reconciled one old commit would let the
next PHP file in unwatched. Two of the self-test cases break exactly that.

A row moves from `scheduled` to `ported` in the same commit as the spec that ports it, and a later slice
(and any PR touching a retired module) owes its own row before it lands.
