// node --test scripts/nix-pin.test.mjs
// Runs scripts/nix-pin.mjs against an in-process stand-in for the two release reads it makes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ReleaseError } from './github-release.mjs';
import { compareVersions, debName, main, pinOf, sri } from './nix-pin.mjs';

// Digest and SRI hash of Harmony_Linux_V1.9.8.deb as published.
const DIGEST_198 = 'sha256:7fb5975c6639010319fe0a0b256343fd31fb2f9ae25615dcf05e84809c110acc';
const SRI_198 = 'sha256-f7WXXGY5AQMZ/goLJWND/TH7L5riVhXc8F6EgJwRCsw=';
const DIGEST_199 = `sha256:${'ab'.repeat(32)}`;
const SRI_199 = `sha256-${Buffer.from('ab'.repeat(32), 'hex').toString('base64')}`;

const release = (version, digest) => ({
  tag_name: `v${version}`,
  assets: [
    { name: `Harmony_Linux_V${version}.AppImage`, digest: `sha256:${'00'.repeat(32)}` },
    { name: debName(version), digest },
  ],
});

async function withApi(releases, latest, fn) {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    const tag = /^\/repos\/acme\/harmony\/releases\/tags\/(.+)$/.exec(path)?.[1];
    const found = path === '/repos/acme/harmony/releases/latest' ? latest : releases.find((r) => r.tag_name === tag);
    res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(found || { message: 'Not Found' }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const dir = mkdtempSync(join(tmpdir(), 'nix-pin-'));
  const file = join(dir, 'release.json');
  const env = { ...process.env };
  Object.assign(process.env, {
    GITHUB_TOKEN: 't',
    GITHUB_REPOSITORY: 'acme/harmony',
    GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
  });
  delete process.env.GITHUB_OUTPUT;
  try {
    await fn(file);
  } finally {
    process.env = env;
    rmSync(dir, { recursive: true });
    await new Promise((done) => server.close(done));
  }
}

const quiet = { log() {} };

test('sri is the base64 of the digest bytes', () => {
  assert.equal(sri(DIGEST_198), SRI_198);
  for (const bad of [undefined, null, '', 'sha256:abc', 'sha512:' + '0'.repeat(128), DIGEST_198.toUpperCase()]) {
    assert.throws(() => sri(bad), ReleaseError);
  }
});

test('pinOf reads the deb of the release tag', () => {
  assert.deepEqual(pinOf(release('1.9.8', DIGEST_198)), { version: '1.9.8', hash: SRI_198 });
  assert.throws(() => pinOf({ tag_name: 'v1.9.8', assets: [] }), /has no Harmony_Linux_V1\.9\.8\.deb/);
  assert.throws(() => pinOf({ tag_name: 'v1.9.8-rc1', assets: [] }), /not vX\.Y\.Z/);
  assert.throws(() => pinOf({ tag_name: 'v1.9.8', assets: [{ name: debName('1.9.8') }] }), /not a sha256 asset digest/);
});

test('compareVersions orders by number, not by text', () => {
  assert.ok(compareVersions('1.9.10', '1.9.9') > 0);
  assert.ok(compareVersions('1.10.0', '1.9.12') > 0);
  assert.ok(compareVersions('1.9.8', '2.0.0') < 0);
  assert.equal(compareVersions('1.9.8', '1.9.8'), 0);
});

test('the newest release replaces an older pin', async () => {
  await withApi([], release('1.9.9', DIGEST_199), async (file) => {
    writeFileSync(file, JSON.stringify({ version: '1.9.8', hash: SRI_198 }));
    const out = await main([], { file, ...quiet });
    assert.equal(out.changed, true);
    assert.equal(readFileSync(file, 'utf8'), `${JSON.stringify({ version: '1.9.9', hash: SRI_199 }, null, 2)}\n`);
  });
});

test('a pin that already matches is left as written', async () => {
  await withApi([], release('1.9.8', DIGEST_198), async (file) => {
    const text = JSON.stringify({ version: '1.9.8', hash: SRI_198 });
    writeFileSync(file, text);
    const out = await main([], { file, ...quiet });
    assert.equal(out.changed, false);
    assert.equal(readFileSync(file, 'utf8'), text);
  });
});

test('a rebuilt deb of the pinned version moves the hash', async () => {
  await withApi([], release('1.9.8', DIGEST_199), async (file) => {
    writeFileSync(file, JSON.stringify({ version: '1.9.8', hash: SRI_198 }));
    assert.equal((await main([], { file, ...quiet })).changed, true);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).hash, SRI_199);
  });
});

test('--check writes nothing and fails on a difference', async () => {
  await withApi([], release('1.9.9', DIGEST_199), async (file) => {
    const text = JSON.stringify({ version: '1.9.8', hash: SRI_198 });
    writeFileSync(file, text);
    await assert.rejects(main(['--check'], { file, ...quiet }), /holds 1\.9\.8 .*the release is 1\.9\.9/);
    assert.equal(readFileSync(file, 'utf8'), text);
  });
});

test('the newest release never moves the pin backwards', async () => {
  await withApi([], release('1.8.13', DIGEST_199), async (file) => {
    const text = JSON.stringify({ version: '1.9.8', hash: SRI_198 });
    writeFileSync(file, text);
    await assert.rejects(main([], { file, ...quiet }), /older than the pin/);
    assert.equal(readFileSync(file, 'utf8'), text);
  });
});

test('--version pins that release, older ones included', async () => {
  await withApi([release('1.9.7', DIGEST_199)], release('1.9.8', DIGEST_198), async (file) => {
    writeFileSync(file, JSON.stringify({ version: '1.9.8', hash: SRI_198 }));
    assert.deepEqual((await main(['--version', '1.9.7'], { file, ...quiet })).pin, { version: '1.9.7', hash: SRI_199 });
    await assert.rejects(main(['--version', '1.9.6'], { file, ...quiet }), /404/);
    await assert.rejects(main(['--version', 'latest'], { file, ...quiet }), /not x\.y\.z/);
  });
});
