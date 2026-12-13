/**
 * The client's idle rule, as auto_archive_threads() (20261212100003_forum_idle_unread.sql): idle
 * counts from the later of the last message and the last state change.
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@/services/ThreadService', () => ({ threadService: {} }))

import { isThreadExpired, type StoredThread } from '@/stores/useThreads'

const NOW = Date.parse('2026-12-10T12:00:00Z')

const thread = (extra: Partial<StoredThread>): StoredThread => ({
  id: 't',
  channel_id: 'c',
  parent_message_id: 'p',
  name: 't',
  created_by: 'u',
  created_at: '2026-12-01T00:00:00Z',
  archived: false,
  locked: false,
  auto_archive_duration: 1440,
  message_count: 1,
  member_count: 1,
  ...extra,
} as StoredThread)

describe('isThreadExpired', () => {
  it('expires a thread whose last message is past the window', () => {
    expect(isThreadExpired(thread({ last_message_at: '2026-12-08T00:00:00Z' }), NOW)).toBe(true)
    expect(isThreadExpired(thread({ last_message_at: '2026-12-10T00:00:00Z' }), NOW)).toBe(false)
  })

  it('gives a reopened thread a full window', () => {
    const reopened = thread({ last_message_at: '2026-12-01T00:00:00Z', state_changed_at: '2026-12-10T11:00:00Z' })
    expect(isThreadExpired(reopened, NOW)).toBe(false)
    expect(isThreadExpired(reopened, NOW + 24 * 3_600_000)).toBe(true)
  })

  it('reads a row without state_changed_at by its last message', () => {
    expect(isThreadExpired(thread({ last_message_at: '2026-12-08T00:00:00Z', state_changed_at: null }), NOW)).toBe(true)
  })

  it('never expires a thread without a message', () => {
    expect(isThreadExpired(thread({ state_changed_at: '2026-12-01T00:00:00Z' }), NOW)).toBe(false)
  })
})
