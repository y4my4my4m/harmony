/**
 * ChannelEditModal.vue's General save closes the dialog through the same check as Close: with
 * unsaved Forum or Permissions edits it asks first, Cancel keeps the dialog open with those
 * edits, and `updated` and `close` follow the answer. Save Changes and Enter in the name field
 * take the same path. A save while the dialog stays open is the base of the next one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { Channel } from '@/types'

const { confirm, getForum, updateChannel, getRolesForServer, getChannelOverrides } = vi.hoisted(() => ({
  confirm: vi.fn(),
  getForum: vi.fn(),
  updateChannel: vi.fn(),
  getRolesForServer: vi.fn(),
  getChannelOverrides: vi.fn(),
}))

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
vi.mock('@/composables/useConfirmDialog', () => ({ useConfirmDialog: () => ({ confirm }) }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ updateChannel, servers: [], channels: [] }),
}))
vi.mock('@/services/userDataService', () => ({ userDataService: { getCurrentUser: () => ({ isAdmin: false }) } }))
vi.mock('@/services/RoleService', () => ({
  roleService: { getRolesForServer, getChannelOverrides },
  Permission: { VIEW_CHANNEL: 'VIEW_CHANNEL', SEND_MESSAGES: 'SEND_MESSAGES' },
  bitmaskToPermissions: (mask: bigint) => (mask ? { VIEW_CHANNEL: true, SEND_MESSAGES: true } : {}),
}))
vi.mock('@/services/channelPermissionGroups', () => ({
  channelPermissionGroups: () => [{ id: 'text', permissions: [{ key: 'VIEW_CHANNEL' }, { key: 'SEND_MESSAGES' }] }],
}))
vi.mock('@/services/ForumService', () => ({
  FORUM_TAG_LIMIT: 20,
  FORUM_TAG_NAME_MAX: 20,
  DEFAULT_FORUM_SETTINGS: {
    default_sort: 'activity', default_layout: 'list', require_tag: false,
    default_reaction_emoji: null, default_reaction_emoji_id: null,
  },
  forumErrorCode: () => null,
  forumService: { getForum, saveTags: vi.fn(), updateSettings: vi.fn() },
}))

async function stub(name: string) {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      name,
      props: ['channelId', 'channel', 'canManage', 'modelValue', 'label', 'describedby', 'dirtyRoleIds'],
      emits: ['change'],
      render: () => h('span', { class: name }),
    }),
  }
}
vi.mock('@/components/ChannelEncryptionSection.vue', () => stub('ChannelEncryptionSection'))
vi.mock('@/components/ChannelWebhooksSection.vue', () => stub('ChannelWebhooksSection'))
vi.mock('@/components/ChannelPermissionSync.vue', () => stub('ChannelPermissionSync'))
vi.mock('@/components/PermissionRoleEditor.vue', () => stub('PermissionRoleEditor'))
vi.mock('@/components/common/Icon.vue', () => stub('Icon'))
vi.mock('@/components/common/ToggleSwitch.vue', () => stub('ToggleSwitch'))
vi.mock('@/components/forum/ForumEmoji.vue', () => stub('ForumEmoji'))
vi.mock('@/components/EmojiPopup.vue', () => stub('EmojiPopup'))

const { default: ChannelEditModal } = await import('../ChannelEditModal.vue')

const forum = { id: 'f1', server_id: 's1', name: 'help', type: 15, description: null } as unknown as Channel

const mounted: Array<ReturnType<typeof mount>> = []
function mountModal() {
  const wrapper = mount(ChannelEditModal, {
    props: { show: true, channel: forum },
    attachTo: document.body,
  })
  mounted.push(wrapper)
  return wrapper
}
type W = ReturnType<typeof mountModal>

// Teleport renders into the document: VTU's teleport stub mounts its children again on each render.
const body = () => new DOMWrapper(document.body)
const tab = (id: string) => body().get(`.modal-tab[data-tab="${id}"]`)
const tagNames = () =>
  body().findAll('[data-testid="forum-settings-tag-name"]').map((input) => (input.element as HTMLInputElement).value)
const saveButton = () => body().get('.modal-footer .btn-primary')
const nameField = () => body().get('#channel-name')

async function editTag(name: string) {
  await tab('forum').trigger('click')
  await flushPromises()
  await body().get('[data-testid="forum-settings-tag-name"]').setValue(name)
  await tab('general').trigger('click')
  await flushPromises()
}

async function rename(name: string) {
  const field = nameField()
  ;(field.element as HTMLInputElement).value = name
  await field.trigger('input')
}

beforeEach(() => {
  setActivePinia(createPinia())
  confirm.mockReset()
  updateChannel.mockReset()
  updateChannel.mockResolvedValue(undefined)
  getRolesForServer.mockReset()
  getRolesForServer.mockResolvedValue([])
  getChannelOverrides.mockReset()
  getChannelOverrides.mockResolvedValue([])
  getForum.mockReset()
  getForum.mockResolvedValue({
    settings: {
      channel_id: 'f1', default_sort: 'activity', default_layout: 'list', require_tag: false,
      default_reaction_emoji: null, default_reaction_emoji_id: null,
    },
    tags: [{ id: 't1', channel_id: 'f1', name: 'question', emoji: null, emoji_id: null, moderated: false, position: 0 }],
  })
})

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
})

describe('ChannelEditModal General save over unsaved edits of another tab', () => {
  it('asks before Save Changes closes over an edited forum tag; Cancel keeps the dialog and the edit', async () => {
    confirm.mockResolvedValue(false)
    const wrapper = mountModal()
    await flushPromises()
    await editTag('answered')
    await saveButton().trigger('click')
    await flushPromises()
    expect(updateChannel).toHaveBeenCalledTimes(0)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('close')).toBeUndefined()
    await tab('forum').trigger('click')
    await flushPromises()
    expect(tagNames()).toEqual(['answered'])
  })

  it('saves a rename on Enter, then asks; Cancel keeps the dialog, and Discard closes with `updated`', async () => {
    confirm.mockResolvedValue(false)
    const wrapper = mountModal()
    await flushPromises()
    await editTag('answered')
    await rename('faq')
    await nameField().trigger('keydown', { key: 'Enter', keyCode: 13 })
    await flushPromises()
    expect(updateChannel).toHaveBeenCalledTimes(1)
    expect(updateChannel.mock.calls[0][0]).toMatchObject({ id: 'f1', name: 'faq' })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(wrapper.emitted('updated')).toBeUndefined()
    expect((nameField().element as HTMLInputElement).value).toBe('faq')

    // General holds nothing unsaved now: Close asks for the forum tag alone, once.
    confirm.mockResolvedValue(true)
    await body().get('.modal-close').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(wrapper.emitted('updated')).toHaveLength(1)
    expect(wrapper.emitted('updated')![0][0]).toMatchObject({ id: 'f1', name: 'faq' })
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('asks before a General save closes over unsaved Permissions edits', async () => {
    confirm.mockResolvedValue(false)
    getRolesForServer.mockResolvedValue([{ id: 'everyone', name: '@everyone', position: 0, is_default: true, color: null }])
    const wrapper = mountModal()
    await flushPromises()
    await tab('permissions').trigger('click')
    await flushPromises()
    wrapper.findComponent({ name: 'ToggleSwitch' }).vm.$emit('change', true)
    await flushPromises()
    await tab('general').trigger('click')
    await flushPromises()
    await saveButton().trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('close')).toBeUndefined()
  })

  it('asks nothing once the Permissions edits are back at the stored state', async () => {
    getRolesForServer.mockResolvedValue([{ id: 'everyone', name: '@everyone', position: 0, is_default: true, color: null }])
    getChannelOverrides.mockResolvedValue([{ target_type: 'role', role_id: 'everyone', allow_permissions: 0, deny_permissions: 3 }])
    const wrapper = mountModal()
    await flushPromises()
    await tab('permissions').trigger('click')
    await flushPromises()
    const dirtyRoles = () => [...wrapper.findComponent({ name: 'PermissionRoleEditor' }).props('dirtyRoleIds')]
    const switchPrivate = async (on: boolean) => {
      wrapper.findComponent({ name: 'ToggleSwitch' }).vm.$emit('change', on)
      await flushPromises()
    }
    await switchPrivate(false)
    expect(dirtyRoles()).toEqual(['everyone'])
    await switchPrivate(true)
    expect(dirtyRoles()).toEqual([])
    await tab('general').trigger('click')
    await rename('faq')
    await saveButton().trigger('click')
    await flushPromises()
    expect(updateChannel).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('closes at once with `updated` when no other tab holds an edit', async () => {
    const wrapper = mountModal()
    await flushPromises()
    await tab('forum').trigger('click')
    await flushPromises()
    await tab('general').trigger('click')
    await rename('faq')
    await saveButton().trigger('click')
    await flushPromises()
    expect(updateChannel).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
    expect(wrapper.emitted('updated')).toHaveLength(1)
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('saves a name changed back after a save the dialog stayed open over', async () => {
    confirm.mockResolvedValue(false)
    mountModal()
    await flushPromises()
    await editTag('answered')
    await rename('faq')
    await saveButton().trigger('click')
    await flushPromises()
    await rename('help')
    await saveButton().trigger('click')
    await flushPromises()
    expect(updateChannel).toHaveBeenCalledTimes(2)
    expect(updateChannel.mock.calls[1][0]).toMatchObject({ id: 'f1', name: 'help' })
  })
})
