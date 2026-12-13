/**
 * Forum RPC refusals reach the client as codes the UI translates (forum.errors.*), and the forum
 * channel type is 15. createPost reads create_forum_post's one jsonb result: a post, or the
 * block notice of a post AutoMod dropped.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const rpc = vi.fn()

vi.mock('@/supabase', () => ({ supabase: { rpc: (...args: unknown[]) => rpc(...args) } }))
vi.mock('@/services/AuthContextService', () => ({
  authContextService: { getCurrentProfileId: async () => 'profile-1' },
}))
vi.mock('@/services/ThreadService', () => ({ threadService: {} }))
vi.mock('@/services/core/channelMessageEncryption', () => ({
  channelRequiresEncryption: async () => false,
  isChannelEncryptedRefusal: () => false,
}))
vi.mock('@/services/core/messageLimits', () => ({ messageLimits: async () => ({ maxLength: 2000, maxMedia: 10 }) }))
vi.mock('@/services/AutoModService', () => ({
  describeBlockNotice: (notice: { message?: string | null } | null) => notice?.message ?? 'blocked',
  moderationRejectionFromError: () => null,
}))

import { FORUM_CHANNEL_TYPE, forumErrorCode, forumService, isForumChannel } from '../ForumService'

describe('forumErrorCode', () => {
  it('reads the code from a PostgREST error message', () => {
    expect(forumErrorCode({ message: 'FORUM_TAG_REQUIRED', code: '22023' })).toBe('FORUM_TAG_REQUIRED')
    expect(forumErrorCode({ message: 'FORUM_TAGS_LIMIT' })).toBe('FORUM_TAGS_LIMIT')
    expect(forumErrorCode({ message: 'FORUM_TAG_LIMIT' })).toBe('FORUM_TAG_LIMIT')
    expect(forumErrorCode({ message: 'FORUM_TAG_MODERATED', code: '42501' })).toBe('FORUM_TAG_MODERATED')
  })

  it('is null for other errors', () => {
    expect(forumErrorCode({ message: 'Channel not found', code: 'P0002' })).toBeNull()
    expect(forumErrorCode(null)).toBeNull()
  })
})

describe('isForumChannel', () => {
  it('is type 15, as a number or a string', () => {
    expect(FORUM_CHANNEL_TYPE).toBe(15)
    expect(isForumChannel({ type: 15 })).toBe(true)
    expect(isForumChannel({ type: '15' })).toBe(true)
    expect(isForumChannel({ type: 0 })).toBe(false)
    expect(isForumChannel(null)).toBe(false)
  })
})

describe('createPost', () => {
  const post = () => forumService.createPost({
    channelId: 'forum-1',
    serverId: 'server-1',
    title: '  Export help  ',
    tagIds: ['tag-1'],
    content: [{ type: 'text', text: 'Where is the export button' }],
  })

  beforeEach(() => {
    rpc.mockReset()
  })

  // A plain promise carries no .single(): the request goes out without the singular Accept,
  // under which PostgREST would turn a blocked post into an error and a rollback.
  it('calls create_forum_post once, without a singular Accept, and returns the post', async () => {
    const message = { id: 'm1', encrypted: false, content: [{ type: 'text', text: 'Where is the export button' }] }
    rpc.mockReturnValue(Promise.resolve({ data: { thread_id: 'thread-1', message }, error: null }))

    await expect(post()).resolves.toEqual({ threadId: 'thread-1', message })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('create_forum_post', {
      p_channel_id: 'forum-1',
      p_title: 'Export help',
      p_tag_ids: ['tag-1'],
      p_message: expect.objectContaining({ encrypted: false, content: [{ type: 'text', text: 'Where is the export button' }] }),
    })
  })

  it('throws the AutoMod rejection of a blocked post, with its notice', async () => {
    const blocked = { rule_type: 'keyword', rule_name: 'Words', message: 'Keep it clean.', timeout_until: null }
    rpc.mockReturnValue(Promise.resolve({ data: { thread_id: null, message: null, blocked }, error: null }))

    await expect(post()).rejects.toMatchObject({ code: 'AUTOMOD_BLOCKED', message: 'Keep it clean.', details: blocked })
  })

  it('throws the rejection of a blocked post that carries no notice', async () => {
    rpc.mockReturnValue(Promise.resolve({ data: { thread_id: null, message: null, blocked: {} }, error: null }))

    await expect(post()).rejects.toMatchObject({ code: 'AUTOMOD_BLOCKED', message: 'blocked', details: null })
  })

  it('throws a database error as it is', async () => {
    const error = { code: 'P0001', message: 'SLOWMODE_ACTIVE:42' }
    rpc.mockReturnValue(Promise.resolve({ data: null, error }))

    await expect(post()).rejects.toBe(error)
  })
})
