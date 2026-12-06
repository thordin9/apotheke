# Self-host with Docker

Apotheke v4 on your own machine, in two containers. This is the walkthrough plan §11 asks for: it is
meant to be followed literally, by someone who has not read the plan, on a fresh machine.

Read the section **What is not exercised here** before you trust this stack with data you care about.

## What you get

| File | What it starts |
|---|---|
| `docker-compose.yml` | `apotheke` + `rqlite`: the app, and a database beside it that can snapshot and replicate |
| `docker-compose.sqlite.yml` | `apotheke` alone, on local SQLite — one process, one volume |
| `.env.example` | every setting, with a safe default and a comment |

**Where these files live right now (plan D16).** Until the v4 cutover they are `v4/docker-compose.yml`,
`v4/docker-compose.sqlite.yml` and `v4/.env.example`: the repository root still ships v3's
`docker-compose.yml` and `.env.example`, which are the files today's v3 installs run. Nothing at the
root is touched before P7 — pulling this branch must never break a working v3 install. The commands
below assume you are in `v4/`.

**What ships at release is the root-level path.** P7's cutover moves these three files to the
repository root in one PR, leaving v3's stack beside them for exactly one release as
`docker-compose.v3.yml`, so an operator can roll back by pointing at that file. From then on the
commands below run from the repository root and `scripts/selfhost-smoke.sh` takes
`docker-compose.yml` as its argument — the same script, unchanged.

Both files publish exactly one port, `9091`, for the app. The database port is **not** published: the
app reaches rqlite at `http://rqlite:4001` on the compose network.

## Before you start

- Docker Engine 24+ with Compose v2 (`docker compose version` must work — the `docker-compose`
  script is not supported by these files).
- About 2 GB of disk: the skeleton image builds the Node workspace, `node_modules` included.
- A password for the first `admin` account, at least 8 characters.

Nothing else. No database to prepare, no image to pull by hand.

## Start it

```sh
cd v4
cp .env.example .env

# 1. Pick the first admin's password. Without this the seed phase refuses and /readyz stays 503.
#    Every other value in .env has a working default.
$EDITOR .env          # set APP_PASSWORD=...            (and APP_KEY=..., see below)

# 2. Start the default stack (app + rqlite).
docker compose up -d

# 3. Watch it come up. First boot runs the whole migration chain and the seed phase.
docker compose ps
curl -s http://localhost:9091/healthz; echo
```

`/healthz` answers `{"ok":true,"driver":"rqlite"}` as soon as the process is up — it does not touch the
database, so it also answers while rqlite is still electing itself. The one that proves the install
is ready is:

```sh
curl -s http://localhost:9091/readyz; echo
# {"ok":true,"schema":"0036","seed":"done","driver":"rqlite"}
```

`/readyz` returning `503` with `"title":"seed.pending"` means the boot is still working; with
`"title":"seed.refused"` it will not finish until you fix what the `detail` names (usually a too-short
`APP_PASSWORD`).

**This is the surface so far.** A route the port has no handler for is refused rather than faked:
`/labels` answers `501` `route.not_implemented` problem+json today, and the router and the filter
chain behind that landed in S0.5. What answers is now far more than the sign-in surface this
walkthrough was written around — the catalogue, the Control Panel, the CSV import and the backup
routes all do: `/login` renders the sign-in form and `POST /login` signs the seeded `admin` in with
the `APP_PASSWORD` set above, `/account` carries its password change and "sign out everywhere"
POSTs (S1.5), `/settings/security` answers with its users and roles POSTs (S1.3), `/` is the
catalogue (S2.2), and the JSON session API is `GET|POST|DELETE /api/v1/session` and `GET /api/v1/me`
(S1.4). Item 6 below is the list of what answers and what does not.

To set `APP_KEY` (encrypts stored credentials at rest), generate one and paste it in:

```sh
openssl rand -base64 32
```

Leaving it empty works; stored secrets are then kept unencrypted. Changing it later makes existing
encrypted values unreadable — decide before you store any.

## The single-process variant

```sh
docker compose -f docker-compose.sqlite.yml up -d
```

Same app, same port, same first-boot behaviour; the installation's SQLite database lives inside the
`apotheke-data` volume. This is the option for one node on one disk. You lose replication and
snapshots, and you gain one less process to watch. Both files use their own compose project name, so
you can keep both around — but they both want port 9091, so stop one before starting the other.

That file is an ordinary SQLite database under `<volume>/state`, in WAL mode. The app never opens it
itself — the installation's Durable Object does — so read it with the `sqlite3` CLI only while the
stack is stopped, and do not expect a second process to write beside it. CI's `sqlite` job boots this
driver and reads what it wrote (36 migrations, the seeded `admin`, 64 settings rows);
`v4/docs/adapters.md` says what that proves and, more usefully, what it does not.

