import { test, expect, type App } from './fixtures';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** A JPEG whose bytes include an APP1 segment and the marker GPSLatitude. */
async function markedJpeg(app: App, name: string): Promise<string> {
  const out = path.join(app.server.filesDir, name);
  if (!fs.existsSync(out)) {
    const image = fs.readFileSync(await app.image(name, [40,80,120]));
    const payload = Buffer.from('Exif\x00\x00GPSLatitude Make Model');
    const header = Buffer.from([0xff,0xd8,0xff,0xe1,0,0]);
    header.writeUInt16BE(payload.length + 2, 4);
    fs.writeFileSync(out, Buffer.concat([header, payload, image.subarray(2)]));
  }
  return out;
}

test.describe('camera originals', () => {
  test('a photo under the limit is stored byte for byte and the served copy has no EXIF', async ({ app, page }) => {
    const file = await markedJpeg(app, 'orig-exif.jpg');
    const picked = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    await app.go('/new');
    await page.locator('#itemform .photo-lib input[type=file]').setInputFiles(file);
    await expect(page.locator('#pstatus')).toContainText('KB');
    await expect(page.locator('#photo-limit')).toHaveCount(0);
    await page.locator('#name').fill('Kept original');
    await page.locator('#save').click();
    await page.waitForURL(/saved=\d+/);
    const img = app.sql<{ image: string }>("SELECT image FROM items WHERE name = 'Kept original'")[0].image;
    const stem = img.slice(0, 32);
    const [pointer, served] = await app.media('originals/map/' + stem, 'images/' + img);
    const [orig] = await app.media('originals/' + pointer.toString().trim());
    expect(crypto.createHash('sha256').update(orig).digest('hex')).toBe(picked);
    expect(served.includes(Buffer.from('GPSLatitude'))).toBe(false);
    expect(served.includes(Buffer.from([0xff, 0xe1]))).toBe(false);
  });

  test('a photo over the upload limit says the original is not kept', async ({ app, page }) => {
    await app.settings({ max_upload_mb: 1 });
    const small = await markedJpeg(app, 'orig-small.jpg');
    const big = path.join(app.server.filesDir, 'orig-over.jpg');
    fs.writeFileSync(big, Buffer.concat([fs.readFileSync(small), Buffer.alloc(1024 * 1024, 0x20)]));
    await app.go('/new');
    await page.locator('#itemform .photo-lib input[type=file]').setInputFiles(big);
    await expect(page.locator('#photo-limit')).toContainText('original file is not kept');
  });
});
