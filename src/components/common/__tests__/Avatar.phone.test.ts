import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('vue-toastification', () => ({ useToast: () => ({ error: vi.fn() }) }))

import Avatar from '@/components/common/Avatar.vue'

// A phone replaces the status dot beside online only, as on Discord; away and busy keep their dot.
describe('Avatar phone', () => {
  const phone = (status: 'online' | 'away' | 'busy' | 'offline', isMobile: boolean) =>
    mount(Avatar, { props: { status, isMobile, alt: 'bob' } })

  it('shows the phone for a user online from phones only, named for screen readers', () => {
    const wrapper = phone('online', true)
    const icon = wrapper.get('[data-testid="avatar-status-phone"]')
    expect(icon.attributes('aria-label')).toBe('user.onlineMobile')
    expect(wrapper.findAll('.avatar-status')).toHaveLength(1)
  })

  it('cuts the phone out of the picture, a solid body with the screen and button as holes', () => {
    const wrapper = phone('online', true)
    expect(wrapper.classes()).toContain('avatar--phone')
    const glyph = wrapper.get('[data-testid="avatar-status-phone"] svg')
    expect(glyph.attributes('viewBox')).toBe('0 0 10 15')
    expect(glyph.attributes('fill-rule')).toBe('evenodd')
    expect(glyph.get('path').attributes('d').match(/M/g)).toHaveLength(3)
  })

  it('leaves the picture whole beside a dot', () => {
    for (const [status, isMobile] of [['away', true], ['online', false]] as const) {
      expect(phone(status, isMobile).classes()).not.toContain('avatar--phone')
    }
  })

  it('shows the dot beside away, busy and offline, and beside online elsewhere', () => {
    for (const [status, isMobile] of [['away', true], ['busy', true], ['offline', true], ['online', false]] as const) {
      const wrapper = phone(status, isMobile)
      expect(wrapper.find('[data-testid="avatar-status-phone"]').exists()).toBe(false)
      expect(wrapper.get('.avatar-status').classes()).toContain(`status-${status}`)
    }
  })
})
