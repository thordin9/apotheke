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
  "modules/Settings/SettingsService.php"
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
# The config the pages are rendered under, pinned to v4's own default (`src/platform/config.ts`
# `CONFIG_DEFAULTS.timezone`): the `timezone` setting's `Default:` line prints it, so a capture under
# another TZ would make `locale`'s page a config difference rather than a render one (D326).
export TZ=UTC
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

# The settings index (plan S2.1d-e-a, D358): `index()` `:31-34`, `home(null)` — the section list, no
# toast, no extra. Captured before any write, so it is the seeded state, and first among the
# `capture_jar` pages so `settingsData` below stays the one whose token the POSTs use.
capture_jar settingsHome /settings
capture_jar settingsData /settings/data
# The values the page rendered with, recorded so the v4 render is driven by them and not by this box.
capture_jar settingsExport /settings/export.json

# The seven plain sections, end to end (plan S2.1d-d, D343): each page as v3 answers it at default.
# `data` is the one captured above; the other six are here, before anything is written, so every
# default page is the seeded state.
capture_jar settingsGeneral /settings/general
capture_jar settingsLocale /settings/locale
capture_jar settingsList /settings/list
capture_jar settingsLimits /settings/limits
capture_jar settingsLabels /settings/labels
capture_jar settingsUploads /settings/uploads
# The appearance section (plan S2.1d-e-b, D364): the only section whose page carries an extra before
# the form (`appearanceExtra()`, the logo card) and a preview after the accent field
# (`accentPreview()`, the ten presets and the two contrast panes). At default, so `logo` is empty and
# the `#logo-reset` branch is not printed.
capture_jar settingsAppearance /settings/appearance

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

# The write family (plan S2.1d-d, D343): a save followed to its redirect, a reset followed to its,
# and one refused save. The values are the page's own three fields for `general`, read out of the
# export so the script never invents a default it could have asked the app for.
TAGLINE=$(node -p "JSON.parse(require('fs').readFileSync('$DATA/settingsExport.html','utf8')).settings.app_tagline")
PUBLIC_URL=$(node -p "JSON.parse(require('fs').readFileSync('$DATA/settingsExport.html','utf8')).settings.public_url")
SAVED_NAME="Apotheke Fixture"
LONG_NAME=$(node -p "'x'.repeat(41)")
node -e "require('fs').writeFileSync(process.argv[4], JSON.stringify({app_name: process.argv[1], app_tagline: process.argv[2], public_url: process.argv[3]}))" \
  "$SAVED_NAME" "$TAGLINE" "$PUBLIC_URL" "$DATA/save-values.json"
node -e "require('fs').writeFileSync(process.argv[4], JSON.stringify({app_name: process.argv[1], app_tagline: process.argv[2], public_url: process.argv[3]}))" \
  "$LONG_NAME" "$TAGLINE" "$PUBLIC_URL" "$DATA/refused-values.json"

post_general() { # name field-value-pairs... — the page's own form, followed by its answer's headers
  local name="$1"; shift
  local body=()
  for pair in "$@"; do body+=(--data-urlencode "$pair"); done
  curl -sS -b "$JAR" -c "$JAR" -D "$DATA/$name.headers" -o "$DATA/$name.html" -w '%{http_code}' \
    -H "Origin: $BASE" -H "Referer: $BASE/settings/general" \
    --data-urlencode "csrf=$TOKEN" "${body[@]}" "$BASE/settings/general"
}

post_reset() { # name
  curl -sS -b "$JAR" -c "$JAR" -D "$DATA/$1.headers" -o "$DATA/$1.html" -w '%{http_code}' \
    -H "Origin: $BASE" -H "Referer: $BASE/settings/general" \
    --data-urlencode "csrf=$TOKEN" "$BASE/settings/general/reset"
}

