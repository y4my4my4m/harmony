/**
 * UserProfileView.vue across a handle change: the newest handle's profile is the one shown,
 * whichever lookup answers last, and a remote account's outbox address is its own.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { shallowMount, type VueWrapper } from '@vue/test-utils'

const service = vi.hoisted(() => ({
  getUserByHandle: vi.fn(),
  refreshRemoteProfile: vi.fn(async () => null),
  getUserPosts: vi.fn(async () => []),
  countProfileMedia: vi.fn(async () => 0),
  getFollowing: vi.fn(async () => []),
  getFollowers: vi.fn(async () => []),
}))
vi.mock('@/services/activityPubService', () => ({ activityPubService: service }))
vi.mock('@/services', () => ({
  services: {
    posts: { getPinnedPosts: vi.fn(async () => []) },
    interactions: { getUserRelationships: vi.fn(async () => ({})) },
  },
}))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key, locale: { value: 'en' } }),
}))
vi.mock('@/i18n', () => ({ i18n: { global: { t: (key: string) => key } } }))
vi.mock('vue-router', () => ({
  useRoute: () => ({ params: {}, path: '/social/profile' }),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('pinia', async (importOriginal) => ({
  ...(await importOriginal<typeof import('pinia')>()),
  storeToRefs: (store: any) => store,
}))
vi.mock('@/stores/useActivityPub', async () => {
  const { ref } = await import('vue')
  const store = {
    blockedUsers: ref(new Set<string>()),
    mutedUsers: ref(new Set<string>()),
    isFollowing: () => false,
    initialize: vi.fn(async () => {}),
    batchFetchRemoteReactions: vi.fn(),
  }
  return { useActivityPubStore: () => store }
})
vi.mock('@/stores/postReactions', () => ({ usePostReactionsStore: () => ({ fetchMultiplePostReactions: vi.fn() }) }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: { user: { id: 'me' } } }) }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({}) }))
vi.mock('@/composables/useUserData', async () => {
  const { ref } = await import('vue')
  return { useUserData: () => ({ getUserBannerUrl: () => ref(null) }) }
})
vi.mock('@/composables/useFeedRealtime', () => ({ useFeedRealtime: vi.fn() }))
vi.mock('@/composables/useMovedAccount', async () => {
  const { ref } = await import('vue')
  return { useMovedAccount: () => ({ movedTo: ref(null), isMoved: ref(false) }) }
})

const stub = vi.hoisted(() => (name: string) => ({ default: { name, props: ['outboxUrl', 'authorId'], render: () => null } }))
vi.mock('@/components/activitypub/MonyPost.vue', () => stub('MonyPost'))
vi.mock('@/components/common/PostsContainer.vue', () => stub('PostsContainer'))
vi.mock('@/components/activitypub/ProfileMediaGrid.vue', () => stub('ProfileMediaGrid'))
vi.mock('@/components/common/ProfileCard.vue', () => stub('ProfileCard'))
vi.mock('@/components/UserProfileModal.vue', () => stub('UserProfileModal'))
vi.mock('@/components/moderation/ReportModal.vue', () => stub('ReportModal'))
vi.mock('@/components/activitypub/MonyContent.vue', () => stub('MonyContent'))
vi.mock('@/components/common/BannerImage.vue', () => stub('BannerImage'))

import UserProfileView from '../UserProfileView.vue'

const account = (username: string, domain: string, extra: Record<string, unknown> = {}) => ({
  id: `${username}-id`,
  username,
  domain,
  handle: `@${username}@${domain}`,
  display_name: username,
  is_local: false,
  posts_count: 0,
  followers_count: 0,
  following_count: 0,
  created_at: '2020-01-01T00:00:00Z',
  ...extra,
})

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

let wrapper: VueWrapper | null = null

const mountView = (profileHandle: string) => {
  wrapper = shallowMount(UserProfileView, {
    props: { profileHandle },
    global: { stubs: { teleport: true, RouterLink: true }, directives: { clickOutside: {} } },
  })
  return wrapper
}

const shownHandle = (w: VueWrapper) => w.findAll('[data-testid="profile-handle"]').map((el) => el.text())

beforeEach(() => {
  service.getUserByHandle.mockReset()
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.clearAllMocks()
})

describe('UserProfileView handle change', () => {
  it('keeps the newest handle when the earlier lookup answers last', async () => {
    const alice = deferred<unknown>()
    service.getUserByHandle.mockImplementation((handle: string) =>
      handle.startsWith('alice') ? alice.promise : Promise.resolve(account('bob', 'near.example')))
    const view = mountView('alice@far.example')
    await settle()
    await view.setProps({ profileHandle: 'bob@near.example' })
    await settle()
    expect(shownHandle(view)).toEqual(['@bob@near.example'])

    alice.resolve(account('alice', 'far.example'))
    await settle()
    expect(shownHandle(view)).toEqual(['@bob@near.example'])
    expect(service.getFollowers).toHaveBeenCalledTimes(1)
    expect(service.getFollowers).toHaveBeenCalledWith('bob-id', expect.anything())
  })

  it('does not carry the previous account outbox to an account without one', async () => {
    service.getUserByHandle.mockImplementation((handle: string) => Promise.resolve(handle.startsWith('alice')
      ? account('alice', 'far.example', { outbox_url: 'https://far.example/users/alice/outbox' })
      : account('bob', 'near.example')))
    const view = mountView('alice@far.example')
    await settle()
    await view.get('[data-testid="profile-tab-media"]').trigger('click')
    expect(view.getComponent({ name: 'ProfileMediaGrid' }).props('outboxUrl')).toBe('https://far.example/users/alice/outbox')

    await view.setProps({ profileHandle: 'bob@near.example' })
    await settle()
    await view.get('[data-testid="profile-tab-media"]').trigger('click')
    expect(shownHandle(view)).toEqual(['@bob@near.example'])
    expect(view.getComponent({ name: 'ProfileMediaGrid' }).props('outboxUrl')).toBeNull()
  })
})
