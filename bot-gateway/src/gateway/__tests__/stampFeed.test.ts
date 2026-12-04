import { describe, it, expect, vi, beforeEach } from 'vitest'
import { FakeDb } from '../../__tests__/fakeSupabase.js'

const mocks = vi.hoisted(() => ({ from: vi.fn() }))

vi.mock('../../config/supabase.js', () => ({
  supabase: { from: mocks.from },
  config: {},
}))

import { StampFeed } from '../stampFeed.js'

const T0 = Date.parse('2026-12-03T10:00:00Z')
const stamp = (ms: number) => new Date(ms).toISOString()
let db: FakeDb

beforeEach(() => {
  db = new FakeDb({ items: [] })
  mocks.from.mockReset()
  mocks.from.mockImplementation((table: string) => db.from(table))
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

function feed(page = 2) {
  const f = new StampFeed<{ id: string; at: string }>({ table: 'items', column: 'at', key: 'id', columns: 'id, at', page })
  f.start(stamp(T0))
  return f
}

async function drain(f: StampFeed<{ id: string; at: string }>): Promise<string[]> {
  const seen: string[] = []
  await f.poll(async (rows) => { seen.push(...rows.map((r) => r.id)) })
  return seen
}

describe('StampFeed', () => {
  it('hands over each row once, across full pages of one stamp, and nothing from before its start', async () => {
    db.rows('items').push(
      { id: 'a', at: stamp(T0 - 1_000) },
      { id: 'b', at: stamp(T0 + 1_000) },
      { id: 'c', at: stamp(T0 + 1_000) },
      { id: 'd', at: stamp(T0 + 1_000) },
      { id: 'e', at: stamp(T0 + 2_000) },
    )
    const f = feed()
    expect(await drain(f)).toEqual(['b', 'c', 'd', 'e'])
    expect(await drain(f)).toEqual([])
  })

  it('hands a row over again when its stamp moves', async () => {
    db.rows('items').push({ id: 'a', at: stamp(T0 + 1_000) })
    const f = feed()
    expect(await drain(f)).toEqual(['a'])
    db.rows('items')[0].at = stamp(T0 + 5_000)
    expect(await drain(f)).toEqual(['a'])
  })

  it('reads nothing before it is started', async () => {
    db.rows('items').push({ id: 'a', at: stamp(T0 + 1_000) })
    const f = new StampFeed<{ id: string; at: string }>({ table: 'items', column: 'at', key: 'id', columns: 'id, at' })
    expect(f.started()).toBe(false)
    expect(await drain(f)).toEqual([])
    expect(mocks.from).not.toHaveBeenCalled()
  })
})
