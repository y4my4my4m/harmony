/**
 * A conversation's pins open from its header: the button beside the calls, and on phones, where
 * the header keeps Call and More, an entry of the menu.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, shallowMount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { ref, toValue } from 'vue'
import en from '@/locales/en.json'

const count = vi.hoisted(() => ({ rooms: [] as unknown[][] }))
vi.mock('@/composables/usePinnedCount', () => ({
  usePinnedCount: (...room: unknown[]) => { count.rooms.push(room); return ref(3) },
}))
vi.mock('@/supabase', () => ({ supabase: { channel: vi.fn(), from: vi.fn(), rpc: vi.fn() } }))
vi.mock('@/stores/playTogether', () => ({
  usePlayTogetherStore: () => ({ appsFor: () => [], loadApps: async () => {}, joined: null, launcher: null, sessionIn: () => null, refresh: async () => [] }),
}))
vi.mock('@/services/DMCallPermissions', () => ({ dmCallPermissions: { canPlaceCall: vi.fn(), getDeclineReasonMessage: vi.fn() } }))
vi.mock('@/services/DMCallSignaling', () => ({
  dmCallSignaling: new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : vi.fn(() => undefined)) }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ info: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn() }) }))
vi.mock('@/stores/useTheme', () => ({ useThemeStore: () => ({ playAudio: vi.fn() }) }))
vi.mock('@/stores/unifiedVoiceChannel', () => ({
  useUnifiedVoiceChannelStore: () => ({ isConnected: false, isConnectedOrJoining: false, effectiveChannelId: null, localState: {} }),
}))
vi.mock('@/services/AuthContextService', () => ({
  authContextService: { getCurrentProfileId: async () => 'me', getCurrentContext: async () => ({ isAuthenticated: true, profileId: 'me' }) },
}))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: null }) }))
vi.mock('@/stores/useDM', () => ({ useDMStore: () => ({ conversations: [], currentDMMessages: [] }) }))
vi.mock('@/composables/useUserData', () => ({
  useUserData: () => ({
    getUserDisplayName: () => ({ value: 'Them' }),
    subscribeToProfilePresence: async () => 'ctx',
    unsubscribeFromProfilePresence: async () => {},
    getPresenceAwareStatus: () => ({ value: 'online' }),
    isOnPhone: () => ({ value: false }),
  }),
}))
vi.mock('@/composables/useConfirmDialog', () => ({ useConfirmDialog: () => ({ confirm: async () => true }) }))
vi.mock('@/composables/useCallSwitch', () => ({ dmConversationIdFromChannel: () => null, useCallSwitch: () => ({}) }))
vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-router')>()),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@/services/encryption/MegolmMessageEncryptionService', () => ({ megolmMessageEncryptionService: { isUnlocked: () => false } }))

import DMHeader from '@/components/dm/DMHeader.vue'
import PinnedMessagesButton from '@/components/chat/PinnedMessagesButton.vue'

enableAutoUnmount(afterEach)

const mountHeader = (isMobile = false) => shallowMount(DMHeader, {
  props: { conversation: { id: 'dm-1', type: 'direct', other_user: { id: 'them', username: 'them', is_local: true } } as any, isMobile },
  global: {
    plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })],
    directives: { 'click-outside': {} },
    stubs: { PinnedMessagesButton: false },
  },
})

describe('DMHeader pins', () => {
  it('shows the conversation\'s pin count and asks for its list', async () => {
    const w = mountHeader()
    const [channel, conversation] = count.rooms.at(-1)!
    expect([toValue(channel), toValue(conversation as any)]).toEqual([null, 'dm-1'])
    const button = w.getComponent(PinnedMessagesButton)
    expect(button.attributes('aria-label')).toBe('3 pinned messages')
    expect(button.get('.pinned-count').text()).toBe('3')
    await button.trigger('click')
    expect(w.emitted('show-pinned')).toHaveLength(1)
  })

  it('offers the list in the menu on a phone only', async () => {
    const phone = mountHeader(true)
    await phone.get('.more-btn').trigger('click')
    const entry = phone.get('[data-testid="dm-menu-pinned"]')
    expect(entry.text()).toContain('Pinned messages (3)')
    await entry.trigger('click')
    expect(phone.emitted('show-pinned')).toHaveLength(1)
    expect(phone.find('[data-testid="dm-menu-pinned"]').exists()).toBe(false)

    const desktop = mountHeader()
    await desktop.get('.more-btn').trigger('click')
    expect(desktop.find('[data-testid="dm-menu-pinned"]').exists()).toBe(false)
  })
})
