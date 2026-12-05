#!/bin/bash
# The theme fixture (plan §5 S1.9, D489): what v3 answers for `POST /theme` — the menu's
# Auto/Light/Dark, the last of D475's orphans — plus the page that follows each answer, which is
# where the whole point of the cookie is visible: `data-theme` on the server-rendered document.
# Captured once from a migrated, seeded v3 install and committed as test/fixtures/php-theme.json.
#
#     v4/scripts/gen-theme-fixture.sh          # regenerate
#     v4/scripts/gen-theme-fixture.sh --check  # hash check only (no PHP needed; CI runs this)
#
# Why a PHP box and not CI, and why the assets' mtimes are pinned, are `gen-html-fixtures.sh`'s
# reasons (S1.1); the frozen clock and the catalog come from `gen-list-fixture.sh` (S2.2b), and the
# `viewer` account is `security-writes-fixture-state.php`'s (reused, not copied: it writes one
# account with the `viewer` role, which is exactly what `POST /theme`'s `view` permission needs).
#
# ONE normalisation beyond the usual two, and it is forced by the source: `ThemeController::save()`
# :23 calls `Theme::cookie($theme, time())` — PHP's wall clock, NOT `Clock::now()`, so `Clock`'s
# `APOTHEKE_CLOCK` pin does not reach it and the `expires` date differs on every run. The fixture
# stores `expires=<expires>`; the spec compares the rest of the cookie byte for byte and asserts the
# date's format and its distance from the request's own wall clock separately (D451's class: a value
# the fixture cannot pin is declared, not silently normalised).
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`; `curl`.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-theme.json"
PORT=${PORT:-8112}

SOURCES=(
  "modules/Layout/Controllers/ThemeController.php"
  "modules/Layout/Theme.php"
  "modules/Layout/Page.php"
  "modules/Layout/Viewer.php"
  "modules/Layout/Icons.php"
  "modules/Core/Http/WantsJson.php"
  "modules/Core/Http/CsrfCheck.php"
  "modules/Core/Http/SessionGate.php"
  "modules/Core/Http/CookieConsent.php"
  "modules/Core/Http/SecurityPolicy.php"
  "modules/Core/Http/ErrorPage.php"
  "modules/Auth/CurrentUser.php"
  "modules/Auth/Filters/PermissionFilter.php"
  "modules/Auth/Permissions.php"
  "modules/Auth/PermissionCheck.php"
  "modules/Auth/RoutePermission.php"
  "modules/Auth/RoleRepository.php"
  "modules/Auth/SessionEpoch.php"
  "modules/Settings/SettingsSchema.php"
  "modules/Settings/SettingsRepository.php"
  "modules/Settings/SettingsService.php"
  "modules/Core/Libraries/Version.php"
  "VERSION"
  "public/assets/app.css"
  "public/assets/app.js"
  "public/assets/theme.js"
  "public/assets/icon.svg"
  "public/assets/favicon.svg"
  "public/assets/favicon.ico"
  "public/assets/apple-touch-icon.png"
  "public/assets/icon-32.png"
)

if [ "${1:-}" = "--check" ]; then
  if [ ! -f "$OUT" ]; then
    echo "missing $OUT: run v4/scripts/gen-theme-fixture.sh on a box with PHP 8.4 (intl, sqlite3)" >&2
    exit 1
  fi
  node "$ROOT/v4/scripts/gen-theme-fixture.mjs" check "$OUT" "$ROOT" "${SOURCES[@]}"
  exit $?
fi

for tool in "$PHP" curl sha256sum; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "PHP needs intl and sqlite3" >&2; exit 1; }

DATA=${FIXTURE_DATA_DIR:-$(mktemp -d)}
mkdir -p "$DATA"
SERVER_LOG="$DATA/server.log"
cleanup() { [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null || true; }
trap cleanup EXIT

find "$ROOT/public/assets" -maxdepth 1 -type f -exec touch -d @0 {} +

export DATA_DIR="$DATA/data"
export DB_DRIVER=sqlite
export APP_PASSWORD=${APP_PASSWORD:-fixture-password}
export APOTHEKE_CLOCK='2026-06-15 09:00:00'
export CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"

( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )

# The `viewer` account (and the `start.json` the replay seeds from): the S1.8 state file writes
# exactly this one row, and a second copy of it would be a second thing to keep in step.
"$PHP" "$ROOT/v4/scripts/security-writes-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/start.json" >/dev/null

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

BASE="http://127.0.0.1:$PORT"
JAR="$DATA/jar"
VIEWER_JAR="$DATA/viewer-jar"
ANON_JAR="$DATA/anon-jar"
: > "$DATA/steps.jsonl"

# `state\tmethod\tpath\tform\tjson\tjar\tcsrf`
step() {
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5" "$6" "${7:-0}" >> "$DATA/steps.jsonl"
}

sign_in() { # jar username password
  local jar="$1" user="$2" pass="$3"
  curl -sS -c "$jar" -b "$jar" -o /dev/null -X POST \
    -H "Origin: $BASE" -H "Referer: $BASE/login" \
    --data-urlencode "consent=accept" --data-urlencode "return=/" "$BASE/consent"
  curl -sS -c "$jar" -b "$jar" -o "$DATA/login-$user.html" "$BASE/login"
  local tok
  tok=$(sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$DATA/login-$user.html" | head -1)
  [ -n "$tok" ] || { echo "no CSRF token on the login page" >&2; exit 1; }
  curl -sS -c "$jar" -b "$jar" -o /dev/null -D "$DATA/login-$user.headers" \
    -H "Origin: $BASE" -H "Referer: $BASE/login" \
    --data-urlencode "csrf=$tok" --data-urlencode "username=$user" \
    --data-urlencode "password=$pass" "$BASE/login"
  grep -qi "^location: /" "$DATA/login-$user.headers" ||
    { echo "sign-in for $user did not redirect: see $DATA/login-$user.headers" >&2; exit 1; }
}

sign_in "$JAR" admin "$APP_PASSWORD"
sign_in "$VIEWER_JAR" viewer viewer-password
# A consenting visitor with no session of their own: the signed-out answer.
curl -sS -c "$ANON_JAR" -b "$ANON_JAR" -o /dev/null -X POST \
  -H "Origin: $BASE" -H "Referer: $BASE/login" \
  --data-urlencode "consent=accept" --data-urlencode "return=/" "$BASE/consent"

page_token() { # jar out
  curl -sS -b "$1" -c "$1" -o "$2" "$BASE/"
  sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$2" | head -1
}
ADMIN_CSRF=$(page_token "$JAR" "$DATA/admin-page.html")
VIEWER_CSRF=$(page_token "$VIEWER_JAR" "$DATA/viewer-page.html")
[ -n "$ADMIN_CSRF" ] && [ -n "$VIEWER_CSRF" ] || { echo "no CSRF token on a page" >&2; exit 1; }
printf '%s' "$ADMIN_CSRF" > "$DATA/csrf-admin.txt"
printf '%s' "$VIEWER_CSRF" > "$DATA/csrf-viewer.txt"

# A form value that carries a raw C0 control: `Theme::safeBack()` must answer `/` for it, and CI4
# refuses such a byte in a `Location` header outright (N-18).
CTRL_BACK=$(printf '/a\001b')

answer() { # state method path form json jar csrf
  local state="$1" method="$2" path="$3" form="$4" json="$5" jar="$6" csrf="$7"
  local args=(-sS -D "$DATA/$state.headers" -o "$DATA/$state.body" -X "$method")
  if [ "$csrf" = "0" ]; then
    :
  else
    case "$csrf" in
      admin) args+=(--data-urlencode "csrf=$ADMIN_CSRF") ;;
      viewer) args+=(--data-urlencode "csrf=$VIEWER_CSRF") ;;
      *) echo "unknown csrf: $csrf" >&2; exit 1 ;;
    esac
  fi
  if [ "$form" != "-" ]; then
    local pair
    while IFS= read -r pair || [ -n "$pair" ]; do
      [ -n "$pair" ] && args+=(--data-urlencode "$pair")
    done < <(printf '%s' "$form" | tr '&' '\n')
  fi
  if [ "$json" = "1" ]; then
    args+=(-H "Accept: application/json")
  fi
  args+=(-H "Origin: $BASE" -H "Referer: $BASE$path")
  if [ -n "$jar" ]; then
    args+=(-b "$jar" -c "$jar")
  fi
  curl "${args[@]}" "$BASE$path"
  local who=anon
  if [ "$jar" = "$JAR" ]; then who=admin; elif [ "$jar" = "$VIEWER_JAR" ]; then who=viewer; fi
  step "$state" "$method" "$path" "$form" "$json" "$who" "$csrf"
}

# --- the three preferences, each followed by the page that renders it -------------------------------
answer themeAuto POST "/theme" "theme=auto&back=/item/1" 0 "$JAR" admin
answer afterAutoPage GET "/settings/security" - 0 "$JAR" 0
answer themeLight POST "/theme" "theme=light&back=/" 0 "$JAR" admin
answer afterLightPage GET "/settings/security" - 0 "$JAR" 0
answer themeDark POST "/theme" "theme=dark&back=/settings" 0 "$JAR" admin
answer afterDarkPage GET "/settings/security" - 0 "$JAR" 0

# --- the two values that are not a preference, and the field posted as a list ----------------------
answer themeUnknown POST "/theme" "theme=neon&back=/" 0 "$JAR" admin
answer themeAbsent POST "/theme" "back=/" 0 "$JAR" admin
# `theme[]=light` is an ARRAY to `getPost()`, so `Theme::valid()`'s `is_string()` sends `auto` —
# not the first value, which is what a port reading `post.get()` alone would do.
answer themeArray POST "/theme" "theme[]=light&back=/" 0 "$JAR" admin

# --- `back`: every refusal, and the expected-equal pair among them (D455) --------------------------
answer themeBackRelative POST "/theme" "theme=light&back=relative/path" 0 "$JAR" admin
answer themeBackHost POST "/theme" "theme=light&back=//evil.example/x" 0 "$JAR" admin
answer themeBackSlash POST "/theme" 'theme=light&back=/\evil.example/x' 0 "$JAR" admin
answer themeBackControl POST "/theme" "theme=light&back=$CTRL_BACK" 0 "$JAR" admin
answer themeBackAbsent POST "/theme" "theme=light" 0 "$JAR" admin
answer themeBackArray POST "/theme" "theme=light&back[]=/item/1" 0 "$JAR" admin

# --- the fetch arm, and the page after it: the cookie the fetch set is the one the page reads ------
answer themeJson POST "/theme" "theme=dark&back=/settings" 1 "$JAR" admin
answer afterJsonPage GET "/settings/security" - 0 "$JAR" 0

# --- the refusals: 419 without the token, a viewer allowed, a visitor with no account --------------
answer themeNoCsrf POST "/theme" "theme=light&back=/" 0 "$JAR" 0
answer themeViewer POST "/theme" "theme=dark&back=/" 0 "$VIEWER_JAR" viewer
answer afterViewerPage GET "/settings/security" - 0 "$VIEWER_JAR" 0
answer themeSignedOut POST "/theme" "theme=light&back=/" 0 "$ANON_JAR" 0

# A rendered page for a request with consent and NO session: the answer that says the cache
# limiter's two headers follow the RENDER, not the session (`themeSignedOut` is the bodiless
# refusal and has neither). A 404 rather than `/login`, because `/login`'s own
# `Cache-Control` is a page-level decision this slice does not own and has no business asserting.
answer signedOutNotFound GET "/no-such-page" - 0 "$ANON_JAR" 0

curl -sS -b "$JAR" -o "$DATA/export.json" "$BASE/settings/export.json"

"$PHP" -r '
  $db = new SQLite3($argv[1]);
  $out = ["settings" => []];
  $q = $db->query("SELECT name, value FROM settings ORDER BY name");
  while ($r = $q->fetchArray(SQLITE3_ASSOC)) { $out["settings"][] = $r; }
  file_put_contents($argv[2], json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
  echo "final: " . count($out["settings"]) . " settings\n";' \
  "$DATA_DIR/catalog.sqlite" "$DATA/final.json"

printf '%s' "$BASE" > "$DATA/base.txt"
printf '%s' "$("$PHP" -r 'echo PHP_VERSION;')" > "$DATA/php.txt"
printf '%s' "$("$PHP" -r 'echo trim((string)file_get_contents($argv[1]));' "$ROOT/VERSION")" > "$DATA/version.txt"

FIXTURE_NOTE='Raw answers of v3 POST /theme (the menu Auto/Light/Dark) and of the page that follows each, captured over HTTP from a migrated and seeded SQLite install with APOTHEKE_CLOCK=2026-06-15 09:00:00 and the assets mtimes pinned to 0. The sequence posts all three preferences and reads data-theme off the next document, then the values that are not a preference (neon, an absent field, theme[]=), every back refusal (relative, a //host authority, a backslash authority, a C0 control, absent, posted as a list), the fetch arm and the page after it, 419 without the token, a viewer (view is theirs) and a consenting visitor with no session. Normalised out of every body: the CSRF token (<csrf>) and the version the footer prints (<version>). Normalised out of the theme cookie only: expires=<expires>, because ThemeController::save() calls time() - a wall clock APOTHEKE_CLOCK does not pin (D451 s class).'
SETTINGS="app_name,app_tagline,theme_default,accent,auth_enabled,auth_guest_disabled,auth_register_disabled,auth_register_role,auth_register_approval,session_days,session_idle_hours,trust_proxy,time_format,timezone"
FIXTURE_GENERATOR="v4/scripts/gen-theme-fixture.sh" \
FIXTURE_NOTE="$FIXTURE_NOTE" \
FIXTURE_SETTINGS="$SETTINGS" \
  node "$ROOT/v4/scripts/gen-theme-fixture.mjs" write "$DATA" "$OUT" "$ROOT" "$(cat "$DATA/php.txt")" "$(cat "$DATA/version.txt")" \
  "${SOURCES[@]}"
