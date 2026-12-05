<?php

declare(strict_types=1);

// The item fixture's dataset (plan §5 S2.2e-1): `CatalogTest::seed()`'s six items (written by
// `list-fixture-state.php`), plus what the item page prints and the list fixture has no rows for —
// three photos on one item and one on another, two attachments, a history of twelve rows that uses
// every action `ActivityView::text()` knows, a history of three, and one item whose notes use every
// Markdown construct the renderer supports.
//
// Written as SQL, like the other fixtures, because there is no v3 route in this slice that could
// create them and booting the app per row would only test the form, not the page.
//
// Every `sort_key`/`name_key` is the app's own `Text::natkey()`/`Text::fold()`. Then every row this
// file wrote — and the seeded rows it did not — is dumped as JSON, which the v4 spec inserts verbatim.

require __DIR__ . '/../../modules/Core/Libraries/Text.php';

use Apotheke\Core\Libraries\Text;

$dbPath = $argv[1];
$outPath = $argv[2];

$db = new SQLite3($dbPath, SQLITE3_OPEN_READWRITE);
$db->enableExceptions(true);

$now = '2026-06-15 09:00:00';

$hasItem = static fn (int $id): bool => (int) $db->querySingle('SELECT COUNT(*) FROM items WHERE id = ' . $id) > 0;
if (!$hasItem(1)) {
    fwrite(STDERR, "the list fixture wrote no items\n");
    exit(1);
}

// --- the item whose notes exercise the Markdown renderer -----------------------------------------
$notes = "# Care\n\n**Battery** included, *not* ~~included~~ `AAA`.\n\n- one\n- two\n   continued\n\n1. first\n2. second\n\n> quoted\n\n```\ncode line\n```\n\nSee [the manual](https://example.test/guide?a=1&b=2) or https://example.test/bare.";
$ins = $db->prepare('INSERT INTO items (name, location_id, category_id, quantity, min_qty, expires_on, value_cents,
        lent_to, lent_at, lent_due, favourite, notes, sort_key, search, created_at, updated_at)
    VALUES (?,NULL,NULL,1,NULL,NULL,NULL,NULL,NULL,NULL,0,?,?,?,?,?)');
$ins->bindValue(1, 'Bathroom scale');
$ins->bindValue(2, $notes);
$ins->bindValue(3, Text::natkey('Bathroom scale'));
$ins->bindValue(4, Text::fold('Bathroom scale ' . $notes));
$ins->bindValue(5, '2026-05-01 07:00:00');
$ins->bindValue(6, '2026-05-01 07:00:00');
$ins->execute();
$scale = (int) $db->lastInsertRowID();

