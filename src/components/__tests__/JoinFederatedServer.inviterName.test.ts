/**
 * The inviter of a server hosted elsewhere is an account of that instance: its name's shortcodes
 * draw none of this instance's custom emoji.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'

const { discoverServer, resolveDisplayNameParts, t } = vi.hoisted(() => ({
  discoverServer: vi.fn(),
  resolveDisplayNameParts: vi.fn(() => undefined),
  t: (key: string) => key,
}))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t }),
}))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('vue-toastification', () => ({ useToast: () => ({ info: vi.fn(), error: vi.fn(), success: vi.fn() }) }))
vi.mock('@/services/federation', () => ({
  federationServerService: { discoverServer, joinServer: vi.fn() },
  remoteServerUuid: (id: string) => id.split('/servers/')[1] ?? null,
}))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: { user: { id: 'me' } } }) }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ servers: [], fetchServersForUser: vi.fn() }),
}))
vi.mock('@/stores/useInstanceSettings', () => ({
  useInstanceSettingsStore: () => ({ settings: { allowCustomEmojisInDisplayNames: true } }),
}))
vi.mock('@/composables/useOpenServer', () => ({ useOpenServer: () => vi.fn() }))
vi.mock('@/services/userDataService', () => ({ userDataService: { resolveDisplayNameParts } }))

import JoinFederatedServer from '../JoinFederatedServer.vue'

enableAutoUnmount(afterEach)

const UUID = 'eaa74f77-149a-4a43-9a0e-2a51a2a0078f'
const SERVER = {
  id: `https://chat.example/servers/${UUID}`, name: 'Hall', description: '', memberCount: 1, channels: [],
  inbox: `https://chat.example/servers/${UUID}/inbox`, discoverable: true, instance: 'chat.example',
  federationEnabled: true,
}

describe('JoinFederatedServer inviter', () => {
  it('resolves the inviter\'s name without this instance\'s custom emoji', async () => {
    discoverServer.mockResolvedValue({
      success: true, isInvite: true, server: SERVER,
      invite: { code: 'HALL', server: SERVER, createdBy: { username: 'alice', displayName: 'Alice :staff:' } },
    })
    mount(JoinFederatedServer, {
      props: { initialUrl: 'https://chat.example/invite/HALL' },
      global: { stubs: { Icon: true, DisplayName: true }, mocks: { $t: t } },
      attachTo: document.body,
    })
    await flushPromises()
    expect(resolveDisplayNameParts).toHaveBeenCalledWith('Alice :staff:', undefined, { customEmoji: false })
  })
})
