#!/bin/bash
# The `/upload/check` fixture (plan §5 Phase 7 P7.3, D548): v3's answers to the forward-auth probe,
# captured over HTTP from a migrated and seeded install.
#
#     v4/scripts/gen-upload-check-fixture.sh          # regenerate test/fixtures/php-upload-check.json
#     v4/scripts/gen-upload-check-fixture.sh --check  # hash check only (no PHP needed; what CI runs)
#
# Why a capture: this route's whole job is a status and a header set that depend on who is asking and
# on two forwarded headers, and the /api branch answers problem+json with the API's headers rather
# than the page set — the kind of answer a shape-guess gets half right. The JSON body of a 413 is
# v3's own sentence; the 204 carries no body and no Content-Type at all.
#
# What is captured, and the state each answer is asked from:
#   * `signedOut`, `signedIn` (the admin), `signedInViewer` (a viewer, no `backup` permission) — the
#     three gate outcomes v3 has: 401 only for "Not signed in", 204 for any signed-in role;
#   * `apiTooLarge`, `apiAtLimit`, `apiOverByLimit`, `apiNoLength`, `apiNotDecimal` — the /api branch,
#     with `X-Forwarded-Uri` naming an /api path (and a query, which v3 splits off) and
#     `X-Apotheke-Body-Length` naming the declared size;
#   * `apiSignedIn` — a signed-in request that declares an /api URI and a large body: the gate passes
#     first, so the /api branch never runs;
#   * `pageTooLarge` — a page path with a large declared length: the length is only asked about under
#     /api, so this is the plain 401.
# Every answer is recorded with its `Set-Cookie` presence, so "starts no session" is a captured fact
# and not an assumption.
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3`, plus `curl`. Point `PHP` at the binary.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT_JSON="$ROOT/v4/test/fixtures/php-upload-check.json"
PORT=${PORT:-8119}
PASSWORD="fixture-password"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT_JSON" "upload-check" "v4/scripts/gen-upload-check-fixture.sh"
fi

for tool in "$PHP" curl sha256sum; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "$PHP needs the intl and sqlite3 extensions" >&2; exit 1; }

SOURCES=(
  "modules/Core/Controllers/UploadCheckController.php"
  "modules/Core/Http/ApiResponse.php"
  "modules/Core/Http/ApiSecurityPolicy.php"
  "modules/Core/Http/Cors.php"
  "modules/Core/Http/EmptyBody.php"
  "modules/Core/Http/SecurityPolicy.php"
  "modules/Auth/PermissionCheck.php"
  "modules/Auth/CurrentUser.php"
  "modules/Auth/Filters/PermissionFilter.php"
  "modules/Auth/RoleRepository.php"
  "modules/Settings/SettingsService.php"
  "modules/Settings/SettingsSchema.php"
  "app/Config/Routes.php"
  "app/Config/Filters.php"
)

CAP=$(mktemp -d /tmp/apotheke-upload-check.XXXXXX)
DATA="$CAP/data"
JAR="$CAP/jar"
VIEWER_JAR="$CAP/viewer.jar"
SERVER_LOG="$CAP/server.log"
cleanup() {
  if [ -n "${SERVER_PID:-}" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [ "${KEEP_CAPTURE:-}" = "1" ]; then echo "capture kept: $CAP" >&2; else rm -rf "$CAP"; fi
}
trap cleanup EXIT

export DATA_DIR="$DATA" DB_DRIVER=sqlite APP_PASSWORD="$PASSWORD" TZ=UTC CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )
"$PHP" "$ROOT/v4/scripts/api-fixture-state.php" user gus viewer active >/dev/null

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

ORIGIN="http://127.0.0.1:$PORT"
printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tapotheke_consent\tv1\n' >"$JAR"
printf '127.0.0.1\tFALSE\t/\tFALSE\t0\tapotheke_consent\tv1\n' >"$VIEWER_JAR"

# One sign-in through the API, whose CSRF token comes from the session document (the same two steps
# `gen-backup-page-fixture.sh` takes, and the only way v3 mints a session from curl).
sign_in() { # <jar> <username>
  local jar=$1 who=$2 token
  token=$(curl -sS -b "$jar" -c "$jar" "$ORIGIN/api/v1/session" |
    "$PHP" -r '$j=json_decode(stream_get_contents(STDIN),true); echo $j["csrf_token"] ?? "";')
  [ -n "$token" ] || { echo "no CSRF token from /api/v1/session" >&2; exit 1; }
  curl -sS -o /dev/null -b "$jar" -c "$jar" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
    -H "X-CSRF-Token: $token" --data-raw '{"username":"'"$who"'","password":"'"$PASSWORD"'"}' \
    "$ORIGIN/api/v1/session"
}

sign_in "$JAR" admin
sign_in "$VIEWER_JAR" gus

ask() { # <name> <jar|-> [curl -H args…]
  local name=$1 jar=$2
  shift 2
  local auth=()
  [ "$jar" != "-" ] && auth=(-b "$jar" -c "$jar")
  curl -sS -D "$CAP/$name.headers" -o "$CAP/$name.body" "${auth[@]}" "$@" "$ORIGIN/upload/check"
}

ask signedOut -
ask signedIn "$JAR"
ask signedInViewer "$VIEWER_JAR"
ask apiTooLarge - -H "X-Forwarded-Uri: /api/v1/imports/1/preview?part=1" -H "X-Apotheke-Body-Length: 100000"
ask apiAtLimit - -H "X-Forwarded-Uri: /api/v1/imports" -H "X-Apotheke-Body-Length: 65536"
ask apiOverByLimit - -H "X-Forwarded-Uri: /api/v1/imports" -H "X-Apotheke-Body-Length: 65537"
ask apiNoLength - -H "X-Forwarded-Uri: /api/v1/imports"
ask apiNotDecimal - -H "X-Forwarded-Uri: /api/v1/imports" -H "X-Apotheke-Body-Length: 1e5"
ask apiSignedIn "$JAR" -H "X-Forwarded-Uri: /api/v1/imports" -H "X-Apotheke-Body-Length: 100000"
ask pageTooLarge - -H "X-Apotheke-Body-Length: 100000"

node "$ROOT/v4/scripts/gen-upload-check-fixture.mjs" "$CAP" "$OUT_JSON" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" \
  "${SOURCES[@]}"
node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT_JSON" "upload-check" "v4/scripts/gen-upload-check-fixture.sh"
