#!/usr/bin/env node
// Points nix/release.json at a published release: the version and the SRI hash of its
// Linux .deb, taken from the asset digest the GitHub API reports.
//
//   node scripts/nix-pin.mjs [--version <x.y.z>] [--check]
//     Without --version: the newest published release that is not a prerelease, and
//     never one older than the current pin. Writes nix/release.json when it differs.
//     With --check, writes nothing and exits non-zero when it differs. Appends
//     `changed=<true|false>` and `version=<x.y.z>` to GITHUB_OUTPUT when that is set.
//
// Environment: GITHUB_TOKEN, GITHUB_REPOSITORY (owner/repo), GITHUB_API_URL
// (default https://api.github.com).
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { client, ReleaseError } from './github-release.mjs';

const PIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'nix', 'release.json');

// The name release.yml gives the deb (scripts/name-artifact.sh).
export const debName = (version) => `Harmony_Linux_V${version}.deb`;

// SRI form of a `sha256:<hex>` asset digest.
export function sri(digest) {
  const hex = /^sha256:([0-9a-f]{64})$/.exec(digest || '')?.[1];
  if (!hex) throw new ReleaseError(`not a sha256 asset digest: ${digest}`);
  return `sha256-${Buffer.from(hex, 'hex').toString('base64')}`;
}

export function pinOf(release) {
  const version = /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name || '')?.[1];
  if (!version) throw new ReleaseError(`release tag is not vX.Y.Z: ${release.tag_name}`);
  const asset = (release.assets || []).find((a) => a.name === debName(version));
  if (!asset) throw new ReleaseError(`release ${release.tag_name} has no ${debName(version)}`);
  return { version, hash: sri(asset.digest) };
}

// Negative, zero or positive as a is older than, equal to or newer than b.
export function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

export async function main(argv, { file = PIN, log = console.log } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: { version: { type: 'string' }, check: { type: 'boolean', default: false } },
  });
  if (values.version && !/^\d+\.\d+\.\d+$/.test(values.version)) {
    throw new ReleaseError(`--version is not x.y.z: ${values.version}`);
  }
  const gh = client();
  const release = await gh.json('GET', values.version ? `/releases/tags/v${values.version}` : '/releases/latest');
  const pin = pinOf(release);
  const current = JSON.parse(readFileSync(file, 'utf8'));
  const changed = current.version !== pin.version || current.hash !== pin.hash;

  if (changed && !values.version && compareVersions(pin.version, current.version) < 0) {
    throw new ReleaseError(`newest release ${pin.version} is older than the pin ${current.version}`);
  }
  if (changed && values.check) {
    throw new ReleaseError(
      `nix/release.json holds ${current.version} ${current.hash}; the release is ${pin.version} ${pin.hash}`,
    );
  }
  if (changed) writeFileSync(file, `${JSON.stringify(pin, null, 2)}\n`);
  log(`nix/release.json ${changed ? 'now holds' : 'holds'} ${pin.version} ${pin.hash}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\nversion=${pin.version}\n`);
  }
  return { pin, changed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`::error::${err.message}`);
    process.exit(1);
  });
}
