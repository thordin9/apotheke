<?php

declare(strict_types=1);

/**
 * The database half of `gen-api-fixture.sh` (plan §5 S1.4): the starting state each captured answer
 * is asked from, in the database a real v3 install would have.
 *
 *     php api-fixture-state.php settings                 # {name: value} for the rows the fixture pins
 *     php api-fixture-state.php set <name> <value>       # one settings row, as SettingsService stores it
 *     php api-fixture-state.php user <name> <role> <status>   # an account whose password is APP_PASSWORD
 *     php api-fixture-state.php token <value>|--clear    # the autofill access token, as store() writes it
 *     php api-fixture-state.php pacing                   # SignInPace's constants and clamped deadlines
 *
 * Why this is a separate file rather than a page request: v3 changes these through forms on
 * `/settings/security`, which would make the capture depend on a *second* surface's behaviour. The
 * fixture is about the four API routes; its state is set the way an operator's would leave it, and
 * the value is written in the format `SettingsService` writes (a JSON scalar as text).
 *
 * The account's password is `APP_PASSWORD` from the environment, so the captured 200 answers are
 * about an account the test can recreate with the same password.
 */

$root = dirname(__DIR__, 2);
require $root . '/vendor/autoload.php';

$dataDir = (string) getenv('DATA_DIR');
if ($dataDir === '') {
    fwrite(STDERR, "DATA_DIR is not set\n");
    exit(2);
}

/** The connection v3 itself opens for `DB_DRIVER=sqlite`: the SQLite3 extension, not PDO. */
$open = static function () use ($dataDir): SQLite3 {
    $db = new SQLite3($dataDir . '/catalog.sqlite');
    $db->busyTimeout(5000);

    return $db;
};

