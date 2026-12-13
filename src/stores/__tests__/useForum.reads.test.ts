/**
 * Read markers of forum posts in the forum store: thread_read_state rows as list_forum_posts,
 * mark_thread_as_read and the thread:read user event deliver them.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const service = vi.hoisted(() => ({ markPostRead: vi.fn(), getForum: vi.fn() }))
const profile = vi.hoisted(() => ({ profileId: 'me' as string | undefined }))

vi.mock('@/services/ForumService', () => ({
  forumService: service,
  DEFAULT_FORUM_SETTINGS: {},
}))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => profile }))

import { useForumStore } from '@/stores/useForum'

describe('forum store read markers', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    service.markPostRead.mockReset()
    profile.profileId = 'me'
  })

  it('takes the markers of listed posts', () => {
    const store = useForumStore()
    store.primeReads([
      { id: 'a', last_read_at: '2026-12-02T10:00:00Z' },
      { id: 'b', last_read_at: null },
    ])
    expect(store.readAt).toEqual({ a: '2026-12-02T10:00:00Z' })
  })

  it('moves a marker forward only', () => {
    const store = useForumStore()
    store.setRead('a', '2026-12-02T10:00:00Z')
    store.setRead('a', '2026-12-02T09:00:00Z')
    expect(store.readAt.a).toBe('2026-12-02T10:00:00Z')
    store.setRead('a', '2026-12-02T11:00:00Z')
    expect(store.readAt.a).toBe('2026-12-02T11:00:00Z')
  })

  it('marks a post read with its last message until the server answers', async () => {
    const store = useForumStore()
    let answer!: (at: string) => void
    service.markPostRead.mockReturnValue(new Promise<string>((resolve) => { answer = resolve }))

    const marking = store.markPostRead('a', '2026-12-02T10:00:00Z')
    expect(store.readAt.a).toBe('2026-12-02T10:00:00Z')
    expect(service.markPostRead).toHaveBeenCalledWith('a')

    answer('2026-12-02T10:00:05Z')
    await marking
    expect(store.readAt.a).toBe('2026-12-02T10:00:05Z')
  })

  it('keeps the local marker when the write fails', async () => {
    const store = useForumStore()
    service.markPostRead.mockRejectedValue(new Error('offline'))
    await store.markPostRead('a', '2026-12-02T10:00:00Z')
    expect(store.readAt.a).toBe('2026-12-02T10:00:00Z')
  })

  it('applies a read of another session', () => {
    const store = useForumStore()
    store.applyRead({ thread_id: 'a', last_read_at: '2026-12-02T10:00:00Z' })
    store.applyRead({ thread_id: 'b' })
    store.applyRead(null)
    expect(store.readAt).toEqual({ a: '2026-12-02T10:00:00Z' })
  })

  it('drops the markers of the account that signed out', () => {
    const store = useForumStore()
    store.setRead('a', '2026-12-02T10:00:00Z')
    profile.profileId = 'someone-else'
    store.setRead('b', '2026-12-02T08:00:00Z')
    expect(store.readAt).toEqual({ b: '2026-12-02T08:00:00Z' })
  })
})
