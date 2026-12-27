> Historical v3 reference only. For v4 use the [Worker runbook](deployment-and-operations.md).

# Configuration

Apotheke reads its settings once per request (`Core\Config\ApothekeConfig`, with the loader in
`modules/Core/Config/config-functions.php`) from three layers; later layers win:

1. built-in defaults (`config_defaults()`),
2. a PHP config file: `config.php` in the project root, or the file named by `APOTHEKE_CONFIG`,
3. environment variables.

**Empty environment variables are ignored.** That is deliberate: a compose file can say
`APP_PASSWORD: ${APP_PASSWORD:-}` without ever wiping a value set in `config.php`.

## Bootstrap settings vs. the Control Panel

Since the Control Panel (see [control-panel.md](control-panel.md)) there are two kinds of settings:

* **Bootstrap** — needed before the database can be opened: `data_dir`, everything under `db.*`, `seed_defaults` and the
  config-file path. They are only read from `config.php` / the environment and are shown read-only under
  **Settings → System**.
* **Everything else** (marked *DB* in the table below) — stored in the database. `config.php` / environment values are
  only the **initial defaults**: the `0013_settings` migration copies them into the `settings` table on a new install or
  an upgrade, and *Reset to defaults* in the panel goes back to them. After that, change them in the panel or with
  `php bin/settings.php set KEY VALUE`; editing the environment no longer changes an existing database.

## `config.php`

Copy [`config.example.php`](../config.example.php) to `config.php` (it is git-ignored) and change what you need. The
file must `return` an array; it is merged recursively over the defaults, so you can leave out anything you don't change:

```php
<?php
return [
    'timezone'     => 'Europe/Athens',
    'app_password' => 'change-me',
    'db'           => ['driver' => 'pgsql', 'host' => 'db.lan', 'password' => 'secret'],
    'currency'     => 'CHF',
];
```

## Every setting

