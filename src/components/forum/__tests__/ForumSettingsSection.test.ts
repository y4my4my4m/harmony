/**
 * Forum settings form: nothing is shown or saved until the forum's tags are read; a failed read
 * shows an error with a retry; a save deletes the tags removed in the form and no other
 * (save_forum_tags p_removed); a save again after the settings write failed changes the tags the
 * first save stored.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const service = vi.hoisted(() => ({
  getForum: vi.fn(),
  saveTags: vi.fn(),
  updateSettings: vi.fn(),
}))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }))
vi.mock('@/components/forum/ForumEmoji.vue', () => ({ default: { template: '<span />' } }))
vi.mock('@/components/common/Icon.vue', () => ({ default: { template: '<span />' } }))
vi.mock('@/components/EmojiPopup.vue', () => ({ default: { template: '<span />' } }))
vi.mock('@/services/ForumService', () => ({
  FORUM_TAG_LIMIT: 20,
  FORUM_TAG_NAME_MAX: 20,
  DEFAULT_FORUM_SETTINGS: {
    default_sort: 'activity',
    default_layout: 'list',
    require_tag: false,
    default_reaction_emoji: null,
    default_reaction_emoji_id: null,
  },
  forumErrorCode: () => null,
  forumService: service,
}))

import ForumSettingsSection from '../ForumSettingsSection.vue'

const settings = {
  channel_id: 'f1',
  default_sort: 'activity',
  default_layout: 'list',
  require_tag: false,
  default_reaction_emoji: null,
  default_reaction_emoji_id: null,
}
const tag = (id: string, name: string, position: number) => ({
  id, channel_id: 'f1', name, emoji: null, emoji_id: null, moderated: false, position,
})
const stored = () => [tag('t1', 'question', 0), tag('t2', 'solved', 1), tag('t3', 'bug', 2)]

const count = (wrapper: ReturnType<typeof mount>, id: string) => wrapper.findAll(`[data-testid="${id}"]`).length
const names = (wrapper: ReturnType<typeof mount>) =>
  wrapper.findAll('[data-testid="forum-settings-tag-name"]').map((input) => (input.element as HTMLInputElement).value)

beforeEach(() => {
  setActivePinia(createPinia())
  service.getForum.mockReset()
  service.saveTags.mockReset()
  service.updateSettings.mockReset()
  service.saveTags.mockImplementation(async () => stored())
  service.updateSettings.mockImplementation(async () => settings)
})

describe('ForumSettingsSection', () => {
  it('shows no form and no Save until the tags are read', async () => {
    let answer: (v: unknown) => void = () => {}
    service.getForum.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    const wrapper = mount(ForumSettingsSection, { props: { channelId: 'f1' } })
    await flushPromises()
    expect(count(wrapper, 'forum-settings-save')).toBe(0)
    expect(count(wrapper, 'forum-settings-add-tag')).toBe(0)
    expect(wrapper.find('[role="status"]').text()).toBe('common.loading')

    answer({ settings, tags: stored() })
    await flushPromises()
    expect(count(wrapper, 'forum-settings-save')).toBe(1)
    expect(names(wrapper)).toEqual(['question', 'solved', 'bug'])
  })

  it('a failed read shows an error and a retry, and saves nothing', async () => {
    service.getForum.mockRejectedValueOnce(new Error('network'))
    const wrapper = mount(ForumSettingsSection, { props: { channelId: 'f1' } })
    await flushPromises()
    expect(wrapper.find('[data-testid="forum-settings-load-error"]').text()).toBe('forum.settings.loadFailed')
    expect(count(wrapper, 'forum-settings-save')).toBe(0)
    expect(count(wrapper, 'forum-settings-tag-name')).toBe(0)
    expect(service.saveTags).not.toHaveBeenCalled()

    service.getForum.mockResolvedValueOnce({ settings, tags: stored() })
    await wrapper.find('[data-testid="forum-settings-retry"]').trigger('click')
    await flushPromises()
    expect(count(wrapper, 'forum-settings-load-error')).toBe(0)
    expect(names(wrapper)).toEqual(['question', 'solved', 'bug'])
    expect(count(wrapper, 'forum-settings-save')).toBe(1)
  })

  it('a rename removes no tag', async () => {
    service.getForum.mockResolvedValue({ settings, tags: stored() })
    const wrapper = mount(ForumSettingsSection, { props: { channelId: 'f1' } })
    await flushPromises()
    await wrapper.findAll('[data-testid="forum-settings-tag-name"]')[0].setValue('questions')
    await wrapper.find('[data-testid="forum-settings-save"]').trigger('click')
    await flushPromises()
    expect(service.saveTags).toHaveBeenCalledTimes(1)
    const [channel, list, removed] = service.saveTags.mock.calls[0]
    expect(channel).toBe('f1')
    expect(list.map((t: { id?: string; name: string }) => `${t.id}:${t.name}`)).toEqual(['t1:questions', 't2:solved', 't3:bug'])
    expect(removed).toEqual([])
  })

  it('a tag deleted in the form is the one removed', async () => {
    service.getForum.mockResolvedValue({ settings, tags: stored() })
    const wrapper = mount(ForumSettingsSection, { props: { channelId: 'f1' } })
    await flushPromises()
    await wrapper.find('[data-testid="forum-settings-add-tag"]').trigger('click')
    await wrapper.findAll('[data-testid="forum-settings-tag-name"]')[3].setValue('draft')
    const remove = () => wrapper.findAll('[data-testid="forum-settings-tag-remove"]')
    await remove()[3].trigger('click')
    await remove()[1].trigger('click')
    await wrapper.find('[data-testid="forum-settings-save"]').trigger('click')
    await flushPromises()
    const [, list, removed] = service.saveTags.mock.calls[0]
    expect(list.map((t: { id?: string }) => t.id)).toEqual(['t1', 't3'])
    expect(removed).toEqual(['t2'])
  })

  it('a reload of the form forgets the removals of the last save', async () => {
    service.getForum.mockResolvedValue({ settings, tags: stored() })
    service.saveTags.mockImplementation(async () => [tag('t1', 'question', 0), tag('t3', 'bug', 1), tag('t9', 'from the bridge', 2)])
    const wrapper = mount(ForumSettingsSection, { props: { channelId: 'f1' } })
    await flushPromises()
    await wrapper.findAll('[data-testid="forum-settings-tag-remove"]')[1].trigger('click')
    await wrapper.find('[data-testid="forum-settings-save"]').trigger('click')
    await flushPromises()
    expect(names(wrapper)).toEqual(['question', 'bug', 'from the bridge'])

    await wrapper.findAll('[data-testid="forum-settings-tag-name"]')[0].setValue('questions')
    await wrapper.find('[data-testid="forum-settings-save"]').trigger('click')
    await flushPromises()
    expect(service.saveTags.mock.calls[1][2]).toEqual([])
  })

  it('a save again after the settings write failed changes the stored tags rather than adding them', async () => {
    service.getForum.mockResolvedValue({ settings, tags: stored() })
    // save_forum_tags: the listed tags at positions 0..n-1, the removed one gone.
    service.saveTags.mockImplementation(async () => [tag('t1', 'question', 0), tag('t3', 'bug', 1), tag('t4', 'new one', 2)])
    service.updateSettings.mockRejectedValueOnce(new Error('network'))
    const wrapper = mount(ForumSettingsSection, { props: { channelId: 'f1' } })
    await flushPromises()
    await wrapper.find('[data-testid="forum-settings-add-tag"]').trigger('click')
    await wrapper.findAll('[data-testid="forum-settings-tag-name"]')[3].setValue('new one')
    await wrapper.findAll('[data-testid="forum-settings-tag-remove"]')[1].trigger('click')
    await wrapper.find('[data-testid="forum-settings-save"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="forum-settings-error"]').text()).toBe('forum.settings.failed')

    await wrapper.find('[data-testid="forum-settings-save"]').trigger('click')
    await flushPromises()
    expect(service.saveTags).toHaveBeenCalledTimes(2)
    const [, list, removed] = service.saveTags.mock.calls[1]
    expect(list.map((t: { id?: string; name: string }) => `${t.id}:${t.name}`)).toEqual(['t1:question', 't3:bug', 't4:new one'])
    expect(removed).toEqual([])
    expect(service.updateSettings).toHaveBeenCalledTimes(2)
    expect(wrapper.findAll('[data-testid="forum-settings-error"]')).toHaveLength(0)
  })
})
