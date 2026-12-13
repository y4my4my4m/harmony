/**
 * Create channel offers Forum where the instance lists 'forum-channels'. An instance before
 * 1.9.10 has no forums and its create_channel stores type 15 unchecked: Text and Voice alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'

const capabilities = vi.hoisted(() => ({ forums: true }))

vi.mock('@/services/instanceCapabilities', () => ({
  hasCapability: (name: string) => name !== 'forum-channels' || capabilities.forums,
}))
vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }))
vi.mock('@/supabase', () => {
  const head = { eq: async () => ({ count: 0, error: null }) }
  return { supabase: { rpc: vi.fn(async () => ({ data: { id: 'ch1' }, error: null })), from: () => ({ select: () => head }) } }
})
vi.mock('@/services/ChannelEncryptionService', () => ({ setChannelEncryption: vi.fn() }))
vi.mock('@/services/RoleService', () => ({ roleService: { getRolesForServer: vi.fn(async () => []) } }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ currentServerId: 's1', channels: [], privateChannels: {}, servers: [] }),
}))

import CreateChannel from '../CreateChannel.vue'

enableAutoUnmount(afterEach)

const global = {
  mocks: { $t: (key: string) => key },
  stubs: { transition: false, Icon: true, ToggleSwitch: true },
}

const types = () => Array.from(document.body.querySelectorAll<HTMLInputElement>('input[type="radio"]'))
  .map((radio) => radio.getAttribute('data-testid'))

beforeEach(() => {
  document.body.innerHTML = ''
  capabilities.forums = true
})

describe('Create channel Forum type', () => {
  it('is offered on an instance with forums', async () => {
    mount(CreateChannel, { props: { show: true, serverId: 's1' }, global, attachTo: document.body })
    await flushPromises()
    expect(types()).toEqual(['channel-type-text', 'channel-type-voice', 'channel-type-forum'])
  })

  it('is not offered on an instance before 1.9.10', async () => {
    capabilities.forums = false
    mount(CreateChannel, { props: { show: true, serverId: 's1' }, global, attachTo: document.body })
    await flushPromises()
    expect(types()).toEqual(['channel-type-text', 'channel-type-voice'])
  })
})
