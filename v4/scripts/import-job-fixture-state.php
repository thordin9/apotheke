<?php

declare(strict_types=1);

/**
 * The database half of `gen-import-job-fixture.sh` (plan §5 Phase 5 S5c-2, D508): the tables the
 * commit and its job leave behind, the `jobs` row included.
 *
 *     php import-job-fixture-state.php dump <out.json>
 *
 * It is `import-web-fixture-state.php`'s dump with one table added — `jobs`, which is the whole point
 * of this slice — and it is a separate file so that the S5c-1 fixture's own dump (and its source
 * hash) does not move under a slice that did not change it.
 *
 * Column order is the table's own (`PRAGMA table_info`), so a v4 column that is null where v3 has a
 * value is a red diff rather than a missing key. The `jobs` row is dumped whole, `payload` and
 * `checkpoint` as the JSON strings the column stores.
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

if ($verb === 'dump') {
    $out = $argv[2] ?? '';
    if ($out === '') {
        fwrite(STDERR, "usage: import-job-fixture-state.php dump <out.json>\n");
        exit(2);
    }
    $tables = ['items', 'item_tags', 'tags', 'locations', 'categories', 'activity', 'imports', 'import_rows', 'jobs'];
    $dump = ['tables' => [], 'settings' => []];
    foreach ($tables as $table) {
        $cols = [];
        $info = $db->query('PRAGMA table_info(' . $table . ')');
        while ($c = $info->fetchArray(SQLITE3_ASSOC)) {
            $cols[] = (string) $c['name'];
        }
        $rows = [];
        $order = match ($table) {
            'import_rows' => 'import_id, line',
            'item_tags' => 'item_id, tag_id',
            default => in_array('id', $cols, true) ? 'id' : $cols[0],
        };
        $q = $db->query('SELECT * FROM ' . $table . ' ORDER BY ' . $order);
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

fwrite(STDERR, "usage: import-job-fixture-state.php dump <out.json>\n");
exit(2);
