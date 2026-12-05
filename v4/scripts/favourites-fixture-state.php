<?php

declare(strict_types=1);

// The favourites fixture's state (plan §5 S2.2f): the two things the replay cannot ask v3 for.
//
//   1. The account that makes "403 without view" reachable. No built-in role lacks `view` (guest has
//      it, viewer has it), so this script writes the `nobody` role and its one account the way
//      `RoleAdmin::save()` and `Accounts::create()` would. Written as SQL for the same reason the
//      other fixtures are: there is no user-facing path that a replay could walk twice.
//   2. The `recent_views` rows the device's strip is drawn from, after the item-page visits that
//      created them. They carry the scope `d:<32 hex>` v3 minted, which is also the `apo_dev` cookie
//      the replay must send — so the id is read from the rows, not typed.
//
// Output: users, roles and the recent list as JSON.

$dbPath = $argv[1];
$outPath = $argv[2];
$mode = $argv[3] ?? 'prep';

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

if ($mode === 'prep') {
    // `RoleAdmin`'s own row shape: `perms` is JSON, `builtin` is 0 for a role an admin made.
    $stmt = $db->prepare("INSERT INTO roles (role_key, name, perms, builtin, created_at) VALUES ('nobody', 'Nobody', '[]', 0, ?)");
    $stmt->bindValue(1, $now);
    $stmt->execute();

    $stmt = $db->prepare("INSERT INTO users (username, username_key, password_hash, role, created_at, last_login_at, session_epoch)
        VALUES ('nobody', 'nobody', ?, 'nobody', ?, NULL, '')");
    $stmt->bindValue(1, password_hash('nobody-password', PASSWORD_DEFAULT));
    $stmt->bindValue(2, $now);
    $stmt->execute();

    echo "prep: the nobody role and its account\n";

    return;
}

if ($mode === 'recent') {
    $state = [
        // The replay hashes its own passwords, as every other fixture does: no `password_hash` here.
        'users' => $dump('SELECT id, username, username_key, role FROM users ORDER BY id'),
        'roles' => $dump("SELECT role_key, name, perms, builtin FROM roles WHERE role_key = 'nobody'"),
        'recent_views' => $dump('SELECT scope, item_id, seq, viewed_at FROM recent_views ORDER BY scope, seq'),
    ];

    file_put_contents($outPath, json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
    echo 'recent: ' . count($state['recent_views']) . " views\n";

    return;
}

fwrite(STDERR, "unknown mode: $mode\n");
exit(1);
