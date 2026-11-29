#!/bin/bash
# The branding fixture (plan §5 Phase 2, D200): what v3's five public branding paths answer, captured
# over HTTP from a migrated and seeded SQLite install, in the three states v3's own golden covers
# (tests/Unit/Ci4BrandingHttpTest.php: defaults, an SVG logo, a PNG logo).
#
#     v4/scripts/gen-branding-fixture.sh          # regenerate test/fixtures/php-branding.json
#     v4/scripts/gen-branding-fixture.sh --check  # hash check only (no PHP needed; this is what CI runs)
#
# Why a capture and not a table read off the code: the manifest is pretty-printed JSON whose key order
# and colours come from settings, /theme.css is colour maths with WCAG variants, /labels.css is a
# template over seven settings, and /brand/{file} is eight names, a 404 shape and a CSP of its own. All
# of them are cheap to get subtly wrong by reading, and none of them is wrong if v3 answered it. The one
# detail a reading got wrong here already: `icon.svg` carries no `?v=` in the manifest's first icon
# while the three PNGs do, because v3 spells the bundled SVG as a literal and the PNGs through
# AssetUrl::url() — `tests/Unit/Ci4BrandingHttpTest.php`'s own golden records it, and this capture
# reproduces it.
#
# State: the settings rows are written straight into the SQLite file by `branding-fixture-state.php`, in
# the format the Control Panel stores them, and the brand files are written into DATA_DIR/brand with
# their mtime pinned to 1700000000 — the second v3's golden touches — so every `?v=` is reproducible
# instead of being normalised away.
#
# Normalised, and only this: the eight-hex `?v=` of a **bundled asset** becomes `<v>`, because it is
# `substr(md5(filemtime . filesize), 0, 8)` over a file whose timestamp differs between a checkout and a
# container. A **brand file's** `?v=` is left alone: it is md5(mtime . size . icon_background) over state
# this script pins, so it is reproducible, and pinning it is what makes `Branding::version()` testable.
#
# Requirements: PHP 8.4 CLI with `intl`, `sqlite3` and `gd` (v3's own runtime), `curl`, `jq`, node.
# Point `PHP` at the binary when `php` is not on PATH.

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/v4/test/fixtures/php-branding.json"
PORT=${PORT:-8098}

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT" "branding" "v4/scripts/gen-branding-fixture.sh"
fi

for tool in "$PHP" curl jq node; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done
"$PHP" -r 'exit(extension_loaded("intl") && extension_loaded("sqlite3") && extension_loaded("gd") ? 0 : 1);' ||
  { echo "$PHP needs the intl, sqlite3 and gd extensions" >&2; exit 1; }

# Every file an answer below is derived from.
SOURCES=(
  "modules/Settings/Controllers/BrandingController.php"
  "modules/Settings/Branding/Branding.php"
  "modules/Settings/Branding/Accent.php"
  "modules/Settings/BrandStore.php"
  "modules/Settings/LocalBrandStore.php"
  "modules/Settings/SettingsSchema.php"
  "modules/Settings/SettingsService.php"
  "modules/Core/Libraries/AssetUrl.php"
  "modules/Core/Filters/ConsentFilter.php"
  "modules/Core/Http/SecurityPolicy.php"
  "app/Config/Routes.php"
  "app/Config/Filters.php"
  "public/assets/favicon.ico"
)

CAP=$(mktemp -d /tmp/apotheke-branding-fixture.XXXXXX)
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

export DATA_DIR="$DATA" DB_DRIVER=sqlite APP_PASSWORD=fixture-password TZ=Europe/Athens CI_ENVIRONMENT=production
mkdir -p "$DATA_DIR"
( cd "$ROOT" && "$PHP" spark apotheke:migrate >/dev/null && "$PHP" spark apotheke:seed >/dev/null )

( cd "$ROOT" && exec "$PHP" -S "127.0.0.1:$PORT" -t public public/router.php ) >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null && break
  sleep 0.2
done

ORIGIN="http://127.0.0.1:$PORT"
STEPS="$CAP/steps.jsonl"
: >"$STEPS"

state() { "$PHP" "$ROOT/v4/scripts/branding-fixture-state.php" "$@"; }

