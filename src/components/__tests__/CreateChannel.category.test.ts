/**
 * Create channel opened from a category names it under the title, as Discord's "in <category>";
 * a private category's note sits with the Private channel toggle.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key)
const store = vi.hoisted(() => ({ privateIds: new Set<string>() }))

vi.mock('@/services/instanceCapabilities', () => ({ hasCapability: () => true }))
vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }))
vi.mock('@/supabase', () => {
  const counted = { eq: () => counted, then: (resolve: (v: unknown) => unknown) => resolve({ count: 0, error: null }) }
  return {
    supabase: {
      rpc: vi.fn(async () => ({ data: { id: 'ch1' }, error: null })),
      from: (table: string) => ({
        select: () => table === 'server_encryption_settings'
          ? { eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }
          : counted,
      }),
    },
  }
})
vi.mock('@/services/ChannelEncryptionService', () => ({ setChannelEncryption: vi.fn() }))
vi.mock('@/services/RoleService', () => ({ roleService: { getRolesForServer: vi.fn(async () => []) } }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({
    currentServerId: 's1',
    channels: [],
    privateChannels: {},
    servers: [],
    categories: [{ id: 'cat-general', name: 'General' }, { id: 'cat-staff', name: 'Staff' }],
    isPrivateCategory: (id: string) => store.privateIds.has(id),
  }),
}))
vi.mock('@/composables/useHapticSettings', () => ({ useHapticSettings: () => ({ triggerToggle: vi.fn() }) }))

import CreateChannel from '../CreateChannel.vue'

enableAutoUnmount(afterEach)

async function open(categoryId?: string | null) {
  mount(CreateChannel, {
    props: { serverId: 's1', show: true, categoryId },
    attachTo: document.body,
    global: { mocks: { $t: t }, stubs: { transition: false, Icon: true } },
  })
  await flushPromises()
}

const note = () => document.body.querySelector('[data-testid="create-channel-private-category"]')

describe('CreateChannel category', () => {
  afterEach(() => store.privateIds.clear())

  it('names the category under the title', async () => {
    await open('cat-general')
    expect(document.body.textContent).toContain('channel.createIn:{"category":"General"}')
    expect(document.body.textContent).not.toContain('channel.createNew')
    expect(note()).toBeNull()
  })

  it('keeps the plain subtitle outside a category', async () => {
    await open(null)
    expect(document.body.textContent).toContain('channel.createNew')
    expect(document.body.textContent).not.toContain('channel.createIn')
  })

  it('puts a private category note with the Private channel toggle', async () => {
    store.privateIds.add('cat-staff')
    await open('cat-staff')
    expect(document.body.textContent).toContain('channel.createIn:{"category":"Staff"}')
    expect(note()?.textContent?.trim()).toBe('category.private.channelFollows:{"category":"Staff"}')
    expect(note()?.closest('.encryption-option')?.textContent).toContain('channel.private.label')
  })
})
