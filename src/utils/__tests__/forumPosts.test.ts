/**
 * State and order of a forum's posts on the client, as list_forum_posts decides them
 * (20261203100002_forum_bot_posts.sql).
 */

import { describe, expect, it } from 'vitest'
import { comparePosts, isPostClosed, isPostUnread, laterOf, mergeFirstPage, postSortTime, splitPosts } from '../forumPosts'

const post = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  created_at: '2026-12-01T00:00:00Z',
  last_message_at: null as string | null,
  archived: false,
  auto_archived: false,
  pinned: false,
  ...extra,
})

describe('isPostClosed', () => {
  it('is false for an open post', () => {
    expect(isPostClosed({ archived: false, auto_archived: false })).toBe(false)
  })

  it('is false for a post the idle sweep archived', () => {
    expect(isPostClosed({ archived: true, auto_archived: true })).toBe(false)
  })

  it('is true for a post a person archived', () => {
    expect(isPostClosed({ archived: true, auto_archived: false })).toBe(true)
    // A row of an instance before 1.9.10 carries no auto_archived.
    expect(isPostClosed({ archived: true })).toBe(true)
  })
})

describe('isPostUnread', () => {
  it('compares the last message with the marker', () => {
    expect(isPostUnread('2026-12-02T10:00:01Z', '2026-12-02T10:00:00Z')).toBe(true)
    expect(isPostUnread('2026-12-02T10:00:00Z', '2026-12-02T10:00:00Z')).toBe(false)
    expect(isPostUnread('2026-12-02T09:00:00Z', '2026-12-02T10:00:00Z')).toBe(false)
  })

  it('compares instants, not strings', () => {
    expect(isPostUnread('2026-12-02T10:00:00.5+00:00', '2026-12-02T19:00:00+09:00')).toBe(true)
  })

  it('is false without a marker or without a message', () => {
    expect(isPostUnread('2026-12-02T10:00:00Z', null)).toBe(false)
    expect(isPostUnread(null, '2026-12-02T10:00:00Z')).toBe(false)
  })
})

describe('laterOf', () => {
  it('returns the later timestamp, or the only one', () => {
    expect(laterOf('2026-12-02T10:00:00Z', '2026-12-02T11:00:00Z')).toBe('2026-12-02T11:00:00Z')
    expect(laterOf('2026-12-02T12:00:00Z', '2026-12-02T11:00:00Z')).toBe('2026-12-02T12:00:00Z')
    expect(laterOf(null, '2026-12-02T11:00:00Z')).toBe('2026-12-02T11:00:00Z')
    expect(laterOf('2026-12-02T11:00:00Z', undefined)).toBe('2026-12-02T11:00:00Z')
    expect(laterOf(null, undefined)).toBeNull()
  })
})

describe('order', () => {
  const a = post('a', { created_at: '2026-12-01T00:00:00Z', last_message_at: '2026-12-05T00:00:00Z' })
  const b = post('b', { created_at: '2026-12-03T00:00:00Z' })
  const c = post('c', { created_at: '2026-12-02T00:00:00Z', last_message_at: '2026-12-04T00:00:00Z', pinned: true })

  it('sorts activity by the later of the last message and the creation', () => {
    expect(postSortTime(b, 'activity')).toBe(Date.parse('2026-12-03T00:00:00Z'))
    expect([a, b, c].sort(comparePosts('activity', false)).map((p) => p.id)).toEqual(['a', 'c', 'b'])
  })

  it('sorts creation by the creation', () => {
    expect([a, b, c].sort(comparePosts('creation', false)).map((p) => p.id)).toEqual(['b', 'c', 'a'])
  })

  it('puts the pinned post first when asked', () => {
    expect([a, b, c].sort(comparePosts('activity', true)).map((p) => p.id)).toEqual(['c', 'a', 'b'])
  })

  it('breaks a tie by id, descending', () => {
    const x = post('x')
    const y = post('y')
    expect([x, y].sort(comparePosts('activity', false)).map((p) => p.id)).toEqual(['y', 'x'])
  })
})

describe('splitPosts', () => {
  it('keeps an idle-archived post among the open ones, in order', () => {
    const rows = [
      post('fresh', { last_message_at: '2026-12-10T00:00:00Z' }),
      post('idle', { last_message_at: '2026-12-05T00:00:00Z', archived: true, auto_archived: true }),
      post('closed', { last_message_at: '2026-12-08T00:00:00Z', archived: true }),
    ]
    const { open, closed } = splitPosts(rows, 'activity')
    expect(open.map((p) => p.id)).toEqual(['fresh', 'idle'])
    expect(closed.map((p) => p.id)).toEqual(['closed'])
  })

  it('lists the pinned post first among the open ones whatever its state', () => {
    const rows = [
      post('fresh', { last_message_at: '2026-12-10T00:00:00Z' }),
      post('pinned', { last_message_at: '2026-12-02T00:00:00Z', archived: true, pinned: true }),
    ]
    const { open, closed } = splitPosts(rows, 'activity')
    expect(open.map((p) => p.id)).toEqual(['pinned', 'fresh'])
    expect(closed).toEqual([])
  })

  it('takes a row held by both loaded lists once', () => {
    const row = post('twice', { archived: true })
    const { open, closed } = splitPosts([row, { ...row }], 'activity')
    expect(open).toEqual([])
    expect(closed.map((p) => p.id)).toEqual(['twice'])
  })
})

describe('mergeFirstPage', () => {
  it('puts new rows in front and keeps the last loaded row last', () => {
    const loaded = [{ id: 'p1', n: 1 }, { id: 'p2', n: 1 }, { id: 'p3', n: 1 }]
    const fresh = [{ id: 'new', n: 2 }, { id: 'p1', n: 2 }, { id: 'p2', n: 2 }]
    expect(mergeFirstPage(loaded, fresh)).toEqual([
      { id: 'new', n: 2 }, { id: 'p1', n: 2 }, { id: 'p2', n: 2 }, { id: 'p3', n: 1 },
    ])
  })

  it('is the fresh page when nothing was loaded', () => {
    expect(mergeFirstPage([], [{ id: 'a' }])).toEqual([{ id: 'a' }])
  })
})
