import { test, expect, APP } from './fixtures';
import type { Page } from '@playwright/test';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AutofillStub } from './autofill-stub';

// v4 starts no `php` process, and these tests read the catalogue through one (`app.sql`, `app.image`),
// so they cannot run there at all - which is not a page the map can name. A v4-native sql fixture is the
// real fix; until it exists, skip here rather than leave a red the map cannot silence.
test.skip(APP === 'v4', 'the spec shells `php` itself, and a v4 run starts none');

/* AI autofill: suggestions after picking a photo on the item form, against the PHP echo stub (QA's checklist).
   These run with "Analyze photos automatically" on (the 2.3 behaviour, still an admin option), so picking a photo
   starts the analysis; the on-demand default (an Analyze button per photo) is covered in autofill-on-demand.spec.ts. */
const stub = new AutofillStub();
test.beforeAll(async () => { await stub.start(); });
test.afterAll(() => stub.stop());

async function configure(page: Page, o: { on: boolean; url?: string; timeout?: string; token?: string; auto?: boolean }) {
  await page.goto('/settings/autofill');
  const sw = page.locator('#s-autofill_enabled');
  if ((await sw.isChecked()) !== o.on) await page.locator('label[for="s-autofill_enabled"]').click();
  const auto = page.locator('#s-autofill_auto');
  if ((await auto.isChecked()) !== (o.auto ?? true)) await page.locator('label[for="s-autofill_auto"]').click();
  await page.locator('#s-autofill_url').fill(o.url ?? stub.base);
  await page.locator('#s-autofill_timeout').fill(o.timeout ?? '5');
  await page.locator('#set-save').click();
  await expect(page.locator('.toast')).toHaveText('Settings saved');
  if (o.token !== undefined) {
    await page.locator('#af-token-input').fill(o.token);
    await page.locator('#af-token-save').click();
    await expect(page.locator('.toast')).toHaveText('Token saved');
  }
}
const pick = (page: Page, file: string) => page.locator('#itemform .photo-lib input[type=file]').setInputFiles(file);
const shot = async (page: Page, name: string) => {
  if (test.info().project.name.endsWith('-smoke')) return;   // smoke projects (Docker, PostgreSQL) have no baselines
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));   // the name field takes focus after a photo; screenshot from the top
  await expect(page).toHaveScreenshot(name + '.png', { mask: [page.locator('#preview'), page.locator('#pstatus'), page.locator('#name'), page.locator('textarea[name=notes]')] });
};

