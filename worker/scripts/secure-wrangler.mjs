import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { assertSafeRuntime } from '../../scripts/check-runtime.mjs';

const require = createRequire(import.meta.url);

function verifyPublishedEntry(name, version, sha256) {
  const entry = require.resolve(name);
  assert.equal(require(`${name}/package.json`).version, version);
  assert.equal(createHash('sha256').update(readFileSync(entry)).digest('hex'), sha256,
    `${name} entry differs from the reviewed npm package. Run npm --prefix worker ci.`);
  return entry;
}

export function secureWrangler() {
  assertSafeRuntime();
  // Wrangler uses the external Undici release. Both published entries include the WebSocket pong fix.
  const cli = verifyPublishedEntry('wrangler', '4.171.1', '9e7e59ba2e68b148b2c88d7854acd628c384c5c57a80a445e20d120f91a3d6f7');
  const miniflare = verifyPublishedEntry('miniflare', '5.20261203.0-beta', 'ad5f4faa966ce29608aa59d7790273ad3e500550d016170d41550188d881a86b');
  const cliRequire = createRequire(cli);
  const miniflareRequire = createRequire(miniflare);
  assert.equal(cliRequire('undici/package.json').version, '7.30.2');
  assert.equal(miniflareRequire.resolve('undici'), cliRequire.resolve('undici'));
  return cli;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  secureWrangler();
  console.log('Verified published Wrangler and Miniflare entries and shared Undici 7.30.2.');
}