SAVE_STATUS=$(post_general savePost "app_name=$SAVED_NAME" "app_tagline=$TAGLINE" "public_url=$PUBLIC_URL")
[ "$SAVE_STATUS" = "303" ] || { echo "the save answered $SAVE_STATUS, not 303" >&2; exit 1; }
grep -qi "^location: /settings/general?done=saved" "$DATA/savePost.headers" ||
  { echo "the save did not redirect to ?done=saved: see $DATA/savePost.headers" >&2; exit 1; }
capture_jar settingsSaved "/settings/general?done=saved"

RESET_STATUS=$(post_reset resetPost)
[ "$RESET_STATUS" = "303" ] || { echo "the reset answered $RESET_STATUS, not 303" >&2; exit 1; }
grep -qi "^location: /settings/general?done=reset" "$DATA/resetPost.headers" ||
  { echo "the reset did not redirect to ?done=reset: see $DATA/resetPost.headers" >&2; exit 1; }
capture_jar settingsReset "/settings/general?done=reset"

STATUS=$(post_general settingsRefused "app_name=$LONG_NAME" "app_tagline=$TAGLINE" "public_url=$PUBLIC_URL")
[ "$STATUS" = "422" ] || { echo "the refused save answered $STATUS, not 422" >&2; exit 1; }

# The appearance section's write (plan S2.1d-e-b, D364): a save of a colour the default is not, so the
# page after it prints the stored value, the `on` swatch moves and `#accent-warn` stops being hidden.
# The three values are the page's own three fields: `accent`, `theme_default` and `icon_background`,
# the first two read out of the export rather than invented here.
THEME_DEFAULT=$(node -p "JSON.parse(require('fs').readFileSync('$DATA/settingsExport.html','utf8')).settings.theme_default")
ICON_BACKGROUND=$(node -p "JSON.parse(require('fs').readFileSync('$DATA/settingsExport.html','utf8')).settings.icon_background")
SAVED_ACCENT="#ffe600"
node -e "require('fs').writeFileSync(process.argv[4], JSON.stringify({accent: process.argv[1], theme_default: process.argv[2], icon_background: process.argv[3]}))" \
  "$SAVED_ACCENT" "$THEME_DEFAULT" "$ICON_BACKGROUND" "$DATA/appearance-values.json"

APPEARANCE_STATUS=$(curl -sS -b "$JAR" -c "$JAR" -D "$DATA/appearancePost.headers" -o "$DATA/appearancePost.html" -w '%{http_code}' \
  -H "Origin: $BASE" -H "Referer: $BASE/settings/appearance" \
  --data-urlencode "csrf=$TOKEN" --data-urlencode "accent=$SAVED_ACCENT" \
  --data-urlencode "theme_default=$THEME_DEFAULT" --data-urlencode "icon_background=$ICON_BACKGROUND" \
  "$BASE/settings/appearance")
[ "$APPEARANCE_STATUS" = "303" ] || { echo "the appearance save answered $APPEARANCE_STATUS, not 303" >&2; exit 1; }
grep -qi "^location: /settings/appearance?done=saved" "$DATA/appearancePost.headers" ||
  { echo "the appearance save did not redirect to ?done=saved: see $DATA/appearancePost.headers" >&2; exit 1; }
capture_jar settingsAppearanceSaved "/settings/appearance?done=saved"

# The two answers the POSTs above cannot show (D346/D347): the 303 that carries the `Location`, and
# the 200 JSON a fetch form reads instead of it. Both are captured WITHOUT `-L`, so the 3xx is the
# answer; PHP's session cache limiter has already sent `Cache-Control`, `Pragma` and `Expires` by
# then, and `redirectTo()` sets `Location` and nothing else, so those lines are what v3 really sends.
#
# Every header is kept except three that cannot be compared on a regenerated run: `date` moves,
# `set-cookie` carries a new session id, and `transfer-encoding` is the SAPI's. The only value
# normalised anywhere in this fixture is the CSRF token (D326).
header_json() { # out status headers-file — the answer's status and every stable header
  node -e '
    const fs = require("fs");
    const text = fs.readFileSync(process.argv[2], "utf8");
    const out = { status: Number(process.argv[1]), headers: {} };
    for (const line of text.split(/\r?\n/)) {
      const at = line.indexOf(":");
      if (at === -1) continue;
      const name = line.slice(0, at).trim().toLowerCase();
      if (name === "date" || name === "set-cookie" || name === "transfer-encoding") continue;
      const value = line.slice(at + 1).trim();
      out.headers[name] = out.headers[name] ? out.headers[name] + ", " + value : value;
    }
    fs.writeFileSync(process.argv[3], JSON.stringify(out, null, 1));
  ' "$2" "$3" "$1"
}

