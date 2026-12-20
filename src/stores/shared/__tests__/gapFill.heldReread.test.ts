/**
 * A rejoin's re-read of held rows reads the change columns of up to 50 rows, then the full rows
 * of the changed ones only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { supabase } from '@/supabase'
import { rereadHeldRows } from '@/stores/shared/gapFill'

const at = (minute: number) => new Date(Date.parse('2026-12-14T00:00:00Z') + minute * 60_000)
const row = (id: string, minute: number, extra: Record<string, unknown> = {}) =>
  ({ id, created_at: at(minute), content: [], ...extra }) as any

/** Server rows by id; each select answers the asked ids with the asked columns. */
function serve(rows: Record<string, any>[]) {
  const selects: { columns: string; ids: string[] }[] = []
  vi.mocked(supabase.from).mockImplementation(((table: string) => {
    if (table !== 'messages') throw new Error(`unexpected table ${table}`)
    return {
      select: (columns: string) => ({
        in: async (_key: string, ids: string[]) => {
          selects.push({ columns, ids })
          const wanted = columns === '*' ? null : columns.split(',').map((c) => c.trim())
          const data = rows.filter((r) => ids.includes(r.id)).map((r) =>
            wanted ? Object.fromEntries(wanted.filter((c) => c in r).map((c) => [c, r[c]])) : { ...r })
          return { data, error: null }
        },
      }),
    }
  }) as any)
  return selects
}

beforeEach(() => {
  vi.mocked(supabase.from).mockReset()
})

describe('rereadHeldRows columns', () => {
  it('reads the change columns of the held rows, and full rows for the changed ids only', async () => {
    const held = [row('same', 1, { updated_at: at(1) }), row('edited', 2), row('pinned', 3), row('gone', 4)]
    const selects = serve([
      { id: 'same', created_at: at(1).toISOString(), updated_at: at(1).toISOString(), content: [{ type: 'text', text: 'same' }] },
      { id: 'edited', created_at: at(2).toISOString(), updated_at: at(9).toISOString(), content: [{ type: 'text', text: 'new' }] },
      { id: 'pinned', created_at: at(3).toISOString(), updated_at: at(3).toISOString(), is_pinned: true, content: [] },
    ])

    const { changed, gone } = await rereadHeldRows(held)

    expect(selects).toHaveLength(2)
    expect(selects[0].columns).not.toBe('*')
    expect(selects[0].columns.split(',').map((c) => c.trim()).sort())
      .toEqual(['created_at', 'id', 'is_deleted', 'is_pinned', 'thread_id', 'updated_at'])
    expect(selects[0].ids).toEqual(['gone', 'pinned', 'edited', 'same'])
    expect(selects[1]).toEqual({ columns: '*', ids: ['pinned', 'edited'] })
    expect(changed.map((r) => r.id).sort()).toEqual(['edited', 'pinned'])
    expect(changed.find((r) => r.id === 'edited')!.content).toEqual([{ type: 'text', text: 'new' }])
    expect(gone).toEqual(['gone'])
  })

  it('makes no full read when nothing changed', async () => {
    const selects = serve([{ id: 'same', created_at: at(1).toISOString(), updated_at: at(1).toISOString() }])
    expect(await rereadHeldRows([row('same', 1, { updated_at: at(1) })])).toEqual({ changed: [], gone: [] })
    expect(selects).toHaveLength(1)
  })

  it('a changed row gone before its full read counts as gone', async () => {
    let calls = 0
    vi.mocked(supabase.from).mockImplementation((() => ({
      select: () => ({
        in: async () => (++calls === 1
          ? { data: [{ id: 'edited', created_at: at(2).toISOString(), updated_at: at(9).toISOString() }], error: null }
          : { data: [], error: null }),
      }),
    })) as any)
    expect(await rereadHeldRows([row('edited', 2)])).toEqual({ changed: [], gone: ['edited'] })
  })
})
