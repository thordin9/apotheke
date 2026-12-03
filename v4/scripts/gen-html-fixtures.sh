#!/bin/bash
# The golden HTML fixtures (plan §5 S1.1): what the PHP app prints, captured once and committed.
#
#     v4/scripts/gen-html-fixtures.sh          # regenerate test/fixtures/php-html.json
#     v4/scripts/gen-html-fixtures.sh --check  # hash check only (no PHP needed; this is what CI runs)
#
# Why a PHP box and not CI: rendering these pages needs the v3 application to boot — CodeIgniter,
# an `intl` extension, a migrated and seeded SQLite database, and a working `php -S`. v4.yml does not
# carry that toolchain, so the fixture is generated here and the script is committed next to it.
# What CI does hold is the oracle's *sources*: every PHP file and asset the output depends on is
# hashed into the fixture, and `--check` (also `node scripts/check-fixtures.mjs`) fails when one of
# them changed without a regeneration. A golden test whose oracle nobody can regenerate rots
# silently; this one fails loudly.
#
# Reproducibility, and the one thing that is pinned: `modules/Core/Libraries/AssetUrl.php` derives a
# file's `?v=` cache key from `md5(mtime . size)`, and a checkout's mtimes differ on every machine.
# The script pins every bundled asset's mtime to 0 before rendering, so the key becomes a function of
# the committed bytes — `md5("0" . size)` — which is exactly what `scripts/gen-assets.mjs` computes
# for the Worker. The mtimes stay pinned; git does not track them.
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`; `curl`. Point `PHP` at the binary.
# `pdo_sqlite` is deliberately NOT required: CI4's SQLite driver goes through `ext-sqlite3`, and this
# box proved it (35 migrations, the seed and every capture below ran without it) — D325.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-html.json"
PORT=${PORT:-8098}

# Every file the fixture's output is derived from. A change to any of them must regenerate it.
SOURCES=(
  "modules/Layout/Page.php"
  "modules/Layout/Theme.php"
  "modules/Layout/Icons.php"
  "modules/Layout/ErrorPage.php"
  "modules/Auth/Views/AuthViews.php"
  "modules/Auth/Controllers/SignInController.php"
  "modules/Auth/Accounts.php"
  "modules/Core/Libraries/AssetUrl.php"
  "modules/Core/Filters/RouteMethodFilter.php"
  "modules/Core/Exceptions/PlainHandler.php"
  "modules/Settings/SettingsSchema.php"
  "modules/Core/Config/ApothekeConfig.php"
  "modules/ControlPanel/Controllers/ControlPanelPages.php"
  "modules/ControlPanel/Views/ControlPanelView.php"
  "modules/Auth/Controllers/SecurityController.php"
  "app/Config/Consent.php"
  "public/assets/app.css"
  "public/assets/app.js"
  "public/assets/theme.js"
  "public/assets/icon.svg"
  "public/assets/favicon.svg"
  "public/assets/favicon.ico"
  "public/assets/apple-touch-icon.png"
  "public/assets/icon-32.png"
  "public/assets/icon-192.png"
  "public/assets/icon-512.png"
  "public/assets/icon-maskable-512.png"
  "public/assets/mark.svg"
)

hashes() {
  ( cd "$ROOT" && sha256sum "${SOURCES[@]}" )
}

if [ "${1:-}" = "--check" ]; then
  if [ ! -f "$OUT" ]; then
    echo "missing $OUT: run v4/scripts/gen-html-fixtures.sh on a box with PHP 8.4" >&2
    exit 1
  fi
  node "$ROOT/v4/scripts/fixtures.mjs" check "$OUT" "$ROOT"
  exit $?
fi

for tool in "$PHP" curl sha256sum; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "$PHP needs the intl and sqlite3 extensions" >&2; exit 1; }

DATA=$(mktemp -d /tmp/apotheke-fixture.XXXXXX)
SERVER_LOG="$DATA/server.log"
cleanup() {
  if [ -n "${SERVER_PID:-}" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$DATA"
}
trap cleanup EXIT

# The cache keys are a function of the committed bytes, not of when the checkout happened.
find "$ROOT/public/assets" -maxdepth 1 -type f -exec touch -d @0 {} +

export DATA_DIR="$DATA/data"
export DB_DRIVER=sqlite
export APP_PASSWORD=${APP_PASSWORD:-fixture-password}
export TZ=Europe/Athens
export CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"

( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

capture() { # name method path
  curl -sS -X "$2" -D "$DATA/$1.headers" -o "$DATA/$1.html" "http://127.0.0.1:$PORT$3"
}

capture login GET /login
capture notFound GET /nope
capture methodNotAllowed POST /settings

# The section page (plan S2.1d, D322-D326): an admin, consent already given (so the notice is not in
# the bytes), and the session that a signed-in viewer needs. `POST /consent` is strictly same-origin
# (`SameOrigin::strict`), so it carries Origin and Referer; the sign-in carries the CSRF token the
# login page printed in its meta tag. Neither step is optional: without consent no session is created,
# and without a session `/settings/data` answers the sign-in redirect instead of the page.
BASE="http://127.0.0.1:$PORT"
JAR="$DATA/jar"
curl -sS -c "$JAR" -b "$JAR" -o /dev/null -X POST \
  -H "Origin: $BASE" -H "Referer: $BASE/login" \
  --data-urlencode "consent=accept" --data-urlencode "return=/" "$BASE/consent"
curl -sS -c "$JAR" -b "$JAR" -o "$DATA/login-form.html" "$BASE/login"
CSRF=$(sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$DATA/login-form.html" | head -1)
[ -n "$CSRF" ] || { echo "no CSRF token on the login page" >&2; exit 1; }
curl -sS -c "$JAR" -b "$JAR" -o /dev/null -D "$DATA/login-post.headers" \
  -H "Origin: $BASE" -H "Referer: $BASE/login" \
  --data-urlencode "csrf=$CSRF" --data-urlencode "username=admin" \
  --data-urlencode "password=$APP_PASSWORD" "$BASE/login"
grep -qi "^location: /" "$DATA/login-post.headers" ||
  { echo "sign-in did not redirect: see $DATA/login-post.headers" >&2; exit 1; }

capture_jar() { # name path — with the signed-in session
  curl -sS -b "$JAR" -c "$JAR" -D "$DATA/$1.headers" -o "$DATA/$1.html" "$BASE$2"
}

capture_jar settingsData /settings/data
# The values the page rendered with, recorded so the v4 render is driven by them and not by this box.
capture_jar settingsExport /settings/export.json

# The page prints the session's CSRF token in its meta tag and in four hidden fields. It is the only
# value normalised (D326): the fixture stores `<csrf>` where the token was, and the golden test does
# the same to the render, so a regenerated fixture differs only in the pages' own bytes.
TOKEN=$(sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$DATA/settingsData.html" | head -1)
[ -n "$TOKEN" ] || { echo "no CSRF token on /settings/data" >&2; exit 1; }
printf '%s' "$TOKEN" > "$DATA/csrf.txt"

# The import POST (plan S2.1d-c, D336): the same session's token, the upload in the `file` field,
# exactly as the page's form sends it. Two payloads, named here because the fixture records them: one
# that is accepted (a valid key, one invalid value, one unknown key and one protected key) and one
# that is refused by the shape check before anything is read out of it.
cat > "$DATA/import-ok.json" <<'JSON'
{"format":"apotheke-settings","version":1,"settings":{"app_name":"Apotheke","session_days":"soon","not_a_setting":"x","password_hash":"y"}}
JSON
printf '{"format":"something-else","settings":{"app_name":"Apotheke"}}' > "$DATA/import-foreign.json"

post_jar() { # name payload — multipart, the page's own form
  curl -sS -b "$JAR" -c "$JAR" -D "$DATA/$1.headers" -o "$DATA/$1.html" \
    -H "Origin: $BASE" -H "Referer: $BASE/settings/data" \
    -F "csrf=$TOKEN" -F "file=@$2;type=application/json" "$BASE/settings/import"
}

post_jar importOk "$DATA/import-ok.json"
post_jar importRefused "$DATA/import-foreign.json"

node "$ROOT/v4/scripts/fixtures.mjs" write "$DATA" "$OUT" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" "${SOURCES[@]}"