header_json "$DATA/save-redirect.json" "$SAVE_STATUS" "$DATA/savePost.headers"
header_json "$DATA/reset-redirect.json" "$RESET_STATUS" "$DATA/resetPost.headers"
header_json "$DATA/appearance-redirect.json" "$APPEARANCE_STATUS" "$DATA/appearancePost.headers"

post_fetch() { # name path field-value-pairs... — the same form, posted as the menu's script posts it
  local name="$1" path="$2"; shift 2
  local body=()
  for pair in "$@"; do body+=(--data-urlencode "$pair"); done
  curl -sS -b "$JAR" -c "$JAR" -D "$DATA/$name.headers" -o "$DATA/$name.html" -w '%{http_code}' \
    -H "Origin: $BASE" -H "Referer: $BASE/settings/general" -H "Accept: application/json" \
    --data-urlencode "csrf=$TOKEN" "${body[@]}" "$BASE$path"
}

FETCH_STATUS=$(post_fetch saveFetch /settings/general "app_name=$SAVED_NAME" "app_tagline=$TAGLINE" "public_url=$PUBLIC_URL")
[ "$FETCH_STATUS" = "200" ] || { echo "the fetch save answered $FETCH_STATUS, not 200" >&2; exit 1; }
node -e '
  const answer = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (answer.ok !== true || answer.redirect !== "/settings/general?done=saved") {
    console.error("the fetch save did not answer {ok:true, redirect:/settings/general?done=saved}: " + JSON.stringify(answer));
    process.exit(1);
  }
' "$DATA/saveFetch.html"
header_json "$DATA/save-fetch.json" "$FETCH_STATUS" "$DATA/saveFetch.headers"

# POST /login from a signed-in session: v3 answers `redirectTo('/')` before it looks at the form
# (`SignInController.php:30-32`), so the fetch answer is the same shape. Last, because a sign-in
# regenerates the session and the token the earlier captures used.
LOGIN_FETCH_STATUS=$(curl -sS -b "$JAR" -c "$JAR" -D "$DATA/loginFetch.headers" -o "$DATA/loginFetch.html" -w '%{http_code}' \
  -H "Origin: $BASE" -H "Referer: $BASE/login" -H "Accept: application/json" \
  --data-urlencode "username=admin" --data-urlencode "password=$APP_PASSWORD" "$BASE/login")
[ "$LOGIN_FETCH_STATUS" = "200" ] || { echo "the fetch sign-in answered $LOGIN_FETCH_STATUS, not 200" >&2; exit 1; }
node -e '
  const answer = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (answer.ok !== true || answer.redirect !== "/") {
    console.error("the fetch sign-in did not answer {ok:true, redirect:/}: " + JSON.stringify(answer));
    process.exit(1);
  }
' "$DATA/loginFetch.html"
header_json "$DATA/login-fetch.json" "$LOGIN_FETCH_STATUS" "$DATA/loginFetch.headers"

# The config values the pages' own bytes depend on, recorded rather than assumed (D326).
printf '{"timezone":"%s"}' "$TZ" > "$DATA/app-config.json"

# The origin the pages were served on: `general`'s `url` field prints `public_url('')` as its
# placeholder, and with an empty setting that is this request's own base. Recorded so the golden test
# drives the render from the capture rather than from whatever host it runs under.
printf '%s' "$BASE" > "$DATA/base.txt"

node "$ROOT/v4/scripts/fixtures.mjs" write "$DATA" "$OUT" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" "${SOURCES[@]}"