| `config.php` key | Environment variable | Default | Where | Meaning |
|---|---|---|---|---|
| `data_dir` | `DATA_DIR` | `<project>/data` (`/data` in the Docker image) | bootstrap | Served photos (`images/`), thumbnails (`thumbs/`), sessions (`sessions/`), temporary files (`tmp/`) and, by default, the SQLite file and the camera uploads (`originals/`). Created if missing. |
| `originals_dir` | `ORIGINALS_DIR` | *(empty → `<data_dir>/originals`)* | bootstrap | Byte-identical camera uploads. Empty, or a relative path, stays outside `public/`. An absolute path is used as given. Not served over HTTP. |
| `timezone` | `TZ` | `UTC` (`Europe/Athens` in `docker-compose.yml`) | DB — Currency, dates & time → Time zone | Time zone for displayed times, the statistics buckets and "today" (lending due dates). |
| `app_password` | `APP_PASSWORD` | *(empty)* | DB — Users | Password of the first account `admin` (stored as a hash when the database is created; sign-in on). Like every password it needs at least 8 characters, not only spaces, and no null character: any other value stops the first start (Docker exit 78) or `bin/migrate.php` with a message that doesn't show it. Empty means no login; the Docker image then refuses to start unless sign-in is already on in the database or `ALLOW_NO_LOGIN=1` is set. Later: Settings → Users & sign-in or `php bin/settings.php user password admin`. Optional with `APOTHEKE_HOSTED`: set, it creates `admin` as above; empty, the first admin comes from the first-admin claim. |
| `db.driver` | `DB_DRIVER` | `sqlite` | bootstrap | `sqlite` or `pgsql`; anything else is an error. |
| `db.sqlite_path` | `SQLITE_PATH` | `<data_dir>/catalog.sqlite` | bootstrap | SQLite database file. |
| `db.dsn` | `DB_DSN` | *(empty)* | bootstrap | Full PDO DSN for PostgreSQL; overrides host, port and name. CI4's `DsnTranslator` accepts `sqlite:<path>` (including `:memory:`) and `pgsql:host=…;port=…;dbname=…` with optional `sslmode`, `connect_timeout`, `options` and `service`. Keywords and values are read as PDO and libpq read them: `;` separates like a space, whitespace around a key and around `=` is ignored, an unquoted value ends at the first space (a backslash escapes the next character), and a single-quoted value may hold spaces, `;`, `\'` and `\\`. A value libpq would reject, such as an unquoted `password=a b`, stops boot. The `pg_connect` string quotes every value as `key='value'`, escaping `\` and then `'`. Anything else stops boot. The page says the database settings could not be used and includes no DSN parts. The log line lists only the driver, host, port and database name. |
| `db.host` | `DB_HOST` | `127.0.0.1` | bootstrap | PostgreSQL host. |
| `db.port` | `DB_PORT` | `5432` | bootstrap | PostgreSQL port. |
| `db.name` | `DB_NAME` | `apotheke` | bootstrap | PostgreSQL database. |
| `db.user` | `DB_USER` | `apotheke` | bootstrap | PostgreSQL user. |
| `db.password` | `DB_PASSWORD` | *(empty)* | bootstrap | PostgreSQL password. `DB_USER` and `DB_PASSWORD` win over a `user` or `password` in `DB_DSN`, including the default user and an empty password, which is what the PHP 8.3 image (up to 2.6.x) did; the shipped image is PHP 8.4 since [#132](https://github.com/thordin9/apotheke/pull/132), so the legacy app there follows the PHP 8.4 rule below. CI4 applies this rule itself, so it is the same on PHP 8.3 and 8.4, and logs one warning (without the values) per PHP process when the DSN's credentials differ: once per request under php-fpm, once per `spark` run. The legacy app's result depends on the PHP version: on PHP 8.4, PDO lets an exact `user=` or `password=` in `DB_DSN` win instead, and it drops `DB_USER` / `DB_PASSWORD` whenever the DSN contains the text `user=` or `password=` anywhere (for example inside `options` or `application_name`, or the `sslpassword` keyword). CI4 normally passes the resolved user and password to PDO. Only when another setting has such text does it write them into the DSN itself, as the last quoted `user` and `password` keys, and pass no credentials to PDO. PDO turns every `;` in the DSN into a space, so a `DB_USER` or `DB_PASSWORD` containing `;` is still passed to PDO. If the DSN has `user=` (for that user) or `password=` (for that password) text in another setting, boot (and `apotheke:migrate`) stops with a message that names the problem but no values. Nothing is stripped silently. Connection errors from either CI4 connection never include the DSN, the user or the password. |
| `db.schema` | `DB_SCHEMA` | *(empty)* | bootstrap | Optional PostgreSQL schema (`search_path`). Created only when missing. `trust_proxy` is read from `settings` in that schema, on a separate connection so the app connection stays open. CI4 reads it once per request. |
| `uploads.max_mb` | `MAX_UPLOAD_MB` | `20` | DB — Photos & uploads | Server-side upload limit per photo in MB. Also raise PHP's `upload_max_filesize` / `post_max_size` (and the web server's body limit) if you increase it. |
| `uploads.full_max` | `IMAGE_FULL_MAX` | `1600` | DB — Photos & uploads | Longest side in px of stored photos. |
| `uploads.restore_chunk_kb` | `RESTORE_CHUNK_KB` | `8192` | bootstrap | Largest chunk in KiB of a chunked restore upload (`/api/v1/restores`). Clamped to 64–16384. The chunk size used is also never more than PHP's `upload_max_filesize`, or `post_max_size` less 64 KiB (2 MiB with PHP's and cPanel's default 2M; the image allows 20M, so 8 MiB). A proxy or host that caps request bodies lower still needs a smaller value. |
| `uploads.restore_max_mb` | `RESTORE_MAX_MB` | `520` | bootstrap | Largest backup in MB a chunked restore upload accepts in all (the restore page's own limit is the web server's, 520 MB in the image). Clamped to 1–4096. On local disk the uploads wait in `DATA_DIR/uploads/restore`, so leave that much free disk (a start needs the size plus 64 MiB free). With storage explicitly set to R2, the chunks, manifest and lease stay in that bucket; the start still needs room in the temporary directory to assemble the zip. |
| `uploads.restore_max_uploads` | `RESTORE_MAX_UPLOADS` | `8` | bootstrap | Most chunked restore uploads open at once, all accounts together (one per account). Clamped to 1–64. When it is reached, another account's unconfirmed upload idle for 10 minutes gives way to a new one (otherwise uploads go after an hour). The trade-off: a higher value lets more people restore at once but lets as many accounts with the backup permission hold the slots; a client that pauses for 10 minutes while the cap is full has to start again, even when its upload is fully sent and only waits for `confirm`. Set it to the number of accounts that may restore at once; raise it (in `.env` or `config.php`, then restart) if people report restore uploads that went missing between `finish` and `confirm`. |
| `uploads.restore_db_max_mb` | `RESTORE_DB_MAX_MB` | `0` | bootstrap | A staged restore's limit for the whole database, in MB (0 is none). Checked before staging starts: the current data and the staged copies must fit together (see [Restore on the edge](database.md#restore-on-the-edge)). Set it to the database's own limit on D1 or Durable Object SQLite. Clamped to 0–1048576. |
| `uploads.restore_keep_backups` | `RESTORE_KEEP_BACKUPS` | `5` | bootstrap | How many of the backups a restore makes first are kept (the newest). Before each restore the whole catalog is backed up into the data storage under `backups/`: `DATA_DIR/backups/` on local disk, the installation's `backups/` prefix on object storage. Clamped to 1–50. Listed on the backup page and by `GET /api/v1/backups`. |
| `uploads.thumb_max` | `IMAGE_THUMB_MAX` | `480` | DB — Photos & uploads | Longest side in px of thumbnails. |
| `page_size` | `PAGE_SIZE` | `60` | DB — List → Items per page | Items per page in the list (*Show more* loads the next page). |
| `currency` | `CURRENCY` | `EUR` | DB — Currency, dates & time | Currency of purchase prices and value totals (ISO code or symbol, max. 8 characters). Only a label: no conversion. |
| `expiry_soon_days` | `EXPIRY_SOON_DAYS` | `30` | DB — Thresholds & limits | Window for *Expiring soon*: an item whose expiry/warranty date is between today and today + N days. Clamped to 1–3650. |
| `public_url` | `PUBLIC_URL` | *(from the request)* | DB — General → Public URL | Base URL encoded in QR labels, e.g. `http://192.168.1.10:9091`. Without it the scheme and `Host` of the current request are used (only a `Host` that passes the Host check). Its host name is always accepted by the Host check. With `https://`, the session cookie is `Secure` on requests for that host. On the CI4 build it is also CI4's base URL for every request (`base_url()`, `site_url()`, redirects): the setting, else this request's scheme (honouring `trust_proxy`) and a `Host` that passes the Host check, else `localhost`. |
| `allowed_hosts` | `ALLOWED_HOSTS` | *(empty)* | bootstrap | Extra host names the app answers to, comma-separated (`apotheke.lan,nas.lan`; ports ignored; `*` = any). IP addresses, `localhost`, the machine's host name and `PUBLIC_URL`'s host are always accepted; other names get 421, including on the health checks `/healthz` and `/health`, so probes must use an allowed host. See [Host names](deployment-and-operations.md#host-names). |
| `seed_defaults` | `SEED_DEFAULTS` | `true` | bootstrap | On a brand-new database, create starter locations (Box 1 ★, Living room, Kitchen, Garage, Basement, Attic) and categories (General ★, Tools, Electronics, Kitchen, Documents, Hobby, Clothing, Shoes, Books, Lighting). Only ever on a new database: upgrades never add categories. |
| `trusted_proxies` | `TRUSTED_PROXIES` | *(none)* | bootstrap | Addresses or CIDR blocks of your own reverse proxies, comma-separated in the environment (`127.0.0.1, 192.0.2.0/24`). `X-Forwarded-For` is read only when `trust_proxy` is on and the connecting peer is listed in `trusted_proxies` / `TRUSTED_PROXIES`. The client is the rightmost hop that isn't itself a listed proxy. With `trust_proxy` on and an empty list, the connecting address is used. The per-address sign-in cap (30 / 15 min) counts that address, so a proxy left out of this list makes every client share one cap. |
| `—` | `TRUST_PROXY` | *(unset)* | bootstrap | When `1`, `true`, `yes` or `on`, the app treats `X-Forwarded-Proto` as it does with the Control Panel **Trust the reverse proxy** setting. The hosted Worker sets this in the container and overwrites `X-Forwarded-Proto` and `X-Forwarded-Host` from the original request, so a client cannot spoof them. Leave it unset when self-hosting: only the Control Panel setting applies, as before. `X-Forwarded-For` still requires the connecting peer to be listed in `trusted_proxies`. |
| `—` | `APOTHEKE_EDGE_CLIENT_IP` | *(unset)* | bootstrap | When `1`, `true`, `yes` or `on`, the sign-in and registration rate-limit key uses `X-Apotheke-Client-IP` if that value is an address. The hosted Worker sets this in the container and overwrites the header from `cf-connecting-ip`. Leave it unset when self-hosting: `TRUST_PROXY` alone does not enable it, and Caddy drops a client-supplied copy unless the flag is `1`. Never shown in the Control Panel. |
| `sign_in_fail_ms` | `SIGN_IN_FAIL_MS` | `1000` | bootstrap | Milliseconds from the start of a request to the answer of a failed password check (sign-in, current password, turning sign-in back on), whatever the account and its stored hash. Clamped to 400–10000. A success does not wait. Both apps read it: `SIGN_IN_FAIL_MS` in the environment wins over `sign_in_fail_ms` in `config.php`, which wins over the default. CI4's former own names, `signin.failDeadlineMs` in `.env` and `signin_failDeadlineMs` in the process environment, are no longer read (setting them has no effect; use `SIGN_IN_FAIL_MS`). CI4's deadline starts when its controller runs, not at the request start. |
| `real_ip_header` | `REAL_IP_HEADER` | *(empty)* | bootstrap | A header your reverse proxy puts the client address in, such as `CF-Connecting-IP` behind a Cloudflare Tunnel. It is read only when `trust_proxy` is on and the connecting peer is listed in `trusted_proxies`; from any other peer it is ignored. When it is missing or not an address, `X-Forwarded-For` is used as before. |
| `proxy_shared_secret` | `PROXY_SHARED_SECRET` | *(empty)* | bootstrap | For a reverse proxy that sends `X-Apotheke-Proxy: <the same value>`: the client address is then taken from `X-Apotheke-Client-IP`. Without the matching value that header is ignored, unless `APOTHEKE_EDGE_CLIENT_IP` is set (the hosted Worker uses that flag instead of this secret). Leave it empty when self-hosting unless you run such a proxy. Never shown in the Control Panel. |
| `cors_allowed_origins` | `CORS_ALLOWED_ORIGINS` | *(empty)* | bootstrap | Exact origins, comma-separated, that may call `/api/v1` from another host with the session cookie (`https://app.example.com`). Empty sends no CORS headers at all, which is right when the app and the API share one origin. `*`, `null` and paths are refused; `http://` only for a loopback origin with `CI_ENVIRONMENT=development`. |
| `hosted` | `APOTHEKE_HOSTED` | `false` | bootstrap | For the hosted service only. On, the plan's limits apply (items, photos, user accounts, upload size), sign-in stays on, the autofill URL is set by the hosting side, and `APP_PASSWORD` is optional: without it the container starts, no account is created, and the first admin comes from a one-time claim; with it, the account `admin` is created as on a self-hosted install ([operator console](operator-console.md#hosted-installations)). Leave it unset when self-hosting. |
| `hosted_claim_hours` | `HOSTED_CLAIM_HOURS` | `72` | bootstrap | How long a new first-admin claim stays valid, in hours (1–720). Used only with `APOTHEKE_HOSTED`. |

The Control Panel adds more DB settings with built-in defaults only (accent, logo, theme, number/date/time formats,
list sort/view, new-item defaults, loan period, saved-filter and photo limits, JPEG quality, and the sign-in limits
`session_days` and `session_idle_hours`); see [control-panel.md](control-panel.md#sections). `session_days` (default
30, at most 365) is how long a sign-in lasts, counted from sign-in. The server ends it when that time has passed;
later visits do not extend it. A session from before this check gets its sign-in time on the next request and is
not ended immediately. `session_idle_hours` (default 168, at least 1, at most 8760) ends that sign-in after that
many hours with no request. The idle clock moves at most once a minute, and lowering the limit applies on the next
request. The favicon, the manifest, the theme and label styles, and `/healthz` and `/health` do not refresh it.
There is no `config.php` key for either.

The AI autofill byte cap (`autofill_max_image_bytes`, default `auto`) is one of those; see
[Maximum image size](autofill.md#maximum-image-size). On the CI4 build the cached `/v1/info` and the warn-once pair
live in `DATA_DIR/autofill/info.json` through the storage interface, not in CodeIgniter's `writable/` directory.

Values are normalised after loading: `data_dir` and `public_url` lose a trailing `/`, the numeric upload settings and
`page_size` are at least `1`, `seed_defaults` accepts the usual boolean spellings (`true/false`, `1/0`, `yes/no`,
`on/off`).

## Other environment variables

| Variable | Used by | Meaning |
|---|---|---|
| `AUTOFILL_UPLOAD_MAX_SIDE` | autofill | Longest side of the JPEG sent to the autofill service. Default `1600`, clamped to 64–4096. Never enlarges a smaller photo. The model’s image size, when the service lists one, is still the cap when it is smaller. |
| `AUTOFILL_UPLOAD_JPEG_QUALITY` | autofill | JPEG quality of that copy. Default `80`, clamped to 40–95. If the JPEG is still over the byte cap, quality steps down by 10 (60 is always tried), then the long edge shortens, until the JPEG fits. The cap applies to that JPEG, which is what the service limits; the multipart wrapper is not counted. This does not set the byte cap (`autofill_max_image_bytes` in the Control Panel). |
| `APOTHEKE_CONFIG` | app, CLI | Path of the config file instead of `<project>/config.php`. |
| `APP_KEY` | app, CLI | Base64 of 32 bytes. Encrypts stored secrets. Recommended, including for Docker. Empty leaves them unencrypted. A value that is set but unusable refuses secret saves. See [Stored secrets](#stored-secrets). |
| `APP_KEY_FILE` | app, CLI | Optional file with the same key text, outside the data directory and outside backup paths, readable by the app user. Ignored when `APP_KEY` is set. |
| `APP_KEY_NEW` | `bin/settings.php key rotate` | Replacement key for one rotation. Never put it in the command arguments. |
| `PORT` | Docker image | Port nginx listens on inside the container (default `9091`). Must be a number. |
| `APOTHEKE_APP` | Docker image | Empty (the default) or `ci4`: the container serves the CodeIgniter 4 app with the start-up sign-in check, and its first start after an upgrade signs everyone out once. `legacy` exits with code 64 (use a 2.6 image to stay on the legacy app); any other value exits with code 64. The app takes its settings only from this page: CodeIgniter's own dotted environment overrides (`app.*`, `database.*`, `cookie.*` and the like, also from `.env`) and config registrars are not read. |
| `CI_ENVIRONMENT` | CI4 app | CodeIgniter's environment. The image sets `production`, which is also the default when it is unset. `development` logs more; `testing` is for the test suites only. |
| `ALLOW_NO_LOGIN` | Docker image | `1`, `true` or `yes` lets the container start with sign-in off (no `APP_PASSWORD`, no sign-in in the database). Use it only on a trusted network. Empty, `0`, `false` or `no` (the default) keeps the start-up check, which exits with code 78 when sign-in is off ([Docker defaults](deployment-and-operations.md#docker-defaults-localhost-and-sign-in)). Any other value exits with code 64. |
| `APOTHEKE_JOBS_WORKER` | Docker image | Both images run the background jobs worker (`php spark jobs:work`, restarted with a backoff) as `www-data` next to the web server. Empty, `1`, `true` or `yes` (the default) keeps it on; `0`, `false` or `no` turns it off, for example when another container runs the worker. Any other value exits with code 64. Self-hosted images keep it on; the Cloudflare deploy (`apotheke-api`) sets `0`, since jobs there will run through a Cron Trigger or Queues ([Background jobs](deployment-and-operations.md#background-jobs)). |
| `APOTHEKE_PHP_WORKER` | FrankenPHP image | `1`, `true` or `yes` runs PHP in FrankenPHP worker mode (the app boots once per PHP thread, `public/frankenphp-worker.php`); empty, `0`, `false` or `no` (the default) keeps classic mode. Any other value exits with code 64. The Cloudflare deploy (`apotheke-api`) sets `1` (to roll back, ship the disable-worker-mode commit: [Worker mode rollback](deployment-and-operations.md#the-frankenphp-image)); the nginx image ignores it ([The FrankenPHP image](deployment-and-operations.md#the-frankenphp-image)). |
| `APOTHEKE_WORKER_MAX_REQUESTS` | FrankenPHP image | Worker mode only: requests each PHP worker serves before it recycles itself (FrankenPHP starts it again with fresh PHP state; 1.13.4 has no `max_requests`). Default `1000`; `0` means no cap. Anything else (not a whole number, negative, or 10 or more digits) is rejected: the worker logs a warning naming the value and uses `1000`. Each worker logs `apotheke: PHP worker started (recycles after N requests)` when it boots. The Cloudflare deploy (`apotheke-api`) always uses `1000`: the Worker does not pass this variable to the container (`edge/src/index.ts`, `startAndWait`). |
| `APOTHEKE_CLOCK` | app (tests) | Freezes the app's clock (`YYYY-MM-DD HH:MM:SS`, UTC). Used by the Playwright suite for deterministic screenshots; don't set it in production. |
| `TEST_PG_HOST`, `TEST_PG_PORT`, `TEST_PG_DB`, `TEST_PG_USER`, `TEST_PG_PASSWORD` | tests | PostgreSQL used by PHPUnit, `tests/run.sh` and the Playwright `pgsql-smoke` project. Defaults `127.0.0.1`, `5432`, `apotheke`, `apotheke`, `apotheke`. |
| `DB_DRIVER` | tests | `pgsql` runs PHPUnit / `tests/run.sh` against PostgreSQL. |
| `E2E_DOCKER_IMAGE` | Playwright | Adds the `docker-smoke` project, which runs the `@smoke` tests against that image instead of `php -S`. |
| `CI` | Playwright | CI mode: retries, the GitHub reporter, `forbidOnly`. |

## Stored secrets

Recoverable secrets the app stores are encrypted when a key is configured. Today that is the AI autofill access token (`autofill_token`). Password hashes are left as hashes. The whole database and the upload directories are not encrypted here; see [Deployment and operations](deployment-and-operations.md#security).

`APP_KEY` and `APP_KEY_FILE` are environment variables only. They are not keys in `config.php`, and they are not copied into the database.

### Envelope

The `settings` value is still a JSON string. With a key, the string is:

```
enc:v1:<base64>
```

`<base64>` is standard base64 (RFC 4648, with `=` padding) of a 24-byte nonce followed by the libsodium secretbox ciphertext. The nonce is new on every write (`random_bytes(24)`, `SODIUM_CRYPTO_SECRETBOX_NONCEBYTES`). The ciphertext is `sodium_crypto_secretbox`: the plaintext with a 16-byte Poly1305 tag at the end. The key is 32 raw bytes. A value without the `enc:v1:` prefix is older plaintext and is still read.

A port that reads this database, including a CodeIgniter 4 port, uses the same envelope and the same key source: strip `enc:v1:`, base64-decode, take the first 24 bytes as the nonce, and open the rest with `crypto_secretbox_open` and the 32-byte key from `APP_KEY` or from the file named by `APP_KEY_FILE`. The key is not in the database and not in a backup.

### Key

`APP_KEY` is the recommended source, and the one to use with Docker, so the key is not on the data volume. It is the standard base64 of 32 bytes. An optional `base64:` prefix is accepted, and surrounding space is ignored. Generate one before you save a secret. The placeholder in [`.env.example`](../.env.example) is empty; do not commit a real key.

```bash
php -r 'echo base64_encode(random_bytes(32)), PHP_EOL;'
php bin/settings.php key generate
```

`key generate` prints a key and stores nothing.

A non-empty `APP_KEY` wins over `APP_KEY_FILE`, including when `APP_KEY` does not decode. A configured key that cannot be used does not fall back to plaintext. The save is refused, the previous row stays as it was, and the Control Panel names the cause. The log names that same cause and does not include the key. A malformed `APP_KEY` logs `apotheke: APP_KEY is not a 32-byte key; stored secrets will not be saved.`

`APP_KEY_FILE` points at a file you create, with the same text. Keep it outside the data directory and outside every directory a backup can include (the data directory, `images/`, `thumbs/`, `files/`, `originals/`, and `ORIGINALS_DIR` when that path is elsewhere). The file has to be readable by the user the app runs as. Inside the image that user is `www-data` (uid 82, gid 82). `chown` runs on the host, where `www-data` is gid 33 on Debian and Ubuntu and some hosts have no such group, so use the number: `chown root:82 secrets/app_key && chmod 0440 secrets/app_key`. Outside Swarm, plain `docker compose` bind-mounts a `file:` secret with the host file's owner and mode and ignores uid, gid and mode. The same `root:82` and `0440` apply to that file. A path inside the refused directories is not used, including a symlink that resolves inside them, and a secret save is refused. The log says `apotheke: APP_KEY_FILE is inside the data directory or a backup path; stored secrets will not be saved.` A file the app cannot read is refused the same way (`apotheke: APP_KEY_FILE could not be read; stored secrets will not be saved.`). Apotheke does not create a key file for you.

PHP's `sodium` extension does the encryption. It is part of the Docker image. With a key configured and the extension missing, secret saves are refused and the log says `apotheke: sodium extension is missing; stored secrets will not be saved.` With no key configured, a missing extension leaves secrets plaintext, as in [No key](#no-key), and the log says `apotheke: ext-sodium is missing; stored secrets stay unencrypted.`

### No key

The app still starts, and those secrets stay plaintext. The Control Panel shows *Set APP_KEY to encrypt stored secrets.* next to the access token, and each process logs `apotheke: set APP_KEY to encrypt stored secrets` once. After a key is set, the next save writes the envelope. Reading a plaintext value rewrites it encrypted as well. That plaintext path is only when `APP_KEY` and `APP_KEY_FILE` are both unset. A key that is set but unusable shows a warning that names the cause, and refuses the save.

### Wrong or lost key

An `enc:v1:` value that does not open counts as unset. The secret is not shown, the request does not fail, and the stored text is left unchanged. The log names the setting and not the value: `apotheke: setting autofill_token could not be decrypted and is treated as unset.`

### Rotation

1. Generate a new key and keep it aside. Leave the current `APP_KEY` or `APP_KEY_FILE` in place.
2. Re-encrypt. The new key comes from `APP_KEY_NEW`, or from stdin when that variable is empty. It is not read from the command arguments.

```bash
APP_KEY_NEW='(new key)' php bin/settings.php key rotate
printf '%s' '(new key)' | php bin/settings.php key rotate
```

In Docker the current key is already in the container, and the new one is passed for that command only:

```bash
docker compose exec -e APP_KEY_NEW='(new key)' apotheke php /var/www/app/bin/settings.php key rotate
```

The command prints `rotated N, encrypted M` and no secret. `rotated` counts values that were already envelopes. `encrypted` counts older plaintext. If any envelope does not open with the current key, the command exits 1, names that setting, and changes nothing.

3. Put the new key in `APP_KEY` (or replace the file `APP_KEY_FILE` names), remove `APP_KEY_NEW`, and restart.

Backups and settings exports omit stored secrets and do not include the key.

## PHP and web server limits

A picked photo is uploaded unchanged when it fits **Maximum upload** (`uploads.max_mb`, default 20). Above that, the
browser saves a smaller JPEG and says the original file is not kept. The shipped limits already cover a typical
10–20 MB camera photo: `docker/php.ini` sets `upload_max_filesize=20M` and `post_max_size=22M`, and `docker/nginx.conf`
sets `client_max_body_size 22m`. Raise all three together with `uploads.max_mb` (the Control Panel allows up to 200);
`post_max_size` and `client_max_body_size` need to sit a little above `upload_max_filesize`. What the catalog shows
is still a stripped JPEG (longest side at most 1600 px). Backups uploaded
through the web restore can be much larger: the Docker image allows up to 520 MB on `/backup/restore` only (`client_max_body_size` and a `PHP_VALUE` override
in `docker/nginx.conf`; every other route keeps the 22 MB body limit, so a big zip gets HTTP 413). Otherwise use `bin/restore.php`.

`docker/php.ini` enables opcache and leaves JIT off. Function JIT can miscompile the QR encoder on PHP 8.4,
so when a function-JIT mode is active (`1235`, `function`, or any four-digit CRTO value whose trigger digit is not 5)
`Labels\QrJit` sets `opcache.jit=disable` for the whole worker before its first QR code. Tracing JIT stays on, and
`opcache_jit_blacklist()` does not help.

## Examples

SQLite with a password (`.env` for Docker Compose; the password, zone and currency are copied into the database on the first start and edited in the Control Panel afterwards):

```
APP_PASSWORD=change-me
TZ=Europe/Berlin
CURRENCY=€
```

An existing PostgreSQL server in a dedicated schema:

```
DB_DRIVER=pgsql
DB_HOST=192.168.1.5
DB_NAME=homelab
DB_USER=apotheke
DB_PASSWORD=secret
DB_SCHEMA=apotheke
```

The role needs USAGE on an existing schema (and CREATE on it for migrations), but not CREATE on the database; see
[PostgreSQL role](deployment-and-operations.md#postgresql-role).

QR labels that should point at a fixed address:

```
PUBLIC_URL=http://apotheke.lan:9091
```
