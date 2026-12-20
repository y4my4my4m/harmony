/**
 * The member list draws a hoisted role's colour through roleColor, as chat names, mention pills
 * and profile badges do: a stored colour roleColor refuses (a CSS name, rgb(), url()) gives the
 * group's dot the default grey and its members' names no role colour; a hex colour is drawn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shallowMount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const { state, ROLES, MEMBERS } = vi.hoisted(() => ({
  state: { windowed: false },
  ROLES: [
    { id: 'r-css', server_id: 'server', name: 'Reds', color: 'red', hoist: true, position: 4, permissions: {} },
    { id: 'r-url', server_id: 'server', name: 'Links', color: 'url(https://evil.test/p)', hoist: true, position: 3, permissions: {} },
    { id: 'r-hex', server_id: 'server', name: 'Hexes', color: '#ff0000', hoist: true, position: 2, permissions: {} },
  ],
  MEMBERS: [
    { groupKey: 'role:r-css', id: 'u-css', username: 'cara' },
    { groupKey: 'role:r-url', id: 'u-url', username: 'lena' },
    { groupKey: 'role:r-hex', id: 'u-hex', username: 'hugo' },
  ],
}))

vi.mock('vue-i18n', async original => ({ ...await original<typeof import('vue-i18n')>(), useI18n: () => ({ t: (key: string) => key, locale: { value: 'en' } }) }))
vi.mock('vue-router', async original => ({ ...await original<typeof import('vue-router')>(), useRouter: () => ({ push: vi.fn() }), useRoute: () => ({ path: '/channels/server/channel', params: {} }) }))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => ({ currentServerId: 'server', currentChannelId: 'channel', currentServer: { id: 'server', name: 'Club' }, channels: [{ id: 'channel' }] }) }))
vi.mock('@/services/memberDirectoryService', async original => ({
  ...await original<typeof import('@/services/memberDirectoryService')>(),
  memberDirectoryAvailable: () => false,
}))
vi.mock('@/composables/useBridgedChannelUsers', async () => {
  const { ref } = await import('vue')
  return { useBridgedChannelUsers: () => ({ hasBridge: ref(false), users: ref([]) }) }
})
vi.mock('@/composables/useServerBots', async () => { const { ref } = await import('vue'); return { useServerBots: () => ({ bots: ref([]) }) } })
vi.mock('@/composables/useUserData', async original => {
  const actual = await original<typeof import('@/composables/useUserData')>(), { ref } = await import('vue')
  return {
    ...actual,
    useUserData: () => ({
      ...actual.useUserData(),
      getUsersInContext: () => ref(MEMBERS.map(m => ({ id: m.id, username: m.username }))),
      isUserOnline: () => ref(true),
      getUserStatus: () => ref('online'),
    }),
  }
})
vi.mock('@/services/memberDirectory', async () => {
  const { reactive } = await import('vue')
  const directory = reactive({
    get mode() { return state.windowed ? 'windowed' : 'complete' },
    serverId: 'server', total: MEMBERS.length, query: '', listed: 0, answered: false,
    open: vi.fn(), close: vi.fn(), attach: vi.fn(), detach: vi.fn(), search: vi.fn(), showRanges: vi.fn(),
    slots: () => MEMBERS.flatMap((m, index) => [
      { type: 'header', groupKey: m.groupKey, count: 1 },
      { type: 'member', groupKey: m.groupKey, index, member: { id: m.id, username: m.username, display_name: m.username } },
    ]),
  })
  return { memberDirectory: directory }
})
vi.mock('@tanstack/vue-virtual', async () => {
  const { computed } = await import('vue')
  return { useVirtualizer: (options: any) => computed(() => ({
    getVirtualItems: () => Array.from({ length: options.value.count }, (_, index) => ({ index, key: index, start: index * 44, size: 44 })),
    getTotalSize: () => options.value.count * 44, measureElement: () => {}, scrollToIndex: () => {},
  })) }
})
import UserSidebar from '../UserSidebar.vue'
import { roleService, type ServerRole } from '@/services/RoleService'
import { DisplayNameStub } from '../../../tests/helpers/displayNameStub'

let wrapper: VueWrapper
async function mountSidebar(windowed: boolean) {
  state.windowed = windowed
  wrapper = shallowMount(UserSidebar, { global: { mocks: { $t: (key: string) => key }, stubs: { 'i18n-t': true, DisplayName: DisplayNameStub } } })
  await flushPromises()
}

const header = (title: string) => wrapper.findAll('.group-header').find(item => item.text().includes(title))
const dotColor = (title: string) => (header(title)?.find('.role-color-dot').element as HTMLElement | undefined)?.style.backgroundColor
const nameColor = (memberId: string) => {
  const name = wrapper.findAll('.user-name').find(item => item.findComponent(DisplayNameStub).props('userId') === memberId)
  return (name?.element as HTMLElement | undefined)?.style.getPropertyValue('--member-name-color')
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.spyOn(roleService, 'getServerRoles').mockImplementation(async () => ROLES.map(role => ({ ...role })) as unknown as ServerRole[])
  vi.spyOn(roleService, 'getRoleMembersForServer').mockImplementation(async () =>
    MEMBERS.map(m => ({ user_id: m.id, role_id: m.groupKey.slice(5) })) as never)
})
afterEach(() => {
  wrapper?.unmount()
  vi.restoreAllMocks()
})

describe.each([false, true])('hoisted role colours in the member list (windowed: %s)', windowed => {
  beforeEach(() => mountSidebar(windowed))

  it('lists one group per hoisted role', () => {
    expect(wrapper.findAll('.group-header').map(item => item.text())).toEqual([
      expect.stringContaining('Reds'), expect.stringContaining('Links'), expect.stringContaining('Hexes'),
    ])
  })

  it('draws a hex role colour on the dot and the names', () => {
    expect(dotColor('Hexes')).toBe('#ff0000')
    expect(nameColor('u-hex')).toBe('#ff0000')
  })

  it.each([['Reds', 'u-css'], ['Links', 'u-url']])('draws %s, a colour roleColor refuses, as the default grey and no name colour', (title, memberId) => {
    expect(dotColor(title)).toBe('#99AAB5')
    expect(nameColor(memberId)).toBe('')
  })
})
