/**
 * list_forum_posts takes the forum's default sort when the call names none; the page says which
 * sort its rows show. The starter's reaction counts are the post's, not the message's.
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

  it('gives a post the counts of its starter\'s reactions', async () => {
    const at = '2026-12-01T00:00:00Z'
    const reactions = [
      { emoji_id: null, custom_emoji_content: '👍', emoji_name: '👍', emoji_url: null, emoji_removed: false, reaction_count: 2, current_user_reacted: true },
      { emoji_id: 'e1', custom_emoji_content: null, emoji_name: 'party', emoji_url: 'party.webp', emoji_removed: false, reaction_count: 7, current_user_reacted: false },
    ]
    vi.mocked(supabase.rpc).mockResolvedValue({
      data: [{ ...row(at, null, at), starter: { id: 'm1', content: [], reactions } }, row(at, null, at)], error: null,
    } as any)
    const { posts } = await forumService.listPosts('f1')
    expect(posts[0].starter).toEqual({ id: 'm1', content: [], channel_id: 'f1', thread_id: at })
    expect(posts[0].starter_reactions.map((g) => [g.emoji.name, g.count, g.current_user_reacted])).toEqual([['👍', 2, true], ['party', 7, false]])
    expect(posts[1].starter_reactions).toEqual([])
  })
})
