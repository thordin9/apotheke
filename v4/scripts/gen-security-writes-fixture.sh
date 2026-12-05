#!/bin/bash
# The security-writes fixture (plan §5 S1.8, D474–D476): what v3 answers for the security section's
# settings form, its reset and /settings/password, and the rows the sequence leaves — captured once
# and committed as test/fixtures/php-security-writes.json.
#
#     v4/scripts/gen-security-writes-fixture.sh          # regenerate
#     v4/scripts/gen-security-writes-fixture.sh --check  # hash check only (no PHP needed; CI runs this)
#
# Why a PHP box and not CI, and why the assets' mtimes are pinned, are `gen-html-fixtures.sh`'s reasons
# (S1.1); the frozen clock and the catalog come from `gen-list-fixture.sh` (S2.2b). The state this
# sequence needs — the `viewer` account whose 403 the permission filter answers — is
# `security-writes-fixture-state.php` (this slice).
#
# The capture is a SEQUENCE and its order is load-bearing:
#
#   * the password change mints a new epoch, so every later request in that session is a request the
#     ported `keepSignIn` decision has to keep signed in — `secAfterPw` is the answer that shows it;
#   * `mode=disable` writes `auth_enabled = false`, so the sign-in page's answer changes AFTER it and
#     `loginWhileOff` is captured there; nothing later turns sign-in back on over HTTP, because v3's
#     guest arm is unreachable (the route needs `users`, and the guest role has `view` alone) — that
#     answer is `pwGuest`, captured to prove it rather than asserted.
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`; `curl`.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-security-writes.json"
PORT=${PORT:-8111}

SOURCES=(
  "modules/Auth/Controllers/SecurityController.php"
  "modules/Auth/Controllers/AuthPages.php"
  "modules/Auth/SignInSwitch.php"
  "modules/Auth/AdminGuard.php"
  "modules/Auth/CurrentUser.php"
  "modules/Auth/UserAdmin.php"
  "modules/Auth/UserRepository.php"
  "modules/Auth/RoleRepository.php"
  "modules/Auth/RoleAdmin.php"
  "modules/Auth/SignInPace.php"
  "modules/Auth/Accounts.php"
  "modules/Auth/SessionEpoch.php"
  "modules/Auth/RateLimiter.php"
  "modules/Auth/Permissions.php"
  "modules/Auth/PermissionCheck.php"
  "modules/Auth/RoutePermission.php"
  "modules/Auth/Filters/PermissionFilter.php"
  "modules/Auth/Views/SecurityView.php"
  "modules/Core/Http/SessionGate.php"
  "modules/Core/Http/CsrfCheck.php"
  "modules/Core/Http/WantsJson.php"
  "modules/Core/Http/CookieConsent.php"
  "modules/Core/Http/SecurityPolicy.php"
  "modules/Core/Http/ErrorPage.php"
  "modules/Core/Libraries/Text.php"
  "modules/Core/Security/PermissionGate.php"
  "modules/Settings/SettingsService.php"
  "modules/Settings/SettingsSchema.php"
  "modules/Settings/SettingsRepository.php"
  "modules/Core/Hosted/HostedLimits.php"
  "modules/Layout/Page.php"
  "modules/Layout/Icons.php"
  "modules/Layout/Theme.php"
  "modules/Layout/Viewer.php"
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
    echo "missing $OUT: run v4/scripts/gen-security-writes-fixture.sh on a box with PHP 8.4 (intl, sqlite3)" >&2
    exit 1
  fi
  node "$ROOT/v4/scripts/gen-security-writes-fixture.mjs" check "$OUT" "$ROOT" "${SOURCES[@]}"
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
# NOT `TZ=UTC`: the `timezone` setting is seeded from the process's zone (D451).
export APOTHEKE_CLOCK='2026-06-15 09:00:00'
export CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"

( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )

"$PHP" "$ROOT/v4/scripts/security-writes-fixture-state.php" "$DATA_DIR/catalog.sqlite" "$DATA/start.json" >/dev/null

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

BASE="http://127.0.0.1:$PORT"
JAR="$DATA/jar"
ADMIN2_JAR="$DATA/admin2-jar"
VIEWER_JAR="$DATA/viewer-jar"
ANON_JAR="$DATA/anon-jar"
: > "$DATA/steps.jsonl"

# `state\\tmethod\\tpath\\tform\\tjson\\tsetup\\tjar\\twho\\tcsrf`
step() {
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5" "$6" "$7" "${8:-0}" >> "$DATA/steps.jsonl"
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
sign_in "$ADMIN2_JAR" admin "$APP_PASSWORD"
sign_in "$VIEWER_JAR" viewer viewer-password
# A consenting visitor with no session of their own: the guest arm's answer.
curl -sS -c "$ANON_JAR" -b "$ANON_JAR" -o /dev/null -X POST \
  -H "Origin: $BASE" -H "Referer: $BASE/login" \
  --data-urlencode "consent=accept" --data-urlencode "return=/" "$BASE/consent"
curl -sS -c "$ANON_JAR" -b "$ANON_JAR" -o "$DATA/anon-login.html" "$BASE/login"

page_token() { # jar out
  curl -sS -b "$1" -c "$1" -o "$2" "$BASE/"
  sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$2" | head -1
}
ADMIN_CSRF=$(page_token "$JAR" "$DATA/admin-page.html")
VIEWER_CSRF=$(page_token "$VIEWER_JAR" "$DATA/viewer-page.html")
ANON_CSRF=$(sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$DATA/anon-login.html" | head -1)
[ -n "$ADMIN_CSRF" ] && [ -n "$VIEWER_CSRF" ] && [ -n "$ANON_CSRF" ] ||
  { echo "no CSRF token on a page" >&2; exit 1; }
printf '%s' "$ANON_CSRF" > "$DATA/csrf-anon.txt"
printf '%s' "$ADMIN_CSRF" > "$DATA/csrf-admin.txt"
printf '%s' "$VIEWER_CSRF" > "$DATA/csrf-viewer.txt"

# An answer's `setup` is `-`, `setting:<name>=<value>` (a settings row written before the request) or
# `sql:<statement>` (one statement, for the state a route cannot reach by itself).
answer() { # state method path form json setup jar csrf
  local state="$1" method="$2" path="$3" form="$4" json="$5" setup="$6" jar="$7" csrf="$8"
  if [ "$setup" != "-" ]; then
    case "$setup" in
      setting:*)
        local kv="${setup#setting:}"
        "$PHP" -r '$db = new SQLite3($argv[1]); $s = $db->prepare("UPDATE settings SET value = ? WHERE name = ?");
          $s->bindValue(1, $argv[3]); $s->bindValue(2, $argv[2]); $s->execute();' \
          "$DATA_DIR/catalog.sqlite" "${kv%%=*}" "${kv#*=}"
        ;;
      sql:*)
        "$PHP" -r '$db = new SQLite3($argv[1]); $db->exec($argv[2]);' "$DATA_DIR/catalog.sqlite" "${setup#sql:}"
        ;;
      *) echo "unknown setup: $setup" >&2; exit 1 ;;
    esac
  fi
  local args=(-sS -D "$DATA/$state.headers" -o "$DATA/$state.body" -X "$method")
  if [ "$csrf" = "0" ]; then
    :
  else
    case "$csrf" in
      admin) args+=(--data-urlencode "csrf=$ADMIN_CSRF") ;;
      anon) args+=(--data-urlencode "csrf=$ANON_CSRF") ;;
      viewer) args+=(--data-urlencode "csrf=$VIEWER_CSRF") ;;
      *) echo "unknown csrf: $csrf" >&2; exit 1 ;;
    esac
  fi
  if [ "$form" != "-" ]; then
    local pair
    # `|| [ -n "$pair" ]`: `read` returns 1 at EOF and `printf` leaves the last field without a
    # trailing newline, so without the second test the LAST field of every form is silently dropped.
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
  step "$state" "$method" "$path" "$form" "$json" "$setup" "$who" "$csrf"
}

SEC_FORM_OK="auth_guest_disabled=0&auth_register_disabled=1&auth_register_role=viewer&auth_register_approval=1&session_days=14&session_idle_hours=72&trust_proxy=1"
SEC_FORM_BAD="auth_guest_disabled=0&auth_register_disabled=1&auth_register_role=viewer&auth_register_approval=1&session_days=0&session_idle_hours=72&trust_proxy=1"

# --- the page, and the two identical answers it gives ----------------------------------------------
answer secPage GET "/settings/security" - 0 - "$JAR" admin
answer secPageAgain GET "/settings/security" - 0 - "$JAR" admin

# --- the section's settings: the 422, the save, and the fetch arm ----------------------------------
answer saveBad POST "/settings/security" "$SEC_FORM_BAD" 0 - "$JAR" admin
answer saveOk POST "/settings/security" "$SEC_FORM_OK" 0 - "$JAR" admin
answer saveOkFetch POST "/settings/security" "$SEC_FORM_OK" 1 - "$JAR" admin
answer resetPost POST "/settings/security/reset" - 0 - "$JAR" admin
answer resetFetch POST "/settings/security/reset" - 1 - "$JAR" admin

# --- /settings/password: the wrong current password, the change, and this session surviving it -----
answer pwWrongCurrent POST "/settings/password" "current=wrong&new=fixture-password-2&confirm=fixture-password-2" 0 - "$JAR" admin
answer pwChange POST "/settings/password" "current=fixture-password&new=fixture-password-2&confirm=fixture-password-2" 0 - "$JAR" admin
# `SessionGate::signIn()` rotates the id and mints a NEW token, so every request after the change
# carries the second one: the old token is a 419, and `csrf-admin2.txt` is what proves the rotation.
ADMIN_CSRF2=$(page_token "$JAR" "$DATA/admin2-page.html")
[ -n "$ADMIN_CSRF2" ] || { echo "no CSRF token after the password change" >&2; exit 1; }
printf '%s' "$ADMIN_CSRF2" > "$DATA/csrf-admin2.txt"
ADMIN_CSRF="$ADMIN_CSRF2"
answer secAfterPw GET "/settings/security" - 0 - "$JAR" admin
# The OTHER session of the same account: the epoch moved, so it is signed out on its next request.
answer secOldSession GET "/settings/security" - 0 - "$ADMIN2_JAR" admin
answer pwMismatch POST "/settings/password" "current=fixture-password-2&new=short&confirm=other" 0 - "$JAR" admin

# --- sign-in off, its effect on /login, and the guest arm that turns it back on -------------------
answer pwDisable POST "/settings/password" "mode=disable&current=fixture-password-2" 0 - "$JAR" admin
answer secWhileOff GET "/settings/security" - 0 - "$JAR" admin
answer loginWhileOff GET "/login" - 0 - "$ANON_JAR" 0
# Sign-in off is the ONE state the guest arm is reachable in: `CurrentUser::resolve()` answers the
# anonymous admin (role admin, `guest: true`, `anon: false`) before it looks at a session.
answer pwGuestWrong POST "/settings/password" "username=admin&new=not-the-password" 0 - "$ANON_JAR" anon
answer pwEnable POST "/settings/password" "username=admin&new=fixture-password-2" 0 - "$ANON_JAR" anon
answer loginAfterOn GET "/login" - 0 - "$ANON_JAR" 0

# --- the refusals: 403 without users, 419 without the token, and the visitor with no account ------
# A fresh jar: the one above signed in as the admin when sign-in came back on, so it is no longer a
# visitor. Consenting and otherwise empty is what the filter answers 303 `/login` to.
NOBODY_JAR="$DATA/nobody-jar"
curl -sS -c "$NOBODY_JAR" -b "$NOBODY_JAR" -o /dev/null -X POST \
  -H "Origin: $BASE" -H "Referer: $BASE/login" \
  --data-urlencode "consent=accept" --data-urlencode "return=/" "$BASE/consent"
answer secViewer GET "/settings/security" - 0 - "$VIEWER_JAR" admin
answer saveViewer POST "/settings/security" "$SEC_FORM_OK" 0 - "$VIEWER_JAR" viewer
answer resetViewer POST "/settings/security/reset" - 0 - "$VIEWER_JAR" viewer
answer pwViewer POST "/settings/password" "current=viewer-password&new=viewer-password-2&confirm=viewer-password-2" 0 - "$VIEWER_JAR" viewer
answer saveNoCsrf POST "/settings/security" "$SEC_FORM_OK" 0 - "$JAR" 0
answer resetNoCsrf POST "/settings/security/reset" - 0 - "$JAR" 0
answer pwNoCsrf POST "/settings/password" "mode=disable" 0 - "$JAR" 0
answer secAnon GET "/settings/security" - 0 - "$NOBODY_JAR" 0

# --- the four toasts ------------------------------------------------------------------------------
answer doneSaved GET "/settings/security?done=saved" - 0 - "$JAR" admin
answer doneReset GET "/settings/security?done=reset" - 0 - "$JAR" admin
answer donePw GET "/settings/security?done=pw" - 0 - "$JAR" admin
answer donePwOff GET "/settings/security?done=pw-off" - 0 - "$JAR" admin

curl -sS -b "$JAR" -o "$DATA/export.json" "$BASE/settings/export.json"

# The rows the sequence leaves: the settings it wrote, the accounts, and the roles.
"$PHP" -r '
  $db = new SQLite3($argv[1]);
  $out = [];
  $q = $db->query("SELECT name, value FROM settings ORDER BY name");
  while ($r = $q->fetchArray(SQLITE3_ASSOC)) { $out["settings"][] = $r; }
  $q = $db->query("SELECT id, username, role, status FROM users ORDER BY id");
  while ($r = $q->fetchArray(SQLITE3_ASSOC)) { $out["users"][] = $r; }
  $q = $db->query("SELECT role_key AS key, name FROM roles ORDER BY role_key");
  while ($r = $q->fetchArray(SQLITE3_ASSOC)) { $out["roles"][] = $r; }
  file_put_contents($argv[2], json_encode($out, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
  echo "final: " . count($out["settings"]) . " settings, " . count($out["users"]) . " accounts\n";' \
  "$DATA_DIR/catalog.sqlite" "$DATA/final.json"

printf '%s' "$BASE" > "$DATA/base.txt"
printf '%s' "$("$PHP" -r 'echo PHP_VERSION;')" > "$DATA/php.txt"
printf '%s' "$("$PHP" -r 'echo trim((string)file_get_contents($argv[1]));' "$ROOT/VERSION")" > "$DATA/version.txt"

FIXTURE_NOTE="Raw answers of v3's \`POST /settings/security\`, \`POST /settings/security/reset\`, \`POST /settings/password\` and the \`/settings/security\` pages they answer with, plus the rows the sequence leaves, captured over HTTP from a migrated, seeded and signed-in SQLite install with \`APOTHEKE_CLOCK=2026-06-15 09:00:00\` and assets' mtimes pinned to 0. The sequence saves the section twice (one 422 with a bad \`session_days\`, one 303), resets it, fetches both as JSON, changes the admin's password (the wrong current password first, then a mismatch), shows the same session still signed in afterwards, turns sign-in OFF and captures \`/login\`'s answer after it, and answers every refusal: a viewer's 403 on all three routes, 419 without the token, and a consenting visitor with no session at all — which is what proves v3's guest arm unreachable. Normalised out of every body: a CSRF token (\`<csrf>\`, two sessions) and the version the footer prints (\`<version>\`)."

SETTINGS="app_name,app_tagline,theme_default,accent,auth_enabled,auth_guest_disabled,auth_register_disabled,auth_register_role,auth_register_approval,session_days,session_idle_hours,trust_proxy,time_format,timezone"
FIXTURE_GENERATOR="v4/scripts/gen-security-writes-fixture.sh" \
FIXTURE_NOTE="$FIXTURE_NOTE" \
FIXTURE_SETTINGS="$SETTINGS" \
  node "$ROOT/v4/scripts/gen-security-writes-fixture.mjs" write "$DATA" "$OUT" "$ROOT" "$(cat "$DATA/php.txt")" "$(cat "$DATA/version.txt")" \
  "${SOURCES[@]}"