test.describe('AI autofill suggestions', () => {
  test('off: no request, no status line', async ({ app, page }) => {
    await configure(page, { on: false });
    let calls = 0;
    page.on('request', r => { if (r.url().includes('/autofill/suggest')) calls++; });
    stub.clear();
    await app.go('/new');
    await expect(page.locator('#itemform')).not.toHaveAttribute('data-autofill', '1');
    await expect(page.locator('#af-status')).toHaveCount(0);
    await expect(page.locator('#af-progress')).toHaveCount(0);
    await pick(page, await app.image('af-off.jpg', [40, 120, 200]));
    await expect(page.locator('#pstatus')).toContainText('KB');
    await page.waitForTimeout(300);
    expect(calls).toBe(0);
    expect(stub.last()).toBeNull();
    await expect(page.locator('#name')).toHaveValue('');
  });

  test('happy path: empty fields are filled, context is sent @smoke', async ({ app, page }) => {
    await configure(page, { on: true });
    stub.clear();
    await app.go('/new');
    await pick(page, await app.image('af-ok.jpg', [200, 80, 40]));
    await expect(page.locator('#af-status')).toContainText('Suggestions ready: name');
    await expect(page.locator('#af-progress')).toBeHidden();
    await expect(page.locator('#name')).toHaveValue(/^Echo item [0-9a-f]{8}$/);
    await expect(page.locator('#name')).toHaveClass(/af-filled/);
    await expect(page.locator('textarea[name=notes]')).toHaveValue(/^JPEG image, \d+ bytes$/);
    await expect(page.locator('#tags')).not.toHaveValue('');
    await expect(page.locator('#tagbox .tagchip').first()).toBeVisible();
    await expect(page.locator('#tagbox')).toHaveClass(/af-filled/);
    const last = stub.last();
    expect(last.type).toBe('JPEG');
    expect(Math.max(last.width, last.height)).toBeLessThanOrEqual(1024);
    expect(last.context.locale).toBe('en');
    expect(Array.isArray(last.context.categories) && Array.isArray(last.context.tags)).toBe(true);
    const cats = app.sql<{ name: string }>('SELECT name FROM categories ORDER BY name').map(c => c.name);
    expect(last.context.categories).toEqual(cats);
    await app.noOverflow();
    await shot(page, 'autofill-suggested');
    // editing a suggestion clears the highlight; the item saves with the suggested values
    await page.locator('#name').fill('My drill');
    await expect(page.locator('#name')).not.toHaveClass(/af-filled/);
    await page.locator('#save').click();
    await page.waitForURL(/saved=\d+/);
    expect(app.sql<{ notes: string }>("SELECT notes FROM items WHERE name = 'My drill'")[0].notes).toMatch(/^JPEG image/);
  });

  test('what the user already typed is never overwritten', async ({ app, page }) => {
    await configure(page, { on: true });
    await app.go('/new');
    await page.locator('#name').fill('Grandpa’s hammer');
    await page.locator('#tag-entry').fill('heirloom');
    await page.locator('#tag-entry').press('Enter');
    await page.locator('#tagbox .tagchip-x[data-tag="heirloom"]').click();   // typed and removed: still the user's choice
    await pick(page, await app.image('af-typed.jpg', [90, 160, 60]));
    await expect(page.locator('#af-status')).toContainText(/Suggestions ready: .*description/);
    await expect(page.locator('#af-status')).not.toContainText('name');
    await expect(page.locator('#af-status')).not.toContainText('tags');
    await expect(page.locator('#name')).toHaveValue('Grandpa’s hammer');
    await expect(page.locator('#tags')).toHaveValue('');
    await expect(page.locator('textarea[name=notes]')).toHaveValue(/^JPEG image/);
  });

  test('a huge photo is sent as a ~1024 px JPEG', async ({ app, page }) => {
    await configure(page, { on: true });
    const big = path.join(app.server.filesDir, 'af-huge.png');
    app.server.php(['-r', '$im=imagecreatetruecolor(4000,3000);imagefill($im,0,0,imagecolorallocate($im,10,90,160));imagepng($im,$argv[1],1);', app.server.at(big)]);
    stub.clear();
    await app.go('/new');
    await pick(page, big);
    await expect(page.locator('#name')).toHaveValue(/^Echo item/);
    const last = stub.last();
    expect([last.type, last.width, last.height]).toEqual(['JPEG', 1024, 768]);
  });

  test('progress: uploading, then an estimate from avg_latency_ms, held below 100 % until the answer', async ({ app, page }) => {
    // the service advertises 4 s per photo; this one takes 6 s. Test connection caches /v1/info (and so the 4 s).
    await configure(page, { on: true, url: stub.base + '/l/4000/d/6000', timeout: '20' });
    await page.locator('#af-test').click();
    await expect(page.locator('#af-res')).toHaveAttribute('data-code', 'ok');
    await page.clock.install({ time: new Date('2026-06-15T09:00:00Z') });
    await app.go('/new');
    await expect(page.locator('#itemform')).toHaveAttribute('data-af-latency', '4000');
    await page.clock.pauseAt(new Date('2026-06-15T12:00:00Z'));
    await pick(page, await app.image('af-progress.jpg', [60, 130, 210]));
    const bar = page.locator('#af-progress');
    await expect(bar, 'feedback within a second').toBeVisible({ timeout: 1_000 });
    await expect(page.locator('#af-status')).toHaveText('Analyzing photo…', { timeout: 5_000 });
    await expect(bar).toHaveAttribute('role', 'progressbar');
    await expect(bar).toHaveAttribute('aria-valuenow', '0');
    await expect(page.locator('#af-pct')).toHaveText('0 % · about 4 s left');
    await page.clock.runFor(2_000);                     // half the expected time: half way, and the seconds agree
    await expect(bar).toHaveAttribute('aria-valuenow', '50');
    await expect(page.locator('#af-pct')).toHaveText('50 % · about 2 s left');
    await expect(bar).toHaveAttribute('aria-valuetext', '50 % · about 2 s left');
    await expect(page.locator('#name'), 'the form stays usable').toBeEditable();
    await app.noOverflow();
    await shot(page, 'autofill-progress');
    await page.clock.runFor(1_000);
    await expect(page.locator('#af-pct')).toHaveText('75 % · almost done');
    await page.clock.runFor(2_000);                     // over the estimate: held at 95 %
    await expect(bar).toHaveAttribute('aria-valuenow', '95');
    await expect(page.locator('#af-pct')).toHaveText('95 % · still working…');
    await expect(page.locator('#af-status')).toContainText('Suggestions ready', { timeout: 10_000 });
    await expect(bar).toHaveAttribute('aria-valuenow', '100');
    await page.clock.runFor(1_000);
    await expect(bar).toBeHidden();
    await expect(page.locator('#name')).toHaveValue(/^Echo item/);
  });

  test('progress: held at 95 % for 5 s, the status line says the model may be loading or busy', async ({ app, page }) => {
    // 2 s average, this photo takes 12 s (a cold model or a queued request): 95 % from 1.9 s, the hint from 6.9 s
    await configure(page, { on: true, url: stub.base + '/l/2000/d/12000', timeout: '45' });
    await page.locator('#af-test').click();
    await expect(page.locator('#af-res')).toHaveAttribute('data-code', 'ok');
    await page.clock.install({ time: new Date('2026-06-15T09:00:00Z') });
    await app.go('/new');
    await expect(page.locator('#itemform')).toHaveAttribute('data-af-latency', '2000');
    await page.clock.pauseAt(new Date('2026-06-15T12:00:00Z'));
    await pick(page, await app.image('af-hint.jpg', [90, 60, 210]));
    const status = page.locator('#af-status');
    await expect(status).toHaveText('Analyzing photo…', { timeout: 5_000 });
    await page.clock.runFor(2_000);
    await expect(page.locator('#af-pct')).toHaveText('95 % · still working…');
    await page.clock.runFor(4_500);                     // 6.5 s: 4.6 s at 95 %, no hint yet
    await expect(status).toHaveText('Analyzing photo…');
    await page.clock.runFor(500);                       // 7 s: over 5 s at 95 %
    await expect(status).toHaveText('Analyzing photo… The model may be loading or busy – this can take up to 45 s.');
    await expect(page.locator('#af-pct')).toHaveText('95 % · still working…');
    await app.noOverflow();
    await shot(page, 'autofill-progress-hint');
    await expect(status).toContainText('Suggestions ready', { timeout: 20_000 });
    await expect(status).not.toContainText('loading or busy');
  });

  test('progress: a spinner when the service gives no average; typing still wins', async ({ app, page }) => {
    await configure(page, { on: true, url: stub.base + '/d/2500' });
    await app.go('/new');
    await expect(page.locator('#itemform')).not.toHaveAttribute('data-af-latency');
    await pick(page, await app.image('af-spin.jpg', [210, 130, 60]));
    await expect(page.locator('#af-status')).toHaveText('Analyzing photo…', { timeout: 5_000 });
    const bar = page.locator('#af-progress');
    await expect(bar).toHaveClass(/af-indet/);
    await expect(bar).not.toHaveAttribute('aria-valuenow');
    await page.locator('#name').fill('Typed while waiting');
    await expect(page.locator('#af-status')).toContainText('Suggestions ready', { timeout: 8_000 });
    await expect(bar).toBeHidden();
    await expect(page.locator('#name')).toHaveValue('Typed while waiting');
    // the answer taught the page the service's average for the next photo? (none advertised: still unknown)
    await expect(page.locator('#itemform')).not.toHaveAttribute('data-af-latency');
  });

  test('model warming up: waits for Retry-After, then retries once', async ({ app, page }) => {
    await configure(page, { on: true, url: stub.base + '/m/cold/r/2' });
    stub.clear();
    await app.go('/new');
    await pick(page, await app.image('af-cold.jpg', [30, 160, 120]));
    await expect(page.locator('#af-status')).toContainText('Model is warming up… retrying in', { timeout: 5_000 });
    await expect(page.locator('#af-status')).not.toContainText('busy');
    await expect(page.locator('#af-status')).toContainText('Suggestions ready', { timeout: 8_000 });
    await expect(page.locator('#name')).toHaveValue(/^Echo item/);
  });

  test('busy: a retry that fails again, or a wait longer than the timeout, ends with a clear message', async ({ app, page }) => {
    await configure(page, { on: true, url: stub.base + '/m/busy/r/1' });
    let calls = 0;
    page.on('request', r => { if (r.url().includes('/autofill/suggest')) calls++; });
    await app.go('/new');
    await pick(page, await app.image('af-busy.jpg', [160, 40, 120]));
    await expect(page.locator('#af-status')).toContainText('Service is busy… retrying in 1 s', { timeout: 5_000 });
    await expect(page.locator('#af-status')).toContainText('the service is busy. Try again in 1 s', { timeout: 8_000 });
    await expect(page.locator('#af-status')).toHaveClass(/af-fail/);
    expect(calls, 'exactly one retry').toBe(2);
    await configure(page, { on: true, url: stub.base + '/m/busy/r/30', timeout: '5' });
    calls = 0;
    await app.go('/new');
    await pick(page, await app.image('af-busy2.jpg', [40, 160, 120]));
    await expect(page.locator('#af-status')).toContainText('Try again in 30 s', { timeout: 5_000 });
    await expect(page.locator('#af-progress')).toBeHidden();
    expect(calls, 'no retry past the timeout').toBe(1);
  });

  test('a Retry-After over a minute is busy and is not retried', async ({ app, page }) => {
    await configure(page, { on: true, url: stub.base + '/m/busy/r/90', timeout: '60' });
    let calls = 0;
    page.on('request', r => { if (r.url().includes('/autofill/suggest')) calls++; });
    stub.clear();
    await app.go('/new');
    await pick(page, await app.image('af-cap.jpg', [90, 40, 140]));
    const status = page.locator('#af-status');
    await expect(status).toContainText('busy', { timeout: 8_000 });
    await expect(status).not.toContainText('retrying');
    await expect(status).not.toContainText('90');
    expect(calls, 'one request').toBe(1);
    await page.locator('#name').fill('Saved while capped');
    await page.locator('#save').click();
    await page.waitForURL(/saved=\d+/);
    expect(app.sql<{ name: string }>("SELECT name FROM items WHERE name = 'Saved while capped'")[0].name).toBe('Saved while capped');
  });

  test('saving during a short retry does not wait out Retry-After', async ({ app, page }) => {
    await configure(page, { on: true, url: stub.base + '/m/busy/r/5', timeout: '20' });
    await app.go('/new');
    await pick(page, await app.image('af-save-retry.jpg', [40, 90, 140]));
    await expect(page.locator('#af-status')).toContainText('retrying', { timeout: 8_000 });
    const t = Date.now();
    await page.locator('#name').fill('Saved during retry');
    await page.locator('#save').click();
    await page.waitForURL(/saved=\d+/);
    expect(Date.now() - t, 'save did not wait out the 5 s Retry-After').toBeLessThan(4_000);
    expect(app.sql<{ name: string }>("SELECT name FROM items WHERE name = 'Saved during retry'")[0].name).toBe('Saved during retry');
  });

  test('the retry sends the analysis copy twice, not the picked file', async ({ app, page }) => {
    await configure(page, { on: true, url: stub.base + '/m/cold/r/1', timeout: '20' });
    stub.clear();
    const file = await app.image('af-analysis.jpg', [20, 140, 90]);
    const picked = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    await app.go('/new');
    await pick(page, file);
    await expect(page.locator('#af-status')).toContainText('Suggestions ready', { timeout: 12_000 });
    const ups = stub.uploads();
    expect(ups).toHaveLength(2);
    expect(ups[0].sha256).toBe(ups[1].sha256);
    expect(ups[0].sha256).not.toBe(picked);
    expect(ups[0].type).toBe('JPEG');
    expect(ups[1].type).toBe('JPEG');
  });

  test('a preselected default category is replaced; one the user picked (even back to the default) is kept', async ({ app, page }) => {
    await configure(page, { on: true, url: stub.base + '/s/Tools' });
    app.defaultCategory('General');
    const cat = page.locator('#catsel');
    const label = () => cat.evaluate((s: HTMLSelectElement) => s.selectedOptions[0].textContent!.trim());
    await app.go('/new');
    await expect(page.locator('#itemform')).toHaveAttribute('data-af-defaults', /category/);
    expect(await label()).toBe('General ★');
    await pick(page, await app.image('af-default-cat.jpg', [70, 70, 160]));
    await expect(page.locator('#af-status')).toContainText(/Suggestions ready: .*category/);
    expect(await label(), 'the untouched default is replaced').toBe('Tools');
    await expect(cat).toHaveClass(/af-filled/);
    // changed to Kitchen and back to General: the user's choice
    await app.go('/new');
    // with the keyboard: real (trusted) change events, like a person; selectOption() would dispatch synthetic ones
    await cat.focus();
    await page.keyboard.press('ArrowDown');
    expect(await label()).toBe('Kitchen');
    await page.keyboard.press('ArrowUp');
    await pick(page, await app.image('af-picked-cat.jpg', [160, 70, 70]));
    await expect(page.locator('#af-status')).toContainText('Suggestions ready');
    await expect(page.locator('#af-status')).not.toContainText('category');
    expect(await label(), 'a picked category is kept').toBe('General ★');
    // a category chosen by the link (/new?cat=…) is not a default either
    const kitchen = app.sql<{ id: number }>("SELECT id FROM categories WHERE name = 'Kitchen'")[0].id;
    await app.go('/new?cat=' + kitchen);
    await expect(page.locator('#itemform')).not.toHaveAttribute('data-af-defaults', /category/);
    await pick(page, await app.image('af-link-cat.jpg', [70, 160, 70]));
    await expect(page.locator('#af-status')).toContainText('Suggestions ready');
    expect(await label()).toBe('Kitchen');
  });

  test('an untouched default only gives way to an existing category; an empty picker still offers a new one', async ({ app, page }) => {
    // QA's C1: "Gadgets" is not in the list. With General ★ preselected and untouched, the default stays (saving must
    // not create "Gadgets"); with nothing selected, "＋ New category…" is pre-filled with the name, as before.
    await configure(page, { on: true, url: stub.base + '/s/Gadgets' });
    const cat = page.locator('#catsel');
    const label = () => cat.evaluate((s: HTMLSelectElement) => s.selectedOptions[0].textContent!.trim());
    await app.exec('UPDATE categories SET is_default = 0');
    await app.go('/new');
    await expect(page.locator('#itemform'), 'no default category').not.toHaveAttribute('data-af-defaults', /category/);
    expect(await cat.inputValue()).toBe('');
    await pick(page, await app.image('af-empty-newcat.jpg', [70, 120, 160]));
    await expect(page.locator('#af-status')).toContainText(/Suggestions ready: .*category/);
    expect(await cat.inputValue()).toBe('__new');
    await expect(page.locator('#newcat')).toBeVisible();
    await expect(page.locator('#newcatname')).toHaveValue('Gadgets');
    app.defaultCategory('General');
    await app.go('/new');
    await expect(page.locator('#itemform')).toHaveAttribute('data-af-defaults', /category/);
    expect(await label()).toBe('General ★');
    await pick(page, await app.image('af-default-newcat.jpg', [160, 120, 70]));
    await expect(page.locator('#af-status')).toContainText('Suggestions ready: name');
    await expect(page.locator('#af-status')).not.toContainText('category');
    expect(await label(), 'the untouched default is kept').toBe('General ★');
    await expect(cat).not.toHaveClass(/af-filled/);
    await expect(page.locator('#newcat')).toBeHidden();
    await expect(page.locator('#newcatname')).toHaveValue('');
    await page.locator('#save').click();
    await page.waitForURL(/saved=\d+/);
    expect(app.sql<{ n: number }>("SELECT COUNT(*) AS n FROM categories WHERE name = 'Gadgets'")[0].n, 'no category created').toBe(0);
    expect(app.sql<{ name: string }>('SELECT c.name FROM items i JOIN categories c ON c.id = i.category_id ORDER BY i.id DESC LIMIT 1')[0].name).toBe('General');
  });

  test('the edit form treats the stored category as the user\'s choice', async ({ app, page }) => {
    await configure(page, { on: true, url: stub.base + '/s/Tools' });
    const id = app.sql<{ id: number }>("SELECT i.id FROM items i JOIN categories c ON c.id = i.category_id WHERE c.name <> 'Tools' ORDER BY i.id LIMIT 1")[0].id;
    const before = app.sql<{ name: string }>(`SELECT c.name FROM items i JOIN categories c ON c.id = i.category_id WHERE i.id = ${id}`)[0].name;
    await app.go(`/item/${id}/edit`);
    await expect(page.locator('#itemform')).not.toHaveAttribute('data-af-defaults');
    await pick(page, await app.image('af-edit-cat.jpg', [90, 90, 90]));
    await expect(page.locator('#af-status')).toContainText(/Suggestions ready|nothing to fill in/);
    expect(await page.locator('#catsel').evaluate((s: HTMLSelectElement) => s.selectedOptions[0].textContent!.replace(/ ★$/, '').trim())).toBe(before);
  });

  test('default tags and notes are replaced while untouched', async ({ app, page }) => {
    await configure(page, { on: true });
    await page.goto('/settings/items');
    await page.locator('#s-default_tags').fill('home, new');
    await page.locator('#s-default_notes').fill('Bought new.');
    await page.locator('#set-save').click();
    await expect(page.locator('.toast')).toHaveText('Settings saved');
    await app.go('/new');
    await expect(page.locator('#itemform')).toHaveAttribute('data-af-defaults', 'category,tags,notes');
    await pick(page, await app.image('af-default-tags.jpg', [200, 200, 60]));
    await expect(page.locator('#af-status')).toContainText(/Suggestions ready: .*tags.*description/);
    await expect(page.locator('#tags')).not.toHaveValue('home, new');
    await expect(page.locator('textarea[name=notes]')).toHaveValue(/^JPEG image/);
    // typed into the notes first: kept, the default tags are still replaced
    await app.go('/new');
    await page.locator('textarea[name=notes]').fill('Bought new. Mine.');
    await pick(page, await app.image('af-typed-notes.jpg', [60, 200, 200]));
    await expect(page.locator('#af-status')).toContainText('Suggestions ready');
    await expect(page.locator('textarea[name=notes]')).toHaveValue('Bought new. Mine.');
  });

  test('saving the token of a token-protected service caches its info: the first photo gets the bar', async ({ app, page }) => {
    await configure(page, { on: true, url: stub.base + '/l/6000/d/1500/t/bar-token' });
    await app.go('/new');
    await expect(page.locator('#itemform'), 'no token yet: /v1/info refused').not.toHaveAttribute('data-af-latency');
    await page.goto('/settings/autofill');
    await page.locator('#af-token-input').fill('bar-token');
    await page.locator('#af-token-save').click();
    await expect(page.locator('.toast')).toHaveText('Token saved');
    await app.go('/new');
    await expect(page.locator('#itemform')).toHaveAttribute('data-af-latency', '6000');
    await pick(page, await app.image('af-token-bar.jpg', [120, 60, 200]));
    await expect(page.locator('#af-progress')).toHaveAttribute('aria-valuenow', /\d+/, { timeout: 5_000 });
    await expect(page.locator('#af-status')).toContainText('Suggestions ready');
  });

  test('rate limited: waits for Retry-After, then retries once', async ({ app, page }) => {
    await configure(page, { on: true, url: stub.base + '/m/ratelimit/r/1' });
    let calls = 0;
    page.on('request', r => { if (r.url().includes('/autofill/suggest')) calls++; });
    await app.go('/new');
    await pick(page, await app.image('af-ratelimit.jpg', [160, 80, 40]));
    await expect(page.locator('#af-status')).toContainText('Too many requests… retrying in 1 s', { timeout: 5_000 });
    await expect(page.locator('#af-status')).toContainText('too many autofill requests right now. Try again in 1 s', { timeout: 8_000 });
    await expect(page.locator('#af-status')).toHaveClass(/af-fail/);
    await expect(page.locator('#af-warning')).toBeHidden();
    expect(calls, 'exactly one retry').toBe(2);
  });

  test('monthly autofill limit is not retried', async ({ app, page }) => {
    await configure(page, { on: true, url: stub.base + '/m/month/r/90', timeout: '60' });
    let calls = 0;
    page.on('request', r => { if (r.url().includes('/autofill/suggest')) calls++; });
    await app.go('/new');
    await pick(page, await app.image('af-month.jpg', [80, 40, 160]));
    await expect(page.locator('#af-status')).toContainText('allowance for this month', { timeout: 8_000 });
    await expect(page.locator('#af-status')).toContainText('Try again next month');
    await expect(page.locator('#af-status')).toHaveClass(/af-fail/);
    await expect(page.locator('#af-progress')).toBeHidden();
    await expect(page.locator('#af-warning')).toBeHidden();
    expect(calls, 'no retry for a monthly cap').toBe(1);
    await page.locator('#name').fill('Saved after monthly cap');
    await page.locator('#save').click();
    await page.waitForURL(/saved=\d+/);
  });

  test('near-limit warning is a quiet note under the status line', async ({ app, page }) => {
    await configure(page, { on: true, url: stub.base + '/m/near' });
    await app.go('/new');
    await pick(page, await app.image('af-near.jpg', [40, 180, 90]));
    await expect(page.locator('#af-status')).toContainText('Suggestions ready', { timeout: 8_000 });
    await expect(page.locator('#af-status')).not.toHaveClass(/af-fail/);
    const warn = page.locator('#af-warning');
    await expect(warn).toHaveText("Autofill is close to this month's limit");
    await expect(warn).toBeVisible();
    // a second photo updates the same note; it does not stack or block save
    await pick(page, await app.image('af-near2.jpg', [90, 40, 180]));
    await expect(page.locator('#af-status')).toContainText('Suggestions ready', { timeout: 8_000 });
    await expect(warn).toHaveCount(1);
    await expect(warn).toHaveText("Autofill is close to this month's limit");
    await page.locator('#save').click();
    await page.waitForURL(/saved=\d+/);
  });

  for (const c of [
    { name: 'service down', url: 'http://127.0.0.1:1', msg: 'unavailable' },
    { name: 'rate limited (429, long wait)', url: () => stub.base + '/m/ratelimit/r/90', timeout: '60', msg: 'too many autofill requests right now. Try again later' },
    { name: 'monthly autofill limit (429)', url: () => stub.base + '/m/month/r/90', timeout: '60', msg: 'allowance for this month' },
    { name: 'backend unavailable (503)', url: () => stub.base + '/m/error', msg: 'busy or not ready' },
    { name: 'backend error (503)', url: () => stub.base + '/m/fault', msg: 'had a problem with this photo. Try again, or fill in the fields yourself' },
    { name: 'malformed response', url: () => stub.base + '/m/malformed', msg: 'unavailable' },
    { name: 'html 503', url: () => stub.base + '/m/htmlfail', msg: 'unavailable' },
    { name: 'truncated json', url: () => stub.base + '/m/truncated', msg: 'unavailable' },
    { name: 'json 502', url: () => stub.base + '/m/jsonerr', msg: 'unavailable' },
    { name: 'photo too large (413)', url: () => stub.base + '/m/toolarge', msg: 'too large (max 10 MiB / 10485760 bytes)' },
    { name: 'unsupported image (415)', url: () => stub.base + '/m/unsupported', msg: 'cannot read this kind of image' },
    { name: 'bad token (401)', url: () => stub.base + '/t/right-token', token: 'wrong-token', msg: 'refused the access token' },
    { name: 'timeout', url: () => stub.base + '/m/slow', timeout: '3', msg: 'unavailable' },
  ]) {
    test(`fails soft: ${c.name}`, async ({ app, page }) => {
      await configure(page, { on: true, url: typeof c.url === 'function' ? c.url() : c.url, timeout: c.timeout, token: c.token });
      await app.go('/new');
      await pick(page, await app.image('af-fail.jpg', [120, 120, 120]));
      await expect(page.locator('#af-status')).toContainText(c.msg, { timeout: 12_000 });
      await expect(page.locator('#af-status')).toHaveClass(/af-fail/);
      await expect(page.locator('#name')).toHaveValue('');
      if (c.name === 'service down') await shot(page, 'autofill-down');
      // the item still saves, photo included
      await page.locator('#name').fill('Saved anyway ' + c.name);
      await page.locator('#save').click();
      await page.waitForURL(/saved=\d+/);
      expect(app.sql<{ image: string }>(`SELECT image FROM items WHERE name = 'Saved anyway ${c.name}'`)[0].image).toMatch(/\.jpg$/);
    });
  }
});
