import { test as base, expect, Page, TestInfo } from '@playwright/test';
import { startV4 } from './v4-server.cjs';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as net from 'node:net';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

export const ROOT = path.resolve(__dirname, '../..');
/** Frozen server clock (UTC) – all timestamps and "last 30 days" charts are deterministic. */
export const CLOCK = '2026-06-15 09:00:00';

type Server = {
  base: string; dataDir: string; filesDir: string; env: NodeJS.ProcessEnv;
  /** An old CLI fixture must fail explicitly, never start a fallback runtime. */
  php: (args: string[]) => Buffer;
  at: (p: string) => string;
  /** v4 only: stop the app, wipe its persist directory and boot it again on the same port, so v4's own
   *  migrate+seed phase rebuilds the database. That is `reset`'s seeding step (G1), and it starts no `php`. */
  restartV4?: () => Promise<void>;
};
if ((process.env.E2E_APP && process.env.E2E_APP !== 'v4') || process.env.E2E_DOCKER_IMAGE) {
  throw new Error('Only the D1 Worker harness is supported');
}
export const APP = 'v4';
type WorkerOpts = { appPassword: string; publicUrl: string; server: Server };
type TestOpts = { seed: 'demo' | 'empty'; reset: void; errors: string[]; app: App; ci4Unported: void };

/**
 * Tests that need a page CI4 has not ported yet, skipped (docs/HANDOFF.md keeps this list).
 * Key: "<spec file>: <describe> › <test title>" (the title path); value: the missing page. A key that names no
 * test is a finding: v4/scripts/check-visual-skip-list.mjs reads this file and fails the build, which is the
 * replacement for tests/Unit/Ci4E2eSkipListTest.php, retired with the PHP suite by D36. The keys themselves live
 * in ci4-unported.json, beside this file, so that the check and this fixture read one copy - edit that, not this.
 */
export const CI4_UNPORTED: Record<string, string> = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'ci4-unported.json'), 'utf8'),
);

/**
 * v4 only: the paths v4 answered 501 for during the current test, from any context.
 * v4 serves /login and the sign-in chain and answers 501 for every page no slice has ported; the
 * `errors` fixture turns this set into a `v4-unported` annotation, and v4/scripts/visual-v4-map.mjs
 * turns that into a CI4_UNPORTED entry, so the map comes from a run (D49) rather than a red read by
 * hand. Under v3 nothing writes to it.
 */
const UNPORTED = new Set<string>();

/**
 * v4 only: watch an APIRequestContext. `page.request.get('/x')` raises no `response` event on
 * the page or on the context (D76), so a spec that reads a page that way - qa-fixes.spec.ts does, on
 * its first line - got a 501 no listener could see, and the map called it unexplained. Wrapping the
 * verb methods records the status the context got, which is the only place it exists.
 */
const watchApi = <T extends object>(ctx: T): T => {
  const c = ctx as unknown as Record<string, unknown>;
  for (const name of ['get', 'post', 'put', 'patch', 'delete', 'head', 'fetch']) {
    const original = c[name];
    if (typeof original !== 'function') continue;
    const call = (original as (...args: unknown[]) => Promise<{ status: () => number; url: () => string }>).bind(ctx);
    c[name] = async (...args: unknown[]) => {
      const response = await call(...args);
      if (response.status() === 501) UNPORTED.add(new URL(response.url()).pathname);
      return response;
    };
  }
  return ctx;
};

async function waitPortClosed(port: number) {
  for (let i = 0; i < 200; i++) {
    const closed = await new Promise<boolean>(res => {
      const s = net.connect({ port, host: '127.0.0.1' });
      s.once('connect', () => { s.destroy(); res(false); });
      s.once('error', () => res(true));
    });
    if (closed) return;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`the stopped v4 process still holds 127.0.0.1:${port}`);
}


function fixture(server: Server, op: 'seed' | 'sql' | 'exec' | 'migrate' | 'default-category' | 'settings', ...args: string[]): Buffer {
  throw new Error(`No D1 implementation for fixture ${op}`);
}