# One answer: <state> <METHOD> <path>. A browser-like client: the consent cookie and no Origin header
# (a navigation sends none). Both matter: without the cookie the consent filter adds `no-store` to an
# answer that has no Cache-Control - which is why `/brand/{bad}` pins one - and with an Origin v3 takes
# the session path instead.
answer() {
  local label=$1 method=$2 path=$3
  local slug
  slug=$(printf '%s' "$label-$method-$path" | tr '/?=&% ' '_________')
  curl -sS -D "$CAP/$slug.headers" -o "$CAP/$slug.body" -X "$method" \
    -b "apotheke_consent=v1" "$ORIGIN$path"
  # `label` is a jq keyword, so the variable is `$st`.
  jq -cn --arg st "$label" --arg method "$method" --arg path "$path" --arg slug "$slug" \
    '{state: $st, method: $method, path: $path, slug: $slug}' >>"$STEPS"
}

# The three states' settings, cumulative: each state starts from the previous one, as an operator
# changing one field at a time would leave them.
DEFAULTS='{}'
SVG='{"accent":"\"#C8502D\"","app_name":"\"Αποθήκη του σπιτιού μας\"","app_tagline":"\"τα πράγματά μας\"","label_width_mm":"50","label_height_mm":"40","label_columns":"4","label_gap_mm":"0","label_show_sub":"false","label_show_url":"true","label_border":"false","icon_background":"\"#112233\"","logo":"\"svg\""}'
# `#0F766E`, not `#0f766e`: a colour is stored the way `SettingsSchema`'s own validator writes it
# (uppercased), which is what v3's `save(['accent' => '#0f766e'])` leaves in the row. The capture writes
# state the way the app writes it, not the way a test's argument was spelled.
PNG=$(jq -cn --argjson svg "$SVG" '$svg + {"logo":"\"png\"","accent":"\"#0F766E\""}')
jq -n --argjson defaults "$DEFAULTS" --argjson svg "$SVG" --argjson png "$PNG" \
  '{defaults: $defaults, svg: $svg, png: $png}' >"$CAP/states.json"

# `/brand/Logo.svg` is not here on purpose: it is not a branding route at all (`[a-z0-9.\-]+` does not
# match it), so v3 answers its own page 404 - the shell, a session, `no-store, max-age=0, no-cache` - and
# comparing that body here would measure the page renderer, not this surface. The spec asserts the one
# fact v3's golden does about it: a 404 that is not the branding 404.
PATHS=(/theme.css "/theme.css?v=1" "/theme.css?v" /labels.css "/labels.css?v=abc" /manifest.webmanifest
       /favicon.ico /brand/logo.svg /brand/logo.png /brand/favicon.ico /brand/evil.php
       /brand/icon-192.png /brand/icon-512.png /brand/icon-maskable-512.png)

# 1. defaults: a migrated, seeded install with no brand file.
for p in "${PATHS[@]}"; do answer defaults GET "$p"; done
answer defaults HEAD /labels.css

# 2. svg logo: an SVG stored in DATA_DIR/brand, the golden's settings written as the panel writes them.
SVG_BODY='<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>'
mkdir -p "$DATA_DIR/brand"
printf '%s\n' "$SVG_BODY" >"$DATA_DIR/brand/logo.svg"
state --settings "$SVG" --touch logo.svg
for p in "${PATHS[@]}"; do answer svg GET "$p"; done

# 3. png logo: six icons and a favicon, generated rather than typed (branding-fixture-png.php).
rm -f "$DATA_DIR/brand/logo.svg"
"$PHP" "$ROOT/v4/scripts/branding-fixture-png.php" "$DATA_DIR/brand/icon.png" >/dev/null
for name in logo.png icon-32.png icon-180.png icon-192.png icon-512.png icon-maskable-512.png; do
  cp "$DATA_DIR/brand/icon.png" "$DATA_DIR/brand/$name"
done
printf '\0\0\1\0' >"$DATA_DIR/brand/favicon.ico"
"$PHP" -r 'echo str_repeat("i", 40);' >>"$DATA_DIR/brand/favicon.ico"
rm -f "$DATA_DIR/brand/icon.png"
state --settings "$PNG" --touch logo.png icon-32.png icon-180.png icon-192.png icon-512.png icon-maskable-512.png favicon.ico
for p in "${PATHS[@]}"; do answer png GET "$p"; done

node "$ROOT/v4/scripts/gen-branding-fixture.mjs" "$CAP" "$OUT" "$ROOT" "$("$PHP" -r 'echo PHP_VERSION;')" "${SOURCES[@]}"
