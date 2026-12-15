/**
 * UserProfileModal.vue Message button: a local account, or a remote one while this instance
 * federates outbound. Never for a blocked account or a remote account that moved.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const { store, relationships, profileRow, flags } = vi.hoisted(() => ({
  flags: { outbound: true, moved: false, blocked: false },
  store: {
    blockedUsers: new Set<string>(),
    mutedUsers: new Set<string>(),
    followsLoaded: true,
    isFollowing: (_id: string) => false,
    isBlocked: (_id: string) => flags.blocked,
    isMuted: (_id: string) => false,
    followUser: vi.fn(),
    unfollowUser: vi.fn(),
    loadFollowedUsers: vi.fn(),
    loadBlockingData: vi.fn(),
  },
  relationships: vi.fn(),
  profileRow: { current: { message_count: 0, voice_minutes: 0, manually_approves_followers: true } as Record<string, unknown> },
}))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ path: '/social/home', params: {} }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }))
vi.mock('@/stores/useActivityPub', () => ({ useActivityPubStore: () => store }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ currentServerId: null, servers: [] }),
}))
vi.mock('@/stores/useRolePicker', () => ({ useRolePickerStore: () => ({ openModal: vi.fn() }) }))
vi.mock('@/stores/useServerRoles', () => ({ useServerRolesStore: () => ({ rolesByServer: new Map() }) }))
vi.mock('@/services/InteractionService', () => ({
  interactionService: { getUserRelationships: relationships },
}))
vi.mock('@/services/RoleService', () => ({
  roleService: { getUserRoles: vi.fn(async () => []), hasPermission: vi.fn(async () => false) },
  Permission: {},
}))
vi.mock('@/services/activityPubService', () => ({ activityPubService: { refreshRemoteProfile: vi.fn(async () => null) } }))
vi.mock('@/composables/useLayoutState', async () => {
  const { ref } = await import('vue')
  return { useLayoutState: () => ({ closeMobileSidebars: vi.fn(), isMobile: ref(false) }) }
})
vi.mock('@/composables/useMovedAccount', async () => {
  const { ref } = await import('vue')
  return { useMovedAccount: () => ({ movedTo: ref(null), isMoved: ref(flags.moved) }) }
})
vi.mock('@/composables/useUserData', async () => {
  const { ref } = await import('vue')
  const none = () => ref(null)
  return {
    DEFAULT_USER_COLOR: 'var(--text-primary)',
    useUserData: () => ({
      getUser: none,
      getUserProfile: none,
      getUserStatusText: () => ref('Offline'),
      getUserDisplayName: none,
      getUserAvatarUrl: none,
      getUserColor: none,
      getUserBannerUrl: none,
      getUserCustomStatus: none,
      subscribeToProfilePresence: vi.fn(async () => 'ctx'),
      unsubscribeFromProfilePresence: vi.fn(async () => {}),
      getPresenceAwareStatus: () => ref('offline'),
      isOnPhone: () => ref(false),
      getCurrentUser: ref({ id: 'me' }),
    }),
  }
})

async function stub(name: string, slot = false) {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      name,
      props: ['show'],
      setup: (props, { slots }) => () =>
        slot ? (props.show ? h('div', slots.default?.()) : null) : h('span'),
    }),
  }
}
vi.mock('@/components/common/BaseModal.vue', () => stub('BaseModal', true))
vi.mock('@/components/common/Icon.vue', () => stub('Icon'))
vi.mock('@/components/common/Avatar.vue', () => stub('Avatar'))
vi.mock('@/components/common/BannerImage.vue', () => stub('BannerImage'))
vi.mock('@/components/common/SupporterBadge.vue', () => stub('SupporterBadge'))
vi.mock('@/components/DisplayName.vue', () => stub('DisplayName'))
vi.mock('@/components/moderation/KickBanModal.vue', () => stub('KickBanModal'))
vi.mock('@/components/messages/BridgeSourceBadge.vue', () => stub('BridgeSourceBadge'))
vi.mock('@/components/activitypub/MovedAccountNotice.vue', () => stub('MovedAccountNotice'))

import { supabase } from '@/supabase'
vi.mock('@/stores/useInstanceSettings', () => ({ useInstanceSettingsStore: () => ({ get canFollowRemoteUsers() { return flags.outbound } }) }))
import UserProfileModal from '../UserProfileModal.vue'

const TARGET = { id: 'target', username: 'locky', display_name: 'Locky', is_local: true }

function profilesQuery() {
  const chain: any = {
    select: () => chain,
    eq: () => chain,
    in: () => chain,
    maybeSingle: async () => ({ data: profileRow.current, error: null }),
    single: async () => ({ data: profileRow.current, error: null }),
    then: (resolve: any) => resolve({ data: [], error: null }),
  }
  return chain
}

const open = (user: Record<string, unknown> = TARGET) =>
  mount(UserProfileModal, {
    props: { show: true, user: user as any },
    global: { directives: { 'click-outside': {} } },
  })

const REMOTE = {
  id: 'remote', username: 'joel', display_name: 'Joel', is_local: false,
  domain: 'chat.example.dev', handle: '@joel@chat.example.dev',
}
const messageButton = (wrapper: ReturnType<typeof mount>) => wrapper.find('[data-testid="profile-send-message"]')

beforeEach(() => {
  vi.clearAllMocks()
  ;(supabase.from as any).mockImplementation(() => profilesQuery())
  // The remote instance probe.
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))
  relationships.mockResolvedValue({})
  profileRow.current = { message_count: 0, voice_minutes: 0 }
  flags.outbound = true
  flags.moved = false
  flags.blocked = false
})

describe('UserProfileModal Message button', () => {
  it('shows for a local account and for a remote one', async () => {
    const local = open()
    await flushPromises()
    expect(messageButton(local).exists()).toBe(true)

    const remote = open(REMOTE)
    await flushPromises()
    expect(messageButton(remote).exists()).toBe(true)
  })

  it('hides for a remote account while outbound federation is off, and for one that moved', async () => {
    flags.outbound = false
    const off = open(REMOTE)
    await flushPromises()
    expect(messageButton(off).exists()).toBe(false)
    const local = open()
    await flushPromises()
    expect(messageButton(local).exists()).toBe(true)

    flags.outbound = true
    flags.moved = true
    const moved = open(REMOTE)
    await flushPromises()
    expect(messageButton(moved).exists()).toBe(false)
  })

  it('hides for a blocked account', async () => {
    flags.blocked = true
    const wrapper = open(REMOTE)
    await flushPromises()
    expect(messageButton(wrapper).exists()).toBe(false)
  })
})
