/**
 * ChannelEditModal.vue's Forum tab: its draft survives a switch to another tab, and closing the
 * dialog with unsaved forum settings asks before they are dropped, as General and Permissions do.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { Channel } from '@/types'

const { confirm, getForum } = vi.hoisted(() => ({ confirm: vi.fn(), getForum: vi.fn() }))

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
  useServerChannelStore: () => ({ updateChannel: vi.fn(), servers: [], channels: [] }),
}))
vi.mock('@/services/userDataService', () => ({ userDataService: { getCurrentUser: () => ({ isAdmin: false }) } }))
vi.mock('@/services/RoleService', () => ({
  roleService: { getRolesForServer: vi.fn().mockResolvedValue([]), getChannelOverrides: vi.fn().mockResolvedValue([]) },
  Permission: {},
  bitmaskToPermissions: () => ({}),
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
  return { default: defineComponent({ name, props: ['channelId', 'channel', 'canManage'], render: () => h('span', { class: name }) }) }
}
vi.mock('@/components/ChannelEncryptionSection.vue', () => stub('ChannelEncryptionSection'))
vi.mock('@/components/ChannelWebhooksSection.vue', () => stub('ChannelWebhooksSection'))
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

// Teleport renders into the document: VTU's teleport stub mounts its children again on each render.
const body = () => new DOMWrapper(document.body)
const tab = (id: string) => body().get(`.modal-tab[data-tab="${id}"]`)
const tagNames = () =>
  body().findAll('[data-testid="forum-settings-tag-name"]').map((input) => (input.element as HTMLInputElement).value)

beforeEach(() => {
  setActivePinia(createPinia())
  confirm.mockReset()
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

describe('ChannelEditModal forum settings draft', () => {
  it('keeps an edited tag name across a switch to General and back', async () => {
    mountModal()
    await flushPromises()
    await tab('forum').trigger('click')
    await flushPromises()
    await body().get('[data-testid="forum-settings-tag-name"]').setValue('answered')
    await tab('general').trigger('click')
    await tab('forum').trigger('click')
    await flushPromises()
    expect(tagNames()).toEqual(['answered'])
    expect(getForum).toHaveBeenCalledTimes(1)
  })

  it('asks once before closing over an edited tag; cancel keeps the dialog and the edit', async () => {
    confirm.mockResolvedValue(false)
    const wrapper = mountModal()
    await flushPromises()
    await tab('forum').trigger('click')
    await flushPromises()
    await body().get('[data-testid="forum-settings-tag-name"]').setValue('answered')
    await body().get('.modal-close').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(tagNames()).toEqual(['answered'])

    // From another tab too.
    await tab('general').trigger('click')
    await body().get('.modal-close').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(wrapper.emitted('close')).toBeUndefined()
  })

  it('closes at once when the forum settings are unchanged', async () => {
    const wrapper = mountModal()
    await flushPromises()
    await tab('forum').trigger('click')
    await flushPromises()
    await body().get('.modal-close').trigger('click')
    await flushPromises()
    expect(confirm).not.toHaveBeenCalled()
    expect(wrapper.emitted('close')).toHaveLength(1)
  })
})
