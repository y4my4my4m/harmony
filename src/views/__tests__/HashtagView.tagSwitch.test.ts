/**
 * HashtagView.vue across a tag change: the list and the use counts are the newest tag's,
 * whichever read answers last.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { shallowMount, type VueWrapper } from '@vue/test-utils'

const trending = vi.hoisted(() => ({
  getPostsByHashtag: vi.fn(),
  getHashtagStats: vi.fn(),
}))
vi.mock('@/services/TrendingService', () => ({ trendingService: trending }))
vi.mock('@/services/activityPubService', () => ({ activityPubService: { loadPostWithAuthor: vi.fn() } }))
vi.mock('@/composables/useFeedRealtime', () => ({ useFeedRealtime: vi.fn() }))
vi.mock('@/composables/usePostInteractions', () => ({ usePostInteractions: () => ({}) }))
vi.mock('@/stores/useActivityPub', () => ({ useActivityPubStore: () => ({}) }))
vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key) }),
}))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))

const stub = vi.hoisted(() => (name: string) => ({
  default: { name, props: ['posts', 'hasMore', 'isLoading', 'title', 'subtitle'], render: () => null },
}))
vi.mock('@/components/common/PostsContainer.vue', () => stub('PostsContainer'))
vi.mock('@/components/common/ViewHeader.vue', () => stub('ViewHeader'))

import HashtagView from '../HashtagView.vue'

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

let wrapper: VueWrapper | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.clearAllMocks()
})

describe('HashtagView tag change', () => {
  it('lists the newest tag posts and counts when the earlier tag answers last', async () => {
    const oldPosts = deferred<unknown>()
    const oldStats = deferred<unknown>()
    trending.getPostsByHashtag.mockImplementation((tag: string) => tag === 'old'
      ? oldPosts.promise
      : Promise.resolve({ posts: [{ id: 'new-1', content: [] }], hasMore: false, cursor: null }))
    trending.getHashtagStats.mockImplementation((tag: string) => tag === 'old'
      ? oldStats.promise
      : Promise.resolve({ total_uses: 7 }))

    wrapper = shallowMount(HashtagView, { props: { hashtag: 'old' } })
    await settle()
    await wrapper.setProps({ hashtag: 'new' })
    await settle()
    oldPosts.resolve({ posts: [{ id: 'old-1', content: [] }], hasMore: true, cursor: 'c' })
    oldStats.resolve({ total_uses: 900 })
    await settle()

    const container = wrapper.getComponent({ name: 'PostsContainer' })
    expect((container.props('posts') as Array<{ id: string }>).map((p) => p.id)).toEqual(['new-1'])
    expect(container.props('isLoading')).toBe(false)
    expect(wrapper.getComponent({ name: 'ViewHeader' }).props('subtitle')).toBe('activitypub.postsCountLabel:{"count":7}')
  })
})
