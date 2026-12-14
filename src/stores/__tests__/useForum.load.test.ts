/**
 * Reads of a forum's settings and tags in the forum store: the newest read of a forum writes its
 * entry, and a read started while another runs joins the newest.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const service = vi.hoisted(() => ({ getForum: vi.fn(), markPostRead: vi.fn() }))

vi.mock('@/services/ForumService', () => ({
  forumService: service,
  DEFAULT_FORUM_SETTINGS: {},
}))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))

import { useForumStore } from '@/stores/useForum'

type Read = { settings: { channel_id: string; require_tag: boolean }; tags: Array<{ id: string }> }

const answer = (tag: string): Read => ({ settings: { channel_id: 'f', require_tag: false }, tags: [{ id: tag }] })

/** getForum calls in order, each answered by hand. */
function heldReads() {
  const pending: Array<{ resolve: (read: Read) => void; reject: (error: Error) => void }> = []
  service.getForum.mockImplementation(() => new Promise<Read>((resolve, reject) => { pending.push({ resolve, reject }) }))
  return pending
}

describe('forum store load', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    service.getForum.mockReset()
  })

  it('keeps the newest forced read when an earlier one answers last', async () => {
    const store = useForumStore()
    const reads = heldReads()
    const first = store.load('f', true)
    const second = store.load('f', true)
    expect(reads).toHaveLength(2)

    reads[1].resolve(answer('new'))
    expect(await second).toBe(true)
    reads[0].resolve(answer('old'))
    expect(await first).toBe(true)

    expect(store.tagsOf('f').map((tag) => tag.id)).toEqual(['new'])
    expect(service.getForum).toHaveBeenCalledTimes(2)
  })

  it('joins the newest read when an earlier one fails first', async () => {
    const store = useForumStore()
    const reads = heldReads()
    const first = store.load('f', true)
    const second = store.load('f', true)

    reads[0].reject(new Error('offline'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const joined = store.load('f')
    expect(service.getForum).toHaveBeenCalledTimes(2)

    reads[1].resolve(answer('new'))
    expect(await Promise.all([first, second, joined])).toEqual([true, true, true])
    expect(store.tagsOf('f').map((tag) => tag.id)).toEqual(['new'])
    expect(service.getForum).toHaveBeenCalledTimes(2)
  })

  it('answers false when the newest read fails and no read wrote the entry', async () => {
    const store = useForumStore()
    const reads = heldReads()
    const loading = store.load('g')
    reads[0].reject(new Error('offline'))
    expect(await loading).toBe(false)
    expect(store.isLoaded('g')).toBe(false)
  })
})