export class App {
  constructor(public page: Page, public server: Server, private info: TestInfo) {}
  get base() { return this.server.base; }
  get mobile() { return !!this.info.project.use.isMobile; }
  /** Navigate and wait until the page is idle. */
  async go(p: string) { await this.page.goto(p, { waitUntil: 'networkidle' }); }
  /** Expand the Overview (phones start with it collapsed) and wait for its content. */
  async openOverview() {
    const s = this.page.locator('#stats');
    if ((await s.getAttribute('open')) === null) await s.locator('summary').click();
    await expect(this.page.locator('#stats .tile').first()).toBeVisible();
  }
  /** A small deterministic JPEG/PNG on disk, for file inputs. */
  image(name: string, rgb: [number, number, number], png = false): string {
    const out = path.join(this.server.filesDir, name);
    if (!fs.existsSync(out)) execFileSync(process.execPath, [
      path.join(__dirname, 'worker-image.cjs'), out, JSON.stringify(rgb), png ? 'png' : 'jpeg',
    ]);
    return out;
  }
  /** Read committed rows without opening a writable connection to the emulator. */
  sql<T = Record<string, unknown>>(query: string): T[] {
    // Only inspect the single emulated D1 binding belonging to this test.
    const dir = path.join(this.server.dataDir, 'v4/v3/d1/miniflare-D1DatabaseObject');
    const files = fs.readdirSync(dir).filter(name => /^[a-f0-9]{64}\.sqlite$/.test(name));
    if (files.length !== 1) throw Error('Expected exactly one local D1 database');
    const db = new DatabaseSync(path.join(dir, files[0]), { readOnly: true });
    try {
      return db.prepare(query).all() as T[];
    } finally { db.close(); }
  }
  /** Mutate only this test's local D1 binding, via the emulator. */
  async exec(...statements: string[]) {
    await require('./worker-demo.cjs').execute(this.server.dataDir, statements);
  }
  /** Apply pending migrations, as the app's first request would. */
  migrate() { fixture(this.server, 'migrate'); }
  /** Create a category and make it the default. */
  defaultCategory(name: string) { fixture(this.server, 'default-category', name); }
  /** Store settings (name => value) through the app. */
  async settings(values: Record<string, unknown>) {
    await require('./worker-demo.cjs').settings(this.server.dataDir, values);
  }
  async media(...keys: string[]): Promise<Buffer[]> {
    return require('./worker-demo.cjs').readMedia(this.server.dataDir, keys);
  }
  async noOverflow() {
    const w = await this.page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
    expect(w[0], 'no horizontal overflow').toBeLessThanOrEqual(w[1]);
  }
  /** Every visible control is at least 44×44 CSS px on touch devices. */
  async tapTargets() {
    if (!this.mobile) return;
    const small = await this.page.evaluate(() => [...document.querySelectorAll<HTMLElement>(
      'button, .btn, summary, select, input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not(.file):not(.vh), .seg label, .tagchip-x')]
      .filter(e => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e);
        return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && !e.closest('.foot, [hidden], .menu:not([open]) .menu-panel, .fsheet:not([open]) .fpanel')
          && (Math.round(r.height) < 44 || Math.round(r.width) < 44); })
      .map(e => `${e.tagName.toLowerCase()}#${e.id}.${String(e.className).replace(/\s+/g, '.')} ${Math.round(e.getBoundingClientRect().width)}×${Math.round(e.getBoundingClientRect().height)}`));
    expect(small, 'tap targets ≥ 44px').toEqual([]);
  }
  /** Opens the ☰ menu. */
  async menu() {
    await this.page.locator('#menu-btn').click();
    await expect(this.page.locator('#menu .menu-panel')).toBeVisible();
  }
}

