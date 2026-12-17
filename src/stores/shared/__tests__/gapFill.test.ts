import { describe, it, expect, vi, beforeEach } from 'vitest'
import { supabase } from '@/supabase'
import {
  forgetAnswered,
  gapCursor,
  leavesHole,
  noteAnswered,
  noteDelivered,
  pollIdsOf,
  rereadHeldRows,
} from '@/stores/shared/gapFill'

const at = (minute: number) => new Date(Date.parse('2026-12-14T00:00:00Z') + minute * 60_000)
const row = (id: string, minute: number, extra: Record<string, unknown> = {}) =>
  ({ id, created_at: at(minute), content: [], ...extra }) as any

function serve(rows: any[]) {
  const inIds = vi.fn(async () => ({ data: rows, error: null }))
  vi.mocked(supabase.from).mockImplementation(((table: string) => {
    if (table !== 'messages') throw new Error(`unexpected table ${table}`)
    return { select: () => ({ in: inIds }) }
  }) as any)
  return inIds
}

beforeEach(() => {
  forgetAnswered()
  vi.mocked(supabase.from).mockReset()
})

describe('gapCursor', () => {
  it('skips sending and failed rows: they carry the client clock', () => {
    const rows = [row('a', 1), row('b', 2, { sending: true }), row('temp-1', 3, { failed: true })]
    expect(gapCursor(rows)?.id).toBe('a')
  })

  it('skips a row only its send answer showed, until realtime or a read delivers it', () => {
    const rows = [row('a', 1), row('mine', 5)]
    noteAnswered('mine')
    expect(gapCursor(rows)?.id).toBe('a')
    noteDelivered([{ id: 'mine' }])
    expect(gapCursor(rows)?.id).toBe('mine')
  })

  it('is undefined when nothing delivered is held', () => {
    expect(gapCursor([row('temp-1', 1)])).toBeUndefined()
  })
})

describe('leavesHole', () => {
  it('a full read newer than the cursor may leave rows out', () => {
    expect(leavesHole([row('b', 2), row('c', 3)], row('a', 1), 2)).toBe(true)
    expect(leavesHole([row('b', 2)], row('a', 1), 2)).toBe(false)
  })

  it('a full read reaching back to the cursor leaves none (a remote read takes no cursor)', () => {
    expect(leavesHole([row('a', 1), row('b', 2)], row('a', 1), 2)).toBe(false)
  })
})

describe('rereadHeldRows', () => {
  it('returns the edited, pinned, deleted, moved rows and the ids no longer read', async () => {
    const held = [
      row('same', 1, { updated_at: at(1) }),
      row('edited', 2),
      row('pinned', 3),
      row('deleted', 4),
      row('moved', 5),
      row('gone', 6),
      row('temp-1', 7, { sending: true }),
    ]
    const inIds = serve([
      { id: 'same', created_at: at(1).toISOString(), updated_at: at(1).toISOString() },
      { id: 'edited', created_at: at(2).toISOString(), updated_at: at(9).toISOString() },
      { id: 'pinned', created_at: at(3).toISOString(), updated_at: at(3).toISOString(), is_pinned: true },
      { id: 'deleted', created_at: at(4).toISOString(), updated_at: at(9).toISOString(), is_deleted: true },
      { id: 'moved', created_at: at(5).toISOString(), updated_at: at(5).toISOString(), thread_id: 't1' },
    ])
    const { changed, gone } = await rereadHeldRows(held)
    expect(inIds).toHaveBeenCalledWith('id', ['gone', 'moved', 'deleted', 'pinned', 'edited', 'same'])
    expect(changed.map((r) => r.id).sort()).toEqual(['deleted', 'edited', 'moved', 'pinned'])
    expect(gone).toEqual(['gone'])
  })

  it('reads at most the newest 50 held rows and nothing when none is held', async () => {
    const inIds = serve([])
    await rereadHeldRows(Array.from({ length: 60 }, (_, i) => row(`m${i}`, i)))
    const asked = (inIds.mock.calls[0] as any[])[1] as string[]
    expect(asked).toHaveLength(50)
    expect(asked[0]).toBe('m59')
    expect(asked.at(-1)).toBe('m10')

    inIds.mockClear()
    expect(await rereadHeldRows([row('temp-1', 1)])).toEqual({ changed: [], gone: [] })
    expect(inIds).not.toHaveBeenCalled()
  })
})

describe('pollIdsOf', () => {
  it('lists each poll a held row shows once', () => {
    const rows = [
      { content: [{ type: 'poll', pollId: 'p1' }, { type: 'text', text: 'x' }] },
      { content: [{ type: 'poll', pollId: 'p1' }, { type: 'poll', pollId: 'p2' }] },
      { content: null },
    ] as any
    expect(pollIdsOf(rows)).toEqual(['p1', 'p2'])
  })
})
