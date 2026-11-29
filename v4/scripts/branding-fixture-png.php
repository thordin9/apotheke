<?php

declare(strict_types=1);

/**
 * A 64×64 PNG for `gen-branding-fixture.sh`'s `png logo` state — the same shape v3's own golden
 * generates with `img_png(64, 64)`, written here so the capture does not depend on the test helpers.
 *
 *     php branding-fixture-png.php <out>
 *
 * The bytes are deterministic: every pixel is its own coordinate, so two runs of the capture produce
 * the same file and the fixture's `/brand/*.png` bodies are byte-for-byte reproducible without
 * pinning a hash of an image the reader cannot see.
 */

$out = $argv[1] ?? '';
if ($out === '') {
    fwrite(STDERR, "usage: branding-fixture-png.php <out>\n");
    exit(2);
}

$image = imagecreatetruecolor(64, 64);
for ($x = 0; $x < 64; $x++) {
    for ($y = 0; $y < 64; $y++) {
        imagesetpixel($image, $x, $y, ($x << 16) | ($y << 8) | (($x + $y) & 0xff));
    }
}
imagepng($image, $out);
imagedestroy($image);
echo 'png: ', filesize($out), " bytes\n";
