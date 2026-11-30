<?php

declare(strict_types=1);

/**
 * The PHP half of `gen-restore-finish-fixture.sh` (plan §5 Phase 5 S3b, D223): v3's own answers for
 * `Restorer::open()` — the dry run `POST /api/v1/restores/{id}/finish` runs — on zips v3 wrote and on
 * zips built by hand to reach refusals the app itself can never produce.
 *
 *     php restore-finish-fixture.php create <out.zip>        # v3's `Backups::create()`, over this DB
 *     php restore-finish-fixture.php pin <zip>               # one timestamp on every entry, so a capture repeats
 *     php restore-finish-fixture.php warn <in> <out>         # the same zip, minus one photo and one file
 *     php restore-finish-fixture.php craft <dir>             # the refusal zips, and what each is for
 *     php restore-finish-fixture.php open <zip>              # `Restorer::open()`, as JSON
 *
 * Why the hand-built ones: five of `checkEntries()`'s refusals need an archive v3 itself never writes —
 * a name that is not one the backup writes, a name twice, an entry that declares itself larger than
 * `MAX_ENTRY`, and entries whose declared sizes add up past `MAX_UNPACKED`. `ZipArchive` cannot make
 * the first (it takes any name), the second (it replaces a repeated name) or the third and fourth (it
 * writes the sizes of the data it was given), so they are written here record by record. They are
 * still *v3's* answers: the sentences below are produced by v3's `Restorer`, not by this script.
 *
 * The fifth — `MAX_ENTRIES` — has no reachable v4 answer and is not captured: see the note in
 * `v4/src/backup/zip-read.ts`. An archive with more than 65,535 entries cannot be written without
 * zip64 (the end-of-central-directory count is 16 bits), and v4 refuses zip64 by name, so the count
 * check can never be the first thing to fire there.
 */

$root = dirname(__DIR__, 2);
require $root . '/vendor/autoload.php';
require $root . '/app/Config/Paths.php';
$paths = new Config\Paths();
require $paths->systemDirectory . '/Boot.php';
defined('ENVIRONMENT') || define('ENVIRONMENT', 'production');
CodeIgniter\Boot::bootConsole($paths);

$verb = $argv[1] ?? '';

/**
 * A zip written record by record, so the sizes and the names are whatever the caller says they are.
 * `[name, data, declaredUncompressedSize]` per entry; the data is stored (method 0) and its crc32 is
 * the real one, which nothing reads for the entries that are refused before their bytes are.
 *
 * @param list<array{0:string,1:string,2?:int}> $entries
 */
function craftZip(array $entries): string
{
    $locals = '';
    $central = '';
    $offset = 0;
    foreach ($entries as $entry) {
        $name = $entry[0];
        $data = $entry[1];
        $size = $entry[2] ?? strlen($data);
        $crc = crc32($data);
        $local = "PK\x03\x04" . pack('v', 20) . pack('v', 0) . pack('v', 0) . pack('v', 0) . pack('v', 0)
            . pack('V', $crc) . pack('V', strlen($data)) . pack('V', $size)
            . pack('v', strlen($name)) . pack('v', 0) . $name . $data;
        $central .= "PK\x01\x02" . pack('v', 20) . pack('v', 20) . pack('v', 0) . pack('v', 0)
            . pack('v', 0) . pack('v', 0) . pack('V', $crc) . pack('V', strlen($data)) . pack('V', $size)
            . pack('v', strlen($name)) . pack('v', 0) . pack('v', 0) . pack('v', 0) . pack('v', 0)
            . pack('V', 0) . pack('V', $offset) . $name;
        $offset += strlen($local);
        $locals .= $local;
    }
    $count = count($entries);

    return $locals . $central
        . "PK\x05\x06" . pack('v', 0) . pack('v', 0) . pack('v', $count) . pack('v', $count)
        . pack('V', strlen($central)) . pack('V', strlen($locals)) . pack('v', 0);
}

