#!/bin/bash
# The settings import/export fixture (plan §5 Phase 2 S2.1c, D297-D302): v3's own `SettingsService`
# answers for `export()` `:377` and `import()` `:412`, dumped from the retired app's class.
#
#     v4/scripts/gen-settings-import-fixture.sh          # regenerate test/fixtures/php-settings-import.json
#     v4/scripts/gen-settings-import-fixture.sh --check  # hash check only (no PHP; what CI runs)
#
# What it holds, and why each part is an oracle rather than a convenience:
#   * `export` — v3's `export()` over a database with all 64 keys stored, so no value in the answer
#     comes from the dumping box's configuration. `export_omitted` is the keys that were stored and
#     are absent from the answer: v3's own `isProtected()` set.
#   * `export_invalid_rows` — a second state with two invalid stored rows, whose export must be their
#     defaults (`theme_default` "auto", `recent_limit` 8 — both literal defaults, so this answer does
#     not depend on a configuration either).
#   * `cases` — one import per state, each on a fresh database, with the input JSON, the actor, the
#     rows before and after, and v3's answer (`applied`/`errors`/`ignored`/`token_cleared`) or the
#     sentence it threw. The 256 KiB refusal is not a case here: its input would be a 262 145-byte
#     string, so the fixture carries the boundary and the sentence instead, and the test builds the
#     bytes.
#
# Requirements: PHP 8.4 CLI (the runtime v3 uses) with the app's `vendor/` present. Point `PHP` at the
# binary when `php` is not on PATH (`PHP=/home/rakazo/opt-php-cli/bulk/php` on the build box, D198).

set -euo pipefail

PHP=${PHP:-php}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT_JSON="$ROOT/v4/test/fixtures/php-settings-import.json"

if [ "${1:-}" = "--check" ]; then
  exec node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT_JSON" "settings import" "v4/scripts/gen-settings-import-fixture.sh"
fi

command -v "$PHP" >/dev/null || { echo "missing $PHP" >&2; exit 1; }

SOURCES=(
  "modules/Settings/SettingsService.php"
  "modules/Settings/SettingsSchema.php"
  "modules/Settings/SettingsRepository.php"
  "modules/Core/Libraries/Clock.php"
  "modules/Core/Hosted/HostedLimits.php"
  "migrations/0013_settings.php"
)

# `modules/Core/Security/SecretBox.php` is *not* hashed here, and it is not an omission: with no
# APP_KEY every seal() is the plaintext it was given, so no answer in this fixture depends on it —
# and its name beside a sha256 is what `gitleaks`' generic-api-key rule reads as a key (the same
# reading that cost the `.htaccess` row, D280). The fixture loses the digest, not the rule.

DUMP=$("$PHP" "$ROOT/v4/scripts/settings-import-dump.php")

SOURCES_JSON="{"
first=1
for file in "${SOURCES[@]}"; do
  hash=$(sha256sum "$ROOT/$file" | cut -d' ' -f1)
  [ $first -eq 1 ] || SOURCES_JSON+=","
  SOURCES_JSON+="\"$file\": \"$hash\""
  first=0
done
SOURCES_JSON+="}"

DUMP="$DUMP" SOURCES_JSON="$SOURCES_JSON" OUT_JSON="$OUT_JSON" "$PHP" -r '
$dump = json_decode(getenv("DUMP"), true, 512, JSON_THROW_ON_ERROR);
$fixture = [
    "generatedBy" => "v4/scripts/gen-settings-import-fixture.sh",
    "php" => $dump["php"],
    "clock" => $dump["clock"],
    "note" => "v3\u{2019}s own `SettingsService` answers for export() (:377) and import() (:412), dumped from `modules/Settings/SettingsService.php` at the commit in the plan, not transcribed. `export` is one database with all 64 keys stored; `export_omitted` is what isProtected() keeps out; `cases` is one import per state on a fresh database, with the rows before and after and v3\u{2019}s own answer or sentence. The 256 KiB refusal is a boundary, not a case: its input would be a 262 145-byte string.",
    "sources" => json_decode(getenv("SOURCES_JSON"), true, 512, JSON_THROW_ON_ERROR),
    "export" => $dump["export"],
    "export_body" => $dump["export_body"],
    "export_omitted" => $dump["export_omitted"],
    "export_invalid_rows" => $dump["export_invalid_rows"],
    "max_bytes" => ["value" => 256 * 1024, "sentence" => "That settings file is too large."],
    "cases" => $dump["cases"],
    "floats" => $dump["floats"],
];
file_put_contents(getenv("OUT_JSON"), json_encode($fixture, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
echo "wrote ", getenv("OUT_JSON"), " (", count($fixture["export"]["settings"]), " exported keys, ", count($fixture["cases"]), " import cases)\n";
'

node "$ROOT/v4/scripts/check-session-fixture.mjs" "$OUT_JSON" "settings import" "v4/scripts/gen-settings-import-fixture.sh"
