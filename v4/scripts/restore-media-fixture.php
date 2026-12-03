<?php

declare(strict_types=1);

/**
 * The media half of `gen-restore-media-fixture.sh` (plan §5 Phase 5 S3e, D276): the files and rows a
 * real v3 backup has to carry for `Restorer::restorePhotos()`/`restoreAttachments()`/
 * `restoreOriginals()` to reach every branch v4 now ports.
 *
 *     php restore-media-fixture.php catalogue <data-dir>          # the files and rows the archive is made of
 *     php restore-media-fixture.php edit <in.zip> <out.zip> <base-missing> <served-no-thumb> <base-orphan> <served-orphan> <orphan-file>
 *     php restore-media-fixture.php describe <zip> <out.json>
 *     php restore-media-fixture.php inventory <data-dir> <out.json>
 *
 * Written the way v3 writes them: the served name is `ImageStore`'s (`[a-f0-9]{32}.jpg`), a kept
 * camera file `[a-f0-9]{64}.jpg`, the pointer `originals/map/<first 32 of the served name>` holds the
 * bare name, and `originals/index.json` is the archive's own (not this script's) — `Backups::create()`
 * builds it from those pointers (`:512-527`), which is why the pointers are written here and the index
 * is not.
 *
 * What each file is for, one each:
 *   - `0123456789abcdef0123456789abcdef.jpg`   a JPEG with a thumbnail: copied, thumb and all;
 *   - `fedcba9876543210fedcba9876543210.jpg`   a JPEG whose thumbnail entry the capture **deletes from
 *                                              the archive**: D276's not-drawn branch;
 *   - `00112233445566778899aabbccddeeff.jpg`   a PNG at a photo's name: `Photo … is not a JPEG`;
 *   - `11223344556677889900aabbccddeeff.pdf`   PNG bytes under a `.pdf` name: the attachment mismatch;
 *   - `99887766554433221100ffeeddccbbaa.png`   a PNG under its own name: an attachment that restores;
 *   - `originals/<base1>`                      the camera file `…abcdef.jpg` points at;
 *   - `originals/<base2>`                      the camera file a **served name not in the rows** points
 *                                              at: the archive carries it, the restore must not write it.
 */

$verb = $argv[1] ?? '';

$dataDir = (string) getenv('DATA_DIR');
if ($dataDir === '') {
    fwrite(STDERR, "DATA_DIR is not set\n");
    exit(2);
}

const PHOTO = '0123456789abcdef0123456789abcdef.jpg';
const PHOTO_NO_THUMB = 'fedcba9876543210fedcba9876543210.jpg';
const NOT_A_JPEG = '00112233445566778899aabbccddeeff.jpg';
const ATTACHMENT_BAD = '11223344556677889900aabbccddeeff.pdf';
const ATTACHMENT_GOOD = '99887766554433221100ffeeddccbbaa.png';
const ORIGINAL = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg';
const ORIGINAL_ORPHAN = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.jpg';
const SERVED_NOT_IN_ROWS = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.jpg';

