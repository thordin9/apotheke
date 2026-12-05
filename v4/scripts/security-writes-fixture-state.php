<?php

declare(strict_types=1);

/**
 * The security-writes capture's state (plan §5 S1.8, D474–D476): the accounts the page's Users card
 * lists, and the one refusal the route's permission cannot reach without a second role.
 *
 *   php security-writes-fixture-state.php <catalog.sqlite> <start.json>
 *
 * The `viewer` account is the 403 on `/settings/security`, `/settings/security/reset` and
 * `/settings/password`: the `users` permission is the admin role's alone, so a viewer's POST is
 * refused by the permission filter before the handler runs. `start.json` records what the sequence
 * begins from, so the replay can build the same rows.
 *
 * Capture-side PHP: it writes rows the slice's own code never writes.
 */

$db = new SQLite3($argv[1]);
$db->busyTimeout(5000);

$now = '2026-06-15 09:00:00';

$add = $db->prepare(
    'INSERT INTO users (username, username_key, password_hash, role, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
);
foreach ([['viewer', 'viewer', 'viewer', 'viewer-password']] as [$name, $key, $role, $password]) {
    $add->bindValue(1, $name);
    $add->bindValue(2, $key);
    $add->bindValue(3, password_hash($password, PASSWORD_DEFAULT));
    $add->bindValue(4, $role);
    $add->bindValue(5, 'active');
    $add->bindValue(6, $now);
    $add->execute();
    $add->reset();
}

$users = [];
$q = $db->query('SELECT id, username, role, status FROM users ORDER BY id');
while ($r = $q->fetchArray(SQLITE3_ASSOC)) {
    $users[] = $r;
}

$start = ['users' => $users];
file_put_contents($argv[2], json_encode($start, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
echo 'state: ' . count($users) . " accounts\n";
