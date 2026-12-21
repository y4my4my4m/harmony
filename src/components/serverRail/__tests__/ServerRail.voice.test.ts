/**
 * The rail's speaker: on a server while someone is in one of its voice channels, on a server in an
 * open folder, on a closed folder holding one, in the accessible name, and the hovered server's id
 * reaching the tooltip, whose roster reads it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { computed, ref } from 'vue'
import type { Server, ServerFolder } from '@/types'

const push = vi.fn()
vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-router')>()),
  useRouter: () => ({ push }),
  useRoute: () => ({ name: 'Chat', params: {}, fullPath: '/chat' }),
}))
vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key, locale: ref('en') }),
}))
const leaveServer = vi.fn(async () => true)
vi.mock('@/composables/useLeaveServer', () => ({
  useLeaveServer: () => ({ leaveServer, isOwner: (s: { owner?: string }) => s.owner === 'me' }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }))
const canManage = ref(false)
vi.mock('@/composables/useServerPermissions', () => ({
  useServerPermissions: () => ({
    serverSettingsPermissions: computed(() => ({ canEditBasicInfo: canManage.value, canViewSettings: true })),
    channelPermissions: computed(() => ({ canCreateChannels: canManage.value, canCreateCategories: canManage.value })),
  }),
}))
vi.mock('@/services/AuthContextService', () => ({
  authContextService: { getCurrentContext: vi.fn().mockResolvedValue({ isAuthenticated: false }), getCurrentProfileId: vi.fn() },
}))
vi.mock('@/services/UserEventChannel', () => ({
  userEventChannel: { connect: vi.fn(), on: vi.fn().mockReturnValue(() => {}), send: vi.fn(), disconnect: vi.fn() },
}))
vi.mock('@/stores/auth', () => ({ useAuthStore: vi.fn(() => ({ session: { user: { id: 'me' } } })) }))
vi.mock('@/router', () => ({ default: { push: vi.fn() } }))
vi.mock('@/utils/faviconBadge', () => ({ updateFaviconBadge: vi.fn() }))

import ServerRail from '../ServerRail.vue'
import { useVoiceOccupancyStore } from '@/stores/useVoiceOccupancy'
import { useServerChannelStore } from '@/stores/useServerChannel'
import { useNotificationStore } from '@/stores/useNotification'
import { useServerNotificationSettingsStore } from '@/stores/useServerNotificationSettings'
import { useBridgePrivacyStore } from '@/stores/useBridgePrivacy'
import { supabase } from '@/supabase'

const s = (id: string, position: number, folder_id: string | null = null, owner = 'someone') =>
  ({ id, name: `name-${id}`, position, folder_id, owner, is_local_server: true }) as unknown as Server

function setup() {
  const store = useServerChannelStore()
  store.currentUserId = 'me'
  store.folders = [
    { id: 'F1', user_id: 'me', name: 'Games', color: '#f00', position: 1, is_expanded: true } as ServerFolder,
    { id: 'F2', user_id: 'me', name: 'Closed', color: '#0f0', position: 3, is_expanded: false } as ServerFolder,
  ]
  store.servers = [s('a', 0), s('b', 0, 'F1'), s('c', 1, 'F1'), s('d', 2, null, 'me'), s('e', 0, 'F2')]
  return store
}


const rpc = supabase.rpc as unknown as ReturnType<typeof vi.fn>

describe('ServerRail voice occupancy', () => {
  let wrapper: VueWrapper
  let store: ReturnType<typeof setup>

  beforeEach(() => {
    setActivePinia(createPinia())
    store = setup()
    rpc.mockReset()
    rpc.mockResolvedValue({ data: [], error: null })
    wrapper = mount(ServerRail, {
      props: { servers: store.servers },
      attachTo: document.body,
      global: { stubs: { Teleport: true } },
    })
  })

  afterEach(() => {
    wrapper.unmount()
  })

  const entry = (kind: 'server' | 'folder', id: string) => wrapper.get(`[data-rail-kind="${kind}"][data-rail-id="${id}"]`)

  it('draws the speaker on a server while one of its channels is occupied, and says it', async () => {
    const activity = useVoiceOccupancyStore()
    expect(entry('server', 'a').find('[data-testid="rail-voice-badge"]').exists()).toBe(false)
    activity.apply('a', 'v1', true)
    await flushPromises()
    expect(entry('server', 'a').find('[data-testid="rail-voice-badge"]').exists()).toBe(true)
    expect(entry('server', 'a').attributes('aria-label')).toContain('chatNav.rail.inVoice')
    expect(entry('server', 'd').find('[data-testid="rail-voice-badge"]').exists()).toBe(false)
    activity.apply('a', 'v1', false)
    await flushPromises()
    expect(entry('server', 'a').find('[data-testid="rail-voice-badge"]').exists()).toBe(false)
  })

  it('draws it on a server in an open folder and on a closed folder holding one', async () => {
    const activity = useVoiceOccupancyStore()
    activity.apply('b', 'v1', true)
    activity.apply('e', 'v2', true)
    await flushPromises()
    expect(entry('server', 'b').find('[data-testid="rail-voice-badge"]').exists()).toBe(true)
    expect(entry('folder', 'F2').find('[data-testid="rail-voice-badge"]').exists()).toBe(true)
    expect(entry('folder', 'F2').attributes('aria-label')).toContain('chatNav.rail.inVoice')
  })

  it("names the server in the hover tooltip's event", async () => {
    await entry('server', 'a').trigger('mouseover')
    const tooltip = wrapper.emitted('tooltip')?.at(-1)
    expect(tooltip?.[3]).toBe('a')
  })
})
