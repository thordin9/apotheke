#!/bin/bash
# The `/register` fixture (plan §5 Phase 7 P7.4, D548): v3's page and every answer its POST has,
# captured over HTTP from a migrated and seeded install.
#
#     v4/scripts/gen-register-fixture.sh          # regenerate test/fixtures/php-register.json
#     v4/scripts/gen-register-fixture.sh --check  # hash check only (no PHP needed; what CI runs)
#
# Why a capture, and not a render from the settings: the page is 30 lines of HTML whose spacing comes
# from PHP's `?>` swallowing a newline, and its two hint sentences depend on three settings rows. The
# oracle is what v3 printed, byte for byte, and `test/html/register.spec.ts` compares v4's page
# against it the way the login golden test compares `/login`.
#
# Captured states, and the setting each is asked from:
#   * `closed` — the seeded state (`auth_register_disabled` is v3's default `true`): 404 with v3's
#     sentence;
#   * `open` and `head` — registration enabled, a visitor with consent: 200 (HEAD has the same
#     headers and no body);
#   * `openApproved` — approval on, so the page prints the second half of its hint sentence;
#   * `signedIn` — an admin's GET: 303 to `/`;
#   * `badName`, `mismatch`, `short`, `taken` — the four 422s, each the page again with v3's message
#     and the name echoed;
#   * `active` — a valid POST with approval off: 303 `/?done=welcome`, with the session cookie the
#     sign-in sets;
#   * `pending` — a valid POST with approval on: 303 `/login?registered=pending`;
#   * `csrf` — a POST with no token: 419;
#   * `throttled` — the sixth POST in the hour from one address: 429.
# The limiter counts per address and this box has one, so the attempts are cleared between the groups
# that need a fresh count — that is the state each answer is asked from, not a second route.
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`, plus `curl`. Point `PHP` at the binary.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT_JSON="$ROOT/v4/test/fixtures/php-register.json"
PORT=${PORT:-8121}
PASSWORD="fixture-password"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT_JSON" "register" "v4/scripts/gen-register-fixture.sh"
fi

for tool in "$PHP" curl sha256sum; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "$PHP needs the intl and sqlite3 extensions" >&2; exit 1; }

SOURCES=(
  "modules/Auth/Controllers/SignInController.php"
  "modules/Auth/Controllers/AuthPages.php"
  "modules/Auth/Views/AuthViews.php"
  "modules/Auth/Accounts.php"
  "modules/Auth/RateLimiter.php"
  "modules/Auth/RoleRepository.php"
  "modules/Auth/CurrentUser.php"
  "modules/Auth/Filters/PermissionFilter.php"
  "modules/Layout/Page.php"
  "modules/Layout/Icons.php"
  "modules/Layout/ErrorPage.php"
  "modules/Core/Libraries/AssetUrl.php"
  "modules/Core/Libraries/Text.php"
  "modules/Core/Libraries/Version.php"
  "modules/Core/Http/CsrfCheck.php"
  "modules/Core/Http/SecurityPolicy.php"
  "modules/Core/Http/EmptyBody.php"
  "modules/Core/Exceptions/PlainHandler.php"
  "modules/Settings/SettingsService.php"
  "modules/Settings/SettingsSchema.php"
  "app/Config/Routes.php"
  "app/Config/Filters.php"
  "VERSION"
  "public/assets/app.css"
  "public/assets/app.js"
  "public/assets/theme.js"
  "public/assets/icon.svg"
  "public/assets/favicon.svg"
  "public/assets/favicon.ico"
  "public/assets/apple-touch-icon.png"
)

CAP=$(mktemp -d /tmp/apotheke-register.XXXXXX)
DATA="$CAP/data"
SERVER_LOG="$CAP/server.log"
cleanup() {
  if [ -n "${SERVER_PID:-}" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [ "${KEEP_CAPTURE:-}" = "1" ]; then echo "capture kept: $CAP" >&2; else rm -rf "$CAP"; fi
}
trap cleanup EXIT

find "$ROOT/public/assets" -maxdepth 1 -type f -exec touch -d @0 {} +

export DATA_DIR="$DATA" DB_DRIVER=sqlite APP_PASSWORD="$PASSWORD" TZ=UTC CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

ORIGIN="http://127.0.0.1:$PORT"
setrow() { "$PHP" "$ROOT/v4/scripts/api-fixture-state.php" set "$1" "$2" >/dev/null; }
clear_attempts() { "$PHP" -r '$d=new SQLite3(getenv("DATA_DIR")."/catalog.sqlite"); $d->exec("DELETE FROM auth_attempts");'; }

# Visitors: consent given (so the page starts a session and prints a token), never signed in. One jar
# per group of POSTs, because a successful registration signs that visitor in — a signed-in jar's next
# GET answers 303 `/`, which is `signedIn`'s state and not the form's.
new_visitor() { # <name> — a jar file path, consent already stored
  local jar="$CAP/$1.jar"
  printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tapotheke_consent\tv1\n' >"$jar"
  echo "$jar"
}
VISITOR=$(new_visitor visitor)
THROTTLER=$(new_visitor throttler)
PENDING=$(new_visitor pending)
CSRF=$(new_visitor csrf-jar)
ADMIN_JAR=$(new_visitor admin)

get() { # <name> <jar|-> <path> [method]
  local name=$1 jar=$2 path=$3 method=${4:-GET}
  local auth=()
  [ "$jar" != "-" ] && auth=(-b "$jar" -c "$jar")
  curl -sS -X "$method" -D "$CAP/$name.headers" -o "$CAP/$name.body" "${auth[@]}" "$ORIGIN$path"
}

post() { # <name> <jar> <fields…> — Origin set, the page's own form
  local name=$1 jar=$2
  shift 2
  local args=()
  for pair in "$@"; do args+=(--data-urlencode "$pair"); done
  curl -sS -D "$CAP/$name.headers" -o "$CAP/$name.body" -b "$jar" -c "$jar" \
    -H "Origin: $ORIGIN" -H "Referer: $ORIGIN/register" "${args[@]}" "$ORIGIN/register"
}

csrf_of() { grep -o 'name="csrf" value="[a-f0-9]*"' "$CAP/$1.body" | head -1 | sed 's/.*value="//; s/"//'; }

# A fresh token for a jar: GET the open page and read its metatag, which is what a browser posts.
token_for() { # <jar> <capture-name>
  get "$2" "$1" /register
  local token
  token=$(csrf_of "$2" || true)
  [ -n "$token" ] || { echo "the open page for $2 carries no CSRF token (status $(head -1 "$CAP/$2.headers"))" >&2; exit 1; }
  echo "$token"
}

# 1. Closed: the seeded state (`auth_register_disabled` is v3's default `true`).
get closed - /register

# 2. Open, and a HEAD of the same document.
setrow auth_register_disabled false
get open "$VISITOR" /register
curl -sS -X HEAD -D "$CAP/head.headers" -o /dev/null -b "$VISITOR" -c "$VISITOR" "$ORIGIN/register"
: >"$CAP/head.body"

# 3. Approval on: the page's hint gains its second sentence.
setrow auth_register_approval true
get openApproved "$VISITOR" /register
setrow auth_register_approval false

# 4. An admin's GET: 303 `/`.
token=$(curl -sS -b "$ADMIN_JAR" -c "$ADMIN_JAR" "$ORIGIN/api/v1/session" |
  "$PHP" -r '$j=json_decode(stream_get_contents(STDIN),true); echo $j["csrf_token"] ?? "";')
curl -sS -o /dev/null -b "$ADMIN_JAR" -c "$ADMIN_JAR" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  -H "X-CSRF-Token: $token" --data-raw '{"username":"admin","password":"'"$PASSWORD"'"}' "$ORIGIN/api/v1/session"
get signedIn "$ADMIN_JAR" /register

# 5. The four 422s and a 303, numbered because the limiter counts them per address: the fifth POST in
#    this hour is still allowed, and the sixth is the 429. The sixth is sent by a second visitor's jar —
#    the counter is the address's, not the session's.
csrf=$(token_for "$VISITOR" fresh)
post badName "$VISITOR" "csrf=$csrf" "username=bad name!" "new=long-enough-password" "confirm=long-enough-password"
post mismatch "$VISITOR" "csrf=$csrf" "username=newcomer" "new=long-enough-password" "confirm=different-password"
post short "$VISITOR" "csrf=$csrf" "username=newcomer" "new=short" "confirm=short"
post taken "$VISITOR" "csrf=$csrf" "username=admin" "new=long-enough-password" "confirm=long-enough-password"
post active "$VISITOR" "csrf=$csrf" "username=newcomer" "new=long-enough-password" "confirm=long-enough-password"
csrfThrottler=$(token_for "$THROTTLER" freshThrottler)
post throttled "$THROTTLER" "csrf=$csrfThrottler" "username=another" "new=long-enough-password" "confirm=long-enough-password"

# 6. A pending registration: a fresh count, approval on, and a third visitor.
clear_attempts
setrow auth_register_approval true
csrfPending=$(token_for "$PENDING" freshPending)
post pending "$PENDING" "csrf=$csrfPending" "username=waiting" "new=long-enough-password" "confirm=long-enough-password"
setrow auth_register_approval false

# 7. A POST with no token: 419, refused before the limiter, so the count does not matter. The 419
#    page re-renders the shell with the session's own token in its metatag, so this jar's token is
#    normalised too — an un-normalised one would make the fixture differ on every regeneration.
clear_attempts
csrfCsrf=$(token_for "$CSRF" freshCsrf)
post csrf "$CSRF" "username=nobody" "new=long-enough-password" "confirm=long-enough-password"

printf '%s\n' "$csrf" "$csrfThrottler" "$csrfPending" "$csrfCsrf" >"$CAP/tokens"
node "$ROOT/v4/scripts/gen-register-fixture.mjs" "$CAP" "$OUT_JSON" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" \
  "${SOURCES[@]}"
node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT_JSON" "register" "v4/scripts/gen-register-fixture.sh"
