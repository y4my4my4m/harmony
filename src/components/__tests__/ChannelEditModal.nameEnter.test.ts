/**
 * ChannelEditModal.vue's name field under an input method: the text of an open composition is
 * not rewritten, the Enter that commits the conversion saves nothing (Chromium: isComposing;
 * WebKit: keyCode 229 right after compositionend), and a plain Enter saves the committed name.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { Channel } from '@/types'

const { updateChannel } = vi.hoisted(() => ({ updateChannel: vi.fn() }))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }))
vi.mock('@/composables/useServerPermissions', async () => {
  const { computed } = await import('vue')
  return {
    useServerPermissions: () => ({
      canManageChannels: computed(() => true),
      canManageWebhooks: computed(() => false),
      isCurrentUserServerOwner: computed(() => false),
    }),
  }
})
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ updateChannel, servers: [], channels: [] }),
}))
vi.mock('@/services/userDataService', () => ({ userDataService: { getCurrentUser: () => ({ isAdmin: false }) } }))
vi.mock('@/services/RoleService', () => ({
  roleService: { getRolesForServer: vi.fn().mockResolvedValue([]), getChannelOverrides: vi.fn().mockResolvedValue([]) },
  Permission: {},
  bitmaskToPermissions: () => ({}),
}))

async function stub(name: string) {
  const { defineComponent, h } = await import('vue')
  return { default: defineComponent({ name, props: ['channelId', 'channel', 'canManage'], render: () => h('span', { class: name }) }) }
}
vi.mock('@/components/ChannelEncryptionSection.vue', () => stub('ChannelEncryptionSection'))
vi.mock('@/components/ChannelWebhooksSection.vue', () => stub('ChannelWebhooksSection'))
vi.mock('@/components/common/Icon.vue', () => stub('Icon'))
vi.mock('@/components/common/ToggleSwitch.vue', () => stub('ToggleSwitch'))

const { default: ChannelEditModal } = await import('../ChannelEditModal.vue')

const channel = { id: 'c1', server_id: 's1', name: 'ops', type: 0, description: null } as unknown as Channel

beforeEach(() => {
  updateChannel.mockReset()
  updateChannel.mockResolvedValue(undefined)
})

describe('ChannelEditModal name field Enter', () => {
  it('saves nothing on the Enter that commits a conversion, and saves on a plain Enter', async () => {
    const wrapper = mount(ChannelEditModal, {
      props: { show: true, channel },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()
    const name = wrapper.get('#channel-name')
    const field = name.element as HTMLInputElement
    await name.trigger('compositionstart')
    field.value = 'おしらせ'
    field.dispatchEvent(new InputEvent('input', { isComposing: true, data: 'おしらせ' }))
    await flushPromises()
    expect(field.value).toBe('おしらせ')
    await name.trigger('keydown', { key: 'Enter', keyCode: 229, isComposing: true })
    await name.trigger('compositionend')
    await name.trigger('keydown', { key: 'Enter', keyCode: 229, isComposing: false })
    await flushPromises()
    expect(updateChannel).not.toHaveBeenCalled()
    expect(wrapper.emitted('close')).toBeUndefined()

    await name.trigger('keydown', { key: 'Enter', keyCode: 13 })
    await flushPromises()
    expect(updateChannel).toHaveBeenCalledTimes(1)
    expect(updateChannel.mock.calls[0][0]).toMatchObject({ id: 'c1', name: 'おしらせ' })
    wrapper.unmount()
  })
})
