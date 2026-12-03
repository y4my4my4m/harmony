/**
 * Edits to tracked files of an install checkout (self-host/lib.sh "local edits", update.sh step 1,
 * doctor.sh check_checkout, configure.sh COMPOSE_FILE). Up to 1.9.8 an edit to a file the next
 * release changes stopped `harmony update` at `git checkout` ("Your local changes to the following
 * files would be overwritten by checkout: self-host/supabase-overrides.yml"). An edit of a Compose
 * file now moves into the untracked self-host/docker-compose.override.yml when `docker compose
 * config` renders the same configuration from it there; other edits cross the checkout by
 * three-way merge, and one in conflict leaves the checkout where it was.
 *
 * Real update.sh, lib.sh and git, against a stand-in docker that hands `compose ... config` to the
 * real Docker Compose client (it needs no daemon); the cases that render skip without one.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SELF_HOST = resolve(__dirname, '../../self-host')
const REAL_DOCKER = spawnSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).stdout.trim()
const HAS_COMPOSE = REAL_DOCKER !== '' && spawnSync(REAL_DOCKER, ['compose', 'version'], { encoding: 'utf8' }).status === 0

const STUB_DOCKER = String.raw`#!/usr/bin/env bash
case "$*" in
'compose version'*) echo 2.30.0 ;;
*' config') exec "$REAL_DOCKER" "$@" ;;
*'test -s'*) exit 1 ;;
'compose ps'*) echo fake-db ;;
esac
`

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=master', ...args], { cwd, encoding: 'utf8' })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout.trim()
}
// write DIR { path: content }: a file per entry, mode 0755 when it starts with #!, else 0644.
const write = (dir: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
    chmodSync(join(dir, path), content.startsWith('#!') ? 0o755 : 0o644)
  }
}
const commit = (dir: string, files: Record<string, string>, tag?: string) => {
  write(dir, files)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', tag ?? 'next')
  if (tag) git(dir, 'tag', tag)
}
const copies = (...names: string[]) => Object.fromEntries(names.map((n) => [`self-host/${n}`, readFileSync(join(SELF_HOST, n), 'utf8')]))

const COMPOSE = `name: t
include:
  - path:
      - ./supabase/docker-compose.yml
      - ./supabase-overrides.yml
    env_file: ./supabase/.env
services:
  caddy:
    image: caddy:2-alpine
    environment:
      DOMAIN: \${DOMAIN:?Set DOMAIN in .env}
`
// The upstream stack: untracked, in self-host/supabase/.
const UPSTREAM = `services:
  storage:
    image: supabase/storage-api:v1.0.0
    environment:
      ANON_KEY: \${ANON_KEY:-anon}
  auth:
    image: supabase/gotrue:v2.0.0
  imgproxy:
    image: darthsim/imgproxy:v3.0.0
`
const OVERRIDES_1 = `# Harmony's changes to the upstream stack.
services:
  storage:
    environment:
      - FILE_SIZE_LIMIT=\${FILE_SIZE_LIMIT:-52428800}
      - STORAGE_BACKEND=\${STORAGE_BACKEND:-file}
  imgproxy:
    environment:
      IMGPROXY_MAX_SRC_RESOLUTION: 50
      IMGPROXY_MAX_ANIMATION_FRAMES: 120
  auth:
    environment:
      GOTRUE_SITE_URL: https://chat.test
`
const BACKEND_LINE = '      - STORAGE_BACKEND=${STORAGE_BACKEND:-file}\n'
// The release adds a line right after the one the admin's edit follows: git checkout refuses, and a
// three-way merge conflicts.
const OVERRIDES_2 = OVERRIDES_1
  .replace(BACKEND_LINE, `${BACKEND_LINE}      - REGION=\${STORAGE_S3_REGION:-stub}\n`)
  .replace('      GOTRUE_SITE_URL: https://chat.test\n', '      GOTRUE_SITE_URL: https://chat.test\n      GOTRUE_MAILER_AUTOCONFIRM: "false"\n')
const EDITED = OVERRIDES_1.replace(BACKEND_LINE, `${BACKEND_LINE}      - TUS_ALLOW_S3_TAGS=false\n`)
const CADDY_1 = '{\n\temail admin@chat.test\n}\n{$DOMAIN} {\n\tencode zstd gzip\n\treverse_proxy web:80\n}\n\n{$DB_DOMAIN} {\n\treverse_proxy kong:8000\n}\n'
const CADDY_2 = CADDY_1.replace('\treverse_proxy kong:8000\n', '\treverse_proxy kong:8000 {\n\t\tflush_interval -1\n\t}\n')

const ENV = 'DOMAIN=chat.test\nHARMONY_VERSION=1.0.0\nENABLE_ANALYTICS=false\nENABLE_STUDIO=false\n'

describe('compose_edit_override', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'harmony-edit-override-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const convert = (release: string, edited: string) => {
    writeFileSync(join(dir, 'release.yml'), release)
    writeFileSync(join(dir, 'edited.yml'), edited)
    return spawnSync('bash', ['-c', `source "${SELF_HOST}/lib.sh"; compose_edit_override release.yml edited.yml`], { cwd: dir, encoding: 'utf8' })
  }

  it('writes an added sequence item under its service, alone', () => {
    const r = convert(OVERRIDES_1, EDITED)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('services:\n  storage:\n    environment:\n      - TUS_ALLOW_S3_TAGS=false\n')
  })

  it('names NAME=value items by NAME, so a changed value replaces the release\'s', () => {
    const r = convert(OVERRIDES_1, OVERRIDES_1.replace('- STORAGE_BACKEND=${STORAGE_BACKEND:-file}', '- STORAGE_BACKEND=s3'))
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('services:\n  storage:\n    environment:\n      - STORAGE_BACKEND=s3\n')
  })

  it('writes changed and added mapping keys, nested blocks and new services, in file order', () => {
    const edited = OVERRIDES_1
      .replace('IMGPROXY_MAX_SRC_RESOLUTION: 50', 'IMGPROXY_MAX_SRC_RESOLUTION: 80')
      .replace('      GOTRUE_SITE_URL: https://chat.test\n', '      GOTRUE_SITE_URL: https://chat.test\n      GOTRUE_EXTERNAL_GITLAB_ENABLED: "true"\n    ports:\n      - "127.0.0.1:9999:9999"\n')
      .concat('  minio:\n    image: minio/minio\n    command: |\n      server /data\n  # a comment\n')
    const r = convert(OVERRIDES_1, edited)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe([
      'services:',
      '  imgproxy:',
      '    environment:',
      '      IMGPROXY_MAX_SRC_RESOLUTION: 80',
      '  auth:',
      '    environment:',
      '      GOTRUE_EXTERNAL_GITLAB_ENABLED: "true"',
      '    ports:',
      '      - "127.0.0.1:9999:9999"',
      '  minio:',
      '    image: minio/minio',
      '    command: |',
      '      server /data',
      '',
    ].join('\n'))
  })

  it('writes command whole, as Compose replaces it', () => {
    const release = 'services:\n  auth:\n    command:\n      - auth\n      - --config-dir\n      - /etc/harmony-auth\n'
    const r = convert(release, release.replace('      - /etc/harmony-auth\n', '      - /etc/other\n'))
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('services:\n  auth:\n    command:\n      - auth\n      - --config-dir\n      - /etc/other\n')
  })

  it('writes nothing for an edit of comments and blank lines', () => {
    const r = convert(OVERRIDES_1, OVERRIDES_1.replace("# Harmony's changes", '# Our changes').concat('\n\n'))
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('')
  })

  it('a leaf key with no value is a value of its own', () => {
    const release = 'services:\n  auth:\n    image: a\nvolumes:\n  data:\n'
    const r = convert(release, `${release}  extra:\n`)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('volumes:\n  extra:\n')
  })

  it.each([
    ['a dropped key', OVERRIDES_1.replace('      IMGPROXY_MAX_ANIMATION_FRAMES: 120\n', '')],
    ['a dropped sequence item', OVERRIDES_1.replace(BACKEND_LINE, '')],
    ['a flow sequence rewritten as a block', OVERRIDES_1.replace('      GOTRUE_SITE_URL: https://chat.test\n', '      GOTRUE_SITE_URL:\n        - a\n')],
    ['a line outside block-style YAML', OVERRIDES_1.concat('  {broken\n')],
  ])('fails, printing nothing, on %s', (_, edited) => {
    const r = convert(OVERRIDES_1, edited)
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('')
  })

  it('counts no carriage return or trailing blank as an edit', () => {
    const edited = OVERRIDES_1.replace('IMGPROXY_MAX_SRC_RESOLUTION: 50', 'IMGPROXY_MAX_SRC_RESOLUTION: 80').replace(/\n/g, ' \r\n')
    const r = convert(OVERRIDES_1, edited)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('services:\n  imgproxy:\n    environment:\n      IMGPROXY_MAX_SRC_RESOLUTION: 80\n')
  })

  const overlap = (old: string, next: string, override: string) => {
    write(dir, { 'old.yml': old, 'new.yml': next, 'override.yml': override })
    return spawnSync('bash', ['-c', `source "${SELF_HOST}/lib.sh"; compose_override_overlap old.yml new.yml override.yml`], { cwd: dir, encoding: 'utf8' })
  }

  it('names the values an override sets that a release changes, an environment entry in either form', () => {
    const override = 'services:\n  storage:\n    environment:\n      REGION: auto\n      TUS_ALLOW_S3_TAGS: "false"\n  auth:\n    environment:\n      - GOTRUE_MAILER_AUTOCONFIRM=true\n'
    const r = overlap(OVERRIDES_1, OVERRIDES_2, override)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('services.auth.environment.GOTRUE_MAILER_AUTOCONFIRM\nservices.storage.environment.REGION\n')
  })

  it('counts a command whole, and names nothing the release leaves alone', () => {
    const old = 'services:\n  auth:\n    image: a\n    command:\n      - auth\n'
    const next = old.replace('      - auth\n', '      - auth\n      - --config-dir\n')
    expect(overlap(old, next, 'services:\n  auth:\n    command:\n      - auth\n      - serve\n').stdout).toBe('services.auth.command\n')
    expect(overlap(old, next, 'services:\n  auth:\n    image: b\n').stdout).toBe('')
  })
})

describe('local_edits_to_override on the shipped Compose files', () => {
  let co: string
  const SHIPPED = readFileSync(join(SELF_HOST, 'supabase-overrides.yml'), 'utf8')
  // Every service the overrides change, as a stand-in upstream service with an image.
  const services = [...SHIPPED.split(/^services:\n/m)[1].split(/^\S/m)[0].matchAll(/^ {2}([a-z][a-z0-9-]*):/gm)].map((m) => m[1])

  beforeEach(() => {
    co = mkdtempSync(join(tmpdir(), 'harmony-shipped-edit-'))
    git(co, 'init', '-q')
    commit(co, {
      ...copies('lib.sh', 'linking.sh', 'modes.sh', 'docker-compose.yml', 'supabase-overrides.yml', '.gitignore'),
    })
    write(co, {
      'self-host/.env': 'DOMAIN=chat.test\nREDIS_PASSWORD=r\nSUPABASE_ANON_KEY=a\n',
      'self-host/supabase/.env': 'DOCKER_SOCKET_LOCATION=/var/run/docker.sock\n',
      'self-host/supabase/docker-compose.yml': `services:\n${services.map((s) => `  ${s}:\n    image: busybox\n`).join('')}`,
      ...Object.fromEntries(['federation.env', 'bot-gateway.env', 'discord-bridge.env', 'matrix-bridge.env', 'livekit.yaml'].map((f) => [`self-host/${f}`, ''])),
    })
  })
  afterEach(() => rmSync(co, { recursive: true, force: true }))

  const lib = (script: string) => spawnSync('bash', ['-c', `set -euo pipefail; source self-host/lib.sh; ${script}`], { cwd: co, encoding: 'utf8' })
  const render = () => lib('compose_render')

  it.skipIf(!HAS_COMPOSE).each([
    ['an S3 setting on storage', (y: string) => y.replace(/^( {6}- REGION=.*\n)/m, '$1      - GLOBAL_S3_PROTOCOL=https\n')],
    ['an imgproxy limit', (y: string) => y.replace('IMGPROXY_MAX_SRC_RESOLUTION: 50', 'IMGPROXY_MAX_SRC_RESOLUTION: 80')],
    ['a sign-in provider on auth', (y: string) => y.replace(/^( {6}GOTRUE_SECURITY_SB_FORWARDED_FOR_ENABLED: .*\n)/m, '$1      GOTRUE_EXTERNAL_GITLAB_ENABLED: "true"\n')],
    ['the auth command', (y: string) => y.replace(/command: \["auth", "--config-dir", "\/etc\/harmony-auth"\]/, 'command: ["auth"]')],
  ])('moves %s into docker-compose.override.yml with the same configuration', (_, edit) => {
    const edited = edit(SHIPPED)
    expect(edited).not.toBe(SHIPPED)
    const before = render()
    expect(before.status, before.stderr).toBe(0)
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), edited)
    const withEdit = render()
    expect(withEdit.status, withEdit.stderr).toBe(0)
    expect(withEdit.stdout).not.toBe(before.stdout)

    const r = lib('local_edits_to_override')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('moved self-host/supabase-overrides.yml\n')
    expect(readFileSync(join(co, 'self-host/supabase-overrides.yml'), 'utf8')).toBe(SHIPPED)
    expect(git(co, 'status', '--porcelain', '--untracked-files=no')).toBe('')
    expect(statSync(join(co, 'self-host/docker-compose.override.yml')).mode & 0o777).toBe(0o600)
    expect(render().stdout).toBe(withEdit.stdout)
  })

  it.skipIf(!HAS_COMPOSE)('leaves an edit it cannot express in its file', () => {
    const edited = SHIPPED.replace(/^ {6}IMGPROXY_MAX_ANIMATION_FRAMES: .*\n/m, '')
    expect(edited).not.toBe(SHIPPED)
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), edited)
    const r = lib('local_edits_to_override')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('')
    expect(readFileSync(join(co, 'self-host/supabase-overrides.yml'), 'utf8')).toBe(edited)
    expect(existsSync(join(co, 'self-host/docker-compose.override.yml'))).toBe(false)
  })

  it.skipIf(!HAS_COMPOSE)('leaves the edit in place when the override would render another configuration', () => {
    // The alias names the anchor of the shipped file, which the override does not carry.
    const edited = SHIPPED.replace(/^( {2}imgproxy:\n)/m, '$1    logging: *logging\n')
    expect(edited).not.toBe(SHIPPED)
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), edited)
    const r = lib('local_edits_to_override')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('')
    expect(readFileSync(join(co, 'self-host/supabase-overrides.yml'), 'utf8')).toBe(edited)
    expect(existsSync(join(co, 'self-host/docker-compose.override.yml'))).toBe(false)
  })

  it.skipIf(!HAS_COMPOSE)('returns a file whose edit changes nothing Compose renders to the release, with no override', () => {
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), SHIPPED.replace(/^( {2}# )/m, '$1Edited: '))
    const r = lib('local_edits_to_override')
    expect(r.stdout).toBe('unchanged self-host/supabase-overrides.yml\n')
    expect(git(co, 'status', '--porcelain', '--untracked-files=no')).toBe('')
    expect(existsSync(join(co, 'self-host/docker-compose.override.yml'))).toBe(false)
  })

  const model = () => JSON.parse(spawnSync(REAL_DOCKER, ['compose', 'config', '--format', 'json'], { cwd: join(co, 'self-host'), encoding: 'utf8' }).stdout).services

  it.skipIf(!HAS_COMPOSE)('moves the variables of supabase/.env the edit reads into .env with it', () => {
    write(co, { 'self-host/supabase/.env': 'DOCKER_SOCKET_LOCATION=/var/run/docker.sock\nMY_S3_BUCKET=uploads\nMY_S3_SECRET="s3 cret"\n' })
    chmodSync(join(co, 'self-host/supabase/.env'), 0o640)
    const edited = SHIPPED.replace(/^( {6}- REGION=.*\n)/m, '$1      - X_BUCKET=${MY_S3_BUCKET}\n      - X_SECRET=$MY_S3_SECRET\n      - X_PRICE=$$$$5\n')
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), edited)
    const withEdit = render()
    expect(model().storage.environment).toMatchObject({ X_BUCKET: 'uploads', X_SECRET: 's3 cret', X_PRICE: '$$5' })

    const r = lib('local_edits_to_override')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('moved self-host/supabase-overrides.yml\nenv MY_S3_BUCKET\nenv MY_S3_SECRET\n')
    expect(render().stdout).toBe(withEdit.stdout)
    expect(readFileSync(join(co, 'self-host/.env'), 'utf8')).toBe('DOMAIN=chat.test\nREDIS_PASSWORD=r\nSUPABASE_ANON_KEY=a\nMY_S3_BUCKET=uploads\nMY_S3_SECRET="s3 cret"\n')
    expect(readFileSync(join(co, 'self-host/supabase/.env'), 'utf8')).toBe('DOCKER_SOCKET_LOCATION=/var/run/docker.sock\n' +
      '# MY_S3_BUCKET is in self-host/.env, where docker-compose.override.yml reads it\n' +
      '# MY_S3_SECRET is in self-host/.env, where docker-compose.override.yml reads it\n')
    expect(statSync(join(co, 'self-host/supabase/.env')).mode & 0o777).toBe(0o640)
  })

  it.skipIf(!HAS_COMPOSE)('leaves an edit reading a variable supabase/.env holds for Harmony, and both .env files', () => {
    const sbEnv = 'DOCKER_SOCKET_LOCATION=/var/run/docker.sock\nJWT_SECRET=j\n'
    write(co, { 'self-host/supabase/.env': sbEnv })
    const edited = SHIPPED.replace(/^( {6}- REGION=.*\n)/m, '$1      - X_SECRET=${JWT_SECRET}\n')
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), edited)
    const r = lib('local_edits_to_override')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('')
    expect(readFileSync(join(co, 'self-host/supabase-overrides.yml'), 'utf8')).toBe(edited)
    expect(readFileSync(join(co, 'self-host/supabase/.env'), 'utf8')).toBe(sbEnv)
    expect(readFileSync(join(co, 'self-host/.env'), 'utf8')).toBe('DOMAIN=chat.test\nREDIS_PASSWORD=r\nSUPABASE_ANON_KEY=a\n')
    expect(existsSync(join(co, 'self-host/docker-compose.override.yml'))).toBe(false)
  })

  it.skipIf(!HAS_COMPOSE)('adds the override to a COMPOSE_FILE of .env, so the build overlay keeps the edit', () => {
    commit(co, copies('docker-compose.build.yml'))
    write(co, { 'self-host/.env': 'DOMAIN=chat.test\nREDIS_PASSWORD=r\nSUPABASE_ANON_KEY=a\nCOMPOSE_FILE=docker-compose.yml:docker-compose.build.yml\n' })
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), SHIPPED.replace('IMGPROXY_MAX_SRC_RESOLUTION: 50', 'IMGPROXY_MAX_SRC_RESOLUTION: 80'))
    const withEdit = render()
    const r = lib('local_edits_to_override')
    expect(r.stdout).toBe('moved self-host/supabase-overrides.yml\n')
    expect(readFileSync(join(co, 'self-host/.env'), 'utf8')).toContain('\nCOMPOSE_FILE=docker-compose.yml:docker-compose.build.yml:docker-compose.override.yml\n')
    expect(render().stdout).toBe(withEdit.stdout)
    expect(model().imgproxy.environment.IMGPROXY_MAX_SRC_RESOLUTION).toBe('80')
  })

  it.skipIf(!HAS_COMPOSE)('moves nothing while a COMPOSE_FILE of the environment leaves the override out', () => {
    commit(co, copies('docker-compose.build.yml'))
    const edited = SHIPPED.replace('IMGPROXY_MAX_SRC_RESOLUTION: 50', 'IMGPROXY_MAX_SRC_RESOLUTION: 80')
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), edited)
    const r = spawnSync('bash', ['-c', 'set -euo pipefail; source self-host/lib.sh; local_edits_to_override'],
      { cwd: co, encoding: 'utf8', env: { ...process.env, COMPOSE_FILE: 'docker-compose.yml:docker-compose.build.yml' } })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('')
    expect(readFileSync(join(co, 'self-host/supabase-overrides.yml'), 'utf8')).toBe(edited)
    expect(existsSync(join(co, 'self-host/docker-compose.override.yml'))).toBe(false)
  })

  it('does not touch an install that has an override of its own', () => {
    write(co, { 'self-host/docker-compose.override.yml': 'services:\n  storage:\n    environment:\n      - A=b\n' })
    const edited = SHIPPED.replace('IMGPROXY_MAX_SRC_RESOLUTION: 50', 'IMGPROXY_MAX_SRC_RESOLUTION: 80')
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), edited)
    const r = lib('local_edits_to_override')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('')
    expect(readFileSync(join(co, 'self-host/supabase-overrides.yml'), 'utf8')).toBe(edited)
    expect(readFileSync(join(co, 'self-host/docker-compose.override.yml'), 'utf8')).toBe('services:\n  storage:\n    environment:\n      - A=b\n')
  })
})

describe('harmony update with edits to tracked files', () => {
  let base: string
  let co: string
  let bin: string

  // A release repository with v1.0.0 and v1.0.1, an install at v1.0.0 cloned from it.
  const setup = (release2: Record<string, string>, branch = false) => {
    const src = join(base, 'src')
    mkdirSync(src)
    git(src, 'init', '-q')
    commit(src, {
      ...copies('update.sh', 'lib.sh', 'linking.sh', 'modes.sh', 'backup.sh', '.gitignore'),
      'self-host/configure.sh': 'exit 0\n',
      'self-host/bootstrap.sh': 'exit 0\n',
      'self-host/docker-compose.yml': COMPOSE,
      'self-host/supabase-overrides.yml': OVERRIDES_1,
      'self-host/Caddyfile': CADDY_1,
    }, 'v1.0.0')
    commit(src, release2, branch ? undefined : 'v1.0.1')
    git(base, 'clone', '-q', '--bare', 'src', 'origin.git')
    git(base, 'clone', '-q', 'origin.git', 'co')
    co = join(base, 'co')
    if (branch) git(co, 'reset', '-q', '--hard', 'v1.0.0')
    else git(co, 'checkout', '-q', '--detach', 'v1.0.0')
    write(co, {
      'self-host/.env': ENV,
      'self-host/supabase/.env': '',
      'self-host/supabase/docker-compose.yml': UPSTREAM,
    })
  }

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'harmony-local-edits-'))
    bin = join(base, 'bin')
    write(base, { 'bin/docker': STUB_DOCKER, 'bin/sleep': '#!/bin/sh\nexit 0\n' })
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))

  const update = () => spawnSync('bash', [join(co, 'self-host/update.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, REAL_DOCKER, HARMONY_SKIP_BACKUP: '1' },
  })
  const at = (p: string) => readFileSync(join(co, p), 'utf8')
  const tag = () => spawnSync('git', ['-C', co, 'describe', '--tags', '--always'], { encoding: 'utf8' }).stdout.trim()
  const edited = () => git(co, 'status', '--porcelain', '--untracked-files=no')
  const saved = () => readdirSync(join(co, 'self-host/backups')).filter((d) => d.startsWith('local-edits-'))
  const rendered = () => spawnSync(REAL_DOCKER, ['compose', '--profile', '*', 'config', '--format', 'json'], { cwd: join(co, 'self-host'), encoding: 'utf8' })

  it.skipIf(!HAS_COMPOSE)('moves an edit of supabase-overrides.yml the release also changes into the override and updates', () => {
    setup({ 'self-host/supabase-overrides.yml': OVERRIDES_2 })
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), EDITED)

    const r = update()
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('Release v1.0.0 -> v1.0.1')
    expect(r.stdout).toContain('self-host/supabase-overrides.yml: the edit now lives in self-host/docker-compose.override.yml')
    expect(r.stdout).toContain('Update complete')
    expect(tag()).toBe('v1.0.1')
    expect(edited()).toBe('')
    expect(at('self-host/supabase-overrides.yml')).toBe(OVERRIDES_2)
    expect(at('self-host/docker-compose.override.yml')).toBe('services:\n  storage:\n    environment:\n      - TUS_ALLOW_S3_TAGS=false\n')

    const model = JSON.parse(rendered().stdout)
    expect(model.services.storage.environment).toMatchObject({ TUS_ALLOW_S3_TAGS: 'false', REGION: 'stub', STORAGE_BACKEND: 'file' })
    expect(model.services.auth.environment.GOTRUE_MAILER_AUTOCONFIRM).toBe('false')

    expect(saved()).toHaveLength(1)
    const dir = join(co, 'self-host/backups', saved()[0])
    expect(readFileSync(join(dir, 'changes.patch'), 'utf8')).toContain('+      - TUS_ALLOW_S3_TAGS=false')
    expect(readFileSync(join(dir, 'files/self-host/supabase-overrides.yml'), 'utf8')).toBe(EDITED)
    expect(git(co, 'status', '--porcelain')).toBe('')
  })

  it.skipIf(!HAS_COMPOSE)('moves the edit on a run with no newer release', () => {
    setup({ 'self-host/supabase-overrides.yml': OVERRIDES_2 })
    git(co, 'checkout', '-q', '--detach', 'v1.0.1')
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), OVERRIDES_2.replace(BACKEND_LINE, `${BACKEND_LINE}      - TUS_ALLOW_S3_TAGS=false\n`))
    const r = update()
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('Already on the newest release (v1.0.1)')
    expect(edited()).toBe('')
    expect(at('self-host/docker-compose.override.yml')).toContain('TUS_ALLOW_S3_TAGS=false')
  })

  it('carries an edit of another file across the release by three-way merge', () => {
    setup({ 'self-host/Caddyfile': CADDY_2 })
    writeFileSync(join(co, 'self-host/Caddyfile'), CADDY_1.replace('encode zstd gzip', 'encode gzip'))
    const r = update()
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(tag()).toBe('v1.0.1')
    expect(at('self-host/Caddyfile')).toBe(CADDY_2.replace('encode zstd gzip', 'encode gzip'))
    expect(edited()).toBe('M self-host/Caddyfile')
    expect(existsSync(join(co, 'self-host/docker-compose.override.yml'))).toBe(false)
  })

  it('carries an edit of a branch checkout across a fast-forward', () => {
    setup({ 'self-host/Caddyfile': CADDY_2 }, true)
    writeFileSync(join(co, 'self-host/Caddyfile'), CADDY_1.replace('encode zstd gzip', 'encode gzip'))
    const r = update()
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(git(co, 'rev-parse', 'HEAD')).toBe(git(co, 'rev-parse', 'origin/master'))
    expect(at('self-host/Caddyfile')).toBe(CADDY_2.replace('encode zstd gzip', 'encode gzip'))
  })

  it('stops on an edit in conflict, the checkout where it was with the edit in place', () => {
    setup({ 'self-host/Caddyfile': CADDY_2 })
    const mine = CADDY_1.replace('reverse_proxy kong:8000', 'reverse_proxy kong:8001')
    writeFileSync(join(co, 'self-host/Caddyfile'), mine)
    const r = update()
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('edits to self-host/Caddyfile conflict with v1.0.1')
    expect(r.stderr).toContain('The checkout is back at v1.0.0 with the edits in place')
    expect(r.stderr).toContain('Update stopped during: code')
    expect(tag()).toBe('v1.0.0')
    expect(at('self-host/Caddyfile')).toBe(mine)
    expect(edited()).toBe('M self-host/Caddyfile')
    expect(git(co, 'diff', '--name-only', '--diff-filter=U')).toBe('')
    const dir = join(co, 'self-host/backups', saved()[0])
    expect(readFileSync(join(dir, 'carried.patch'), 'utf8')).toContain('+\treverse_proxy kong:8001')
  })

  it.skipIf(!HAS_COMPOSE)('moves an S3 edit and the variables it reads from supabase/.env, then updates', () => {
    setup({ 'self-host/supabase-overrides.yml': OVERRIDES_2 })
    write(co, { 'self-host/supabase/.env': 'MY_S3_BUCKET=uploads\nMY_S3_SECRET=s3cret\n' })
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), OVERRIDES_1.replace(BACKEND_LINE,
      '      - STORAGE_BACKEND=s3\n      - GLOBAL_S3_BUCKET=${MY_S3_BUCKET}\n      - AWS_SECRET_ACCESS_KEY=${MY_S3_SECRET}\n      - REGION=auto\n'))

    const r = update()
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('self-host/supabase-overrides.yml: the edit now lives in self-host/docker-compose.override.yml')
    expect(r.stdout).toContain('MY_S3_BUCKET: moved from supabase/.env to .env, where docker-compose.override.yml reads it')
    expect(r.stdout + r.stderr).toContain('this release changes services.storage.environment.REGION, which self-host/docker-compose.override.yml sets; the override\'s value stays')
    expect(r.stdout).toContain('Update complete')
    expect(tag()).toBe('v1.0.1')
    expect(edited()).toBe('')
    expect(JSON.parse(rendered().stdout).services.storage.environment)
      .toMatchObject({ STORAGE_BACKEND: 's3', GLOBAL_S3_BUCKET: 'uploads', AWS_SECRET_ACCESS_KEY: 's3cret', REGION: 'auto' })
  })

  // A post-checkout hook that sends TERM to update.sh once: FLAG 1 at the switch to the release,
  // 0 at the checkout of a file.
  const interruptAt = (flag: 0 | 1) => write(co, {
    '.git/hooks/post-checkout': `#!/bin/sh\n[ "$3" = ${flag} ] || exit 0\n[ -e .git/interrupted ] && exit 0\n: > .git/interrupted\nkill -TERM "$(ps -o ppid= -p "$PPID" | tr -d ' ')"\n`,
  })

  it('returns the edits set aside when the update is stopped at the switch', () => {
    setup({ 'self-host/Caddyfile': CADDY_2 })
    const mine = CADDY_1.replace('encode zstd gzip', 'encode gzip')
    writeFileSync(join(co, 'self-host/Caddyfile'), mine)
    interruptAt(1)
    const r = update()
    expect(existsSync(join(co, '.git/interrupted'))).toBe(true)
    expect(r.status).toBe(143)
    expect(r.stderr).toContain('Update stopped during: code')
    expect(r.stderr).toMatch(/Edits to tracked files are saved in self-host\/backups\/local-edits-/)
    expect(tag()).toBe('v1.0.0')
    expect(at('self-host/Caddyfile')).toBe(mine)
  })

  it.skipIf(!HAS_COMPOSE)('returns the edit and both .env files when the update is stopped during the move', () => {
    setup({ 'self-host/supabase-overrides.yml': OVERRIDES_2 })
    write(co, { 'self-host/supabase/.env': 'MY_S3_BUCKET=uploads\n' })
    const mine = OVERRIDES_1.replace(BACKEND_LINE, `${BACKEND_LINE}      - GLOBAL_S3_BUCKET=\${MY_S3_BUCKET}\n`)
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), mine)
    interruptAt(0)
    const r = update()
    expect(existsSync(join(co, '.git/interrupted'))).toBe(true)
    expect(r.status).toBe(143)
    expect(tag()).toBe('v1.0.0')
    expect(at('self-host/supabase-overrides.yml')).toBe(mine)
    expect(at('self-host/supabase/.env')).toBe('MY_S3_BUCKET=uploads\n')
    expect(at('self-host/.env')).toBe(ENV)
    expect(existsSync(join(co, 'self-host/docker-compose.override.yml'))).toBe(false)
  })

  it.skipIf(!HAS_COMPOSE)('carries a Compose edit it cannot move, beside the release\'s changes', () => {
    setup({ 'self-host/supabase-overrides.yml': OVERRIDES_2 })
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), OVERRIDES_1.replace('      IMGPROXY_MAX_ANIMATION_FRAMES: 120\n', ''))
    const r = update()
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(tag()).toBe('v1.0.1')
    expect(at('self-host/supabase-overrides.yml')).toBe(OVERRIDES_2.replace('      IMGPROXY_MAX_ANIMATION_FRAMES: 120\n', ''))
    expect(existsSync(join(co, 'self-host/docker-compose.override.yml'))).toBe(false)
  })
})

describe('doctor.sh check_checkout', () => {
  const doctor = readFileSync(join(SELF_HOST, 'doctor.sh'), 'utf8')
  const fn = /^check_checkout\(\) \{\n[\s\S]*?\n\}\n/m.exec(doctor)?.[0] ?? ''
  let co: string

  beforeEach(() => {
    co = mkdtempSync(join(tmpdir(), 'harmony-doctor-checkout-'))
    git(co, 'init', '-q')
    commit(co, {
      ...copies('lib.sh', 'linking.sh', 'modes.sh', '.gitignore'),
      'self-host/supabase-overrides.yml': OVERRIDES_1,
      'self-host/Caddyfile': CADDY_1,
    })
    write(co, { 'self-host/.env': ENV })
  })
  afterEach(() => rmSync(co, { recursive: true, force: true }))

  const check = () => spawnSync('bash', ['-c', `set -uo pipefail; source self-host/lib.sh
report() { printf '%s|%s|%s|%s\\n' "$@"; }
${fn}
check_checkout`], { cwd: co, encoding: 'utf8' })
  const lines = () => check().stdout.trim().split('\n')

  it('runs after the file modes check', () => {
    expect(fn).not.toBe('')
    expect(doctor).toMatch(/^\tcheck_files\n\tcheck_checkout$/m)
  })

  it('is OK with no edits', () => {
    expect(lines()).toEqual(['OK|checkout|no edits to tracked files|'])
  })

  it('names an edit harmony update moves, and says so', () => {
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), EDITED)
    expect(lines()).toEqual([
      'WARN|checkout|edited: self-host/supabase-overrides.yml; Compose settings of this instance belong in self-host/docker-compose.override.yml|harmony update (moves the edit there)',
    ])
  })

  it('names an edit no override expresses, with the way to move it', () => {
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), OVERRIDES_1.replace('      IMGPROXY_MAX_ANIMATION_FRAMES: 120\n', ''))
    const [line] = lines()
    expect(line).toMatch(/^WARN\|checkout\|edited: self-host\/supabase-overrides\.yml; harmony update cannot move the edit/)
    expect(line).toContain(`then git -C ${co} checkout -- self-host/supabase-overrides.yml`)
  })

  it('moves the variables of supabase/.env an edit reads, except one Harmony names', () => {
    write(co, { 'self-host/supabase/.env': 'MY_LIMIT=1\nFILE_SIZE_LIMIT=1\n' })
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), OVERRIDES_1.replace(BACKEND_LINE, `${BACKEND_LINE}      - X_LIMIT=\${MY_LIMIT}\n`))
    expect(lines()[0]).toMatch(/^WARN\|checkout\|edited: self-host\/supabase-overrides\.yml; Compose settings of this instance belong/)
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), OVERRIDES_1.replace(BACKEND_LINE, `${BACKEND_LINE}      - X_LIMIT=\${FILE_SIZE_LIMIT}\n`))
    expect(lines()[0]).toMatch(/^WARN\|checkout\|edited: self-host\/supabase-overrides\.yml; harmony update cannot move/)
  })

  it('treats an install with an override of its own the same', () => {
    write(co, { 'self-host/docker-compose.override.yml': 'services: {}\n' })
    writeFileSync(join(co, 'self-host/supabase-overrides.yml'), EDITED)
    expect(lines()[0]).toMatch(/^WARN\|checkout\|edited: self-host\/supabase-overrides\.yml; harmony update cannot move/)
  })

  it('names edits of other files', () => {
    writeFileSync(join(co, 'self-host/Caddyfile'), CADDY_1.replace('encode zstd gzip', 'encode gzip'))
    const [line] = lines()
    expect(line).toMatch(/^WARN\|checkout\|edited: self-host\/Caddyfile; a release that changes the same lines stops harmony update\|/)
    expect(line).toContain(`git -C ${co} diff shows the edit`)
  })

  it('warns when COMPOSE_FILE leaves the override out', () => {
    write(co, {
      'self-host/docker-compose.override.yml': 'services: {}\n',
      'self-host/.env': `${ENV}COMPOSE_FILE=docker-compose.yml:docker-compose.build.yml\n`,
    })
    expect(lines()).toContain('WARN|override|COMPOSE_FILE in .env leaves out docker-compose.override.yml, so Compose does not load it|' +
      `bash ${co}/self-host/configure.sh --non-interactive (adds it after the build overlay)`)
    write(co, { 'self-host/.env': `${ENV}COMPOSE_FILE=docker-compose.yml:docker-compose.build.yml:docker-compose.override.yml\n` })
    expect(lines()).toEqual(['OK|checkout|no edits to tracked files|'])
  })
})

describe('configure.sh COMPOSE_FILE and the override', () => {
  let base: string
  let co: string
  let upstream: string

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'harmony-configure-override-'))
    upstream = join(base, 'supabase')
    mkdirSync(upstream)
    git(upstream, 'init', '-q')
    commit(upstream, {
      'docker/docker-compose.yml': 'services:\n  db:\n    image: supabase/postgres:15.8.1.060\n  auth:\n    image: supabase/gotrue:v2.196.0\n',
      'docker/.env.example': 'ENABLE_EMAIL_AUTOCONFIRM=false\n',
      'docker/volumes/db/roles.sql': '-- roles\n',
    })
    co = join(base, 'co')
    mkdirSync(co)
    git(co, 'init', '-q')
    commit(co, {
      ...copies('configure.sh', 'linking.sh', 'modes.sh', '.gitignore'),
      'webrtc/livekit.yaml.example': readFileSync(join(SELF_HOST, '..', 'webrtc', 'livekit.yaml.example'), 'utf8'),
    })
    write(base, { 'bin/docker': '#!/usr/bin/env bash\n[ "$*" != "compose version --short" ] || echo 2.30.0\n' })
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))

  const configure = (build?: string) => spawnSync('bash', ['self-host/configure.sh', '--non-interactive'], {
    cwd: co,
    encoding: 'utf8',
    input: '',
    env: {
      ...process.env,
      PATH: `${join(base, 'bin')}:${process.env.PATH}`,
      SUPABASE_REPO: `file://${upstream}`,
      SUPABASE_REF: 'master',
      HARMONY_DOMAIN: 'chat.test',
      HARMONY_ADMIN_EMAIL: 'admin@chat.test',
      HARMONY_TLS: 'internal',
      HARMONY_REGISTRATION: 'open',
      ...(build === undefined ? {} : { HARMONY_BUILD: build }),
    },
  })
  const composeFile = () => /^COMPOSE_FILE=(.*)$/m.exec(readFileSync(join(co, 'self-host/.env'), 'utf8'))?.[1]

  it('lists the override after the build overlay when it exists, and drops both with HARMONY_BUILD=0', () => {
    let r = configure('1')
    expect(r.status, r.stderr).toBe(0)
    expect(composeFile()).toBe('docker-compose.yml:docker-compose.build.yml')
    write(co, { 'self-host/docker-compose.override.yml': 'services: {}\n' })
    r = configure()
    expect(r.status, r.stderr).toBe(0)
    expect(composeFile()).toBe('docker-compose.yml:docker-compose.build.yml:docker-compose.override.yml')
    r = configure('0')
    expect(r.status, r.stderr).toBe(0)
    expect(composeFile()).toBeUndefined()
  })

  it('leaves the override to Compose without COMPOSE_FILE, and the checkout clean', () => {
    write(co, { 'self-host/docker-compose.override.yml': 'services: {}\n' })
    const r = configure()
    expect(r.status, r.stderr).toBe(0)
    expect(composeFile()).toBeUndefined()
    expect(git(co, 'status', '--porcelain')).toBe('')
  })
})

describe('the override file', () => {
  const root = resolve(SELF_HOST, '..')

  it('is ignored, backed up with the configuration, and no tracked file is ignored', () => {
    expect(spawnSync('git', ['-C', root, 'check-ignore', '-q', 'self-host/docker-compose.override.yml']).status).toBe(0)
    // git checkout overwrites an ignored file in the way of a tracked one.
    expect(spawnSync('git', ['-C', root, 'ls-files', '-ci', '--exclude-standard', '--', 'self-host'], { encoding: 'utf8' }).stdout).toBe('')
    expect(readFileSync(join(SELF_HOST, 'backup.sh'), 'utf8')).toMatch(/^CONFIG_FILES=\(.*\bdocker-compose\.override\.yml\b.*\)$/m)
  })
})
