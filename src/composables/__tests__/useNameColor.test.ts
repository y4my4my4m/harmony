/**
 * A name's colour: the highest coloured role in the server, else the profile colour, else the
 * default; no server gives the profile colour.
 */
import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const roleColors = vi.hoisted(() => ({ 'server-1:u1': '#ff0000' } as Record<string, string>))
const ensureServerLoaded = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@/stores/useServerRoles', () => ({
  useServerRolesStore: () => ({
    ensureServerLoaded,
    getUserRoleColor: (serverId: string, userId: string) => roleColors[`${serverId}:${userId}`] ?? null,
  }),
}))
vi.mock('@/composables/useUserData', () => ({
  DEFAULT_USER_COLOR: 'var(--text-primary)',
  useUserData: () => ({ getUserColor: (id: string) => ref(id === 'u2' ? '#00ff00' : 'var(--text-primary)') }),
}))

import { useNameColor } from '../useNameColor'

describe('useNameColor', () => {
  const { nameColor } = useNameColor()

  it('takes the highest coloured role in the server', () => {
    expect(nameColor('u1', 'server-1')).toBe('#ff0000')
    expect(ensureServerLoaded).toHaveBeenCalledWith('server-1')
  })

  it('falls back to the profile colour, then the default', () => {
    expect(nameColor('u2', 'server-1')).toBe('#00ff00')
    expect(nameColor('u3', 'server-1')).toBe('var(--text-primary)')
  })

  it('gives the profile colour without a server, and the default without a user', () => {
    expect(nameColor('u1', null)).toBe('var(--text-primary)')
    expect(nameColor('u2')).toBe('#00ff00')
    expect(nameColor(null, 'server-1')).toBe('var(--text-primary)')
  })
})
