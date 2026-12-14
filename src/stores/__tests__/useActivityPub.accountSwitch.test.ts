/**
 * A feed read begun for the signed-out account writes nothing once resetUserRelationshipState has
 * run: its posts never reach the next account's feed or timeline cache, and the next account's
 * own load is not held behind the first one's loading flag.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('@/services/userDataService', () => ({
  userDataService: { getCurrentUser: () => ({ id: 'me' }) },
}))
vi.mock('@/stores/postReactions', () => ({ usePostReactionsStore: () => ({ fetchMultiplePostReactions: async () => {} }) }))
vi.mock('@/services/AuthContextService', () => ({
  authContextService: {
    getCurrentContext: async () => ({ isAuthenticated: true, authUser: { id: 'auth-me' }, profileId: 'me' }),
    getCurrentProfileId: async () => 'me',
  },
}))

import { useActivityPubStore } from '@/stores/useActivityPub'
import { activityPubService } from '@/services/activityPubService'

const post = (id: string) => ({ id, author_id: 'them', created_at: new Date(Date.UTC(2026, 0, 1)).toISOString() }) as any
const ids = (posts: Array<{ id: string }>) => posts.map((p) => p.id)

function held() {
  let answer: (value: unknown) => void = () => {}
  const promise = new Promise((resolve) => { answer = resolve })
  return { promise, answer }
}

function setup() {
  const store = useActivityPubStore()
  vi.spyOn(store, 'enrichFeedPosts').mockImplementation(() => {})
  vi.spyOn(store, 'saveTimelineToCache').mockImplementation(() => {})
  vi.spyOn(store, 'batchFetchReblogInteractions').mockImplementation(async (posts: any) => posts)
  vi.spyOn(store, 'ensureAuthorProfilesCached').mockImplementation(async () => {})
  vi.spyOn(store, 'batchFetchRemoteReactions').mockImplementation(async () => {})
  const page = vi.spyOn(activityPubService, 'getUserTimeline')
  return { store, page }
}

describe('useActivityPub feeds across an account switch', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  it('drops the first account\'s home page and lets the next account load its own', async () => {
    const { store, page } = setup()
    const first = held()
    page.mockReturnValueOnce(first.promise as any)
    const loadingFirst = store.loadHomeFeed()
    await vi.waitFor(() => expect(page).toHaveBeenCalledTimes(1))

    store.clearTimelineCache()
    store.resetUserRelationshipState()
    expect(store.loadingFeeds.home).toBe(false)

    page.mockResolvedValueOnce({ posts: [post('b-home')], fullPage: false } as any)
    await store.loadHomeFeed()
    expect(ids(store.homeFeed.posts)).toEqual(['b-home'])

    first.answer({ posts: [post('a-home')], fullPage: true })
    await loadingFirst
    expect(ids(store.homeFeed.posts)).toEqual(['b-home'])
    expect(store.loadingFeeds.home).toBe(false)
    expect(store.saveTimelineToCache).toHaveBeenCalledTimes(1)
  })

  it('drops a background refresh of the first account\'s home feed', async () => {
    const { store, page } = setup()
    const first = held()
    page.mockReturnValueOnce(first.promise as any)
    const refreshing = store.refreshHomeFeedInBackground()
    await vi.waitFor(() => expect(page).toHaveBeenCalledTimes(1))

    store.clearTimelineCache()
    store.resetUserRelationshipState()
    first.answer({ posts: [post('a-home')], fullPage: true })
    await refreshing
    expect(store.homeFeed.posts).toEqual([])
    expect(store.loadingFeeds.home).toBe(false)
    expect(store.saveTimelineToCache).not.toHaveBeenCalled()
  })

  it('drops the first account\'s local page', async () => {
    const { store, page } = setup()
    const first = held()
    page.mockReturnValueOnce(first.promise as any)
    const loading = store.loadLocalFeed()
    await vi.waitFor(() => expect(page).toHaveBeenCalledTimes(1))
    store.resetUserRelationshipState()
    first.answer({ posts: [post('a-local')], fullPage: true })
    await loading
    expect(store.localFeed.posts).toEqual([])
  })
})
