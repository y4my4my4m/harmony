import { beforeEach, describe, expect, it, vi } from 'vitest'

// A member read begun before the account signed out caches nothing once it answers: no
// profiles, no roles, no context subscription for the next account.

const h = vi.hoisted(() => ({
  session: 0,
  hold: false,
  held: [] as Array<() => void>,
  primed: [] as string[][],
  roles: [] as string[],
  contexts: [] as string[],
}))

const member = (n: number) => ({
  id: `m${n}`, group: 'offline', username: `user${n}`, display_name: `User ${n}`,
  online: false, presence_status: 0, is_mobile: false, role_ids: [],
})

vi.mock('@/services/instanceCapabilities', () => ({ hasCapability: () => true }))
vi.mock('@/services/memberDirectoryService', () => ({
  memberDirectoryAvailable: () => true,
  fetchMemberPage: vi.fn(async () => {
    if (h.hold) await new Promise<void>((resolve) => h.held.push(resolve))
    return { total: 3, offset: 0, groups: [{ key: 'offline', count: 3 }], members: [member(0), member(1), member(2)], live: true, maxAgeMs: 0 }
  }),
  searchServerMembers: vi.fn(async () => {
    if (h.hold) await new Promise<void>((resolve) => h.held.push(resolve))
    return [member(7)]
  }),
}))
vi.mock('@/services/userDataService', () => ({
  userDataService: {
    addEventListener: () => {},
    currentSession: () => h.session,
    primeMembers: vi.fn(async (members: Array<{ id: string }>, session: number) => {
      if (session === h.session) h.primed.push(members.map(m => m.id))
    }),
    subscribeToContext: vi.fn(async (id: string) => { h.contexts.push(id) }),
    unsubscribeFromContext: vi.fn(async () => {}),
    setContextMembers: vi.fn(),
    getContextMemberCount: () => 0,
  },
}))
vi.mock('@/services/usersService', () => ({ getUserIdsForServer: vi.fn(async () => []) }))
vi.mock('@/stores/useServerRoles', () => ({
  useServerRolesStore: () => ({ setMemberRoles: (serverId: string) => { h.roles.push(serverId) } }),
}))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { memberDirectory } from '@/services/memberDirectory'

const release = () => { h.hold = false; h.held.splice(0).forEach(go => go()) }

beforeEach(async () => {
  await memberDirectory.close()
  h.session = 0
  h.hold = false
  h.held.length = 0
  h.primed.length = 0
  h.roles.length = 0
  h.contexts.length = 0
})

describe('member reads across a sign-out', () => {
  it('an open answered after the session ended caches nothing', async () => {
    h.hold = true
    const opening = memberDirectory.open('server-a')
    await vi.waitFor(() => expect(h.held).toHaveLength(1))
    h.session++
    release()
    await opening
    expect(h.primed).toEqual([])
    expect(h.roles).toEqual([])
    expect(h.contexts).toEqual([])
  })

  it('a search answered after the session ended caches nothing', async () => {
    await memberDirectory.open('server-a')
    h.primed.length = 0
    h.roles.length = 0
    h.hold = true
    const searching = memberDirectory.searchMembers('server-a', 'user7')
    await vi.waitFor(() => expect(h.held).toHaveLength(1))
    h.session++
    release()
    expect(await searching).toEqual([])
    expect(h.primed).toEqual([])
    expect(h.roles).toEqual([])
  })
})
