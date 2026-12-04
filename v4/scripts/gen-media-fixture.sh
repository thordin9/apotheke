#!/bin/bash
# The media fixture (plan §5 S2.2a, D402): what v3's two media routes answer, captured over HTTP from a
# migrated, seeded and signed-in SQLite install, with the served files' mtime pinned.
#
#     v4/scripts/gen-media-fixture.sh          # regenerate test/fixtures/php-media.json
#     v4/scripts/gen-media-fixture.sh --check  # hash check only (no PHP needed; this is what CI runs)
#
# Why a capture: `MediaController::serve()` is a header protocol, not a template. The ETag is
# `"<name>-<seconds>"` over `filemtime()`, `If-None-Match` is RFC 9110's weak comparison over a list,
# and `range()` has four branches that deliberately answer 200 with the *whole* body (malformed, a list,
# `last < first`, a bound over 15 digits) and two that answer 416. Reading that correctly is possible;
# measuring it is cheaper, and none of it is wrong if v3 answered it.
#
# The mtime is pinned with `touch -d @1700000000`, so the ETag's digits are reproducible and the test
# compares them to v3's byte for byte instead of to a shape. The bytes are deterministic
# (`(i * 7) % 251`), written straight into v3's DATA_DIR — **no image library is involved in serving**,
# which is why this capture needs no GD even though the upload path would.
#
# Signed in as the admin: both routes carry the `view` permission, so a signed-out request measures the
# filter's 401 arm (`PermissionFilter.php:95-100`) rather than the controller.
#
# Requirements: PHP 8.4 CLI with `intl` and `sqlite3` (no GD), `curl`, `jq`, node.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-media.json"
PORT=${PORT:-8098}

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT" "media" "v4/scripts/gen-media-fixture.sh"
fi

for tool in "$PHP" curl jq node; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") ? 0 : 1);' ||
  { echo "$PHP needs the intl and sqlite3 extensions" >&2; exit 1; }

# Every file an answer below is derived from.
SOURCES=(
  "modules/Media/Controllers/MediaController.php"
  "modules/Media/ImageStore.php"
  "modules/Media/Storage/ServedImageWriter.php"
  "modules/Auth/Filters/PermissionFilter.php"
  "modules/Core/Http/SecurityPolicy.php"
  "modules/Core/Http/EmptyBody.php"
  "app/Config/Routes.php"
  "app/Config/Filters.php"
)

CAP=$(mktemp -d /tmp/apotheke-media-fixture.XXXXXX)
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

export DATA_DIR="$DATA" DB_DRIVER=sqlite APP_PASSWORD=fixture-password TZ=UTC CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

BASE="http://127.0.0.1:$PORT"

# Deterministic bytes, and the three names the cases need: a full/thumbnail pair, a thumbnail with no
# full-size file, and an empty file (the length-zero body `range()` answers 416 for).
pattern_bytes() { "$PHP" -r 'for ($i = 0; $i < (int)$argv[1]; $i++) { echo chr(($i * 7) % 251); }' "$1"; }
NAME_A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
NAME_B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
NAME_C=cccccccccccccccccccccccccccccccc
mkdir -p "$DATA_DIR/images" "$DATA_DIR/thumbs"
pattern_bytes 5000 >"$DATA_DIR/images/$NAME_A.jpg"
pattern_bytes 800 >"$DATA_DIR/thumbs/$NAME_A.jpg"
pattern_bytes 300 >"$DATA_DIR/thumbs/$NAME_B.jpg"
: >"$DATA_DIR/images/$NAME_C.jpg"
: >"$DATA_DIR/thumbs/$NAME_C.jpg"
touch -d @1700000000 "$DATA_DIR/images/$NAME_A.jpg" "$DATA_DIR/thumbs/$NAME_A.jpg" \
  "$DATA_DIR/thumbs/$NAME_B.jpg" "$DATA_DIR/images/$NAME_C.jpg" "$DATA_DIR/thumbs/$NAME_C.jpg"

JAR="$CAP/jar"
curl -sS -c "$JAR" -b "$JAR" -o /dev/null -X POST \
  -H "Origin: $BASE" -H "Referer: $BASE/login" \
  --data-urlencode "consent=accept" --data-urlencode "return=/" "$BASE/consent"
curl -sS -c "$JAR" -b "$JAR" -o "$CAP/login-form.html" "$BASE/login"
CSRF=$(sed -n 's/.*<meta name="csrf" content="\([^"]*\)".*/\1/p' "$CAP/login-form.html" | head -1)
[ -n "$CSRF" ] || { echo "no CSRF token on the login page" >&2; exit 1; }
curl -sS -c "$JAR" -b "$JAR" -o /dev/null -D "$CAP/login-post.headers" \
  -H "Origin: $BASE" -H "Referer: $BASE/login" \
  --data-urlencode "csrf=$CSRF" --data-urlencode "username=admin" \
  --data-urlencode "password=$APP_PASSWORD" "$BASE/login"
grep -qi "^location: /" "$CAP/login-post.headers" ||
  { echo "sign-in did not redirect: see $CAP/login-post.headers" >&2; exit 1; }

