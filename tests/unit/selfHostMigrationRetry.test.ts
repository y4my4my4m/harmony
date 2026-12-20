/**
 * bootstrap.sh under write load. `harmony update` migrates while the old containers serve
 * traffic; a migration's DROP TRIGGER or ALTER TABLE can lose a deadlock (40P01) to a message
 * insert, or wait past its lock_timeout (55P03). Such a file runs again from its start, five
 * times in all, after 2, 4, 8 and 16 s; any other error stops the chain at once. The SQLSTATE
 * comes from psql's VERBOSITY=verbose output, never from the message text. migrate_file runs
 * against a stand-in docker that answers with Postgres 15's own error lines.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const bootstrap = readFileSync(resolve(__dirname, '../../self-host/bootstrap.sh'), 'utf8')
const fn = (name: string) => {
  const body = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm').exec(bootstrap)?.[0]
  if (!body) throw new Error(`bootstrap.sh has no ${name}()`)
  return body
}
const tries = /^MIGRATION_TRIES=(\d+)$/m.exec(bootstrap)?.[1]

// psql -v VERBOSITY=verbose -f on postgres:15-alpine (15.19).
const ERRORS: Record<string, string> = {
  '40P01':
    'psql:/tmp/db_schema/migrations/m.sql:4: ERROR:  40P01: deadlock detected\n' +
    'DETAIL:  Process 129 waits for AccessExclusiveLock on relation 16390 of database 5; blocked by process 122.\n' +
    'Process 122 waits for AccessExclusiveLock on relation 16387 of database 5; blocked by process 129.\n' +
    'HINT:  See server log for query details.\nLOCATION:  DeadLockReport, deadlock.c:1147',
  '55P03': 'psql:/tmp/db_schema/migrations/m.sql:3: ERROR:  55P03: canceling statement due to lock timeout\nLOCATION:  ProcessInterrupts, postgres.c:3312',
  '42601': 'psql:/tmp/db_schema/migrations/m.sql:3: ERROR:  42601: syntax error at or near "SELEC"\nLINE 1: SELEC 1;\n        ^\nLOCATION:  scanner_yyerror, scan.l:1188',
}

/** migrate_file m.sql with docker answering OUTCOMES in turn (ok or a SQLSTATE). */
const migrate = (outcomes: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), 'harmony-migrate-'))
  outcomes.forEach((o, i) => writeFileSync(join(dir, `answer${i + 1}`), o === 'ok' ? '' : ERRORS[o]))
  const r = spawnSync('bash', ['-c', `set -euo pipefail
${fn('sqlstate_of')}MIGRATION_TRIES=${tries}
${fn('migrate_file')}
DB_CONTAINER=db; PG_PW=x; DB_USER=postgres; DB_NAME=postgres; DB_HOST_ARGS=(); TMP_DIR="$T_DIR"; calls=0
docker() {
  calls=$((calls + 1)); printf '%s\\n' "$*" > "$T_DIR/args"
  cat "$T_DIR/answer$calls"; [[ ! -s "$T_DIR/answer$calls" ]] || return 3
}
sleep() { printf '%s ' "$1" >> "$T_DIR/slept"; }
if migrate_file m.sql; then echo "status 0"; else echo "status $?"; fi
echo "calls $calls"`], { encoding: 'utf8', env: { ...process.env, T_DIR: dir } })
  const read = (f: string) => {
    try {
      return readFileSync(join(dir, f), 'utf8').trim()
    } catch {
      return ''
    }
  }
  const out = { stdout: r.stdout, stderr: r.stderr, slept: read('slept'), args: read('args'), last: read('mig_out') }
  rmSync(dir, { recursive: true, force: true })
  return out
}

describe('bootstrap.sh sqlstate_of', () => {
  const state = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'harmony-sqlstate-'))
    writeFileSync(join(dir, 'out'), text)
    const r = spawnSync('bash', ['-c', `set -euo pipefail\n${fn('sqlstate_of')}sqlstate_of "$1"`, 'x', join(dir, 'out')], { encoding: 'utf8' })
    rmSync(dir, { recursive: true, force: true })
    return r.stdout
  }

  it('reads the SQLSTATE of the first error', () => {
    expect(state(ERRORS['40P01'])).toBe('40P01\n')
    expect(state(ERRORS['55P03'])).toBe('55P03\n')
    expect(state(`NOTICE:  00000: relation "x" already exists, skipping\n${ERRORS['42601']}\n${ERRORS['40P01']}`)).toBe('42601\n')
  })

  it('reads no code from the message text alone', () => {
    expect(state('psql:/tmp/m.sql:4: ERROR:  deadlock detected\n')).toBe('')
    expect(state('psql: error: connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed\n')).toBe('')
    expect(state('')).toBe('')
  })
})

describe('bootstrap.sh migrate_file', () => {
  it('asks psql for the SQLSTATE and stops on the first error', () => {
    const r = migrate(['ok'])
    expect(r.args).toContain('-v ON_ERROR_STOP=1 -v VERBOSITY=verbose')
    expect(r.args).toContain('-f /tmp/db_schema/migrations/m.sql')
    expect(r.stdout).toBe('status 0\ncalls 1\n')
  })

  it('runs a file that lost a deadlock or hit its lock timeout again, after 2 then 4 s', () => {
    const r = migrate(['40P01', '55P03', 'ok'])
    expect(r.stdout).toBe(
      '  m.sql: deadlock (40P01); try 2 of 5 in 2 s\n' + '  m.sql: lock timeout (55P03); try 3 of 5 in 4 s\n' + 'status 0\ncalls 3\n',
    )
    expect(r.slept).toBe('2 4')
    expect(r.stderr).toBe('')
  })

  it('gives up after five tries, the last error kept for the report', () => {
    const r = migrate(['55P03', '55P03', '55P03', '55P03', '40P01', 'ok'])
    expect(r.stdout).toMatch(/try 5 of 5 in 16 s\nstatus 1\ncalls 5\n$/)
    expect(r.slept).toBe('2 4 8 16')
    expect(r.last).toContain('ERROR:  40P01: deadlock detected')
  })

  it('stops at once on any other error', () => {
    const r = migrate(['42601', 'ok'])
    expect(r.stdout).toBe('status 1\ncalls 1\n')
    expect(r.slept).toBe('')
    expect(r.last).toContain('ERROR:  42601: syntax error')
  })

  it('applies each pending migration through it', () => {
    expect(tries).toBe('5')
    expect(bootstrap).toContain('\tif migrate_file "$fname"; then\n')
  })
})