$verb = $argv[1] ?? '';
switch ($verb) {
    case 'settings':
        $db = $open();
        $out = [];
        $result = $db->query("SELECT name, value FROM settings ORDER BY name");
        while ($row = $result->fetchArray(SQLITE3_ASSOC)) {
            $out[(string) $row['name']] = (string) $row['value'];
        }
        echo json_encode($out, JSON_UNESCAPED_SLASHES), "\n";
        break;

    case 'set':
        $name = (string) ($argv[2] ?? '');
        $value = (string) ($argv[3] ?? '');
        $db = $open();
        $statement = $db->prepare('UPDATE settings SET value = :value WHERE name = :name');
        $statement->bindValue(':name', $name);
        $statement->bindValue(':value', $value);
        $statement->execute();
        $changed = $db->changes();
        echo $name, '=', $value, ' rows=', $changed, "\n";
        break;

    case 'user':
        $name = (string) ($argv[2] ?? '');
        $role = (string) ($argv[3] ?? 'viewer');
        $status = (string) ($argv[4] ?? 'active');
        $password = (string) getenv('APP_PASSWORD');
        if ($password === '') {
            fwrite(STDERR, "APP_PASSWORD is not set\n");
            exit(2);
        }
        $db = $open();
        $statement = $db->prepare(
            'INSERT INTO users (username, username_key, password_hash, role, created_at, status, session_epoch)
             VALUES (:username, :key, :hash, :role, :created, :status, :epoch)'
        );
        $statement->bindValue(':username', $name);
        $statement->bindValue(':key', \Apotheke\Auth\UserRepository::key($name));
        $statement->bindValue(':hash', password_hash($password, PASSWORD_DEFAULT));
        $statement->bindValue(':role', $role);
        $statement->bindValue(':created', gmdate('Y-m-d H:i:s'));
        $statement->bindValue(':status', $status);
        $statement->bindValue(':epoch', '');
        $statement->execute();
        echo 'id=', $db->lastInsertRowID(), "\n";
        break;

    case 'job':
        // A row in `jobs`, as `JobQueue::enqueue()` would have left it — for the states a capture has
        // to start from and no route can produce without running a worker (plan §5 Phase 5 S6a).
        //   php api-fixture-state.php job '{"type":"import.commit","status":"queued","actor":"ed", ...}'
        $spec = json_decode((string) ($argv[2] ?? ''), true, 512, JSON_THROW_ON_ERROR);
        $db = $open();
        $statement = $db->prepare(
            'INSERT INTO jobs (type, status, payload, checkpoint, result, error, attempts, max_attempts,
                actor, run_after, created_at, updated_at, started_at, finished_at)
             VALUES (:type, :status, :payload, :checkpoint, :result, :error, :attempts, :max_attempts,
                :actor, :run_after, :created, :updated, :started, :finished)'
        );
        $text = static fn (string $key): ?string => isset($spec[$key]) && $spec[$key] !== null
            ? json_encode($spec[$key], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR)
            : null;
        $stamp = (string) ($spec['at'] ?? '2026-01-01 00:00:00');
        $statement->bindValue(':type', (string) $spec['type']);
        $statement->bindValue(':status', (string) ($spec['status'] ?? 'queued'));
        $statement->bindValue(':payload', $text('payload') ?? '{}');
        $statement->bindValue(':checkpoint', $text('checkpoint'), SQLITE3_TEXT);
        $statement->bindValue(':result', $text('result'), SQLITE3_TEXT);
        $statement->bindValue(':error', isset($spec['error']) ? (string) $spec['error'] : null, SQLITE3_TEXT);
        $statement->bindValue(':attempts', (int) ($spec['attempts'] ?? 0), SQLITE3_INTEGER);
        $statement->bindValue(':max_attempts', (int) ($spec['max_attempts'] ?? 3), SQLITE3_INTEGER);
        $statement->bindValue(':actor', isset($spec['actor']) ? (string) $spec['actor'] : null, SQLITE3_TEXT);
        $statement->bindValue(':run_after', $stamp);
        $statement->bindValue(':created', $stamp);
        $statement->bindValue(':updated', $stamp);
        $statement->bindValue(':started', $stamp, SQLITE3_TEXT);
        $statement->bindValue(':finished', isset($spec['finished_at']) ? (string) $spec['finished_at'] : null, SQLITE3_TEXT);
        $statement->execute();
        echo 'id=', $db->lastInsertRowID(), "\n";
        break;

    case 'token':
        // The autofill access token, as `SettingsService::store()` writes it: a JSON scalar as text.
        //   php api-fixture-state.php token <value>   # store it
        //   php api-fixture-state.php token --clear   # store '' — v3's `clearAutofillToken()`
        // A migrated and seeded install already carries the row holding `""` (the seed writes every
        // schema key), so clearing stores the empty string rather than deleting: `token_set` in the
        // settings read is only `rowNonEmpty('autofill_token')`, and both read the same. The value is
        // never needed by an answer — and never printed. With no APP_KEY `seal()` keeps plaintext.
        $db = $open();
        $value = (string) ($argv[2] ?? '');
        if ($value === '--clear') {
            $value = '';
        }
        $statement = $db->prepare(
            "INSERT INTO settings (name, value, updated_at) VALUES ('autofill_token', :value, :at)
             ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
        );
        $statement->bindValue(':value', (string) json_encode($value, JSON_UNESCAPED_SLASHES));
        $statement->bindValue(':at', gmdate('Y-m-d H:i:s'));
        $statement->execute();
        echo 'stored rows=', $db->changes(), "\n";
        break;

    case 'pacing':
        $cases = [];
        foreach ([0, 1, 399, 400, 1000, 5000, 10_000, 10_001] as $configured) {
            $cases[(string) $configured] = (new \Apotheke\Auth\SignInPace($configured))->deadlineMs;
        }
        echo json_encode([
            'DEFAULT_MS' => \Apotheke\Auth\SignInPace::DEFAULT_MS,
            'MIN_MS' => \Apotheke\Auth\SignInPace::MIN_MS,
            'MAX_MS' => \Apotheke\Auth\SignInPace::MAX_MS,
            'clamped' => $cases,
        ], JSON_UNESCAPED_SLASHES), "\n";
        break;

    default:
        fwrite(STDERR, "usage: api-fixture-state.php settings|set|token|user|job|pacing\n");
        exit(2);
}
