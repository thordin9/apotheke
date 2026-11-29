<?php

declare(strict_types=1);

/**
 * The state half of `gen-branding-fixture.sh`: the settings rows and the brand files a capture asks
 * its answers from.
 *
 *     php branding-fixture-state.php --settings '{"accent":"\"#C8502D\"", …}' [--touch <name>…]
 *
 * Why this rather than the Control Panel's appearance form: that form is a second surface, and the
 * fixture is about the five public paths. The value is written in the format `SettingsService` writes
 * (a JSON scalar as text), so the app reads it exactly as it reads an operator's.
 *
 * `--touch` pins a brand file's mtime to 1700000000 — the second v3's own golden
 * (`tests/Unit/Ci4BrandingHttpTest.php:brandFile()`) touches — which is what makes `?v=` reproducible
 * instead of being normalised away.
 */

$dataDir = (string) getenv('DATA_DIR');
if ($dataDir === '') {
    fwrite(STDERR, "DATA_DIR is not set\n");
    exit(2);
}

$settings = [];
$touches = [];
for ($i = 1; $i < $argc; $i++) {
    if ($argv[$i] === '--settings') {
        $settings = json_decode((string) ($argv[++$i] ?? '{}'), true, 512, JSON_THROW_ON_ERROR);
    } elseif ($argv[$i] === '--touch') {
        while (isset($argv[$i + 1]) && !str_starts_with($argv[$i + 1], '--')) {
            $touches[] = $argv[++$i];
        }
    }
}

$db = new SQLite3($dataDir . '/catalog.sqlite');
$db->busyTimeout(5000);
$statement = $db->prepare('UPDATE settings SET value = :value WHERE name = :name');
foreach ($settings as $name => $value) {
    $statement->bindValue(':name', (string) $name);
    $statement->bindValue(':value', (string) $value);
    $statement->execute();
    if ($db->changes() === 0) {
        fwrite(STDERR, "no settings row named {$name}\n");
        exit(2);
    }
}

foreach ($touches as $name) {
    $path = $dataDir . '/brand/' . $name;
    if (!is_file($path)) {
        fwrite(STDERR, "no brand file named {$name}\n");
        exit(2);
    }
    touch($path, 1700000000);
}

echo 'state: ', count($settings), " setting(s), ", count($touches), " file(s) touched\n";
