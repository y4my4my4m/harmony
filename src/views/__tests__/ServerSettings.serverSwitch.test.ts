/**
 * /server/:serverId reuses the view for another server's settings. Nothing loaded or edited for
 * the first server carries over: the second one's values show, Save writes nothing of the first,
 * a late answer for the first is dropped, and Delete asks for the second one's stored name.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'

const ALPHA = { id: 'alpha', name: 'Alpha', description: 'alpha text', icon: '', owner: 'owner-1', rules: [], public: false }
const BRAVO = { id: 'bravo', name: 'Bravo', description: 'bravo text', icon: '', owner: 'owner-1', rules: [], public: true }

const h = vi.hoisted(() => ({
  servers: {} as Record<string, unknown>,
  // Per server id: an answer held back until released.
  held: new Map<string, () => void>(),
  hold: new Set<string>(),
  updateServer: vi.fn(async (_changes: Record<string, unknown>) => true),
  toast: { success: vi.fn(), error: vi.fn() },
  mounts: 0,
  stub: (name: string) => ({ default: { name, render: () => null } }),
}))

vi.mock('@/components/settings/ServerBasicInfo.vue', async () => {
  const { defineComponent, h: render } = await import('vue')
  return {
    default: defineComponent({
      inheritAttrs: false,
      props: { server: { type: Object, required: true } },
      emits: ['update:server'],
      setup(props, { emit }) {
        return () => render('div', [
          render('span', { class: 'shown-description' }, String((props.server as { description?: string }).description ?? '')),
          render('button', {
            class: 'edit-description',
            onClick: () => emit('update:server', {
              ...props.server,
              description: `edited on ${(props.server as { name?: string }).name}`,
            }),
          }),
          render('button', {
            class: 'edit-name',
            onClick: () => emit('update:server', { ...props.server, name: 'Renamed, unsaved' }),
          }),
        ])
      },
    }),
  }
})
vi.mock('@/components/settings/ServerAdvancedSettings.vue', async () => {
  const { defineComponent, h: render, onMounted } = await import('vue')
  return {
    default: defineComponent({
      inheritAttrs: false,
      props: { serverId: String, serverName: String, loading: Boolean },
      setup(props) {
        onMounted(() => { h.mounts++ })
        return () => render('div', {
          class: 'advanced',
          'data-server-id': props.serverId,
          'data-server-name': props.serverName,
          'data-loading': String(props.loading),
        })
      },
    }),
  }
})
vi.mock('@/components/settings/ServerEncryptionSettings.vue', () => h.stub('ServerEncryptionSettings'))
vi.mock('@/components/settings/server/InstanceServerPanel.vue', () => h.stub('InstanceServerPanel'))
vi.mock('@/components/settings/ServerEmojiManagement.vue', () => h.stub('ServerEmojiManagement'))
vi.mock('@/components/settings/ServerPrivacySettings.vue', () => h.stub('ServerPrivacySettings'))
vi.mock('@/components/OutgoingWebhooksPanel.vue', () => h.stub('OutgoingWebhooksPanel'))
vi.mock('@/components/settings/ServerBotsSettings.vue', () => h.stub('ServerBotsSettings'))
vi.mock('@/components/settings/bridges/BridgesSettings.vue', () => h.stub('BridgesSettings'))
vi.mock('@/components/settings/RoleManagement.vue', () => h.stub('RoleManagement'))
vi.mock('@/components/settings/server/ServerBans.vue', () => h.stub('ServerBans'))
vi.mock('@/components/settings/server/ServerNewcomerAlerts.vue', () => h.stub('ServerNewcomerAlerts'))
vi.mock('@/components/settings/server/ServerSystemMessages.vue', () => h.stub('ServerSystemMessages'))
vi.mock('@/components/settings/server/ServerJoinRole.vue', () => h.stub('ServerJoinRole'))
vi.mock('@/components/settings/server/ServerAutoMod.vue', () => h.stub('ServerAutoMod'))
vi.mock('@/components/settings/server/AutoModOptInBanner.vue', () => h.stub('AutoModOptInBanner'))
vi.mock('@/components/settings/server/ServerWelcomeSettings.vue', () => h.stub('ServerWelcomeSettings'))
vi.mock('@/components/settings/server/ServerAuditLog.vue', () => h.stub('ServerAuditLog'))
vi.mock('@/components/settings/server/ServerSoundboardManagement.vue', () => h.stub('ServerSoundboardManagement'))
vi.mock('@/components/stickers/StickerSettings.vue', () => h.stub('StickerSettings'))
vi.mock('@/components/settings/server/ServerTemplateExport.vue', () => h.stub('ServerTemplateExport'))
vi.mock('@/components/settings/server/ServerCopyBanner.vue', () => h.stub('ServerCopyBanner'))
vi.mock('@/components/admin/ReportsModeration.vue', () => h.stub('ReportsModeration'))

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => h.toast }))
vi.mock('@/stores/server', () => ({
  useServerStore: () => ({
    getServer: (id: string) => new Promise((resolve) => {
      const answer = () => resolve({ ...(h.servers[id] as object) })
      if (h.hold.has(id)) h.held.set(id, answer)
      else answer()
    }),
    updateServer: h.updateServer,
  }),
}))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => ({ servers: [ALPHA, BRAVO] }) }))
vi.mock('@/stores/useEmojiCache', () => ({
  useEmojiCacheStore: () => ({ getServerEmojis: () => [], loadEmojisForServers: async () => {}, invalidate: () => {} }),
}))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profile: null }) }))
vi.mock('@/stores/useInstanceSettings', () => ({
  useInstanceSettingsStore: () => ({ fetchSettings: async () => {}, isLoaded: true, settings: { maxStickersPerServer: 10 } }),
}))
vi.mock('@/stores/useStickers', () => ({ useStickersStore: () => ({ serverStickers: async () => [] }) }))
vi.mock('@/composables/useServerPermissions', async () => {
  const { ref } = await import('vue')
  const all = new Proxy({}, { get: (_t, key) => typeof key === 'string' && key.startsWith('can') })
  return { useServerPermissions: () => ({ serverSettingsPermissions: ref(all) }) }
})
vi.mock('@/composables/useReportQueueCounts', () => ({
  badgeCount: (n: number) => String(n),
  refreshServerPendingReports: async () => {},
  useReportQueueCounts: () => ({ serverPending: new Map() }),
}))
vi.mock('@/composables/useLayoutState', async () => {
  const { ref } = await import('vue')
  return { useLayoutState: () => ({ isMobile: ref(false) }) }
})
vi.mock('@/composables/useDrawer', () => ({ useDrawer: () => ({ toggleAttrs: {} }) }))
vi.mock('@/composables/useConfirmDialog', () => ({ useConfirmDialog: () => ({ confirm: async () => true }) }))
vi.mock('@/composables/useOpenServer', () => ({ useOpenServer: () => () => {} }))
vi.mock('@/composables/useUnsavedLeaveGuard', () => ({ useUnsavedLeaveGuard: () => ({ confirmLeave: async () => true }) }))
vi.mock('@/composables/useLeaveServer', () => ({ useLeaveServer: () => ({ leaveServer: async () => {} }) }))
vi.mock('@/services/ProfileService', () => ({ getProfileWithAvatarUrl: async () => null }))
vi.mock('@/services/AutoModService', () => ({ getServerAutoMod: async () => ({ status: 'enabled' }) }))
vi.mock('@/services/instanceCapabilities', () => ({ hasCapability: () => false }))

import ServerSettings from '../ServerSettings.vue'

const i18n = createI18n({ legacy: false, locale: 'en', missingWarn: false, fallbackWarn: false, messages: { en: {} } })

type Wrapper = ReturnType<typeof mount>
const nav = (wrapper: Wrapper, label: string) => wrapper.findAll('.nav-item').find((b) => b.text() === label)!
const saveButton = (wrapper: Wrapper) => wrapper.find('.server-settings-actions .btn-primary')

async function openAlphaWithEdit() {
  const wrapper = mount(ServerSettings, { props: { serverId: ALPHA.id }, global: { plugins: [i18n] } })
  await flushPromises()
  await wrapper.find('.edit-description').trigger('click')
  await flushPromises()
  expect(wrapper.find('.shown-description').text()).toBe('edited on Alpha')
  expect(saveButton(wrapper).attributes('disabled')).toBeUndefined()
  return wrapper
}

describe('ServerSettings on another server', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.servers = { [ALPHA.id]: ALPHA, [BRAVO.id]: BRAVO }
    h.held.clear()
    h.hold.clear()
    h.mounts = 0
  })

  it('shows the second server\'s values, and Save stays disabled with nothing of the first', async () => {
    const wrapper = await openAlphaWithEdit()
    await wrapper.setProps({ serverId: BRAVO.id })
    await flushPromises()
    expect(wrapper.find('.shown-description').text()).toBe('bravo text')
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()
  })

  it('saves an edit of the second server with its own id and nothing of the first', async () => {
    const wrapper = await openAlphaWithEdit()
    await wrapper.setProps({ serverId: BRAVO.id })
    await flushPromises()
    await wrapper.find('.edit-description').trigger('click')
    await saveButton(wrapper).trigger('click')
    await flushPromises()
    expect(h.updateServer).toHaveBeenCalledOnce()
    expect(h.updateServer.mock.calls[0][0]).toEqual({ id: BRAVO.id, description: 'edited on Bravo' })
  })

  it('drops the first server\'s answer that arrives after the switch', async () => {
    h.hold.add(ALPHA.id)
    const wrapper = mount(ServerSettings, { props: { serverId: ALPHA.id }, global: { plugins: [i18n] } })
    await flushPromises()
    await wrapper.setProps({ serverId: BRAVO.id })
    await flushPromises()
    h.held.get(ALPHA.id)!()
    await flushPromises()
    expect(wrapper.find('.shown-description').text()).toBe('bravo text')
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()
  })

  it('asks Delete for the stored name of the server shown, in a fresh dialog', async () => {
    const wrapper = await openAlphaWithEdit()
    await nav(wrapper, 'server.advancedSettings').trigger('click')
    await flushPromises()
    expect(wrapper.find('.advanced').attributes('data-server-name')).toBe('Alpha')
    expect(h.mounts).toBe(1)

    await wrapper.setProps({ serverId: BRAVO.id })
    await flushPromises()
    await nav(wrapper, 'server.overview').trigger('click')
    await wrapper.find('.edit-name').trigger('click')
    await nav(wrapper, 'server.advancedSettings').trigger('click')
    await flushPromises()
    const advanced = wrapper.find('.advanced')
    expect(advanced.attributes('data-server-id')).toBe(BRAVO.id)
    expect(advanced.attributes('data-server-name')).toBe('Bravo')
    expect(h.mounts).toBe(2)
  })

  it('holds Delete while the second server loads', async () => {
    const wrapper = mount(ServerSettings, { props: { serverId: ALPHA.id }, global: { plugins: [i18n] } })
    await flushPromises()
    await nav(wrapper, 'server.advancedSettings').trigger('click')
    h.hold.add(BRAVO.id)
    await wrapper.setProps({ serverId: BRAVO.id })
    await flushPromises()
    await nav(wrapper, 'server.advancedSettings').trigger('click')
    await flushPromises()
    expect(wrapper.find('.advanced').attributes('data-server-name')).toBe('')
    expect(wrapper.find('.advanced').attributes('data-loading')).toBe('true')
    h.held.get(BRAVO.id)!()
    await flushPromises()
    expect(wrapper.find('.advanced').attributes('data-server-name')).toBe('Bravo')
    expect(wrapper.find('.advanced').attributes('data-loading')).toBe('false')
  })
})
