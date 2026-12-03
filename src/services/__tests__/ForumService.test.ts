/**
 * Forum RPC refusals reach the client as codes the UI translates (forum.errors.*), and the forum
 * channel type is 15.
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@/supabase', () => ({ supabase: {} }))
vi.mock('@/services/AuthContextService', () => ({ authContextService: {} }))
vi.mock('@/services/ThreadService', () => ({ threadService: {} }))
vi.mock('@/services/core/channelMessageEncryption', () => ({}))
vi.mock('@/services/core/messageLimits', () => ({}))
vi.mock('@/services/AutoModService', () => ({}))

import { FORUM_CHANNEL_TYPE, forumErrorCode, isForumChannel } from '../ForumService'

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
