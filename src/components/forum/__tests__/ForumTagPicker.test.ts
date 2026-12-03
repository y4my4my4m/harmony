/**
 * The tags of a new or edited forum post: at most 5; moderated tags offered to MANAGE_THREADS
 * only, and a moderated tag already on the post kept and not removable without it
 * (forum_post_tags_checked).
 */

import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('@/components/forum/ForumEmoji.vue', () => ({ default: { template: '<span />' } }))
vi.mock('@/components/common/Icon.vue', () => ({ default: { template: '<span />' } }))

import ForumTagPicker from '../ForumTagPicker.vue'

const tag = (id: string, moderated = false) => ({
  id, channel_id: 'f', name: id, emoji: null, emoji_id: null, moderated, position: 0,
})
const tags = [tag('a'), tag('b'), tag('c'), tag('d'), tag('e'), tag('f'), tag('mod', true)]

const chip = (wrapper: ReturnType<typeof mount>, id: string) => wrapper.find(`[data-testid="forum-tag-${id}"]`)

describe('ForumTagPicker', () => {
  it('offers moderated tags to MANAGE_THREADS only', () => {
    const member = mount(ForumTagPicker, { props: { tags, modelValue: [], canModerate: false } })
    expect(chip(member, 'mod').exists()).toBe(false)
    const moderator = mount(ForumTagPicker, { props: { tags, modelValue: [], canModerate: true } })
    expect(chip(moderator, 'mod').exists()).toBe(true)
  })

  it('keeps a moderated tag on the post, which a member cannot remove', async () => {
    const wrapper = mount(ForumTagPicker, { props: { tags, modelValue: ['mod'], canModerate: false } })
    expect(chip(wrapper, 'mod').attributes('disabled')).toBeDefined()
    await chip(wrapper, 'mod').trigger('click')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })

  it('adds and removes tags in order', async () => {
    const wrapper = mount(ForumTagPicker, { props: { tags, modelValue: ['b'], canModerate: false } })
    await chip(wrapper, 'a').trigger('click')
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([['b', 'a']])
    await chip(wrapper, 'b').trigger('click')
    expect(wrapper.emitted('update:modelValue')?.[1]).toEqual([[]])
  })

  it('takes no sixth tag', async () => {
    const wrapper = mount(ForumTagPicker, { props: { tags, modelValue: ['a', 'b', 'c', 'd', 'e'], canModerate: true } })
    expect(chip(wrapper, 'f').attributes('disabled')).toBeDefined()
    await chip(wrapper, 'f').trigger('click')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    await chip(wrapper, 'a').trigger('click')
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([['b', 'c', 'd', 'e']])
  })
})