// --- photos: item 1 has three (cover first), item 4 one, item 2 none ------------------------------
$photo = $db->prepare('INSERT INTO item_photos (item_id, file, position, created_at) VALUES (?,?,?,?)');
foreach ([
    [1, 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg', 0],
    [1, 'b2c3d4e5f60718293a4b5c6d7e8f9012.jpg', 1],
    [1, 'c3d4e5f60718293a4b5c6d7e8f90123.jpg', 2],
    [4, 'd4e5f60718293a4b5c6d7e8f9012345.jpg', 0],
] as [$itemId, $file, $position]) {
    $photo->reset();
    $photo->bindValue(1, $itemId, SQLITE3_INTEGER);
    $photo->bindValue(2, $file);
    $photo->bindValue(3, $position, SQLITE3_INTEGER);
    $photo->bindValue(4, '2026-05-02 10:00:00');
    $photo->execute();
}
$db->exec("UPDATE items SET image = 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg' WHERE id = 1");

// --- attachments: item 1 has two (a PDF and a JPEG), item 4 none ----------------------------------
$att = $db->prepare('INSERT INTO item_attachments (item_id, file, name, mime, size, created_at) VALUES (?,?,?,?,?,?)');
foreach ([
    [1, 'e5f60718293a4b5c6d7e8f901234567.pdf', 'Hammer manual.pdf', 'application/pdf', 2048],
    [1, 'f60718293a4b5c6d7e8f9012345678.jpg', 'Receipt.jpg', 'image/jpeg', 1536000],
] as [$itemId, $file, $name, $mime, $size]) {
    $att->reset();
    $att->bindValue(1, $itemId, SQLITE3_INTEGER);
    $att->bindValue(2, $file);
    $att->bindValue(3, $name);
    $att->bindValue(4, $mime);
    $att->bindValue(5, $size, SQLITE3_INTEGER);
    $att->bindValue(6, '2026-05-03 11:00:00');
    $att->execute();
}

// --- history: twelve rows on item 1 (one per action the view knows) and three on item 2 ------------
$act = $db->prepare('INSERT INTO activity (item_id, item_name, action, details, created_at, actor) VALUES (?,?,?,?,?,?)');
$rows = [
    [1, 'Hammer', 'created', ['location' => 'Garage › Shelf 2', 'quantity' => 1, 'min_qty' => 2, 'photo' => 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg', 'tags' => ['tools', 'winter']], '2026-01-02 08:00:00'],
    [1, 'Hammer', 'edited', ['changes' => ['name' => ['Old hammer', 'Hammer'], 'value' => ['1900', '1999']], 'reason' => 'typo'], '2026-01-03 08:00:00'],
    [1, 'Hammer', 'moved', ['from' => 'Attic', 'to' => 'Garage › Shelf 2', 'reason' => 'tidy'], '2026-01-04 08:00:00'],
    [1, 'Hammer', 'quantity', ['from' => 2, 'to' => 1], '2026-01-05 08:00:00'],
    [1, 'Hammer', 'photo', ['change' => 'edited', 'rotate' => 90, 'size' => '1200x900', 'count' => 3], '2026-01-06 08:00:00'],
    [1, 'Hammer', 'photo', ['change' => 'added', 'count' => 3], '2026-01-07 08:00:00'],
    [1, 'Hammer', 'lent', ['to' => 'Bob', 'at' => '2026-02-01', 'due' => '2026-03-01'], '2026-02-01 09:00:00'],
    [1, 'Hammer', 'returned', ['from' => 'Bob', 'days' => 28], '2026-03-01 09:00:00'],
    [1, 'Hammer', 'attachment', ['change' => 'added', 'file' => 'Hammer manual.pdf'], '2026-03-02 09:00:00'],
    [1, 'Hammer', 'subtle', [], '2026-03-03 09:00:00'],
    [1, 'Hammer', 'restored', ['ids' => [1]], '2026-03-04 09:00:00'],
    [1, 'Hammer', 'deleted', ['location' => 'Garage'], '2026-03-05 09:00:00'],
    [2, 'Apple', 'created', ['location' => '', 'quantity' => 3], '2026-02-01 23:30:00'],
    [2, 'Apple', 'edited', ['changes' => ['notes' => ['', 'fridge']], 'reason' => null], '2026-02-02 23:30:00'],
    [2, 'Apple', 'quantity', ['from' => 3, 'to' => 2], '2026-02-03 23:30:00'],
];
foreach ($rows as [$itemId, $itemName, $action, $details, $at]) {
    $act->reset();
    $act->bindValue(1, $itemId, SQLITE3_INTEGER);
    $act->bindValue(2, $itemName);
    $act->bindValue(3, $action);
    $act->bindValue(4, json_encode($details, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
    $act->bindValue(5, $at);
    $act->bindValue(6, 'admin');
    $act->execute();
}

/** Every row the spec must recreate, column for column. */
$dump = static function (string $sql) use ($db): array {
    $q = $db->query($sql);
    $rows = [];
    while ($r = $q->fetchArray(SQLITE3_ASSOC)) {
        $rows[] = $r;
    }

    return $rows;
};

$state = [
    'locations' => $dump('SELECT id, name, name_key, sort_key, is_default, parent_id FROM locations ORDER BY id'),
    'categories' => $dump('SELECT id, name, name_key, sort_key, is_default FROM categories ORDER BY id'),
    'items' => $dump('SELECT id, name, location_id, category_id, quantity, min_qty, expires_on, value_cents, lent_to, lent_at,
        lent_due, favourite, notes, sort_key, search, created_at, updated_at, image, purchase_date, serial, barcode FROM items ORDER BY id'),
    'tags' => $dump('SELECT id, name, name_key, sort_key, created_at FROM tags ORDER BY id'),
    'item_tags' => $dump('SELECT item_id, tag_id FROM item_tags ORDER BY item_id, tag_id'),
    'item_photos' => $dump('SELECT id, item_id, file, position FROM item_photos ORDER BY item_id, position, id'),
    'item_attachments' => $dump('SELECT id, item_id, file, name, mime, size FROM item_attachments ORDER BY id'),
    'activity' => $dump('SELECT id, item_id, item_name, action, details, created_at, actor FROM activity ORDER BY id'),
    'users' => $dump('SELECT id, username, username_key, role FROM users ORDER BY id'),
    'roles' => $dump("SELECT role_key, name, perms, builtin FROM roles WHERE role_key = 'nobody'"),
];

file_put_contents($outPath, json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
echo 'dataset: ' . count($state['items']) . ' items, ' . count($state['item_photos']) . ' photos, '
    . count($state['item_attachments']) . ' attachments, ' . count($state['activity']) . ' activity rows, scale id=' . $scale . "\n";
