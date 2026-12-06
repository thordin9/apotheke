# The statement budget

**A request may issue at most 42 database statements.** That is the budget, this is the one place it
is declared, and `v4/test/perf/statement-budget.spec.ts` is the case that enforces it.

**The page that sets it is `GET /` — the list.** It measures 37 statements, the highest of any page;
`POST /api/v1/imports/{id}/commit` is next at 35. The budget is measured plus its margin, not a guess:
42 is the measured maximum, 37, plus 5 — enough for a page to spend one more read without the case
going red, and small enough that a real N+1 cannot hide under it. A per-row read on a full page of 12
adds 12: measured, `GET /` goes `37 → 49` and the case fails. That is the plant the case is proved
against (D179), not a hypothetical.

## What a statement costs in milliseconds

This page stops at the count. The other half of §5's performance sentence — what those statements cost
in wall time, against PHP on the same data — is measured by `scripts/p95-harness.mjs` and recorded with
its environment in `docs/performance.md`; the two pages read together: the budget says 37 statements,
and the harness says what 37 statements come to.

## What is measured, and how

Through `test/helpers/statement-count.ts`, a test-side wrapper around `Sql` — the one seam every
handler, filter and the session goes through. **No counter exists in `src`**, so nothing changed shape
to be measurable, and the gates prove it.

Each request is run the way `src/index.ts` runs it: the settings row is read (`readPageData()`, with its
own `requestSql()`, plus the account count when no `APP_PASSWORD` is set), the session loads, the router
answers, the session flushes. The whole path is inside the count, so the settings read, the session's
own reads and its one write batch are a page's cost — exactly what `DatabaseSessionHandler` and CI4's
`DBQuery` event covered in v3.

A page is counted twice, because the two backends bill differently:

| counted | a `batch()` of *n* adds | this is what |
|---|---|---|
| **statements** | *n* | the number the budget is stated in — the one an N+1 grows |
| **calls** | 1 | a round trip: one D1 batch call, one rqlite `POST /db/execute`, one DO RPC |

Both are asserted against the same 42. A page that stayed under it in statements but went over in calls
would be a page paying twice for the same work, which is the other half of the same risk (§7's rqlite
row: every query is a round trip there).

## The measurement

Identical on all three drivers, which is the point of the `Sql` interface — a page never learns which
backend it is on, so it cannot cost differently. That equality is **pinned**, not just observed:
`test/perf/statement-budget.spec.ts:52-61` is this table as a constant and every cell is asserted
exactly (`toBe`) per driver, so a driver that stops agreeing reds naming the driver and the request,
where the 42 ceiling alone would pass. The ceiling stays for the other direction — a page that grows
on all three at once:

| request | statements | calls |
|---|---|---|
| `GET /` (list) | **37** | 37 |
| `GET /item/{id}` (detail) | 24 | 21 |
| `POST /save` (new) | 22 | 17 |
| `POST /save` (edit) | 34 | 28 |
| `GET /api/v1/users` (admin list) | 12 | 12 |
| `GET /import/{id}` (map) | 13 | 13 |
| `POST /api/v1/imports/{id}/commit` | 35 | 35 |
| `GET /api/v1/me` | 11 | 11 |

Measured on `sqlite` (the Durable Object), `d1` (the emulated binding) and a real `rqlited v10.7.4`, at
2026-12-06, against twelve items, two accounts and one upload. `POST /save (edit)` costs twelve more
statements than a create because v3 records an undo token and a change log for an edit; the list costs
the most because it reads the taxonomy, the in-use tags and the stats beside the page.

For scale, v3's own retired `RoundTripBudgetTest` allowed `GET /` **36** statements on SQLite and
**12** round trips on D1. The statement side is one more here, not one fewer: v3's count covered the
same settings and session work, and v4's extra statement is the account count that decides
`registrationOpen` (v3 asked it only on some paths). The round-trip side is much higher — 37 against
12 — because v3's D1 driver sent several reads as one bridge call where the call sites asked for it
(`Writes::rowsMany()`) and kept a request-scoped read cache (`ReadCache`), and v4 has neither: every
read is its own statement, which is what "one interface, no per-driver paths" costs (§10). That cost
is a number, which is the whole point of this page; how much of it a cache or a batching layer could
remove is measured, page by page, in `docs/performance.md` (P7.5-a).

## What is deliberately not counted, and why

- **`/healthz`.** v4 answers it before the router and touches no `Sql` at all (`src/index.ts`: "must
  not touch a database backend"), so its cost is zero by construction. v3 sent one round trip and three
  statements at it — a database ping. `test/health.spec.ts` already pins that v4 answers without a
  backend.
- **Migrations and the seed.** They run before a request, directly on the driver through the migration
  runner, not through a request's `Sql`. They are a boot cost, not a page's.
- **`RqliteSql`'s retry.** A 503 during a leader election re-sends a statement the counter already
  counted once. That is the driver's own policy, measured by `rqlite.spec.ts`, not a page's work.
- **The queue's own worker.** A job runs outside a request, through its own `Sql`; how much a job costs
  is a different budget (`POST /api/v1/imports/{id}/commit` above is the enqueue, not the run).

## Adding a page to the table

Add the request to the spec, run it, and if it lands over 42 either the page is doing something an N+1
looks like or the budget moves — and moving it is a decision, not an edit: it belongs in the plan, with
the measurement that justified it. Every cell has its own number too, so a page added here without a
row in that constant reds before it is measured ("the table is closed").

Both directions of that table are proved with a plant. The ceiling catches a page that grows on all
three at once: one query inside the list's row loop takes `GET /` from 37 to 49 on every driver and the
failure names the request and the whole table. The pin catches a driver that stops agreeing: one extra
statement on **one** driver's request path takes that driver's `GET /` from 37 to 38 — inside the
ceiling, so the budget-only assertion passes it, and the failure names the driver: *GET / (list)
statements on d1 {...}: expected 38 to be 37*.

What this seam cannot see is a driver issuing statements of its own **below** the `Sql` interface — a
`RqliteSql` retry, a Durable Object's internal read. Those are invisible to a count taken at the
interface by construction (measured: a wrapper inside the driver that issues an extra statement leaves
the table unchanged), and they are named above rather than counted. The equality this document claims
is the app's: the same page issues the same statements whichever backend answers it.