## Healthchecks, and why they are what they are

- **The app is probed on `/healthz`, never `/readyz`.** `/readyz` is answered before the router
  (`v4/src/index.ts`), so an anonymous probe gets an answer today; the reason it is the wrong gate is
  what a `503` means. A fresh rqlite node still electing a leader, a boot in progress, or a seed
  refused for a too-short `APP_PASSWORD` all make readiness false while the process is working
  perfectly, and a healthcheck that fails for those reasons restart-loops a good container.
  `/healthz` means "the process is up", which is what a container healthcheck is for. Curl `/readyz`
  yourself when you want to know whether the install is up — that is what it is for.
- **rqlite is probed on rqlite's own `/readyz`.** That endpoint needs credentials as soon as the node
  is started with `-auth`, so the healthcheck passes `RQLITE_AUTH` from `.env`; with `RQLITE_AUTH`
  empty it degrades to a TCP connect on 4001. A `401` is never treated as healthy.
- **`depends_on: service_healthy` only orders the cold start.** It does not survive rqlite restarting
  while the app is running. What makes that case work is the app's own retry policy: a request that
  finds the database unreachable is retried by `/readyz` with a one-second cooldown, one attempt at a
  time, and the driver retries reads and keyed writes. Do not add restart-order tricks — restart
  rqlite whenever you like:

  ```sh
  docker compose restart rqlite
  curl -s -o /dev/null -w '%{http_code}\n' http://localhost:9091/healthz   # 200 throughout
  ```

## Logs

```sh
docker compose logs -f apotheke
docker compose logs -f rqlite
```

## Upgrade

```sh
docker compose pull      # rqlite, when a new tag is pinned
docker compose build     # the app image, while it is the skeleton
docker compose up -d
```

Migrations run on boot, inside the installation's lock, before the app serves. A database written by a
**newer** image is refused with an explicit `/readyz` answer (`"title":"schema.newer"`) rather than
half-migrated. **Downgrade is "restore the backup"** — that is the whole story, and it is why the
backup below matters more than the upgrade.

## Backup and restore

The backup of record is the app's own ZIP export, from the UI. It is the same format v3 uses, and it
is the only thing restore accepts. `GET /backup.zip` answers: sign in as the seeded admin, and the
download is a complete archive (`attachment; filename="apotheke-backup-<Y-m-d-His>.zip"`, generated
in full before the response starts). The smoke takes one on both compose files on every run.

**Restore uploads, checks and applies a ZIP.** `POST /backup/restore` stores the upload and runs the
dry run — the page lists the tables, the photo count and any warnings — and
`POST /backup/restore/confirm` queues the job, which **replaces the catalogue**: the rows are staged
under a fence and swapped in, the archive's settings are imported, and the pages read the restored
data. The smoke proves it on both compose files: an item created *after* the ZIP is gone after the
restore, and the one created before it is back.

Two limits worth knowing, both v3's own. A restore is **all or nothing by install**: it replaces every
carried table, so a backup from a lightly used install is not a merge. And the settings half is
performed by the account that asked — an editor, who may not change settings, takes v3's warning and
keeps the install's settings, while an admin's restore writes the archive's, **the security section
included** (require sign-in, guest browsing, registrations, the session limits, trust the proxy). The
account is read when the job runs, not when it was queued, so an account demoted in between restores
as its new role.

Keep the volume anyway (or the rqlite node-level backup below): a restore reads a ZIP this app wrote,
so it is not a substitute for a copy of the data directory when the app itself will not start.

For rqlite operators, a node-level extra (not a second product format):

```sh
docker compose exec rqlite rqlite -h 127.0.0.1 -p 4001 backup /rqlite/file/backup.db
```

A raw volume snapshot (`docker run --rm -v apotheke_rqlite-data:/data:ro ...`) works while the stack is
stopped. Neither replaces the ZIP: restoring from them is a database operation, not an Apotheke one.

Under `docker-compose.sqlite.yml` the volume **is** the installation, so back up the ZIP export, not
just the volume.

## Behind a reverse proxy

If anything sits in front of 9091 — nginx, Caddy, a load balancer — and it should if anyone but you
can reach the app, that proxy has one job the app cannot do for itself: **it must assert the client
address.** Apotheke keys its sign-in and registration limits on that address, a Worker is handed no
peer address, and an HTTP header is otherwise whatever the client sent.

