# The router, the filter chain, and the page answers (S0.5, S1.1)

Phase 0's routing skeleton — the route table, the filter chain in the PHP app's own order, problem+json
for every error, and the security headers — plus, since S1.1, the first page: `/login`, rendered byte
for byte as the PHP app renders it, and v3's own error pages back in place of the problem+json
scaffold on page paths. The sign-in itself is S1.2: `/login`, `/logout` and the consent answer
(`/consent`) answer for real. Every page route in the table answers as of P7.4 — `/register` was the
last, after P7.3's `/health` and `/upload/check` — so the only routes without a handler are the hosted
operator console's, which say so rather than pretend a 200.

`src/http/` holds it:

| File | What it is |
|---|---|
| `routes.generated.ts` | The table: one row per method and path, with the PHP app's handler, permission and filter list. **Generated — do not edit.** |
| `route-table.ts` | Matching: a route key *is* the pattern (CI4 compiles it as one), `HEAD` looks up `GET`, the allowed verbs for a 405 |
| `chain.ts` | The filter order as data, a copy of `app/Config/Filters.php` (the parity test keeps it honest) |
| `filters.ts` | Each filter as a named object; the `DEFERRED` map and why |
| `problem.ts` | problem+json, the two header sets, `isApi`, and `html()` for a page answer |
| `router.ts` | Match → before chain → handler → after chain. That is all it does |

## Where the table comes from

`v4/scripts/gen-routes.mjs` reads the PHP app's own route artifact — `app/Config/RoutesCompiled.php`,
which `php spark apotheke:routes` writes from `app/Config/Routes.php` and which v3's own
`CompiledRoutesTest` keeps fresh — plus `app/Config/Filters.php` and `Config\Feature::$oldFilterOrder`.
It writes two files:

- `src/http/routes.generated.ts` — what the Worker imports (281 rows, 3 distinct chains);
- `test/fixtures/php-routes.json` — the same data as JSON, the oracle the workerd test compares to.

Nothing parses PHP at runtime. Regenerate after changing either PHP file:

```sh
php spark apotheke:routes     # in the repo root, if Routes.php changed
cd v4 && npm run routes       # rewrites both files
```

`npm run routes:check` is what CI runs: it regenerates in memory and fails if either committed file
differs, including when a source's sha256 has changed. So editing `Routes.php` without re-running the
compiler, or editing `Filters.php` at all, turns `v4.yml` red instead of leaving a table that quietly
disagrees with the app.

## The chain, in the app's order

CI4 with `oldFilterOrder = false` runs three passes before the controller and two after:

1. **required before**, every request, routed or not — `opsbackup`, `opsaccounts`, `headasget`,
   `harness`, `originalsguard`, `hostcheck`, `publicbase`, `api`, `routemethod`, `posttoolarge`,
   `consent`, `session`, `sameorigin`, `permission`;
2. **globals**, minus each one's `except` — `sessioncsrf` (except `login`, `register`, `logout`,
   `consent`, `claim`, `api`, `api/*`), `formfields` (except `api`, `api/*`);
3. **per-path** — `apicsrf` on `api` and `api/*`;
4. after the response: `securityheaders`, then the required after filters `requestcleanup`, `api`,
   `consent`.

Plan §5's shorthand — "`hostcheck`, `publicbase`, `session`, `sameorigin`, `permission`,
`sessioncsrf`/`apicsrf`" — is that order; the table has all twenty names.

Two consequences worth knowing:

