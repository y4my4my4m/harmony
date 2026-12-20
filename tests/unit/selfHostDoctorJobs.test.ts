/**
 * harmony doctor, scheduled jobs: the query check_scheduled_jobs sends is the one
 * db_schema/tests/435_doctor_scheduled_jobs.sql runs against stand-in pg_cron tables, and its
 * answer (jobs on another port | active jobs | failing) becomes one report line.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(__dirname, '../..')
const SELF_HOST = join(ROOT, 'self-host')
const doctor = readFileSync(join(SELF_HOST, 'doctor.sh'), 'utf8')
const check = /^check_scheduled_jobs\(\) \{\n[\s\S]*?\n\}\n/m.exec(doctor)?.[0] ?? ''

describe('check_scheduled_jobs', () => {
  it('sends the query the database test runs', () => {
    const sent = /<<'SQL' 2>\/dev\/null\n([\s\S]*?)\nSQL\n/.exec(check)?.[1]
    const tested = /\$doctor\$\n([\s\S]*?)\n\$doctor\$/.exec(
      readFileSync(join(ROOT, 'db_schema/tests/435_doctor_scheduled_jobs.sql'), 'utf8'),
    )?.[1]
    expect(sent).toBeTruthy()
    expect(sent).toBe(tested)
  })

  /** One report per line: LEVEL|check|detail|fix. ROW is the query's answer; FAILS makes the read fail. */
  const report = (row: string, fails = false) => {
    const r = spawnSync('bash', ['-c', `set -uo pipefail
source "${join(SELF_HOST, 'lib.sh')}"
report() { printf '%s|%s|%s|%s\\n' "$1" "$2" "$3" "\${4:-}"; }
db_sql() {
  if [ "\${1:-}" = -c ]; then echo 5432; return; fi
  cat >/dev/null
  [ "$FAILS" = 1 ] && return 1
  printf '%s\\n' "$ROW"
}
${check}
check_scheduled_jobs`], { encoding: 'utf8', env: { ...process.env, ROW: row, FAILS: fails ? '1' : '0' } })
    expect(r.stderr).toBe('')
    return r.stdout.trim()
  }

  it('runs in the instance checks', () => {
    expect(check).not.toBe('')
    expect(doctor).toMatch(/^\tcheck_activity_purge\n\tcheck_scheduled_jobs$/m)
  })

  it('passes with every job on this port and none failing', () => {
    expect(report('0|23|')).toBe('OK|scheduled jobs|23 active, none failing in the last day|')
  })

  it('warns with the jobs whose latest run failed, a job without a name by its id', () => {
    expect(report('0|23|presence-sweep (connection failed), job 7 (connection failed)')).toBe(
      'WARN|scheduled jobs|latest run failed: presence-sweep (connection failed), job 7 (connection failed)|harmony logs db',
    )
  })

  it('fails on jobs that connect to another port, whatever else fails', () => {
    expect(report('23|23|presence-sweep (connection failed)')).toBe(
      "FAIL|scheduled jobs|23 of 23 connect to another port than this database's (5432): every run fails, and presence never times out, voice rosters keep people who left, purges stop|harmony repair",
    )
  })

  it('warns when cron.job cannot be read', () => {
    expect(report('', true)).toBe('WARN|scheduled jobs|could not read cron.job: is pg_cron installed?|harmony logs db')
  })
})
