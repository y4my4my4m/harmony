// @vitest-environment node
/**
 * 20261205200001_presence_platforms.sql takes ACCESS EXCLUSIVE on profiles and on
 * presence_devices. presence_heartbeat locks profiles first and presence_sweep presence_devices
 * first, so the two table changes run in transactions of their own, each with a lock timeout.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const sql = readFileSync(resolve(__dirname, '../../db_schema/migrations/20261205200001_presence_platforms.sql'), 'utf8')
  .split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n')

/** The statements of each BEGIN; ... COMMIT; outside function bodies. */
const transactions = [...sql.matchAll(/^BEGIN;\n([\s\S]*?)^COMMIT;$/gm)].map((m) => m[1].replace(/\$\$[\s\S]*?\$\$/g, '$$body$$'))
const locks = (statements: string, table: string) =>
  new RegExp(`(ALTER TABLE|CREATE TRIGGER[^;]*\\bON|DROP TRIGGER[^;]*\\bON) public\\.${table}\\b`).test(statements)

describe('presence_platforms migration locks', () => {
  it('changes profiles and presence_devices in separate transactions, profiles first', () => {
    expect(transactions).toHaveLength(2)
    expect(transactions.map((t) => [locks(t, 'profiles'), locks(t, 'presence_devices')])).toEqual([[true, false], [false, true]])
  })

  it('sets a 3 s lock timeout before the first statement of each', () => {
    for (const statements of transactions) {
      expect(statements.trimStart().startsWith("SET LOCAL lock_timeout = '3s';")).toBe(true)
    }
  })

  it('leaves nothing outside the two transactions', () => {
    expect(sql.replace(/^BEGIN;\n[\s\S]*?^COMMIT;$/gm, '').trim()).toBe('')
  })
})
