<?php

declare(strict_types=1);

// The save fixture's state (plan §5 S2.2e-3): the rows the replay cannot ask v3 for, because there is
// no v3 route in this slice that could create them without going through the route under test.
//
//   1. One item with EVERY field the save reads — serial, barcode, a purchase date, an expiry, a
//      low-stock level, notes and two tags — and a cover photo in `items.image` mirrored by three
//      `item_photos` rows, so `remove_image` has a row to delete and the photos renumber.
//   2. Two roles no built-in one gives:
//      * `maker` — `view` and `create`, no `edit`. POST `/save` is `create` for a NEW item and `edit`
//        for an existing one (`RoutePermission::need()`), which the capture shows twice.
//      * `steward` — `view`, `create` and `edit`, no `move`, so the handler's own gate
//        (`PermissionGate::require('move')`, `ItemController.php:142-147`) is what refuses the move.
//   3. `undo_tokens` starts empty, so every token in the end state is one the capture created.
//
// The dataset (six items, the taxonomy) is `list-fixture-state.php`'s, run first, so this fixture
// describes the same catalog the list, filters, item and form fixtures do.

$dbPath = $argv[1];
$outPath = $argv[2];
$idsPath = $argv[3] ?? '';

$db = new SQLite3($dbPath, SQLITE3_OPEN_READWRITE);
$db->enableExceptions(true);

$now = '2026-06-15 09:00:00';

$dump = static function (string $sql) use ($db): array {
    $q = $db->query($sql);
    $rows = [];
    while ($r = $q->fetchArray(SQLITE3_ASSOC)) {
        $rows[] = $r;
    }

    return $rows;
};

// --- item 1: every field the save reads ------------------------------------------------------------
$db->exec("UPDATE items SET serial = 'SN-0042', barcode = '4006381333931', purchase_date = '2025-11-30',
    expires_on = '2027-03-31', min_qty = 2, value_cents = 1999, image = 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg',
    notes = 'Claw hammer, wooden handle.' WHERE id = 1");

// Three photos: the cover first, the way `PhotoRepository` orders them.
$photo = $db->prepare('INSERT INTO item_photos (item_id, file, position, created_at) VALUES (?,?,?,?)');
foreach ([
    [1, 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg', 0],
    [1, 'b2c3d4e5f60718293a4b5c6d7e8f9012.jpg', 1],
    [1, 'c3d4e5f60718293a4b5c6d7e8f90123.jpg', 2],
] as [$itemId, $file, $position]) {
    $photo->reset();
    $photo->bindValue(1, $itemId, SQLITE3_INTEGER);
    $photo->bindValue(2, $file);
    $photo->bindValue(3, $position, SQLITE3_INTEGER);
    $photo->bindValue(4, $now);
    $photo->execute();
}

// A second tag on item 1, so the save's tag comparison rejoins two names.
$db->exec("INSERT INTO tags (name, name_key, sort_key, created_at) VALUES ('Tools', 'tools', 'Tools', '2026-01-01')");
$tagId = (int) $db->querySingle("SELECT id FROM tags WHERE name = 'Tools'");
$db->exec('INSERT INTO item_tags (item_id, tag_id) VALUES (1, ' . $tagId . ')');

// --- the create-without-edit, edit-without-move role ------------------------------------------------
$db->exec("INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES ('maker', 'Maker', '[\"view\",\"create\"]', 0, '$now')");
$db->exec("INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES ('steward', 'Steward', '[\"view\",\"create\",\"edit\"]', 0, '$now')");
$stmt = $db->prepare("INSERT INTO users (username, username_key, password_hash, role, created_at, last_login_at, session_epoch)
    VALUES (?, ?, ?, ?, ?, NULL, '')");
foreach ([['maker', 'maker-password'], ['steward', 'steward-password']] as [$user, $password]) {
    $stmt->reset();
    $stmt->bindValue(1, $user);
    $stmt->bindValue(2, $user);
    $stmt->bindValue(3, password_hash($password, PASSWORD_DEFAULT));
    $stmt->bindValue(4, $user);
    $stmt->bindValue(5, $now);
    $stmt->execute();
}

// --- the image the photo arm posts ----------------------------------------------------------------
// A real 8×8 JPEG: `ImageStore::store()` decodes with GD, so a fake file would be refused by the
// decoder rather than stored, and the `item_photos` row this capture is FOR would never be written.
$imagePath = dirname($outPath) . '/posted.jpg';
if (extension_loaded('gd')) {
    $im = imagecreatetruecolor(8, 8);
    imagefill($im, 0, 0, imagecolorallocate($im, 200, 30, 30));
    imagejpeg($im, $imagePath, 90);
    imagedestroy($im);
}

// --- the ids the capture's forms need --------------------------------------------------------------
$id = static fn (string $table, string $name): int => (int) $db->querySingle(
    "SELECT id FROM $table WHERE name = '" . SQLite3::escapeString($name) . "' ORDER BY id LIMIT 1",
);
if ($idsPath !== '') {
    file_put_contents($idsPath, implode("\n", [
        'GARAGE=' . $id('locations', 'Garage'),
        'SHELF=' . $id('locations', 'Shelf 2'),
        'TOOLS=' . $id('categories', 'Tools'),
        'FOOD=' . $id('categories', 'Food'),
    ]) . "\n");
}

$state = [
    'locations' => $dump('SELECT id, name, name_key, sort_key, is_default, parent_id FROM locations ORDER BY id'),
    'categories' => $dump('SELECT id, name, name_key, sort_key, is_default FROM categories ORDER BY id'),
    'items' => $dump('SELECT id, name, location_id, category_id, quantity, min_qty, expires_on, value_cents, lent_to, lent_at,
        lent_due, favourite, notes, sort_key, search, created_at, updated_at, image, purchase_date, serial, barcode FROM items ORDER BY id'),
    'tags' => $dump('SELECT id, name, name_key, sort_key, created_at FROM tags ORDER BY id'),
    'item_tags' => $dump('SELECT item_id, tag_id FROM item_tags ORDER BY item_id, tag_id'),
    'item_photos' => $dump('SELECT id, item_id, file, position, created_at FROM item_photos ORDER BY id'),
    'users' => $dump('SELECT id, username, username_key, role FROM users ORDER BY id'),
    'roles' => $dump("SELECT role_key, name, perms, builtin FROM roles WHERE role_key IN ('maker','steward') ORDER BY role_key"),
    'undo_tokens' => $dump('SELECT COUNT(*) AS n FROM undo_tokens'),
];

file_put_contents($outPath, json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
echo 'state: ' . count($state['items']) . " items, {$state['undo_tokens'][0]['n']} undo tokens, "
    . count($state['roles']) . " extra roles\n";
