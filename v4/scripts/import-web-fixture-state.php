<?php

declare(strict_types=1);

/**
 * The database half of `gen-import-web-fixture.sh` (plan §5 Phase 5 S5c-1, D496): the two states the
 * nine web routes need that no request can make, and the tables the sequence leaves behind.
 *
 *     php import-web-fixture-state.php guest-on   # guest browsing on, the Guest role holds Import
 *     php import-web-fixture-state.php guest-off  # both back as the seed left them
 *     php import-web-fixture-state.php dump <out> # every table the import writes, plus the settings
 *
 * `guest-on`/`guest-off` are `Ci4ImportHtmlScopeTest::asGuestWithImport()`'s two updates, written the
 * way that test writes them: `auth_guest_disabled` false and the guest role's `perms` carrying
 * `import`. L-1500/L-1501 are about exactly that state, and it cannot be reached by a request.
 *
 * `dump` is the DoD's "the rows each answer leaves behind, compared table for table": the four
 * catalogue tables the import writes (`items`, `item_tags`, `tags`, `locations`, `categories`), the
 * history (`activity`), the import's own (`imports`, `import_rows`) and the settings the fixture
 * seeds. Column order is the table's own (`PRAGMA table_info`), so a v4 column that is null where v3
 * has a value is a red diff rather than a missing key.
 */

$root = dirname(__DIR__, 2);

$dataDir = (string) getenv('DATA_DIR');
if ($dataDir === '') {
    fwrite(STDERR, "DATA_DIR is not set\n");
    exit(2);
}

$db = new SQLite3($dataDir . '/catalog.sqlite');
$db->busyTimeout(5000);
$db->enableExceptions(true);

$verb = $argv[1] ?? '';

if ($verb === 'guest-on' || $verb === 'guest-off') {
    $on = $verb === 'guest-on';
    $delete = $db->prepare('DELETE FROM settings WHERE name = ?');
    $delete->bindValue(1, 'auth_guest_disabled');
    $delete->execute();
    $insert = $db->prepare('INSERT INTO settings (name, value, updated_at) VALUES (?, ?, ?)');
    $insert->bindValue(1, 'auth_guest_disabled');
    $insert->bindValue(2, $on ? 'false' : 'true');
    $insert->bindValue(3, '2026-06-15 09:00:00');
    $insert->execute();
    $update = $db->prepare('UPDATE roles SET perms = ? WHERE role_key = ?');
    $update->bindValue(1, $on ? '["view","import"]' : '["view"]');
    $update->bindValue(2, 'guest');
    $update->execute();
    echo $on ? "guest=on\n" : "guest=off\n";
    exit(0);
}

if ($verb === 'dump') {
    $out = $argv[2] ?? '';
    if ($out === '') {
        fwrite(STDERR, "usage: import-web-fixture-state.php dump <out.json>\n");
        exit(2);
    }
    $tables = ['items', 'item_tags', 'tags', 'locations', 'categories', 'activity', 'imports', 'import_rows'];
    $dump = ['tables' => [], 'settings' => []];
    foreach ($tables as $table) {
        $cols = [];
        $info = $db->query('PRAGMA table_info(' . $table . ')');
        while ($c = $info->fetchArray(SQLITE3_ASSOC)) {
            $cols[] = (string) $c['name'];
        }
        $rows = [];
        $q = $db->query('SELECT * FROM ' . $table . ' ORDER BY ' . ($table === 'import_rows'
            ? 'import_id, line'
            : (in_array('id', $cols, true) ? 'id' : $cols[0])));
        while ($r = $q->fetchArray(SQLITE3_ASSOC)) {
            $one = [];
            foreach ($cols as $col) {
                $one[$col] = $r[$col];
            }
            $rows[] = $one;
        }
        $dump['tables'][$table] = ['columns' => $cols, 'rows' => $rows];
    }
    $q = $db->query('SELECT name, value FROM settings ORDER BY name');
    while ($r = $q->fetchArray(SQLITE3_ASSOC)) {
        $dump['settings'][] = $r;
    }
    file_put_contents($out, json_encode($dump, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
    echo 'tables=' . count($tables) . ' settings=' . count($dump['settings']) . "\n";
    exit(0);
}

fwrite(STDERR, "usage: import-web-fixture-state.php guest-on|guest-off|dump <out.json>\n");
exit(2);
