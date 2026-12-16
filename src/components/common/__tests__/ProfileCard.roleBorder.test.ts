/**
 * ProfileCard.vue's role badges: the border is the role colour at 0x33 alpha for #rgb, #rrggbb
 * and #rrggbbaa alike; a non-hex colour draws no colour.
 */

import { describe, expect, it, vi } from 'vitest'
import { shallowMount } from '@vue/test-utils'
import { ref } from 'vue'

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key, locale: ref('en') }),
}))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: null }) }))
vi.mock('@/stores/useActivityPub', () => ({ useActivityPubStore: () => ({}) }))
vi.mock('@/composables/useUserData', () => ({
  useUserData: () => ({ getPresenceAwareStatus: () => ref('offline'), isOnPhone: () => ref(false) }),
}))
vi.mock('@/composables/usePostInteractions', () => ({
  usePostInteractions: () => ({ toggleFollow: vi.fn(), getLoadingState: () => false }),
}))
vi.mock('@/composables/useMenu', () => ({
  useMenuButton: () => ({ menuId: 'menu', onTriggerKeydown: vi.fn(), initialFocus: ref(null) }),
}))
vi.mock('@/composables/useFollowAction', () => ({
  FOLLOW_ACTION_KEYS: {},
  useFollowAction: () => ({ action: ref(null) }),
}))

const { default: ProfileCard } = await import('../ProfileCard.vue')

const role = (id: string, color: string | null) => ({ id, name: id, color })

describe('ProfileCard role badge border', () => {
  it('draws the role colour at alpha 0x33 for every hex form, and nothing for another value', () => {
    const wrapper = shallowMount(ProfileCard, {
      props: {
        user: {
          id: 'u1', username: 'ana', display_name: 'Ana', is_local: true,
          roles: [role('short', '#abc'), role('long', '#336699'), role('alpha', '#11223344'), role('evil', 'url(https://evil.example/p)')],
        } as never,
        showActions: false,
        hasStats: false,
      },
    })
    const border = (id: string) =>
      (wrapper.findAll('.role-badge').find((badge) => badge.text() === id)!.element as HTMLElement).style.borderColor
    expect(border('short')).toBe('#aabbcc33')
    expect(border('long')).toBe('#33669933')
    expect(border('alpha')).toBe('#11223333')
    expect(border('evil')).toBe('')
    expect(wrapper.html()).not.toContain('evil.example')
  })
})
