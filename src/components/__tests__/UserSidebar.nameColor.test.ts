/**
 * A member's name in the member list has the colour chat gives it (useNameColor): the highest
 * coloured role, not the hoisted role the member is listed under. A member of Green (hoisted,
 * #00ff00) and Red (above it, not hoisted, #ff0000) is listed under Green with a red name.
 *
 * The roles behind the colours are those the list already holds: the member directory's pages
 * (role_ids) in a windowed list, the server's assignments, read once, in a whole list. Drawing
 * the names reads nothing more: no member-role request per member, in either list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shallowMount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const { state, ROLES, members } = vi.hoisted(() => {
  const members = (count: number) => Array.from({ length: count }, (_, i) => ({
    id: `m${String(i).padStart(4, '0')}`,
    username: `m${String(i).padStart(4, '0')}`,
    // Every other member also holds Red.
    role_ids: i % 2 === 0 ? ['red', 'green'] : ['green'],
  }))
  return {
    state: { windowed: false, directory: true, list: [] as Array<{ id: string; username: string; role_ids: string[] }>, bridged: [] as unknown[] },
    ROLES: [
      { id: 'red', server_id: 'server', name: 'Red', color: '#ff0000', hoist: false, position: 3, permissions: {} },
      { id: 'green', server_id: 'server', name: 'Green', color: '#00ff00', hoist: true, position: 2, permissions: {} },
    ],
    members,
  }
})

const reads = vi.hoisted(() => ({ memberRoles: vi.fn() }))

vi.mock('vue-i18n', async original => ({ ...await original<typeof import('vue-i18n')>(), useI18n: () => ({ t: (key: string) => key, locale: { value: 'en' } }) }))
vi.mock('vue-router', async original => ({ ...await original<typeof import('vue-router')>(), useRouter: () => ({ push: vi.fn() }), useRoute: () => ({ path: '/channels/server/channel', params: {} }) }))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => ({ currentServerId: 'server', currentChannelId: 'channel', currentServer: { id: 'server', name: 'Club' }, channels: [{ id: 'channel' }] }) }))
vi.mock('@/services/memberDirectoryService', async original => ({
  ...await original<typeof import('@/services/memberDirectoryService')>(),
  memberDirectoryAvailable: () => state.directory,
  fetchMemberRoles: reads.memberRoles,
}))
vi.mock('@/composables/useBridgedChannelUsers', async () => {
  const { ref } = await import('vue')
  return { useBridgedChannelUsers: () => ({ hasBridge: ref(state.bridged.length > 0), users: ref(state.bridged) }) }
})
vi.mock('@/composables/useServerBots', async () => { const { ref } = await import('vue'); return { useServerBots: () => ({ bots: ref([]) }) } })
vi.mock('@/composables/useUserData', async original => {
  const actual = await original<typeof import('@/composables/useUserData')>(), { ref } = await import('vue')
  return {
    ...actual,
    useUserData: () => ({
      ...actual.useUserData(),
      getUsersInContext: () => ref(state.list.map(m => ({ id: m.id, username: m.username }))),
      isUserOnline: () => ref(true),
      getUserStatus: () => ref('online'),
    }),
  }
})
vi.mock('@/services/memberDirectory', async () => {
  const { reactive } = await import('vue')
  const directory = reactive({
    get mode() { return state.windowed ? 'windowed' : 'complete' },
    serverId: 'server', get total() { return state.list.length }, query: '', listed: 0, answered: false,
    open: vi.fn(), close: vi.fn(), attach: vi.fn(), detach: vi.fn(), search: vi.fn(), showRanges: vi.fn(),
    slots: () => [
      { type: 'header', groupKey: 'role:green', count: state.list.length },
      ...state.list.map((m, index) => ({ type: 'member', groupKey: 'role:green', index, member: { id: m.id, username: m.username, display_name: m.username } })),
    ],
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
import { DisplayNameStub } from '../../../tests/helpers/displayNameStub'
import { roleService, type ServerRole } from '@/services/RoleService'
import { useServerRolesStore } from '@/stores/useServerRoles'

let wrapper: VueWrapper
let serverRoles: ReturnType<typeof vi.spyOn>
let assignments: ReturnType<typeof vi.spyOn>

const nameColors = () => new Map([...wrapper.element.querySelectorAll<HTMLElement>('.user-name')].map(name => [
  name.querySelector('.display-name')?.getAttribute('data-user-id') ?? '',
  name.style.getPropertyValue('--member-name-color'),
]))
const groupTitles = () => wrapper.findAll('.group-header').map(item => item.text())

beforeEach(() => {
  setActivePinia(createPinia())
  state.bridged = []
  reads.memberRoles.mockReset().mockResolvedValue({})
  serverRoles = vi.spyOn(roleService, 'getServerRoles').mockImplementation(async () => ROLES.map(role => ({ ...role })) as unknown as ServerRole[])
  assignments = vi.spyOn(roleService, 'getRoleMembersForServer').mockImplementation(async () =>
    state.list.flatMap(m => m.role_ids.map(role_id => ({ user_id: m.id, role_id }))) as never)
})
afterEach(() => {
  wrapper?.unmount()
  vi.restoreAllMocks()
})

async function mountSidebar() {
  wrapper = shallowMount(UserSidebar, { global: { mocks: { $t: (key: string) => key }, stubs: { 'i18n-t': true, DisplayName: DisplayNameStub } } })
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 0))
  await flushPromises()
}

describe('member names in the member list', () => {
  it('windowed (400 members, roles from the directory pages): the highest coloured role, no member-role read', async () => {
    state.windowed = true
    state.directory = true
    state.list = members(400)
    // As memberDirectory.cache stores a page's members.
    useServerRolesStore().setMemberRoles('server', state.list)
    await mountSidebar()

    expect(groupTitles()).toEqual([expect.stringContaining('Green')])
    const colors = nameColors()
    expect(colors.size).toBe(400)
    expect(colors.get('m0000')).toBe('#ff0000')
    expect(colors.get('m0001')).toBe('#00ff00')
    expect([...colors.values()].filter(c => c === '#ff0000')).toHaveLength(200)
    expect([...colors.values()].filter(c => c === '#00ff00')).toHaveLength(200)
    expect(reads.memberRoles).not.toHaveBeenCalled()
    expect(assignments).not.toHaveBeenCalled()
    expect(serverRoles.mock.calls.length).toBeLessThanOrEqual(2)
  })

  it('whole list (150 members, no member directory): the highest coloured role, the assignments read once', async () => {
    state.windowed = false
    state.directory = false
    state.list = members(150)
    await mountSidebar()

    expect(groupTitles()).toEqual([expect.stringContaining('Green')])
    const colors = nameColors()
    expect(colors.size).toBe(150)
    expect(colors.get('m0000')).toBe('#ff0000')
    expect(colors.get('m0001')).toBe('#00ff00')
    expect([...colors.values()].filter(c => c === '#ff0000')).toHaveLength(75)
    expect(reads.memberRoles).not.toHaveBeenCalled()
    expect(assignments).toHaveBeenCalledTimes(1)
  })

  it('a bridged member listed under a hoisted role has the colour chat gives it (bridgedAuthorColor)', async () => {
    state.windowed = false
    state.directory = false
    state.list = members(2)
    state.bridged = [{
      id: '123', username: 'dee', displayName: 'Discord Dee', avatarUrl: '', source: 'discord', presenceStatus: 'online',
      harmonyRoleIds: ['green'], roles: [{ id: 'd-crimson', name: 'Crimson', color: '#ff0000', position: 4 }],
    }]
    await mountSidebar()

    const row = wrapper.findAll('.bridged-user').find(item => item.text().includes('Discord Dee'))!
    expect(row.exists()).toBe(true)
    expect((row.find('.user-name').element as HTMLElement).style.getPropertyValue('--member-name-color')).toBe('#ff0000')
  })
})