- **`permission` is required, so it runs before the CSRF filters.** A write to a route whose role may
  not do it is refused before any token is looked at — v3's answer, not a 401: 303 to `/login` when
  nobody is signed in, 403 when the role lacks the permission. Only a route that passes the permission
  check (`none`, or the API's `public`) can reach `sessioncsrf`/`apicsrf`.
- **A refusal skips the globals after filters but not the required ones.** CI4 returns a before
  filter's response before the controller, and `CodeIgniter::run()` still runs the required after
  filters on it — which is why a refusal under `/api` carries the API headers (`api` is one of them)
  and a page refusal carries its own set from the filter that refused it.

## Fail closed, by name

| Situation | Answer | Code |
|---|---|---|
| Route needs a session (page) | 303 to `/login`; a fetch asking for JSON gets 401 JSON | — |
| Route needs a session (under `/api`) | 401 problem+json | `auth.required` |
| Role lacks the route's permission | 403, v3's error page (fetch: 403 JSON); `/api`: 403 problem+json | `permission.denied` |
| Route with no permission recorded | 403 problem+json | `permission.denied` |
| Unsafe write without the session's token (S1.3) | 419: v3's error page, or `{"ok":false,…}` for a fetch | — (`CsrfCheck`) |
| Unsafe write from another site (page) | 403, v3's error page (fetch: 403 JSON) | — (`SameOrigin`) |
| Unsafe `/api` write without the session's token, or from another origin, or with `Sec-Fetch-Site` naming one (S1.4) | 403 problem+json, `The request was refused: reload and try again.` | `csrf.invalid` (`ApiCsrf`) |
| Unsafe `/api` write whose body is not JSON or multipart | 415 problem+json | `unsupported_media_type` |
| Unknown Host | 421 `text/plain`, legacy's text | — |
| Path no route serves (page) | 404, the app's error page | — |
| Path no route serves (under `/api`) | 404 problem+json | `not_found` |
| Wrong method (page) | 405, the app's error page + `Allow` | — |
| Wrong method (under `/api`, or a fetch) | 405 problem+json + `Allow` | `method_not_allowed` |
| Body past `MAX_UPLOAD_MB` (page) | 413, v3's error page (fetch: 413 JSON) | — (`PostTooLarge`) |
| Body past `MAX_UPLOAD_MB` (under `/api`) | 413 problem+json | `upload.too_large` |
| A failure answering before a route runs (the boot gate, readiness, the session flush), page path | 503 `text/html`, the app's error page with the four page headers and `no-store`, v3's one sentence; `Layout\ErrorPage`'s plain page where the settings row was not read (D157) | — |
| The same under `/api` | 503 problem+json, `no-store`, `Something went wrong on the server.` | `server_error` |
| Controller not ported yet | 501 problem+json | `route.not_implemented` |
| A stored backup whose part is gone (D210) | 410 problem+json | `request.failed` |
| Page answer (S1.1) | 200 `text/html`, `no-store` | — |
| Sign-in accepted, a sign-out, a consent answer (S1.2) | 303, `Location`, `no-store` | — |
| Hosted operator console path (`/internal/…`) | 501 problem+json | `route.not_implemented` |

The 2xx answers are the page routes — `/login` (GET and HEAD) and, on a hosted install, `/claim` —
plus, since S1.3, `GET /settings/security` for a role that has the `users` permission, the CORS
preflight (204, which carries no data and needs no session), since S1.4 `GET /api/v1/session`,
which answers a visitor who has no session with `signed_in: false` and an empty token, since D200
the four public branding assets (`/theme.css`, `/labels.css`, `/manifest.webmanifest` and
`/favicon.ico`, GET and HEAD), and `GET /api/v1/branding` (D181) and `GET /api/v1/openapi.json`
(D206, the document in the bundle), which answer a visitor too because their route rows say
`public`. Since S3a the restore-upload routes answer 2xx too — `POST /api/v1/restores` (201 and
a `Location`), `GET /api/v1/restores/{id}` (200), `POST /api/v1/restores/{id}/chunks/{n}` (200),
`DELETE /api/v1/restores/{id}` (204), and since S3b `POST /api/v1/restores/{id}/finish` (200, the dry
run and the archive's facts) — but only to a caller whose role has `restore`, which is why the
sweep below sees them as 401: their answers are replayed against v3's captures in
`test/http/restores-api.spec.ts` and `test/http/restores-finish.spec.ts` instead. `confirm` is the one
restore route that is still unported (S3c) and answers 501. What is special about the session read is not that it is the
only 2xx under `/api` — it is not — but that its own writes are refused: by the consent filter, and
`/api/v1/me` by the `self` permission. `test/http/router.spec.ts` turns **every row** of the table into a request and
asserts both: the answer is one of the above, and the 2xx rows of that sweep are exactly that list —
a route that starts answering 200 without being in it fails the test. The sweep signs nobody in, so
`/settings/security` and `/account` answer their 303 there and their 200s are proved by
`test/http/security.spec.ts` and `test/html/account.spec.ts` instead. It runs with `APOTHEKE_HOSTED` unset, so `/claim` is the 404 below, not a 2xx.

`problem+json` is the PHP app's shape (`ApiResponse::problem()`): `type` is `about:blank`, `title` is
the HTTP reason phrase, `status`, `detail` for a human, and `code` for a client to match on.
`/readyz` keeps the body it has had since S0.3 (`title` names the reason); it is a v4-only probe and
the walkthrough and smoke test are written against it.

The header sets are copied, not tuned: `SecurityPolicy` (four headers) on pages, `ApiSecurityPolicy`
on `/api` (CSP `default-src 'none'`, `no-store`, HSTS only when `PUBLIC_URL` is https, no
`X-Frame-Options`). A problem+json answer keeps the set its filter chose.

## What is deferred, and why it is still closed

`DEFERRED` in `filters.ts`, asserted by name in the tests. `session`, `consent` and `apicsrf` left
this table in S1.2 and S1.4, and `formfields` in S1.7 (they decide for real now; this paragraph said
otherwise until then):

| Filter | Why not yet | What keeps it closed |
|---|---|---|
| `harness` | marks a PHPUnit request in the PHP process | nothing to read in a Worker, and nothing to allow |
| `opsbackup`, `opsaccounts` | the hosted operator console is C2 | the `/internal` paths they own answer 501 rather than pass |
| `requestcleanup` | frees an unfinished PHP upload's files | there are no uploads in phase 0 |
| `api` (CORS half) | `CORS_ALLOWED_ORIGINS` is not in v4's env contract | the list is empty, which is the PHP side's self-host default too |

## Differences from v3 so far

These are scaffolding, not the contract — P1/P2 restore v3's behaviour, and §4 freezes what must match
then:

- **A page route that needs a session answers v3's 303 to `/login` again**, and a signed-in role that
  lacks the permission answers v3's 403 with its message. Since S1.3 the check is `PermissionCheck`
  itself: the actor's role and the roles table's permissions, resolved once per request before the
  chain (`Ctx.actor`), because a filter cannot await. The phase-0 401 problem+json that stood here was
  scaffolding for a `/login` that did not exist yet; it does, so the redirect is real. A fetch asking
  for JSON still gets 401 JSON (`WantsJson`), and under `/api` the 401/403 problem+json is v3's own
  answer.
- **`POST /login` signs the user in**, as v3 does, since S1.2: the CSRF token, the per-address and
  per-account throttle, the password check and `session_regenerate_id(true)` on success. `/logout` and
  `/consent` answer with it. A fetch asking for JSON still gets JSON on a 405 (`WantsJson`).
- **`/healthz` and `/readyz` are answered before the chain**, in `src/index.ts`. `/healthz`
  reports Worker liveness without checking D1, R2, or installation readiness. `/readyz` checks
  installation boot, which can migrate and seed D1. The legacy `/health` alias still goes through
  the chain like any other route.
- **`/register` answers, page and POST (P7.4).** `SignInController::register()` and
  `AuthViews::register()`: registration closed is the error page at 404 with v3's sentence, a signed-in
  visitor is 303 `/`, the page is v3's byte for byte, and a POST is the page's own CSRF (419), then the
  `register` limiter (5 per hour per address, the sixth attempt a 429 page), then
  `Accounts::register()`: the four 422s re-render the page with v3's message and the typed name, an
  active account is signed in and 303s to `/?done=welcome`, a pending one to
  `/login?registered=pending`. Every answer — the page's bytes, each refusal's status and message, both
  `Location`s and the header sets — is compared with `test/fixtures/php-register.json`.
- **`/health` answers v3's document, and `/upload/check` its four statuses (P7.3).** `/health` is
  `HealthController::health`: `{"status":"ok","version":"…"}` as `application/json` with
  `Cache-Control: no-store`, or — when one `SELECT 1` through the request's `Sql` throws — the
  bodiless 500 v3 answers when its connection service does. Its body is compared with PHP's own in
  `test/parity/parity-recorder.spec.ts`, because that case already captured it. `/upload/check` is
  the forward-auth probe the FrankenPHP image asks before reading a body over 64 KiB: 204 for a
  signed-in request (whatever its role) or when sign-in is off, 401 for nobody, and — for a request
  whose `X-Forwarded-Uri` names an `/api` path — the API's problem+json: 413 `upload.too_large` when
  `X-Apotheke-Body-Length` is a decimal over 64 KiB, else 401 `auth.required`. It starts no session,
  and every answer is compared with `test/fixtures/php-upload-check.json`.
- **The four `/api/v1` session routes answer (S1.4).** `GET /api/v1/session`, `POST`, `DELETE` and
  `GET /api/v1/me` are `SessionController`'s, ported: the same `attemptSignIn()` as `/login` (one
  implementation, because v3 has one), the same cookie session, and the API's own CSRF rule
  (`ApiCsrf`): same-origin, a JSON body, and the token in `X-CSRF-Token`. Their answers are compared
  byte for byte — status, the pinned headers and the JSON — against `test/fixtures/php-api.json`,
  which `scripts/gen-api-fixture.sh` captures from the PHP app's own routes, and the bodies are also
  checked against `docs/api/openapi.yaml`. Two named differences from v3 on this surface:
  The Worker does not read `CORS_ALLOWED_ORIGINS` or allowlist third-party origins. Only the
  request origin and `PUBLIC_URL` origin are accepted; the Worker sends no `Expires`/`Pragma` headers, which
  PHP sends because `session_start()` runs.
- **The three permission-gated reads answer (Phase 2, D191/D198).** `GET /api/v1/users`,
  `/api/v1/roles` and `/api/v1/security` are `UsersController`'s, for the `users` permission: the
  accounts sorted by name, the roles built-in first with their permissions and account counts, and
  the sign-in policy (`POLICY`'s six keys, `trust_proxy` left out). The same `php-api.json` carries
  v3's answers to them, and `test/http/api-session.spec.ts` replays them byte for byte, including a
  viewer's 403 — so the refusal is v3's sentence, not v4's idea of one.
- **`/account` answers, with its header and menu (S1.5).** `GET /account` renders `AuthViews::account()`
  — the shell, `Page::simpleHeader()` with `Page::menu()`, the account card. `POST /account` changes
  the signed-in account's own password after checking the current one, and `POST /account/signout`
  rotates its session epoch. Every refusal is v3's: 403 "The current password is not correct.", the
  four 422s from `passwordValid()`, 419 from the page's own CSRF, and each one **re-renders the page
  with `#acct-err`** rather than answering a problem document; both successes answer 303 to
  `/account?done=pw|out`, with this session re-signed in under the new epoch (`keepSignIn`, so
  `session_days` does not start again) and every other session of the account stopped. The
  current-password check is throttled exactly as a sign-in is — `login_address` (30/900 s) and the
  per-account `login` bucket (10/900 s), counted before the check, cleared on success, a failure
  answered at `SignInPace`'s deadline — so `/account` is not an unthrottled password oracle. The page,
  both refusals and both POSTs are compared byte for byte against `test/fixtures/php-account.json`,
  captured over HTTP by `scripts/gen-account-fixture.sh` from two sessions of one viewer, an admin
  and a throttled account. The header and menu arrived with this slice because the account page is
  the first page whose v3 document renders them: `src/html/menu.ts` is `Page::simpleHeader()`,
  `Page::menu()` and `Viewer::bodyClass()`. **The guest branch in `AccountController::index()` is
  unreachable through these routes** — `self` refuses a guest first, so v3 answers 303 to `/login`
  and the fixture records that twice (nobody, and the guest-browsing visitor).
- **The failed sign-in is paced** (`SignInPace`, S1.4): every wrong name or password answers at
  v3's deadline (1000 ms, clamped to 400–10000), on `/login` and on `POST /api/v1/session`, so the
  answer time does not say whether an account exists. The wait is an `await`ed timer, not a blocking
  sleep: it costs wall time, not CPU time. A pending account still answers at once, as v3 does,
  because its password was right.
- **The Users & sign-in page answers, and so does its users half (S1.3).** `GET /settings/security`
  renders `SecurityView::page()` for a role with `users`, and `POST /settings/users…` creates, changes,
  approves, renames and deletes accounts. A refusal re-renders *that page* with v3's message and v3's
  status (409 last admin, 422 a taken name, 403 the admin-only guards, 404 an unknown action) rather
  than an error page of ours — the page is the answer, as it is in v3. The whole page answers since
  S1.8: its header (S1.8 closed the gap S1.3 inherited from a fixture that had stubbed the bar out)
  and the section's own settings form and password form — `POST /settings/security`,
  `/settings/security/reset`, `/settings/password` — which had been dead forms posting into a 501
  (D474). Both the 422 that re-renders the section and the plain 303 that saves it are v3's answers;
  the three paragraphs under "The security section's write side" below say what each arm carries.
- **The roles editor answers too (S1.3, increment 2b).** `POST /settings/roles`,
  `/settings/roles/{key}` and `/settings/roles/{key}/delete` create a role from its `perms[]` list,
  save a role's name and permissions, and delete a custom role into the one its accounts move to.
  Every rule is `RoleAdmin`'s: admin's permissions cannot change, a built-in role cannot be deleted,
  the guest role never gets `users`/`settings`/`backup`/`restore`, and no change may leave the install
  without an active account that can manage users — that last check runs *inside* the write's own
  batch, so two concurrent edits cannot both see a second manager. A refusal re-renders the page under
  Roles at v3's status (409 last manager, 409 admin, 409 built-in, 422 a bad name or move target, 404
  an unknown role); a fetch (`X-Requested-With: fetch`) gets `{ok, key}` or `{ok: false, error}`
  instead, which is the one place v3 answers this controller as JSON.
- Set `PUBLIC_URL` to the canonical HTTPS URL in the installation’s Worker configuration,
  as described in the [Worker runbook](../../docs/deployment-and-operations.md). `hostcheck`
  accepts IP literals, `localhost`, `*.localhost`, and the host from `PUBLIC_URL`.
  The Worker does not read `ALLOWED_HOSTS`, even though the legacy refusal text mentions it.

## Adding a route in P1/P2

1. Change `app/Config/Routes.php` in the PHP app, run `php spark apotheke:routes`, then `npm run routes`.
2. Write the handler and register it in `HANDLERS` in `src/http/router.ts` (keyed by the handler string the
   table records). Nothing else changes: the chain, the permission check and the 404/405 behaviour come
   from the table.

## What the tests prove

| Test | Proves |
|---|---|
| `routes-parity.spec.ts` | every row exists once, with the PHP app's method, path, handler, permission and filter list — and nothing extra. Removing a row, adding one or changing a permission fails it |
| `chain.spec.ts` | the chain a request runs is the one `Config/Filters.php` declares, asserted by *running* it (the trace), for the representative paths and for all 281 rows |
| `filters.spec.ts` | each filter on its own, including the fail-closed branches, and that the deferred list is exactly the written-down one |
| `router.spec.ts` | with nobody signed in, the 2xx rows are exactly the list it names from the table — `/login` (GET and HEAD), the CORS preflight, `GET /api/v1/session`, `GET /api/v1/openapi.json`, `GET /api/v1/branding` and the four branding assets with their `HEAD`s — so one that starts answering 200 unlisted fails there; every refusal is problem+json (or the two plain-text guards); the page 404/405 are v3's error page; the `/api` 404 and the `Allow` header are v3's |
| `http/backups-api.spec.ts` | `GET /api/v1/backups` and `/api/v1/backups/{id}` replay v3's own answers byte for byte (the list, `keep`, the zip with its filename and `Content-Length`, the 404): a backup is its manifest and the parts it names, a manifest whose part list does not describe its parts is not read, and the two routes need the `backup` permission rather than `restore`. One delta is asserted rather than smoothed: a part that is gone is v3's 410, and v3 could only deliver it with the zip's bytes in the body |
| `backup-writer.spec.ts` | the stored-backup **writer** (S2) is v3's: `store()` cuts the zip into parts of `partBytes`, writes the manifest last and describes every part in it, a store that fails or is stopped keeps nothing, `prune()` keeps the newest `keep()` and never counts an export, the orphan sweep takes a day-old folder with no manifest and leaves one whose manifest exists, and `discard()` deletes the manifest before its parts. The zip itself is compared with v3's own — entry names in order, method, size and crc32 — and `backup.json` byte for byte. The reader in that spec shares no code with the writer |
| `http/openapi.spec.ts` | `GET /api/v1/openapi.json` is `docs/api/openapi.yaml`'s own bytes — 200, `application/json; charset=utf-8`, the body's SHA-256 and length against the file — and the document's operations are exactly the table's, in both directions, so a document promising an operation nobody routed fails here rather than at a client |
| `http/security.spec.ts` | the Users & sign-in page renders for `users` and is refused to a viewer; a users POST without the token is v3's 419; a create writes the row and redirects with v3's toast; a refusal re-renders the page at v3's status; a roles POST without the token is v3's 419 rather than reaching its handler; creating, saving and deleting a role writes the row and redirects to v3's anchor; a fetch gets `{ok, key}` and `{ok: false, error}` |
| `html/security.spec.ts` | `SecurityView::page()` is byte-identical to the PHP app's output on a pinned state, in both its normal and its re-rendered form |
| `html/account.spec.ts` | `/account`, its password POST and its sign-out replay v3's 35 captured answers (status, pinned headers, bytes): the page for a viewer and an admin, both toasts, every re-render with `#acct-err`, both 419s, both 303s; `keepSignIn` keeps the sign-in time, the other session stops, the old password stops working, and the eleventh wrong current password is v4's 429 with `Retry-After` |
| `auth/permissions.spec.ts` | the permission list and the built-in roles' permissions are v3's own, compared against `php-permissions.json` generated from `Permissions.php` — a typo in either would grant or withhold a permission silently |
| `html/golden.spec.ts` | `/login`, the 404 and the 405 are byte-identical to the PHP app's own output, headers included |
| `html/assets.spec.ts` | every bundled asset is served with the SHA-256 the bundle recorded from `public/assets/`, the documented content types and cache headers, and a miss is uncacheable |
| `html/unported.spec.ts` | every page route that needs no session has a handler: the list it builds from the route table is empty — so a route added to `Routes.php` without one fails there, and one that started answering again cannot go unnoticed |
| `docs/router-doc.spec.ts` | every present-tense claim in THIS document that a route is not ported is resolved through the route table to its handler and fails when the handler exists (D490); the three claims it cannot resolve mechanically are named with their reasons, and a document that loses them fails |

## The page answers (S1.1)

`src/html/` is the view layer, ported from the PHP views rather than re-designed:

| File | What it is |
|---|---|
| `escape.ts` | `Page::e()`: `htmlspecialchars(…, ENT_QUOTES \| ENT_SUBSTITUTE, 'UTF-8')`, plus PHP's `ucfirst()` |
| `page.ts` | The shell: `Page::start()`, `consentNotice()`, `pageEnd()` and `brandLogo()`, and `Theme::safeBack()` |
| `views.ts` | `AuthViews::login()` and `Layout\ErrorPage::html()` |
| `menu.ts` | `Page::simpleHeader()`, `Page::menu()` and `Viewer::bodyClass()` (S1.5): the bar, the appearance switch, the links the role may use, the account and sign-in or sign-out |
| `account-view.ts` | `AuthViews::account()` (S1.5): the account card, the two forms and the `#acct-err` slot |
| `icons.ts` | `Icons::svg()` and its 39 icons, generated from `Icons.php` |
| `md5.ts` | `md5()`, for the `?v=` cache keys PHP derives — pinned to RFC 1321's vectors and to values PHP computed |

The whitespace is PHP's, including the artifacts: a `<?php ?>` block standing on its own line prints its
leading spaces and eats the newline after `?>`, which is why the login form's first field is indented by
eight spaces. That is v3's markup, and the golden fixture is what says so.

**Assets.** `public/assets/` is embedded in the bundle by `scripts/gen-assets.mjs` (a Worker has no
filesystem) and served by `src/http/assets.ts`, which is nginx's `location ^~ /assets/`: the file, its
content type (`text/css; charset=utf-8`, `text/javascript; charset=utf-8`), `Cache-Control:
public, max-age=31536000, immutable`, `nosniff`, and an uncacheable 404 for anything not in the bundle.
It answers before the readiness gate and outside the filter chain, as a static file does in v3.
`npm run assets:check` fails when the bundle and `public/assets/` disagree — and because the bundle
records each file's SHA-256, the test that serves it compares hashes, not bytes-by-eye.

**The golden fixture.** `test/fixtures/php-html.json` is the PHP app's own output for `GET /login` (200),
`GET /nope` (404) and `POST /settings` (405), captured by `scripts/gen-html-fixtures.sh` from a real
v3 install — CodeIgniter booted, SQLite migrated and seeded, served by `php -S`. `test/html/golden.spec.ts`
compares v4's answers with it byte for byte, normalised only for the CSRF token and a session id.

That script needs PHP 8.4 with `intl` and `pdo_sqlite`, which CI does not carry, so the fixture is
generated and committed and `npm run fixtures:check` (CI) hashes every PHP file and asset it depends
on: a change to one of them without a regeneration fails the build. Two details make it reproducible:
the script pins every asset's mtime to 0 before rendering (`AssetUrl::url()` hashes `mtime . size`, and
a checkout's mtimes belong to the checkout), and it renders into a fresh `DATA_DIR` with `APP_PASSWORD`
set and no `.env`, so the settings row is the fresh-install one.

Still not ported: the undo bar, and the **writer** behind custom branding — `LogoInstaller`, which draws
the six icons from a raster logo with Imagick. The five paths that *serve* a brand's files are ported
(D200, see the next section), so a logo in the store is served; nothing in v4 can put one there yet.
The menu, the header and the toast are
ported since S1.5 (`menu.ts`), and the page shell prints the default accent's markup and the consent
notice a first visit gets. The `theme` cookie is read since S1.7 (D152): `readPageData` resolves
`Theme::pref()` over the request's cookies and falls back to the `theme_default` setting, so a visitor
who has picked a theme gets it back on the next request, before first paint. The **write** answers
since S1.9: `POST /theme` (`ThemeController::save`) sets the cookie unconditionally and answers
`{ok, theme}` to a fetch or a 303 through `Theme::safeBack()`, with `Theme::cookie()`'s line exactly
as legacy `setcookie()` wrote it — 400 days, `path=/`, `SameSite=Lax`, and neither `Secure` nor
`HttpOnly`, because `theme.js` reads it.

## The branding surface (D200)

Five paths, ten route rows (five `GET`, five `HEAD`), permission `none` and no filters — they answer
before the session layer, which is what v3 asserts in `tests/Unit/BrandingControllerTest.php:122`:

| Path | What it is | Cache |
|---|---|---|
| `/theme.css` | `Accent::css()`: the generated accent, `''` for the default | `no-cache`, or `immutable` with `?v` |
| `/labels.css` | the print grid, from the seven `label_*` settings | the same rule |
| `/manifest.webmanifest` | `Branding::manifest()`, pretty-printed JSON | `no-cache` |
| `/favicon.ico` | the stored favicon when a raster logo put one in the store, else the bundled icon | `public, max-age=86400` |
| `/brand/{file}` | one of `BrandStore::FILES`' eight names | `immutable`, plus a CSP of its own |

`src/brand/` holds it: `accent.ts` is `Accent` (WCAG contrast, the fitted light and dark variants, and
the two hand-picked shades a stored default keeps), `store.ts` is v3's eight names over the `Blobs` port
under `brand/<name>` — reads only — and `web.ts` is the five handlers. `Blobs` gained one method,
`head()` (`{size, uploadedAt}`), because `Branding::version()` is
`substr(md5(modifiedAt . size . icon_background), 0, 8)` and `get()` would download a 13 KB PNG to read
a timestamp.

The oracle is `test/fixtures/php-branding.json`: **43 answers** captured by
`scripts/gen-branding-fixture.sh` from a v3 install, in the three states v3's own golden covers (no brand
file, an SVG logo, a PNG logo), replayed by `test/http/branding-web.spec.ts`. Two things are normalised
and nothing else: a bundled asset's `?v=` (it hashes a file's mtime) and a brand file's (it hashes an R2
object's). The brand buster's value is not lost — the fixture records each state's real ones and the spec
pins `BrandStore.version()` against them.

What a reading of v3 gets wrong, and the fixture catches: the manifest's first icon is the literal
`/assets/icon.svg` with no `?v=` when no logo is set, while the three PNGs carry one; `/favicon.ico` is
86,400 s rather than `immutable`; and the refusal for a name that is not in `FILES` carries no
`Content-Type` and no `Cache-Control` at all. `HEAD` on any route now answers the GET's headers with no
body, which is what v3 and every web server do — the router strips it once, in `routeRequest`.

### Original uploads

Item photos accept JPEG. Attachments can admit JPEG, PNG and simple still WebP
(one VP8 or VP8L chunk, not extended or animated WebP), PDF, or both groups,
according to `attach_types`. Downloads preserve the uploaded bytes.

PDF support is deliberately narrow, not a general PDF reader. The first profile
admits one-page ASCII text PDFs (1.4–1.7, at most 1 MiB) with five ordered
objects: catalog, page tree, page, a built-in Type 1 font, and an uncompressed
text stream. It checks the allowed dictionaries and text operators, references,
stream length, classic cross-reference offsets, trailer and end of file. Most
PDF exports, including scans, multipage documents, compressed or encrypted
files, forms, annotations and embedded files, do not match and are rejected.
