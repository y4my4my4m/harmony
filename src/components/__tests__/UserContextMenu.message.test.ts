/**
 * Message and Call in the member menu. Message: a local account, or a remote one while this
 * instance federates outbound; never oneself, a blocked account or a bridged person. Call: local
 * accounts only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { computed } from 'vue'

const h = vi.hoisted(() => ({
  t: (key: string, params?: Record<string, unknown>) =>
    params ? `${key} ${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(' ')}` : key,
  profile: { id: 'me', is_admin: true, is_moderator: false } as Record<string, unknown>,
  server: { id: 's1', name: 'Elsewhere', is_local_server: false } as Record<string, unknown>,
  outbound: true,
  blocked: new Set<string>(),
  remoteIds: new Set<string>(),
}))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: h.t }),
}))
vi.mock('vue-router', () => ({ useRoute: () => ({ path: '/chat/s1/c1' }) }))
vi.mock('@/services/instanceConfig', () => ({ getInstanceDomain: () => 'harmony.test' }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profile: h.profile }) }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ currentServerId: 's1', get currentServer() { return h.server } }),
}))
vi.mock('@/stores/useActivityPub', () => ({
  useActivityPubStore: () => ({
    isBlocked: (id: string) => h.blocked.has(id), isMuted: () => false, blockedUsers: new Set(['x']), mutedUsers: new Set(), loadBlockingData: vi.fn(),
  }),
}))
vi.mock('@/composables/useUserData', () => ({
  useUserData: () => ({
    getCurrentUser: computed(() => ({ id: 'me' })),
    getUserDisplayName: () => computed(() => 'Bob'),
    isUserLocal: (id: string) => computed(() => !h.remoteIds?.has(id)),
  }),
}))
vi.mock('@/services/RoleService', () => ({
  roleService: { hasPermission: vi.fn(async () => false) },
  Permission: { KICK_MEMBERS: 'KICK_MEMBERS', BAN_MEMBERS: 'BAN_MEMBERS', CREATE_INVITE: 'CREATE_INVITE' },
}))
vi.mock('@/services/AuthContextService', () => ({ authContextService: { getCurrentProfileId: vi.fn(async () => 'me') } }))
vi.mock('@/composables/useMenu', () => ({ useMenu: vi.fn() }))
vi.mock('@/components/DisplayName.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      name: 'DisplayName',
      props: { userId: String, fallback: String },
      setup: (props) => () => h('span', props.fallback),
    }),
  }
})

vi.mock('@/stores/useInstanceSettings', () => ({ useInstanceSettingsStore: () => ({ get canFollowRemoteUsers() { return h.outbound } }) }))
import UserContextMenu from '../UserContextMenu.vue'

enableAutoUnmount(afterEach)

const BOB = { id: 'u-bob', username: 'bob', is_local: true } as any

async function menuFor(user: any) {
  const wrapper = mount(UserContextMenu, {
    props: { visible: false, user, position: { x: 0, y: 0 } },
    global: { stubs: { Icon: true } },
    attachTo: document.body,
  })
  await wrapper.setProps({ visible: true })
  await flushPromises()
  return wrapper
}

const message = () => document.querySelector<HTMLElement>('[data-testid="user-menu-message"]')
const call = () => document.querySelector<HTMLElement>('[data-testid="user-menu-call"]')
const REMOTE = { id: 'u-joel', username: 'joel', is_local: false, domain: 'chat.example.dev' } as any

beforeEach(() => {
  document.body.innerHTML = ''
  h.outbound = true
  h.blocked = new Set()
  h.remoteIds = new Set()
})

describe('UserContextMenu: Message and Call', () => {
  it('offers both for a local account and emits message', async () => {
    const wrapper = await menuFor(BOB)
    expect(call()).not.toBeNull()
    message()!.click()
    expect(wrapper.emitted('action')?.[0]).toEqual(['message', BOB])
  })

  it('offers Message, not Call, for a remote account', async () => {
    const wrapper = await menuFor(REMOTE)
    expect(call()).toBeNull()
    message()!.click()
    expect(wrapper.emitted('action')?.[0]).toEqual(['message', REMOTE])
  })

  it('reads a member row without is_local as remote when the user cache says so', async () => {
    h.remoteIds = new Set(['u-row'])
    const row = { id: 'u-row', username: 'row' }
    const wrapper = await menuFor(row)
    expect(call()).toBeNull()
    message()!.click()
    expect(wrapper.emitted('action')?.[0]).toEqual(['message', row])
  })

  it('offers no Message for a remote account while outbound federation is off', async () => {
    h.outbound = false
    await menuFor(REMOTE)
    expect(message()).toBeNull()

    document.body.innerHTML = ''
    await menuFor(BOB)
    expect(message()).not.toBeNull()
  })

  it('offers neither for oneself, a blocked account or a bridged person', async () => {
    await menuFor({ id: 'me', username: 'me', is_local: true })
    expect(message()).toBeNull()

    document.body.innerHTML = ''
    h.blocked = new Set([REMOTE.id])
    await menuFor(REMOTE)
    expect(message()).toBeNull()

    document.body.innerHTML = ''
    await menuFor({ id: 'discord:42', username: 'pat', bridge_source: 'discord' })
    expect(message()).toBeNull()
    expect(call()).toBeNull()
  })
})