ETAG_A="\"$NAME_A.jpg-1700000000\""
STEPS="$CAP/steps.jsonl"
: >"$STEPS"

# One answer: <label> <METHOD> <path> [curl header args…], signed in, consent given. The request's own
# headers are recorded with it, so a replay sets exactly what v3 saw.
answer() {
  local label=$1 method=$2 path=$3
  shift 3
  local slug
  slug=$(printf '%s' "$label" | tr '/?=&%*", ' '__________')
  if [ "$method" = "HEAD" ]; then
    # `-X HEAD` makes curl wait for the body a HEAD answer never carries; `-I` is the request, not a
    # rewrite of one.
    # `-I` writes the header block to the output, so the output is /dev/null: a HEAD answer has no body,
    # and the writer records a missing body file as zero bytes.
    curl -sS -b "$JAR" -c "$JAR" -D "$CAP/$slug.headers" -o /dev/null -I "$@" "$BASE$path"
  else
    curl -sS -b "$JAR" -c "$JAR" -D "$CAP/$slug.headers" -o "$CAP/$slug.body" -X "$method" "$@" \
      "$BASE$path"
  fi
  jq -cn --arg st "$label" --arg method "$method" --arg path "$path" --arg slug "$slug" \
    --argjson sent "$(sent_json "$@")" \
    '{state: $st, method: $method, path: $path, sent: $sent, slug: $slug}' >>"$STEPS"
}

# The request headers a case sent, as JSON: `-H 'Name: value'` pairs among the arguments.
sent_json() {
  local json='{}' arg
  for arg; do
    case "$arg" in
      *": "*) json=$(jq -c --arg h "${arg%%:*}" --arg v "${arg#*: }" \
        '. + {($h | ascii_downcase): $v}' <<<"$json") ;;
    esac
  done
  printf '%s' "$json"
}

FULL="/media/full/$NAME_A.jpg"
THUMB="/media/thumb/$NAME_A.jpg"

answer full200 GET "$FULL"
answer thumb200 GET "$THUMB"
answer headFull HEAD "$FULL"
answer notModifiedExact GET "$FULL" -H "If-None-Match: $ETAG_A"
answer notModifiedWeak GET "$FULL" -H "If-None-Match: W/$ETAG_A"
answer notModifiedList GET "$FULL" -H "If-None-Match: \"x\", $ETAG_A"
answer notModifiedStar GET "$FULL" -H "If-None-Match: *"
answer staleTag GET "$FULL" -H 'If-None-Match: "stale"'
answer rangeFirstHundred GET "$FULL" -H 'Range: bytes=0-99'
answer rangeOpenEnded GET "$FULL" -H 'Range: bytes=4000-'
answer rangeSuffix GET "$FULL" -H 'Range: bytes=-50'
answer rangePastEnd GET "$FULL" -H 'Range: bytes=0-999999'
answer rangeLastBeforeFirst GET "$FULL" -H 'Range: bytes=5-1'
answer rangeList GET "$FULL" -H 'Range: bytes=0-1,3-4'
answer rangeWrongUnit GET "$FULL" -H 'Range: units=0-1'
answer rangeEmpty GET "$FULL" -H 'Range: bytes='
answer rangeUnsatisfiable GET "$FULL" -H 'Range: bytes=999999-'
answer rangeSuffixZero GET "$FULL" -H 'Range: bytes=-0'
answer ifRangeCurrent GET "$FULL" -H "If-Range: $ETAG_A" -H 'Range: bytes=0-99'
answer ifRangeStale GET "$FULL" -H 'If-Range: "stale"' -H 'Range: bytes=0-99'
answer badName GET "/media/full/notahash.jpg"
answer upperCaseName GET "/media/full/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.jpg"
answer wrongExtension GET "/media/full/$NAME_A.png"
answer missingObject GET "/media/full/dddddddddddddddddddddddddddddddd.jpg"
answer thumbOnlyAskedAsFull GET "/media/full/$NAME_B.jpg"
answer emptyFile GET "/media/full/$NAME_C.jpg"
answer emptyFileRange GET "/media/full/$NAME_C.jpg" -H 'Range: bytes=0-'
# v3's CI4 routing decodes a URI segment before the route matches; v4 matches the raw path. This case is
# here to decide whether the port has to decode a name, measured rather than assumed.
answer percentEncodedName GET "/media/full/%61aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg"

# Signed out: the filter's 401 arm, no body, no Location, no ETag (`PermissionFilter.php:95-100`).
answer_anon() {
  local label=$1 path=$2
  local slug
  slug=$(printf '%s' "$label" | tr '/?=&%*", ' '__________')
  curl -sS -D "$CAP/$slug.headers" -o "$CAP/$slug.body" -b "apotheke_consent=v1" "$BASE$path"
  jq -cn --arg st "$label" --arg path "$path" --arg slug "$slug" \
    '{state: $st, method: "GET", path: $path, sent: {}, slug: $slug}' >>"$STEPS"
}
answer_anon signedOut "$FULL"

node "$ROOT/v4/scripts/gen-media-fixture.mjs" "$CAP" "$OUT" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" \
  "$NAME_A" "$NAME_B" "$NAME_C" "${SOURCES[@]}"
