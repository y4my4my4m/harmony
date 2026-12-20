/**
 * list_forum_posts takes the forum's default sort when the call names none; the page says which
 * sort its rows show.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { supabase } from '@/supabase'

vi.mock('@/services/ThreadService', () => ({ threadService: { readableMessages: async () => [] } }))

import { forumService, sortOfRows } from '@/services/ForumService'

const row = (created: string, last: string | null, sortAt: string) => ({
  id: created, channel_id: 'f1', name: 'p', created_by: 'u', created_at: created, archived: false,
  auto_archived: false, locked: false, pinned: false, applied_tags: [], message_count: 1, member_count: 1,
  last_message_at: last, sort_at: sortAt, is_member: false, starter: null, reaction_count: 0, reacted: false,
  last_read_at: null,
})

describe('list_forum_posts sort', () => {
  beforeEach(() => vi.mocked(supabase.rpc).mockReset())

  it('sends no p_sort without the viewer\'s pick, and the pick when there is one', async () => {
    vi.mocked(supabase.rpc).mockResolvedValue({ data: [], error: null } as any)
    await forumService.listPosts('f1')
    expect(vi.mocked(supabase.rpc).mock.calls[0][1]).not.toHaveProperty('p_sort')
    await forumService.listPosts('f1', { sort: 'creation' })
    expect(vi.mocked(supabase.rpc).mock.calls[1][1]).toMatchObject({ p_sort: 'creation' })
  })

  it('reports the sort asked for, else the one the rows show', async () => {
    const activity = row('2026-12-01T00:00:00+00:00', '2026-12-09T00:00:00+00:00', '2026-12-09T00:00:00+00:00')
    const creation = row('2026-12-01T00:00:00+00:00', '2026-12-09T00:00:00+00:00', '2026-12-01T00:00:00+00:00')
    const silent = row('2026-12-01T00:00:00+00:00', '2026-12-01T00:00:00+00:00', '2026-12-01T00:00:00+00:00')
    vi.mocked(supabase.rpc).mockResolvedValue({ data: [silent, activity], error: null } as any)
    expect((await forumService.listPosts('f1')).sort).toBe('activity')
    expect((await forumService.listPosts('f1', { sort: 'creation' })).sort).toBe('creation')
    vi.mocked(supabase.rpc).mockResolvedValue({ data: [silent, creation], error: null } as any)
    expect((await forumService.listPosts('f1')).sort).toBe('creation')
    vi.mocked(supabase.rpc).mockResolvedValue({ data: [silent], error: null } as any)
    expect((await forumService.listPosts('f1')).sort).toBeNull()
  })

  it('sortOfRows reads nothing from rows whose last message is their creation', () => {
    expect(sortOfRows([])).toBeNull()
    expect(sortOfRows([row('2026-12-01T00:00:00Z', null, '2026-12-01T00:00:00Z')])).toBeNull()
  })
})