switch ($verb) {
    case 'create':
        $out = (string) ($argv[2] ?? '');
        $made = Config\Services::backups()->create($out);
        echo json_encode($made, JSON_UNESCAPED_SLASHES), "\n";
        break;

    case 'pin':
        // `ZipArchive::addFile()` stamps the file's mtime, so two runs of `store()` produce two
        // different archives for the same catalogue — S2 measured that against the stored backups
        // (`v4/src/backup/zip.ts`). The *entries* are v3's; only the timestamp field is pinned, which
        // no answer reads and which makes the fixture reproducible.
        $path = (string) ($argv[2] ?? '');
        $at = strtotime('2026-11-12 09:30:00 UTC');
        $zip = new ZipArchive();
        if ($zip->open($path) !== true) {
            fwrite(STDERR, "cannot open $path\n");
            exit(1);
        }
        for ($i = 0; $i < $zip->numFiles; $i++) {
            $name = (string) $zip->getNameIndex($i);
            if (!$zip->setMtimeName($name, $at)) {
                fwrite(STDERR, "cannot pin $name\n");
                exit(1);
            }
        }
        $zip->close();
        echo json_encode(['pinned' => $at], JSON_UNESCAPED_SLASHES), "\n";
        break;

    case 'warn':
        // The same backup with one photo and one attachment removed, so the dry run has something to
        // warn about. `deleteName` is v3's own reader editing v3's own archive; no byte is authored.
        [$in, $out] = [(string) ($argv[2] ?? ''), (string) ($argv[3] ?? '')];
        copy($in, $out);
        $zip = new ZipArchive();
        if ($zip->open($out) !== true) {
            fwrite(STDERR, "cannot open $in\n");
            exit(1);
        }
        $gone = ['images/00112233445566778899aabbccddeeff.jpg', 'files/fedcba9876543210fedcba9876543210.pdf'];
        foreach ($gone as $name) {
            if (!$zip->deleteName($name)) {
                fwrite(STDERR, "cannot delete $name from $in\n");
                exit(1);
            }
        }
        $zip->close();
        echo json_encode(['removed' => $gone], JSON_UNESCAPED_SLASHES), "\n";
        break;

    case 'craft':
        $dir = (string) ($argv[2] ?? '');
        $json = json_decode((string) file_get_contents($dir . '/backup.json'), true, 512, JSON_THROW_ON_ERROR);
        $document = json_encode($json, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION | JSON_THROW_ON_ERROR);
        $pdf = 'fedcba9876543210fedcba9876543210.pdf';

        // A name the backup never writes (`entryNameOk()`'s first refusal).
        file_put_contents($dir . '/badname.zip', craftZip([
            ['backup.json', $document],
            ['evil.txt', "x"],
        ]));

        // The same name twice (`checkEntries()`'s duplicate refusal; `ZipArchive` replaces instead).
        file_put_contents($dir . '/dupe.zip', craftZip([
            ['backup.json', $document],
            ['files/' . $pdf, '%PDF-1.4 fixture' . "\n"],
            ['files/' . $pdf, '%PDF-1.4 fixture' . "\n"],
        ]));

        // One entry past MAX_ENTRY (200 MiB), declared but not carried.
        file_put_contents($dir . '/huge.zip', craftZip([
            ['backup.json', $document],
            ['files/' . $pdf, '', 209715201],
        ]));

        // Twenty-one entries of exactly MAX_ENTRY: 4,404,019,200 declared bytes, past MAX_UNPACKED.
        $many = [['backup.json', $document]];
        for ($i = 1; $i <= 21; $i++) {
            $many[] = ['files/' . str_pad(dechex($i), 32, '0', STR_PAD_LEFT) . '.pdf', '', 209715200];
        }
        file_put_contents($dir . '/big.zip', craftZip($many));
        echo "crafted badname, dupe, huge, big\n";
        break;

    case 'open':
        // `RestoresController::finish()`'s own call, minus the HTTP layer: the dry run itself.
        $path = (string) ($argv[2] ?? '');
        try {
            $opened = Config\Services::restorer()->open($path);
            $opened['zip']->close();
            unset($opened['zip']);
            echo json_encode(['ok' => $opened], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), "\n";
        } catch (\Apotheke\Core\Exceptions\UserError $e) {
            echo json_encode(['error' => $e->getMessage(), 'status' => $e->getCode()], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), "\n";
        }
        break;

    default:
        fwrite(STDERR, "usage: restore-finish-fixture.php create|warn|craft|open …\n");
        exit(2);
}
