/**
 * saveTags sends the listed tags and the ids removed in the form; save_forum_tags deletes those
 * ids and no other tag.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const rpc = vi.hoisted(() => vi.fn())

vi.mock('@/supabase', () => ({ supabase: { rpc } }))
vi.mock('@/services/AuthContextService', () => ({ authContextService: {} }))
vi.mock('@/services/ThreadService', () => ({ threadService: {} }))
vi.mock('@/services/core/channelMessageEncryption', () => ({}))
vi.mock('@/services/core/messageLimits', () => ({}))
vi.mock('@/services/AutoModService', () => ({}))

import { forumService } from '../ForumService'

beforeEach(() => {
  rpc.mockReset()
  rpc.mockResolvedValue({ data: [], error: null })
})

describe('ForumService.saveTags', () => {
  it('names the removed tags', async () => {
    await forumService.saveTags('f1', [{ id: 't1', name: 'question' }, { name: 'new' }], ['t2'])
    expect(rpc).toHaveBeenCalledWith('save_forum_tags', {
      p_channel_id: 'f1',
      p_removed: ['t2'],
      p_tags: [
        { id: 't1', name: 'question', emoji: null, emoji_id: null, moderated: false },
        { name: 'new', emoji: null, emoji_id: null, moderated: false },
      ],
    })
  })

  it('removes none by default', async () => {
    await forumService.saveTags('f1', [])
    expect(rpc).toHaveBeenCalledWith('save_forum_tags', { p_channel_id: 'f1', p_removed: [], p_tags: [] })
  })
})