Two lines, in the proxy's own syntax: overwrite `CF-Connecting-IP` with the address it accepted the
connection from, and do not forward the client's `X-Forwarded-For`. Copy-paste configurations for
nginx and Caddy, the exact header lines, and what happens when no header arrives — one sign-in
bucket shared by every client, so thirty failures from anyone refuse sign-in for everyone for
fifteen minutes — are in `v4/docs/self-host-workerd.md`.

Two consequences worth reading before you deploy:

- **Set `trust_proxy` on when TLS ends at the proxy** (Settings → Security). That switch covers
  `X-Forwarded-Proto` — the session cookie's `Secure` flag and the scheme of absolute URLs — and it
  is a *different* switch from the address: it does not gate `CF-Connecting-IP`, and setting it does
  not make the address trustworthy.
- **Publish 9091 on loopback only when a proxy fronts the app.** The compose files' `"9091:9091"`
  mapping publishes on every interface; `"127.0.0.1:9091:9091"` does not. A directly reachable app
  lets a client choose its own address header, and the limits become advisory.

## Troubleshooting

| Symptom | What it means |
|---|---|
| `/healthz` never answers, `docker compose ps` shows `starting` | The app is still booting (Node + wrangler + `npm ci` output in `logs`). First start is the slow one. |
| `/readyz` 503 `seed.pending` | Boot in progress, or the seed phase failed and is reporting below. Read `detail`. |
| `/readyz` 503 `seed.refused` | `APP_PASSWORD` is too short (or contains a NUL). Fix `.env`, `docker compose up -d` again. |
| `/readyz` 503 `database` | The app cannot reach rqlite. `docker compose logs rqlite`; a fresh node that has not elected a leader yet answers `503` and says so. |
| rqlite container unhealthy, app fine | Almost always `-auth` credentials: `RQLITE_AUTH` in `.env` must be the same single value the app and the node both read. A mismatched password makes `/readyz` answer `401`, which the healthcheck reads as unhealthy — correctly. |
| `port is already allocated` | Another stack or a v3 install owns 9091. Change the published port in the compose file, or stop the other one. |
| Everyone answers `429 Too many attempts` after one machine's failures | Every client is in the shared address bucket: nothing is asserting `CF-Connecting-IP`. See "Behind a reverse proxy". |
| Everything works but the browser shows the wrong links | Set `PUBLIC_URL` to the address you actually use, no trailing slash. |

`docker compose config` is safe to paste into an issue **only from a checkout without `.env`** — the
compose files hold no secrets, but the command interpolates the `.env` that is present.

## What is not exercised here

Stated plainly, because a self-host promise that hides its edges is worse than no promise:

1. **The image is a skeleton, not the release image.** `docker/Dockerfile.stub` installs the workspace
   and runs the real Worker under `wrangler dev`: real code, real migrations, real seed, real
   `/healthz` and `/readyz`. What it is not: a hardened production container (it runs as root, ships
   dev tooling, and starts slower than a built bundle will). The shipping image is P6.
2. **No TLS between the app and rqlite.** Over the compose network the driver speaks plain HTTP. The
   driver supports `https://`, but a self-signed certificate would need runtime trust and there is no
   insecure switch; that work is G6, not this skeleton.
3. **The database port is not published, and that is the security model here.** If you publish 4001
   for debugging, set `RQLITE_AUTH` first. An unauthenticated published rqlite is readable by anything
   that can reach the host.
4. **No hosted-D1 coverage.** These files are the self-host path only. Hosted installations run on D1
   (plan §10.4); the emulated binding is tested in CI, hosted D1 is phase 1.
5. **One volume for rqlite, not two.** rqlite v10.7.4 keeps the raft log and the SQLite database
   inside one data directory (`raft.db`, `raft/`, `db.sqlite`) and has no flag to split them, so this
   stack mounts one volume at `/rqlite/file` with `DATA_DIR=/rqlite/file/data`. Plan §11's two-volume
   row was **corrected to match** in revision 13 (**D17**): the plan and these files now agree.
