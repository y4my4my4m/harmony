/**
 * The tag editor of the post shown, in a view that shows another post in its place: the draft
 * belongs to the post it was opened on, and a save answers for the post it was made for.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const service = vi.hoisted(() => ({ setPostTags: vi.fn(), getForum: vi.fn() }))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('@/services/ForumService', () => ({
  forumService: service,
  forumErrorCode: () => null,
  DEFAULT_FORUM_SETTINGS: { default_sort: 'activity', default_layout: 'list', require_tag: false },
}))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/components/forum/ForumTagChip.vue', () => ({ default: { template: '<span />' } }))
vi.mock('@/components/forum/ForumTagPicker.vue', () => ({
  default: defineComponent({
    props: { modelValue: { type: Array, required: true } },
    emits: ['update:modelValue'],
    setup(props, { emit }) {
      return () => h('button', {
        type: 'button',
        'data-testid': 'pick',
        'data-value': (props.modelValue as string[]).join(','),
        onClick: () => emit('update:modelValue', [...(props.modelValue as string[]), 'b']),
      })
    },
  }),
}))

import ForumPostTags from '../ForumPostTags.vue'
import { useForumStore } from '@/stores/useForum'
import { useThreadsStore } from '@/stores/useThreads'

const tag = (id: string) => ({ id, channel_id: 'f', name: id, emoji: null, emoji_id: null, moderated: false, position: 0 })
const p1 = { id: 'p1', channel_id: 'f', applied_tags: ['a'] }
const p2 = { id: 'p2', channel_id: 'f', applied_tags: [] as string[] }

function mountTags() {
  const forum = useForumStore()
  forum.setTags('f', [tag('a'), tag('b')])
  const threads = useThreadsStore()
  threads.upsert({ ...p1 } as never)
  threads.upsert({ ...p2 } as never)
  return mount(ForumPostTags, { props: { post: p1, canModerate: false } })
}

describe('ForumPostTags across posts', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    service.setPostTags.mockReset()
  })

  it('closes the editor of one post when another is shown, and opens on the shown post\'s tags', async () => {
    const wrapper = mountTags()
    ;(wrapper.vm as unknown as { startEdit: () => void }).startEdit()
    await flushPromises()
    await wrapper.get('[data-testid="pick"]').trigger('click')
    expect(wrapper.get('[data-testid="pick"]').attributes('data-value')).toBe('a,b')

    await wrapper.setProps({ post: p2 })
    expect(wrapper.find('[data-testid="pick"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="forum-post-save-tags"]').exists()).toBe(false)

    ;(wrapper.vm as unknown as { startEdit: () => void }).startEdit()
    await flushPromises()
    expect(wrapper.get('[data-testid="pick"]').attributes('data-value')).toBe('')
    service.setPostTags.mockResolvedValue(['b'])
    await wrapper.get('[data-testid="pick"]').trigger('click')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(service.setPostTags).toHaveBeenCalledWith('p2', ['b'])
  })

  it('patches the post a save was made for, and tells the view nothing once another is shown', async () => {
    const wrapper = mountTags()
    let answer!: (applied: string[]) => void
    service.setPostTags.mockReturnValue(new Promise<string[]>((resolve) => { answer = resolve }))
    ;(wrapper.vm as unknown as { startEdit: () => void }).startEdit()
    await flushPromises()
    await wrapper.get('[data-testid="pick"]').trigger('click')
    await wrapper.get('form').trigger('submit')
    expect(service.setPostTags).toHaveBeenCalledWith('p1', ['a', 'b'])

    await wrapper.setProps({ post: p2 })
    ;(wrapper.vm as unknown as { startEdit: () => void }).startEdit()
    await flushPromises()
    expect(wrapper.get('[data-testid="forum-post-save-tags"]').attributes('disabled')).toBeUndefined()

    answer(['a', 'b'])
    await flushPromises()
    const threads = useThreadsStore()
    expect(threads.byId.p1.applied_tags).toEqual(['a', 'b'])
    expect(threads.byId.p2.applied_tags).toEqual([])
    expect(wrapper.emitted('updated')).toBeUndefined()
    expect(wrapper.find('[data-testid="pick"]').exists()).toBe(true)
  })
})
