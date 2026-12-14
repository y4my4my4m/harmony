/**
 * FollowersView.vue: a tab switch while the previous tab's list loads shows the new tab's list.
 * The earlier answer, landing last, is dropped.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'

const { api } = vi.hoisted(() => ({
  api: {
    getFollowers: vi.fn(),
    getFollowing: vi.fn(),
    getFollowRequests: vi.fn(async () => []),
    getFollowRequestsCount: vi.fn(async () => 0),
  },
}))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('vue-toastification', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }))
vi.mock('@/composables/useConfirmDialog', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }))
vi.mock('@/composables/useAnnouncer', () => ({ useAnnouncer: () => ({ polite: vi.fn(), assertive: vi.fn(), announce: vi.fn() }) }))
vi.mock('@/services/activityPubService', () => ({ activityPubService: api }))
vi.mock('@/services/InteractionService', () => ({ interactionService: {} }))
vi.mock('@/stores/useActivityPub', () => ({
  useActivityPubStore: () => ({ followedUsers: new Set(['x']), loadFollowedUsers: vi.fn() }),
}))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: { user: { id: 'me' } } }) }))
vi.mock('@tanstack/vue-virtual', async () => {
  const { computed, unref } = await import('vue')
  return {
    useVirtualizer: (opts: any) => computed(() => {
      const count = unref(opts).count
      return {
        getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 100 })),
        getTotalSize: () => count * 100,
        measureElement: () => {},
      }
    }),
  }
})

async function stub(name: string) {
  const { defineComponent, h } = await import('vue')
  return { default: defineComponent({ name, props: ['user'], render: () => h('span') }) }
}
vi.mock('@/components/activitypub/UserCard.vue', () => stub('UserCard'))
vi.mock('@/components/common/Icon.vue', () => stub('Icon'))
vi.mock('@/components/common/EmptyState.vue', () => stub('EmptyState'))
vi.mock('@/components/common/LoadingSpinner.vue', () => stub('LoadingSpinner'))

import FollowersView from '../FollowersView.vue'

enableAutoUnmount(afterEach)

const person = (id: string) => ({ id, username: id, display_name: id, is_local: true, handle: `@${id}` })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('FollowersView tab switch', () => {
  it('lists the newest tab when the previous tab answers last', async () => {
    const followers = deferred<unknown[]>()
    api.getFollowers.mockReturnValueOnce(followers.promise)
    api.getFollowing.mockResolvedValue([person('followed')])
    const wrapper = mount(FollowersView, {
      props: { view: 'followers', userProfile: { followers_count: 1, following_count: 1 } },
      global: { mocks: { $t: (key: string) => key }, stubs: { 'router-link': true } },
    })
    await flushPromises()
    expect(api.getFollowers).toHaveBeenCalledTimes(1)

    await wrapper.get('[data-testid="follow-tab-following"]').trigger('click')
    await flushPromises()
    expect(api.getFollowing).toHaveBeenCalledTimes(1)

    followers.resolve([person('follower')])
    await flushPromises()
    const shown = () => wrapper.findAllComponents({ name: 'UserCard' }).map((card) => card.props('user').id)
    expect(shown()).toEqual(['followed'])
    expect(wrapper.get('[role="tabpanel"]').attributes('aria-busy')).toBe('false')
  })

  it('lists the newest tab when it answers last', async () => {
    const following = deferred<unknown[]>()
    api.getFollowers.mockResolvedValueOnce([person('follower')])
    api.getFollowing.mockReturnValueOnce(following.promise)
    const wrapper = mount(FollowersView, {
      props: { view: 'following', userProfile: { followers_count: 1, following_count: 1 } },
      global: { mocks: { $t: (key: string) => key }, stubs: { 'router-link': true } },
    })
    await flushPromises()
    await wrapper.get('[data-testid="follow-tab-followers"]').trigger('click')
    await flushPromises()
    following.resolve([person('followed')])
    await flushPromises()
    expect(wrapper.findAllComponents({ name: 'UserCard' }).map((card) => card.props('user').id)).toEqual(['follower'])
  })
})
