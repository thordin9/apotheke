// Local only: stop each Worker before booting the next; only the destination reuses state.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { request } from '@playwright/test';
import harness from '../../tests/visual/v4-server.cjs';

const root = await mkdtemp(join(tmpdir(), 'originals-restore-'));
const password = randomUUID();
let worker, api;
async function stop() {
  await api?.dispose();
  worker?.stop();
  api = worker = undefined;
}
async function boot(installation) {
  await stop();
  worker = await harness.startV4({ dataDir: join(root, installation), env: { APP_PASSWORD: password, SEED_DEFAULTS: '1' } });
  api = await request.newContext({ baseURL: worker.base, maxRedirects: 0, storageState: { cookies: [{ name: 'apotheke_consent', value: 'v1', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] } });
  const login = await api.post('/login', { form: { username: 'admin', password, csrf: await csrf('/login') } });
  assert.equal(login.headers().location, '/');
}
async function html(path) {
  const r = await api.get(path);
  assert.equal(r.status(), 200, path);
  return r.text();
}
async function csrf(path) { return (await html(path)).match(/name="csrf" value="([^"]+)"/)[1]; }
async function bytes(path) {
  const r = await api.get(path);
  assert.equal(r.status(), 200, path);
  return r.body();
}
try {
  await boot('source');
  const name = 'G6 originals ' + randomUUID();
  const jpeg = await readFile(new URL('../../tests/visual/worker-demo/images/112e9719f1c7c10071b0ab3d0b2ec994.jpg', import.meta.url));
  const pdf = await readFile(new URL('../test/fixtures/passive.pdf', import.meta.url));
  const saved = await api.post('/save', { multipart: { csrf: await csrf('/new'), name, quantity: '1', location_id: '1', category_id: '1', photo: { name: 'cover.jpg', mimeType: 'image/jpeg', buffer: jpeg } } });
  const item = '/item/' + saved.headers().location.match(/saved=(\d+)/)[1];
  const attached = await api.post(item + '/attachments', { multipart: { csrf: await csrf(item), 'files[]': { name: 'receipt.pdf', mimeType: 'application/pdf', buffer: pdf } } });
  assert.equal(attached.status(), 303);
  const page = await html(item);
  const photo = page.match(/href="(\/media\/full\/[^"]+)"/)[1];
  const attachment = page.match(/class="att-dl" href="([^"]+)"/)[1];
  // Display images are re-encoded to remove camera metadata. The private
  // original travels separately as a stored (uncompressed) ZIP entry.
  const display = await bytes(photo);
  assert.equal(display.readUInt16BE(), 0xffd8);
  assert.ok(!display.equals(jpeg), 'public JPEG was not re-encoded');
  async function verify() {
    const page = await html(item);
    for (const expected of [name, photo, attachment, 'receipt.pdf']) assert.ok(page.includes(expected), expected);
    assert.ok(display.equals(await bytes(photo)), 'display JPEG changed');
    assert.deepEqual(await bytes(attachment), pdf);
    const archive = await bytes('/backup.zip');
    assert.ok(archive.includes(Buffer.from('originals/index.json')), 'original mapping missing');
    assert.ok(archive.includes(jpeg), 'camera JPEG missing or changed');
    return archive;
  }
  const zip = await verify();
  await boot('destination');
  for (const path of [item, photo, attachment]) assert.equal((await api.get(path)).status(), 404, path);
  const token = await csrf('/backup');
  const preview = await api.post('/backup/restore', { multipart: { csrf: token, backup: { name: 'backup.zip', mimeType: 'application/zip', buffer: zip } } });
  assert.equal(preview.status(), 200);
  const upload = (await preview.text()).match(/name="token" value="([a-f0-9]{32})"/)[1];
  const confirmed = await api.post('/backup/restore/confirm', { form: { csrf: token, token: upload, confirm: '1' } });
  const id = confirmed.headers().location.match(/^\/backup\?job=(\d+)$/)[1];
  let job;
  for (let i = 0; i < 120; i++) {
    job = JSON.parse(await html('/api/v1/jobs/' + id));
    if (['done','failed'].includes(job.status)) break;
    await new Promise(r => setTimeout(r, 500));
  }
  assert.equal(job.status, 'done', JSON.stringify(job.error));
  await verify();
  await boot('destination');
  await verify();
  console.log('PASS: operator ZIP restore; catalogue, JPEG and PDF verified before and after destination restart');
} finally {
  await stop();
  await rm(root, { recursive: true, force: true });
}
