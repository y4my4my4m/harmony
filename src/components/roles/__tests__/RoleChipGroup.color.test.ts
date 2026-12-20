/**
 * RoleChipGroup.vue draws a role's colour into --role-color, which a held chip's mark paints as
 * its background: a stored non-hex colour gives the text colour instead.
 */

import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import type { ServerRole } from '@/services/RoleService'

vi.mock('@/components/common/Icon.vue', () => ({ default: { template: '<span />' } }))

const { default: RoleChipGroup } = await import('../RoleChipGroup.vue')

const role = (id: string, color: string | null) => ({ id, name: id, color }) as unknown as ServerRole

describe('RoleChipGroup colour', () => {
  it('sets --role-color from a hex colour only', () => {
    const wrapper = mount(RoleChipGroup, {
      props: {
        roles: [role('hex', '#336699'), role('evil', 'url(https://evil.example/p) /*'), role('none', null)],
        held: new Set(['hex', 'evil']),
        pending: new Set<string>(),
        label: 'Roles',
      },
    })
    const colour = (id: string) => (wrapper.get(`[data-testid="role-chip-${id}"]`).element as HTMLElement).style.getPropertyValue('--role-color')
    expect(colour('hex')).toBe('#336699')
    expect(colour('evil')).toBe('var(--text-secondary)')
    expect(colour('none')).toBe('var(--text-secondary)')
    expect(wrapper.html()).not.toContain('evil.example')
  })
})