6. **A working sign-in, and a UI only as far as `/login`, `/account` and `/claim`.** `/login`
   renders the page PHP renders (S1.1) and `POST /login` signs in (S1.2); the app's own error pages
   are back for a page-level 404/405. With a session cookie and the consent cookie, `POST /login`
   answers `303` back to `/`, `GET /logout` answers `303` (to `/login`), and `POST /consent` records
   the notice's answer. Without consent a write is refused `403` `consent_required` and no session
   cookie is set — that gate is the contract (D20), not a bug to work around. A page route that is
   not implemented yet — `/labels` and `/stocktake` are two — answers `501`, or `303` to `/login`
   where it needs a session.
   `/claim` is the hosted first-admin link: `404` unless `APOTHEKE_HOSTED` is on — this walkthrough
   does not set it, so expect the 404 — and with it a valid token creates the admin once (S1.2b).
   Since S1.3 the Control Panel's Users & sign-in page answers too: sign in as the seeded admin, then
   `GET /settings/security` is `200` and lists the accounts and the roles editor. Its users half
   works — `POST /settings/users` (and `/settings/users/{id}/{role,password,rename,approve,delete}`)
   adds and changes accounts and answers `303` to `/settings/security?done=…#users`, or re-renders the
   page with v3's own message and status (`409` for the last admin, `422` for a taken name, `403` for
   the admin-only guards). Its roles half works too: `POST /settings/roles` (and
   `/settings/roles/{key}`, `/settings/roles/{key}/delete`) creates a role, saves its name and
   permissions, and deletes a custom role into the one its accounts move to — `RoleAdmin`'s rules, the
   last-manager check included, so removing the last way to manage users is refused `409`. The
   settings form answers since S1.8: `POST /settings/security`, `POST /settings/security/reset` and
   `POST /settings/password` save, reset and change the password.
   Since S1.5 the account page answers as well: `GET /account` is `200` for a signed-in account (the
   route's permission is `self`), `303` to `/login` for a visitor or a guest-browsing one, and `403`
   with v3's "your role does not allow this" sentence for the anonymous admin of a sign-in-off
   install. `POST /account` changes the password — `303` to `/account?done=pw` on success, or the page
   re-rendered with `#acct-err` and v3's status for a refusal: `403` for a wrong current password,
   the four `422`s from `passwordValid()`, `419` without the page's CSRF token, and `429` when the
   current-password check is throttled exactly as a sign-in attempt is. `POST /account/signout`
   revokes every other session and answers `303` to `/account?done=out`, this device staying signed
   in.
   What does answer: `/healthz`, `/readyz`, `/assets/…` (the bundle), `/login` (GET/HEAD `200`, POST
   `303`), `/logout`, `/consent`, `/claim` (hosted), `/account` (`200` for a signed-in account, `303`
   to `/login` otherwise, `403` for the anonymous admin of a sign-in-off install) with `POST
   /account` and `POST /account/signout`, `/settings/security` (`200` for a role with `users`, `303`
   to `/login` otherwise) with its users and roles POSTs, the JSON session API — `GET
   /api/v1/session` `200` with the state, `POST /api/v1/session` `200` with the same state on a
   successful sign-in (`400`, `401`, `403`, `409`, `415`, `422`, `429` otherwise — `401` is a wrong
   username or password — problem+json with v3's `code`), `DELETE /api/v1/session` `204` with no body
   at all, and `GET /api/v1/me` `200` for a session, `401`/`403` otherwise; a non-safe API request
   without `X-CSRF-Token` is refused `403` `csrf.invalid`, which is the API's gate and not the page's
   `419`; the page error pages, the `/api` 404 (`not_found`, problem+json) and 405s with `Allow`.
   `/readyz`'s `"seed":"done"` therefore means the install is complete; the seeded `admin` can sign
   in with the `APP_PASSWORD` you set above.

## Where the automation lives

`scripts/selfhost-smoke.sh` runs against **both** compose files in CI, on a clean state, and
asserts more than the boot: `/healthz`, `/readyz`, the container healthchecks, a second boot that
changes no seeded row (the admin, the 64 settings, the seed stamp **and the starter locations and
categories**), the seeded admin signing in, an item created through the form, `GET /backup.zip`, the
restore upload, its dry run and its completed job (the item created after the ZIP is gone and the
earlier one is back), and — after `docker compose restart` of both services — the item read back out
of the volume through the selected driver. One clause is named on stdout rather than skipped:
uploading a photo, whose POSTs wait on the image codec (plan S2.2g).

The narrower page and API answers are pinned by the suite's captures from v3 instead
(`v4/test/fixtures/php-*.json`).

```sh
# from the repository root; the compose file is the argument
scripts/selfhost-smoke.sh v4/docker-compose.yml
scripts/selfhost-smoke.sh v4/docker-compose.sqlite.yml
```

It fails — it does not skip — when the Docker CLI is missing, because a smoke test that skips is how
a green job ends up testing nothing.

`v4.yml` also carries a `sqlite` job beside `d1` and `rqlite`: the same suite with `DB_DRIVER=sqlite`
named rather than inherited, `test/sqlite.spec.ts` (the driver's own contract), and a workerd boot
whose database file is then inspected as bytes — migrations, seed and FTS5 objects, and no D1 file at
all, which is the inverse of what the `d1` job asserts about the same file.
