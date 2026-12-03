<?php

declare(strict_types=1);

/**
 * The database half of `gen-backup-download-fixture.sh` (plan §5 Phase 5 S6b.1, D259): the catalogue
 * `GET /backup.zip` is captured against, and the empty catalogue the second capture is.
 *
 *     php backup-download-state.php catalogue   # two tags, one new location and three items
 *     php backup-download-state.php empty       # every catalogue row gone; the settings stay
 *
 * Why rows rather than requests: the seed writes locations and categories but no items and no tags,
 * and the download is the whole catalogue — an archive of an empty install proves the container and
 * nothing about its contents. The rows are written the way v3's own code writes them (`name_key`
 * through `Text::fold()`, `sort_key` through `Text::natkey()`), and the seeded rows are found by name
 * rather than assumed, so the dump is exercised by the app's own keys.
 *
 * What the three items prove, one each:
 *   - `Torch` has a location and a category and both tags — so `item_tags` has rows and an entry has
 *     to join them;
 *   - `Battery` has neither: the null-location row a backup must carry as `null`, not as `''`;
 *   - `Rope, 10 m` sits in the new `Shed`, has a value and a serial, and a name with a comma — the
 *     kind of cell that survives JSON rather than CSV, kept so the dump is not all one shape.
 */

$root = dirname(__DIR__, 2);
require $root . '/vendor/autoload.php';

use Apotheke\Core\Libraries\Text;

$dataDir = (string) getenv('DATA_DIR');
if ($dataDir === '') {
    fwrite(STDERR, "DATA_DIR is not set\n");
    exit(2);
}

$db = new SQLite3($dataDir . '/catalog.sqlite');
$db->busyTimeout(5000);
$db->enableExceptions(true);

$verb = $argv[1] ?? '';
$at = '2026-01-02 10:00:00';

$lookup = static function (string $table, string $name) use ($db): int {
    $find = $db->prepare('SELECT id FROM ' . $table . ' WHERE name_key = :key');
    $find->bindValue(':key', Text::fold($name));
    $row = $find->execute()->fetchArray(SQLITE3_ASSOC);
    if ($row === false) {
        throw new RuntimeException('the seed has no ' . $table . ' row named ' . $name);
    }

    return (int) $row['id'];
};

if ($verb === 'catalogue') {
    $db->exec('BEGIN');
    $tag = $db->prepare('INSERT INTO tags (id, name, name_key, sort_key, created_at) VALUES (:id, :name, :key, :sort, :at)');
    foreach ([[1, 'camping'], [2, 'gift']] as [$id, $name]) {
        $tag->bindValue(':id', $id, SQLITE3_INTEGER);
        $tag->bindValue(':name', $name);
        $tag->bindValue(':key', Text::fold($name));
        $tag->bindValue(':sort', Text::natkey($name));
        $tag->bindValue(':at', $at);
        $tag->execute();
        $tag->reset();
    }

    $garage = $lookup('locations', 'Garage');
    $tools = $lookup('categories', 'Tools');

    // A location the seed does not have: the archive carries a row nothing was seeded with.
    $insertLocation = $db->prepare(
        'INSERT INTO locations (name, name_key, is_default, created_at) VALUES (:name, :key, 0, :at)',
    );
    $insertLocation->bindValue(':name', 'Shed');
    $insertLocation->bindValue(':key', Text::fold('Shed'));
    $insertLocation->bindValue(':at', $at);
    $insertLocation->execute();
    $shed = (int) $db->lastInsertRowID();

    $item = $db->prepare(
        'INSERT INTO items (id, name, location_id, category_id, quantity, notes, image, search, created_at, updated_at, sort_key, value_cents, serial)
         VALUES (:id, :name, :location, :category, :quantity, :notes, NULL, :search, :at, :at, :sort, :value, :serial)',
    );
    $rows = [
        [1, 'Torch', $garage, $tools, 2, 'The red one', null, ''],
        [2, 'Battery', null, null, 8, '', null, ''],
        [3, 'Rope, 10 m', $shed, null, 1, 'Climbing', 2599, 'SN-4'],
    ];
    foreach ($rows as [$id, $name, $location, $category, $quantity, $notes, $value, $serial]) {
        $item->bindValue(':id', $id, SQLITE3_INTEGER);
        $item->bindValue(':name', $name);
        $item->bindValue(':location', $location, $location === null ? SQLITE3_NULL : SQLITE3_INTEGER);
        $item->bindValue(':category', $category, $category === null ? SQLITE3_NULL : SQLITE3_INTEGER);
        $item->bindValue(':quantity', $quantity, SQLITE3_INTEGER);
        $item->bindValue(':notes', $notes);
        $item->bindValue(':search', Text::fold($name . ' ' . $notes));
        $item->bindValue(':at', $at);
        $item->bindValue(':sort', Text::natkey($name));
        $item->bindValue(':value', $value, $value === null ? SQLITE3_NULL : SQLITE3_INTEGER);
        $item->bindValue(':serial', $serial);
        $item->execute();
        $item->reset();
    }

    $link = $db->prepare('INSERT INTO item_tags (item_id, tag_id) VALUES (:item, :tag)');
    foreach ([[1, 1], [1, 2], [3, 1]] as [$itemId, $tagId]) {
        $link->bindValue(':item', $itemId, SQLITE3_INTEGER);
        $link->bindValue(':tag', $tagId, SQLITE3_INTEGER);
        $link->execute();
        $link->reset();
    }
    $db->exec('COMMIT');
    echo 'tags=2 locations=1 items=3 item_tags=3' . "\n";
    exit(0);
}

if ($verb === 'dump') {
    // The rows the capture's archive was made of, as v3 wrote them: the test seeds these rather than
    // re-deriving them, so a row the fixture does not name cannot creep in.
    $tables = ['locations', 'categories', 'tags', 'items', 'item_photos', 'item_tags', 'item_attachments',
        'app_settings', 'activity', 'saved_filters', 'stocktakes', 'stocktake_lines'];
    $out = ['tables' => [], 'settings' => []];
    foreach ($tables as $table) {
        $out['tables'][$table] = [];
        $rows = $db->query('SELECT * FROM ' . $table);
        while (($row = $rows->fetchArray(SQLITE3_ASSOC)) !== false) {
            $out['tables'][$table][] = $row;
        }
    }
    $settings = $db->query('SELECT name, value FROM settings ORDER BY name');
    while (($row = $settings->fetchArray(SQLITE3_ASSOC)) !== false) {
        $out['settings'][] = ['name' => $row['name'], 'value' => $row['value']];
    }
    file_put_contents($argv[2], json_encode($out, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR));
    echo 'seeded rows written' . "\n";
    exit(0);
}

if ($verb === 'empty') {
    $db->exec('BEGIN');
    foreach (['item_tags', 'item_photos', 'item_attachments', 'items', 'tags', 'categories', 'locations'] as $table) {
        $db->exec('DELETE FROM ' . $table);
    }
    $db->exec('COMMIT');
    echo "items=0 locations=0 categories=0 tags=0\n";
    exit(0);
}

fwrite(STDERR, "usage: backup-download-state.php catalogue|empty\n");
exit(2);