export const test = base.extend<TestOpts, WorkerOpts>({
  appPassword: ['', { option: true, scope: 'worker' }],
  // Fixed QR/label base URL for screenshots (the server port is random).
  publicUrl: ['', { option: true, scope: 'worker' }],
  server: [async ({ appPassword, publicUrl }, use, workerInfo) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `apotheke-pw-${workerInfo.workerIndex}-`));
    const filesDir = dataDir + '-files';
    fs.mkdirSync(filesDir);
    const appEnv: Record<string, string> = { TZ: 'Europe/Athens', APOTHEKE_CLOCK: CLOCK, APP_PASSWORD: appPassword, PUBLIC_URL: publicUrl,
      SEED_DEFAULTS: '0', APOTHEKE_CONFIG: '/nonexistent', DB_DRIVER: 'd1' };
    let log = '';
    const collect = (d: Buffer) => { log += d; if (log.length > 200_000) log = log.slice(-100_000); };
    const boot = (port?: number) =>
      startV4({ dataDir, port, env: appEnv, log: (chunk: string) => collect(Buffer.from(chunk)) });
    let v4 = await boot();
    const server: Server = { base: v4.base, dataDir, filesDir, env: appEnv, at: (p: string) => p,
      php: () => { throw new Error('PHP fixtures retired'); },
      // so it reseeds the way v4 seeds: a wiped persist directory and its own migrate+seed on /readyz.
      // Same port, because `baseURL` and the browser's cookies are bound to the origin.
      restartV4: async () => {
        const port = v4.port;
        v4.stop();
        await waitPortClosed(port);
        fs.rmSync(path.join(dataDir, 'v4'), { recursive: true, force: true });
        v4 = await boot(port);
      } };
    try {
      await use(server);
    } finally {
      v4.stop();
      await waitPortClosed(v4.port);
      for (const dir of [dataDir, filesDir]) fs.rmSync(dir, { recursive: true, force: true });
    }
  }, { scope: 'worker' }],
  baseURL: async ({ server }, use) => { await use(server.base); },
  seed: ['demo', { option: true }],
  ci4Unported: [async ({}, use, info) => {
    const why = APP === 'v4' ? CI4_UNPORTED[`${path.basename(info.file)}: ${info.titlePath.slice(1).join(' › ')}`] : undefined;
    info.skip(why !== undefined, `Worker coverage pending: ${why}`);
    await use();
  }, { auto: true }],
  /** Fresh, deterministic state for every test: boot the D1 Worker on an empty directory. */
  reset: [async ({ server, seed }, use, info) => {
    if (server.restartV4) {
      // D81: the boot is per test (restartV4 wipes and reboots on /readyz). Record that this test got
      // a live app, so the harvest can count "N booted / M dead" from the report itself instead of
      // inferring a boot from a failure that does not name one.
      try {
        await server.restartV4();
        if (seed === "demo") await require("./worker-demo.cjs").seedDemo(server.dataDir);
      } catch (error) {
        info.annotations.push({ type: 'v4-boot-failed', description: String(error) });
        throw error;
      }
      info.annotations.push({ type: 'v4-booted', description: server.base });
    } else throw new Error('Missing Worker restart');
    await use();
  }, { auto: true }],
  /** Console errors and uncaught page errors fail the test. */
  errors: [async ({ page, browserName }, use, info) => {
    const errors: string[] = [];
    /**
     * v4 only: the paths v4 answered 501 for. v4 serves /login and the sign-in chain and
     * answers 501 for every page no slice has ported, so a test that wandered into one fails on its
     * own assertion - this annotation is what names the page. v4/scripts/visual-v4-map.mjs turns it
     * into a CI4_UNPORTED entry, so the map comes from a run (D49) rather than from a red read by
     * hand. Under v3 no listener is installed and the set stays empty.
     */
    UNPORTED.clear();
    if (APP === 'v4') {
      page.on('response', r => { if (r.status() === 501) UNPORTED.add(new URL(r.url()).pathname); });
    }
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    page.on('console', m => {
      if (m.type() !== 'error') return;
      if (/status of (401|404|409|410|419|422)/.test(m.text())) return;   // intentional error responses
      // WebKit-internal: its UA shadow-root styles for <select>/<details> trip a CSP report under style-src 'self'
      // (no inline styles exist in the app; Chromium is checked without this exemption).
      if (browserName === 'webkit' && /^Refused to apply a stylesheet because its hash/.test(m.text())) return;
      errors.push('console: ' + m.text());
    });
    await use(errors);
    for (const p of [...UNPORTED].sort()) info.annotations.push({ type: 'v4-unported', description: p });
    expect(errors, 'no console errors').toEqual([]);
  }, { auto: true }],
  /**
   * v4 only: watch every context the spec opens, not just the fixture's `page`. The consent
   * spec and the no-JavaScript tests call `browser.newContext()` themselves, so a listener on `page`
   * alone never sees the 501 their first navigation gets - and a red the harness cannot explain is a
   * red the map would have to absorb without a reason.
   */
  browser: async ({ browser }, use) => {
    if (APP === 'v4') {
      const open = browser.newContext.bind(browser);
      browser.newContext = async (...args: Parameters<typeof open>) => {
        const ctx = await open(...args);
        ctx.on('response', r => { if (r.status() === 501) UNPORTED.add(new URL(r.url()).pathname); });
        watchApi(ctx.request);
        return ctx;
      };
    }
    await use(browser);
  },
  page: async ({ page }, use) => {
    // `page.request` is an APIRequestContext: its responses fire no event, so it is wrapped here.
    if (APP === 'v4') watchApi(page.request);
    await use(page);
  },
  app: async ({ page, server }, use, info) => { await use(new App(page, server, info)); },

});

export { expect };
