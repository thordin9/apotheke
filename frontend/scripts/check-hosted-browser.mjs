// Exercise the built pages on their intended origin without contacting a live host.
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const unexpected = [];
    const site = 'https://getapotheke.com';
    const app = 'https://app.getapotheke.com';
    const dist = new URL('../dist-hosted/', import.meta.url);
    const headers = await readFile(new URL('_headers', dist), 'utf8');
    const csp = headers.match(/^  Content-Security-Policy: (.+)$/m)[1];
    page.on('pageerror', e => unexpected.push(e.message));
    await context.route('**/*', async route => {
        const {origin, pathname} = new URL(route.request().url());
        if (origin === site && /^\/(?:$|privacy\/$|404\.html$|assets\/|fonts\/|favicon\.ico$)/.test(pathname)) {
            const file = pathname.endsWith('/') ? pathname + 'index.html' : pathname;
            return route.fulfill({ path: new URL('.' + file, dist).pathname, headers: { 'Content-Security-Policy': csp } });
        }
        if (origin === 'https://analytics.services.webapp.gr') {
            if (!(await context.cookies(site)).some(c => c.name === 'apotheke_site_consent')) unexpected.push(pathname);
            return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': site } });
        }
        unexpected.push(origin + pathname);
        return route.abort();
    });
    await page.goto(site);
    assert.deepEqual(await context.cookies(), []);
    assert.equal(await page.locator('.hero .btn-primary').getAttribute('href'), app + '/');
    assert.equal(await page.getByRole('link', {name:'Sign in', exact:true}).getAttribute('href'), app + '/login');
    await page.click('#consent-accept');
    await page.goto(site + '/privacy/');
    assert.deepEqual((await context.cookies(site)).map(c => c.name), ['apotheke_site_consent']);
    assert.deepEqual(await context.cookies(app), []);
    await page.click('#cookie-settings');
    await page.click('#consent-decline');
    await page.goto(site + '/404.html');
    assert.deepEqual(await context.cookies(), []);
    assert.deepEqual(unexpected, []);
    console.log('Hosted links, consent isolation and withdrawal passed.');
} finally {
    await browser.close();
}
