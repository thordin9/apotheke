<?php

declare(strict_types=1);

// The item form fixture's state (plan §5 S2.2e-2): the three things the replay cannot ask v3 for.
//
//   1. One item with EVERY field filled — serial, barcode, a purchase date, an expiry, a low-stock
//      level, notes and two tags — and a stored photo, so the form prints `has-img`, the "Retake
//      photo" label, the "Remove photo" checkbox and a `/media/thumb/…` src. Item 1 is Hammer; the
//      columns are set here rather than through the form because the form's own POST is `e-3`.
//   2. The second tag, so the edit form's `tags` field rejoins two names with ", " rather than one.
//   3. The `maker` role and its account: `view` and `create` but not `edit`. No built-in role is
//      create-without-edit (`editor` has both, `viewer` neither), and the capture has to prove that
//      `/new` is `create` and `/item/{id}/edit` is `edit` — two different permissions on one surface.
//
// Then every row the replay must recreate is dumped as JSON: the taxonomy, the items, the tags and
// their pairs, the accounts, and the one role this script wrote.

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

// --- item 1: every field the form prints ----------------------------------------------------------
$db->exec("UPDATE items SET serial = 'SN-0042', barcode = '4006381333931', purchase_date = '2025-11-30',
    expires_on = '2027-03-31', min_qty = 2, image = 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg',
    notes = 'Claw hammer, wooden handle.' WHERE id = 1");

// Item 6 is the edit form's all-nulls case: no location, no category, no money, no low-stock level,
// no dates, no serial and no barcode, so every one of those fields prints `''`.
$db->exec('UPDATE items SET expires_on = NULL WHERE id = 6');

// A second tag on item 1, so `implode(', ', …)` has two names to join.
$db->exec("INSERT INTO tags (name, name_key, sort_key, created_at) VALUES ('Tools', 'tools', 'Tools', '2026-01-01')");
$tagId = (int) $db->querySingle("SELECT id FROM tags WHERE name = 'Tools'");
$db->exec('INSERT INTO item_tags (item_id, tag_id) VALUES (1, ' . $tagId . ')');

// --- the create-without-edit role ---------------------------------------------------------------
$db->exec("INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES ('maker', 'Maker', '[\"view\",\"create\"]', 0, '$now')");
$stmt = $db->prepare("INSERT INTO users (username, username_key, password_hash, role, created_at, last_login_at, session_epoch)
    VALUES ('maker', 'maker', ?, 'maker', ?, NULL, '')");
$stmt->bindValue(1, password_hash('maker-password', PASSWORD_DEFAULT));
$stmt->bindValue(2, $now);
$stmt->execute();

// --- the ids the capture's URLs need --------------------------------------------------------------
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
    'users' => $dump('SELECT id, username, username_key, role FROM users ORDER BY id'),
    'roles' => $dump("SELECT role_key, name, perms, builtin FROM roles WHERE role_key = 'maker'"),
];

file_put_contents($outPath, json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
echo 'state: ' . count($state['items']) . " items, the maker role, one tagged item\n";
