/**
 * The role that colours a name is the member's highest role with a colour roleColor accepts,
 * other than the default grey #99AAB5. A role stored with a CSS name, rgb() or url() (accepted
 * before server_role_color_checked, and still held by 1.9.9 instances) is passed over, and a
 * lower role colours the name.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const svc = vi.hoisted(() => ({ getServerRoles: vi.fn(), fetchMemberRoles: vi.fn() }))

vi.mock('@/services/RoleService', () => ({
  roleService: {
    getServerRoles: svc.getServerRoles,
    getRoleMembersForServer: vi.fn().mockResolvedValue([]),
    clearServerCache: vi.fn(),
    onRolesChanged: () => () => {},
  },
}))
vi.mock('@/services/memberDirectoryService', () => ({
  memberDirectoryAvailable: () => true,
  fetchMemberRoles: svc.fetchMemberRoles,
  MEMBER_ROLES_MAX: 200,
}))

import { useServerRolesStore } from '@/stores/useServerRoles'

const role = (id: string, position: number, color: string | null) =>
  ({ id, server_id: 's1', name: id, color, position, hoist: false, is_default: false })

const ROLES = [
  role('named', 7, 'red'),
  role('rgb', 6, 'rgb(255, 0, 0)'),
  role('link', 5, 'url(https://evil.test/p)'),
  role('grey', 4, '#99aab5'),
  role('blank', 3, null),
  role('green', 2, '#00ff00'),
  role('blue', 1, '#0000ff'),
]

beforeEach(() => {
  svc.getServerRoles.mockReset().mockResolvedValue(ROLES)
  svc.fetchMemberRoles.mockReset().mockResolvedValue({})
  setActivePinia(createPinia())
})

async function storeWith(members: Record<string, string[]>) {
  const store = useServerRolesStore()
  await store.ensureServerLoaded('s1')
  store.setMemberRoles('s1', Object.entries(members).map(([id, role_ids]) => ({ id, role_ids })))
  return store
}

describe('the role that colours a name', () => {
  it('passes over roles whose colour roleColor refuses, the default grey and none', async () => {
    const store = await storeWith({ u1: ['named', 'rgb', 'link', 'grey', 'blank', 'green', 'blue'] })
    expect(store.getHighestColoredRole('s1', 'u1')?.id).toBe('green')
    expect(store.getUserRoleColor('s1', 'u1')).toBe('#00ff00')
  })

  it('is none when every role of the member is refused or grey', async () => {
    const store = await storeWith({ u2: ['named', 'link', 'grey'] })
    expect(store.getHighestColoredRole('s1', 'u2')).toBeNull()
    expect(store.getUserRoleColor('s1', 'u2')).toBeNull()
  })

  it('is the highest hex role', async () => {
    const store = await storeWith({ u3: ['blue', 'green'] })
    expect(store.getUserRoleColor('s1', 'u3')).toBe('#00ff00')
    expect(svc.fetchMemberRoles).not.toHaveBeenCalled()
  })
})
