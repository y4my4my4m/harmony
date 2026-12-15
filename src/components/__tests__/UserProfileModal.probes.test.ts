/**
 * UserProfileModal.vue reads made per open (server roles, the remote instance probe) belong to
 * the account shown: a read of a previous account that lands late is dropped, and a switch
 * starts its own read. A profile colour reaches style only as a colour value.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import en from '@/locales/en.json'

const { state, roleReads } = vi.hoisted(() => ({
  state: { path: '/social/home', serverId: null as string | null, colour: null as string | null },
  roleReads: new Map<string, (roles: unknown[]) => void>(),
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ get path() { return state.path }, params: {} }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }))
vi.mock('@/stores/useActivityPub', () => ({
  useActivityPubStore: () => ({
    blockedUsers: new Set<string>(),
    mutedUsers: new Set<string>(),
    followsLoaded: true,
    isFollowing: () => false,
    isBlocked: () => false,
    isMuted: () => false,
    loadFollowedUsers: vi.fn(),
    loadBlockingData: vi.fn(),
  }),
}))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({
    get currentServerId() { return state.serverId },
    currentServer: { is_local_server: true },
    servers: [],
  }),
}))
vi.mock('@/stores/useRolePicker', () => ({ useRolePickerStore: () => ({ openModal: vi.fn() }) }))
vi.mock('@/stores/useServerRoles', () => ({ useServerRolesStore: () => ({ rolesByServer: new Map() }) }))
vi.mock('@/services/InteractionService', () => ({
  interactionService: { getUserRelationships: vi.fn(async () => ({})) },
}))
vi.mock('@/services/RoleService', () => ({
  roleService: {
    getUserRoles: vi.fn((userId: string) => new Promise((resolve) => roleReads.set(userId, resolve))),
    hasPermission: vi.fn(async () => false),
  },
  Permission: {},
}))
vi.mock('@/services/AuthContextService', () => ({ authContextService: { getCurrentProfileId: async () => 'me' } }))
vi.mock('@/services/activityPubService', () => ({ activityPubService: { refreshRemoteProfile: vi.fn(async () => null) } }))
vi.mock('@/composables/useLayoutState', async () => {
  const { ref } = await import('vue')
  return { useLayoutState: () => ({ closeMobileSidebars: vi.fn(), isMobile: ref(false) }) }
})
vi.mock('@/composables/useMovedAccount', async () => {
  const { ref } = await import('vue')
  return { useMovedAccount: () => ({ movedTo: ref(null), isMoved: ref(false) }) }
})
vi.mock('@/composables/useUserData', async () => {
  const { ref, computed } = await import('vue')
  const none = () => ref(null)
  return {
    DEFAULT_USER_COLOR: 'var(--text-primary)',
    useUserData: () => ({
      getUser: none,
      getUserProfile: none,
      getUserStatusText: () => ref('Offline'),
      getUserDisplayName: none,
      getUserAvatarUrl: none,
      getUserColor: () => computed(() => state.colour ?? 'var(--text-primary)'),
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
vi.mock('@/stores/useInstanceSettings', () => ({ useInstanceSettingsStore: () => ({ canFollowRemoteUsers: true }) }))
import UserProfileModal from '../UserProfileModal.vue'

function pendingQuery() {
  const chain: any = {
    select: () => chain,
    eq: () => chain,
    in: () => chain,
    maybeSingle: () => new Promise(() => {}),
    then: (resolve: any) => resolve({ data: [], error: null }),
  }
  return chain
}

const remote = (name: string, domain: string) => ({
  id: `${name}-id`, username: name, domain, handle: `@${name}@${domain}`, is_local: false,
  federated_id: `https://${domain}/users/${name}`,
})

let probes: Map<string, (software: string) => void>
let wrapper: VueWrapper | null = null

const open = (user: Record<string, unknown>) => {
  wrapper = mount(UserProfileModal, {
    props: { show: true, user: user as any },
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })],
      directives: { 'click-outside': {} },
    },
  })
  return wrapper
}

beforeEach(() => {
  vi.clearAllMocks()
  state.path = '/social/home'
  state.serverId = null
  state.colour = null
  roleReads.clear()
  probes = new Map()
  ;(supabase.from as any).mockImplementation(() => pendingQuery())
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const domain = new URL(url, 'https://here.test').searchParams.get('domain')!
    return new Promise((resolve) => probes.set(domain, (software) =>
      resolve(new Response(JSON.stringify({ software }), { status: 200 }))))
  }))
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.unstubAllGlobals()
})

describe('UserProfileModal reads per account', () => {
  it('probes the instance of the account switched to and drops the previous answer', async () => {
    const card = open(remote('ann', 'one.example'))
    await flushPromises()
    expect([...probes.keys()]).toEqual(['one.example'])

    await card.setProps({ user: remote('bob', 'two.example') as any })
    await flushPromises()
    expect([...probes.keys()]).toEqual(['one.example', 'two.example'])
    probes.get('two.example')!('Mastodon')
    await flushPromises()
    probes.get('one.example')!('Misskey')
    await flushPromises()
    expect(card.findAll('.instance-badge').map((b) => b.text())).toEqual(['Mastodon'])
  })

  it('shows the roles of the account switched to, not those of the previous one', async () => {
    state.path = '/chat/s1/c1'
    state.serverId = 's1'
    const card = open({ id: 'local-a', username: 'ann', is_local: true })
    await flushPromises()
    await card.setProps({ user: { id: 'local-b', username: 'bob', is_local: true } as any })
    await flushPromises()
    expect([...roleReads.keys()]).toEqual(['local-a', 'local-b'])

    roleReads.get('local-b')!([{ id: 'r-b', name: 'Bobs', color: '#00ff00', is_default: false }])
    await flushPromises()
    roleReads.get('local-a')!([{ id: 'r-a', name: 'Anns', color: '#ff0000', is_default: false }])
    await flushPromises()
    expect(card.findAll('.role-badge').map((b) => b.text())).toEqual(['Bobs'])
  })

  it('paints the banner with a colour value and never with url() or another function', async () => {
    state.colour = 'url(https://attacker.example/pixel.png)'
    let card = open({ id: 'local-c', username: 'cat', is_local: true })
    await flushPromises()
    expect(card.get('.profile-banner').attributes('style') ?? '').not.toContain('url(')
    card.unmount()

    state.colour = '#12ab34'
    card = open({ id: 'local-d', username: 'dot', is_local: true })
    await flushPromises()
    expect(card.get('.profile-banner').attributes('style')).toContain('#12ab34')
  })
})
