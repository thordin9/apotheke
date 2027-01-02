// Finalize only the separate static site. Wrangler reads these files at upload.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const dist = fileURLToPath(new URL('../dist-hosted/', import.meta.url));
const read = file => readFileSync(join(dist, file), 'utf8');
assert.ok(!existsSync(join(dist, 'app')), 'Legacy sign-in shell in website build');
assert.ok(!existsSync(join(dist, 'config.json')), 'Legacy API configuration in website build');
const headers = read('_headers').split('# SPA.')[0]
    .replace(' https://api.services.getapotheke.com', '')
    .replace(/# Chosen mechanism:[^\n]*\n# [^\n]*\n/, '');
assert.match(headers, /Content-Security-Policy: default-src 'none'/);
writeFileSync(join(dist, '_headers'), headers);
writeFileSync(join(dist, '_redirects'), [
    '/app/sign-in https://app.getapotheke.com/login 302',
    '/app https://app.getapotheke.com/ 302',
    '/app/* https://app.getapotheke.com/ 302',
    '',
].join('\n'));
for (const file of ['index.html', 'privacy/index.html', '404.html']) {
    assert.ok(read(file).includes('href="https://app.getapotheke.com/"'), file);
    assert.ok(read(file).includes('href="https://app.getapotheke.com/login"'), file);
}
assert.ok(read('privacy/index.html').includes('apotheke_site_consent'));
for (const file of readdirSync(dist, { recursive: true })) {
    if (/\.(html|js|json)$|^_headers$/.test(file))
        assert.doesNotMatch(read(file), /api\.services\.getapotheke\.com|\/config\.json|\/api\/v1\/session|href="\/app\//, file);
}
console.log('Hosted site has direct app links and no legacy API client.');