if ($verb === 'catalogue') {

foreach (['images', 'thumbs', 'files', 'originals/map', 'tmp'] as $dir) {
    if (!is_dir($dataDir . '/' . $dir) && !mkdir($dataDir . '/' . $dir, 0770, true)) {
        fwrite(STDERR, "cannot make $dir\n");
        exit(1);
    }
}

/** A real JPEG, drawn by the same GD v3 uses: `$w` × `$h`, one flat colour, so two of them differ. */
$jpeg = static function (int $w, int $h, int $r, int $g, int $b): string {
    $im = imagecreatetruecolor($w, $h);
    imagefill($im, 0, 0, (int) imagecolorallocate($im, $r, $g, $b));
    ob_start();
    imagejpeg($im, null, 80);
    $bytes = (string) ob_get_clean();
    imagedestroy($im);

    return $bytes;
};

$png = static function (int $w, int $h): string {
    $im = imagecreatetruecolor($w, $h);
    imagefill($im, 0, 0, (int) imagecolorallocate($im, 10, 120, 200));
    ob_start();
    imagepng($im);
    $bytes = (string) ob_get_clean();
    imagedestroy($im);

    return $bytes;
};

$write = static function (string $path, string $bytes): void {
    if (file_put_contents($path, $bytes) === false) {
        throw new RuntimeException("cannot write $path");
    }
};

$write($dataDir . '/images/' . PHOTO, $jpeg(6, 4, 200, 30, 30));
$write($dataDir . '/thumbs/' . PHOTO, $jpeg(3, 2, 200, 30, 30));
$write($dataDir . '/images/' . PHOTO_NO_THUMB, $jpeg(8, 6, 30, 160, 30));
// The archive carries this photo's thumbnail, and the capture deletes the entry afterwards.
$write($dataDir . '/thumbs/' . PHOTO_NO_THUMB, $jpeg(4, 3, 30, 160, 30));
$write($dataDir . '/images/' . NOT_A_JPEG, $png(5, 5));
$write($dataDir . '/files/' . ATTACHMENT_BAD, $png(4, 4));
$write($dataDir . '/files/' . ATTACHMENT_GOOD, $png(7, 7));
$write($dataDir . '/originals/' . ORIGINAL, $jpeg(9, 7, 90, 90, 200));
$write($dataDir . '/originals/' . ORIGINAL_ORPHAN, $jpeg(5, 5, 200, 90, 90));
// The pointers v3 writes when a camera file is kept (`originals/map/<first 32>` = the bare name).
$write($dataDir . '/originals/map/' . substr(PHOTO, 0, 32), ORIGINAL);
$write($dataDir . '/originals/map/' . substr(SERVED_NOT_IN_ROWS, 0, 32), ORIGINAL_ORPHAN);

$db = new SQLite3($dataDir . '/catalog.sqlite');
$db->busyTimeout(5000);
$db->enableExceptions(true);
$at = '2026-01-02 10:00:00';

$db->exec('BEGIN');
// One item, so `items.image` names the first photo as v3's cover rule does.
$db->exec("INSERT INTO items (id, name, quantity, notes, image, search, created_at, updated_at, sort_key)
           VALUES (1, 'Torch', 2, '', '" . PHOTO . "', 'torch', '$at', '$at', '0000000000000001')");
$photo = $db->prepare('INSERT INTO item_photos (item_id, file, position, created_at, version) VALUES (1, :file, :pos, :at, 1)');
foreach ([PHOTO, PHOTO_NO_THUMB, NOT_A_JPEG] as $pos => $file) {
    $photo->bindValue(':file', $file);
    $photo->bindValue(':pos', $pos, SQLITE3_INTEGER);
    $photo->bindValue(':at', $at);
    $photo->execute();
    $photo->reset();
}
$attachment = $db->prepare('INSERT INTO item_attachments (item_id, file, name, mime, size, created_at) VALUES (1, :file, :name, :mime, :size, :at)');
foreach ([[ATTACHMENT_BAD, 'manual.pdf', 'application/pdf'], [ATTACHMENT_GOOD, 'photo.png', 'image/png']] as [$file, $name, $mime]) {
    $attachment->bindValue(':file', $file);
    $attachment->bindValue(':name', $name);
    $attachment->bindValue(':mime', $mime);
    $attachment->bindValue(':size', (int) filesize($dataDir . '/files/' . $file), SQLITE3_INTEGER);
    $attachment->bindValue(':at', $at);
    $attachment->execute();
    $attachment->reset();
}
$db->exec('COMMIT');
$db->close();

// The names, for the shell script and the fixture writer.
echo json_encode([
    'photo' => PHOTO,
    'photo_no_thumb' => PHOTO_NO_THUMB,
    'not_a_jpeg' => NOT_A_JPEG,
    'attachment_bad' => ATTACHMENT_BAD,
    'attachment_good' => ATTACHMENT_GOOD,
    'original' => ORIGINAL,
    'original_orphan' => ORIGINAL_ORPHAN,
    'served_not_in_rows' => SERVED_NOT_IN_ROWS,
], JSON_UNESCAPED_SLASHES), "\n";
exit(0);
}

if ($verb === 'edit') {
    [, , $in, $out, $baseMissing, $servedNoThumb, $baseOrphan, $servedOrphan, $orphanFile] = $argv;
    $src = new ZipArchive();
    if ($src->open($in, ZipArchive::RDONLY) !== true) {
        fwrite(STDERR, "cannot open $in\n");
        exit(1);
    }
    $entries = [];
    for ($i = 0; $i < $src->numFiles; $i++) {
        $name = (string) $src->getNameIndex($i);
        $entries[$name] = $src->getFromIndex($i);
    }
    $src->close();

    $index = json_decode((string) $entries['originals/index.json'], true, 512, JSON_THROW_ON_ERROR);
    // The pair `originalIndex()` never writes: a served photo whose camera file is not in the zip.
    $index[$servedNoThumb] = $baseMissing;
    // ... and one whose served name is not a photo the rows name. `originalIndex()` iterates the
    // archive's own photos (`:514`), so no v3 archive can carry this either; it is `restoreOriginals()`'s
    // `isset($photos[$served])` guard (`:1245`) reached by hand, and the file it names **is** in the zip,
    // so the object's absence after a restore proves the guard.
    $index[$servedOrphan] = $baseOrphan;
    if (!isset($entries['originals/' . $baseOrphan])) {
        $bytes = @file_get_contents($orphanFile);
        if ($bytes === false) {
            fwrite(STDERR, "cannot read $orphanFile\n");
            exit(1);
        }
        $entries['originals/' . $baseOrphan] = $bytes;
    }
    $entries['originals/index.json'] = json_encode($index, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);

    $dst = new ZipArchive();
    if ($dst->open($out, ZipArchive::CREATE | ZipArchive::OVERWRITE) !== true) {
        fwrite(STDERR, "cannot write $out\n");
        exit(1);
    }
    $dropped = "thumbs/$servedNoThumb";
    foreach ($entries as $name => $bytes) {
        if ($name === $dropped) {
            continue;   // D276: the archive holds the photo and no thumbnail for it
        }
        $dst->addFromString($name, (string) $bytes);
    }
    $dst->close();
    fwrite(STDOUT, json_encode(['dropped' => $dropped, 'index' => $index], JSON_UNESCAPED_SLASHES) . "\n");
    exit(0);
}

if ($verb === 'describe') {
    [, , $zipPath, $out] = $argv;
    $zip = new ZipArchive();
    if ($zip->open($zipPath, ZipArchive::RDONLY) !== true) {
        fwrite(STDERR, "cannot open $zipPath\n");
        exit(1);
    }
    $entries = [];
    for ($i = 0; $i < $zip->numFiles; $i++) {
        $stat = $zip->statIndex($i);
        $bytes = (string) $zip->getFromIndex($i);
        $entries[] = [
            'name' => $stat['name'],
            'method' => $stat['comp_method'],
            'size' => $stat['size'],
            'crc' => sprintf('%08x', $stat['crc']),
            'sha256' => hash('sha256', $bytes),
        ];
    }
    $index = $zip->getFromName('originals/index.json');
    $zip->close();
    file_put_contents($out, json_encode([
        'entries' => $entries,
        'index_json' => $index === false ? null : $index,
    ], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR));
    exit(0);
}

if ($verb === 'inventory') {
    [, , $dir, $out] = $argv;
    $keys = [];
    $walk = static function (string $base) use (&$walk, &$keys, $dir): void {
        foreach (scandir($dir . '/' . $base) ?: [] as $name) {
            if ($name === '.' || $name === '..') {
                continue;
            }
            if ($name === '.htaccess') {
                // `LocalStorage` writes this into every directory it makes; it is a web server's marker,
                // not a media object, and v4 has no directory to put it in. Not inventoried (S3e).
                continue;
            }
            $rel = $base === '' ? $name : $base . '/' . $name;
            if (is_dir($dir . '/' . $rel)) {
                $walk($rel);
                continue;
            }
            $keys[$rel] = hash_file('sha256', $dir . '/' . $rel);
        }
    };
    foreach (['images', 'thumbs', 'files', 'originals'] as $base) {
        if (is_dir($dir . '/' . $base)) {
            $walk($base);
        }
    }
    ksort($keys, SORT_STRING);
    file_put_contents($out, json_encode($keys, JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR));
    exit(0);
}

fwrite(STDERR, "usage: restore-media-fixture.php catalogue|edit|describe|inventory …\n");
exit(2);
