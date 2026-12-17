/**
 * The new-post form publishes on Post or Enter only, once per press, and keeps the draft through
 * any refusal: the composer holds its text and files (holdDraft) until create_forum_post has
 * stored the post. A GIF or sticker pick waits with the draft. The form has no microphone.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const createPost = vi.fn()
const composer = { send: vi.fn(), sent: vi.fn(), restoreAttachments: vi.fn(), insertAtCaret: vi.fn(() => true) }
const drafts = { cleared: [] as string[] }
let attached: Array<Record<string, unknown>> = []

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key} ${JSON.stringify(params)}` : key),
  }),
}))
vi.mock('@/services/ForumService', () => ({
  forumService: { createPost: (...args: unknown[]) => createPost(...args) },
  forumErrorCode: (error: { message?: string } | null) =>
    /\b(FORUM_TAG_[A-Z]+)\b/.exec(error?.message ?? '')?.[1] ?? null,
}))
vi.mock('@/services/privateMedia', () => ({
  mediaRoom: ({ channelId }: { channelId: string }) => `c/${channelId}`,
  attachmentParts: async (files: Array<{ name: string }>) =>
    files.map((file) => ({ type: 'file', url: `https://media/${file.name}`, fileType: 'image', fileName: file.name })),
}))
vi.mock('@/services/core/channelMessageEncryption', () => ({ isChannelEncryptionError: () => false }))
vi.mock('@/services/AutoModService', () => ({
  isModerationRejectionCode: (code?: string | null) => !!code && /AUTOMOD_BLOCKED|MEMBER_TIMED_OUT/.test(code),
}))
vi.mock('@/composables/useEncryptionFallbackPrompt', () => ({
  useEncryptionFallbackPrompt: () => ({
    runWithEncryptionFallback: async (run: (options: { allowPlaintextFallback: boolean }) => Promise<unknown>) => {
      try {
        return { status: 'ok', result: await run({ allowPlaintextFallback: false }) }
      } catch (error) {
        return { status: 'error', error }
      }
    },
  }),
}))
vi.mock('@/stores/drafts', () => ({
  useDraftsStore: () => ({
    makeKey: (type: string, id: string) => `${type}:${id}`,
    getDraft: () => '',
    saveDraft: vi.fn(),
    clearDraft: (key: string) => { drafts.cleared.push(key) },
  }),
}))
vi.mock('@/stores/draftAttachments', () => ({ draftAttachments: () => attached }))
vi.mock('@/utils/channelComposerParts', () => ({
  channelComposerParts: async (text: string) => [{ type: 'text', text }],
}))
vi.mock('@/services/emojiShortcodeResolver', () => ({ getEmojiShortcodeForInsert: () => ':wave:' }))
vi.mock('@/utils/klipyAttribution', () => ({ isVideoMessageUrl: (url: string) => url.endsWith('.mp4') }))
vi.mock('@/components/common/Icon.vue', () => ({ default: { template: '<span />' } }))
vi.mock('@/components/forum/ForumTagPicker.vue', () => ({ default: { name: 'ForumTagPicker', template: '<div />' } }))
vi.mock('@/components/MediaPickerPopup.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      name: 'MediaPickerPopup',
      emits: ['sendGif', 'sendSticker', 'sendEmoji'],
      render: () => h('div', { 'data-testid': 'media-picker' }),
    }),
  }
})
// The composer's contract: `send` emits the draft and, under holdDraft, clears nothing.
vi.mock('@/components/MessageInput.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      name: 'MessageInput',
      props: {
        modelValue: { type: String, default: '' },
        draftKey: { type: String, default: '' },
        allowVoice: { type: Boolean, default: true },
        holdDraft: { type: Boolean, default: false },
      },
      emits: ['update:modelValue', 'sendMessage', 'sendGif', 'toggleGiphy', 'toggleEmojiList'],
      setup(props, { emit, expose }) {
        composer.send.mockImplementation(() => emit('sendMessage', props.modelValue, attached))
        expose({ ...composer, gifTriggerRef: null, emojiTriggerRef: null, composerRef: null })
        return () => h('div', { 'data-testid': 'composer' })
      },
    }),
  }
})

import ForumNewPost from '../ForumNewPost.vue'

const CHANNEL = 'f0f00000-0000-4000-8000-000000000001'
const gif = (url = 'https://static.klipy.com/cat.gif') => ({
  id: 'g1', title: 'Cat', media_formats: { gif: { url }, gifpreview: { url }, mp4: { url }, webm: { url } },
})
const sticker = { id: 's1', url: 'https://media/sticker.png', name: 'wave', description: 'A wave' }
const file = (name = 'a.png') => ({ name, type: 'image/png', size: 1, uploadStatus: 'completed', uploadedUrl: `https://media/${name}` })

const mountForm = (props: Record<string, unknown> = {}) => mount(ForumNewPost, {
  props: { channelId: CHANNEL, serverId: 'server-1', tags: [], canModerate: false, requireTag: false, initialTitle: 'Export help', ...props },
  attachTo: document.body,
})

type Wrapper = ReturnType<typeof mountForm>
const input = (wrapper: Wrapper) => wrapper.findComponent({ name: 'MessageInput' })
const errorText = (wrapper: Wrapper) => wrapper.find('[data-testid="forum-new-post-error"]')
const picks = (wrapper: Wrapper) => wrapper.findAll('[data-testid="forum-new-post-pick"]')
const pressPost = async (wrapper: Wrapper) => {
  await wrapper.find('[data-testid="forum-new-post-submit"]').trigger('click')
  await flushPromises()
}
/** Text typed in the composer, then Enter. */
const sendFromComposer = async (wrapper: Wrapper, text: string, files: Array<Record<string, unknown>> = []) => {
  attached = files
  input(wrapper).vm.$emit('update:modelValue', text)
  await flushPromises()
  input(wrapper).vm.$emit('sendMessage', text, files)
  await flushPromises()
}

beforeEach(() => {
  createPost.mockReset()
  createPost.mockResolvedValue({ threadId: 'thread-1', message: {} })
  Object.values(composer).forEach((spy) => spy.mockClear())
  drafts.cleared = []
  attached = []
})

describe('ForumNewPost draft through a refusal', () => {
  it('asks the composer to hold its draft and offers no microphone', () => {
    const wrapper = mountForm()
    expect(input(wrapper).props('holdDraft')).toBe(true)
    expect(input(wrapper).props('allowVoice')).toBe(false)
  })

  it('keeps text and files when the title is missing', async () => {
    const wrapper = mountForm({ initialTitle: '' })
    await sendFromComposer(wrapper, 'Where is the export button', [file()])

    expect(createPost).not.toHaveBeenCalled()
    expect(errorText(wrapper).text()).toBe('forum.newPost.titleRequired')
    expect(composer.sent).not.toHaveBeenCalled()
    expect(composer.restoreAttachments).not.toHaveBeenCalled()
    expect(input(wrapper).props('modelValue')).toBe('Where is the export button')
  })

  it('keeps text and files when a required tag is missing', async () => {
    const tags = [{ id: 't1', channel_id: CHANNEL, name: 'bug', emoji: null, emoji_id: null, moderated: false, position: 0 }]
    const wrapper = mountForm({ tags, requireTag: true })
    await sendFromComposer(wrapper, 'hello', [file()])

    expect(createPost).not.toHaveBeenCalled()
    expect(errorText(wrapper).text()).toBe('forum.errors.FORUM_TAG_REQUIRED')
    expect(composer.sent).not.toHaveBeenCalled()
    expect(composer.restoreAttachments).not.toHaveBeenCalled()
  })

  it('keeps the draft when the server refuses the post', async () => {
    createPost.mockRejectedValue(Object.assign(new Error('FORUM_TAG_UNKNOWN'), { code: '22023' }))
    const wrapper = mountForm()
    await sendFromComposer(wrapper, 'hello', [file()])

    expect(createPost).toHaveBeenCalledTimes(1)
    expect(errorText(wrapper).text()).toBe('forum.errors.FORUM_TAG_UNKNOWN')
    expect(composer.sent).not.toHaveBeenCalled()
    expect(composer.restoreAttachments).not.toHaveBeenCalled()
    expect(input(wrapper).props('modelValue')).toBe('hello')
    expect(wrapper.emitted('created')).toBeUndefined()
  })

  it('shows the AutoMod notice of a blocked post and keeps the draft', async () => {
    createPost.mockRejectedValue(Object.assign(new Error('Keep it clean.'), { code: 'AUTOMOD_BLOCKED' }))
    const wrapper = mountForm()
    await sendFromComposer(wrapper, 'forbidden')

    expect(errorText(wrapper).text()).toBe('Keep it clean.')
    expect(composer.sent).not.toHaveBeenCalled()
    expect(input(wrapper).props('modelValue')).toBe('forbidden')
  })

  it('drops a selected tag the forum no longer has', async () => {
    const tag = (id: string) => ({ id, channel_id: CHANNEL, name: id, emoji: null, emoji_id: null, moderated: false, position: 0 })
    const wrapper = mountForm({ tags: [tag('t1'), tag('t2')] })
    wrapper.findComponent({ name: 'ForumTagPicker' }).vm.$emit('update:modelValue', ['t1', 't2'])
    await wrapper.setProps({ tags: [tag('t2')] })
    await sendFromComposer(wrapper, 'hello')

    expect(createPost.mock.calls[0][0].tagIds).toEqual(['t2'])
  })

  it('clears the composer once the post exists', async () => {
    const wrapper = mountForm()
    await sendFromComposer(wrapper, 'hello', [file()])

    expect(createPost).toHaveBeenCalledTimes(1)
    expect(createPost.mock.calls[0][0]).toMatchObject({
      channelId: CHANNEL,
      title: 'Export help',
      content: [{ type: 'text', text: 'hello' }, { type: 'file', fileName: 'a.png' }],
    })
    expect(composer.sent).toHaveBeenCalledTimes(1)
    expect(drafts.cleared).toEqual([`channel:${CHANNEL}`])
    expect(wrapper.emitted('created')).toEqual([['thread-1']])
  })
})

describe('ForumNewPost publishes on Post only', () => {
  it('adds a GIF picked with /gif to the draft', async () => {
    const wrapper = mountForm()
    input(wrapper).vm.$emit('sendGif', gif())
    await flushPromises()

    expect(createPost).not.toHaveBeenCalled()
    expect(picks(wrapper)).toHaveLength(1)

    await pressPost(wrapper)
    expect(createPost).toHaveBeenCalledTimes(1)
    expect(createPost.mock.calls[0][0].content).toEqual([
      { type: 'file', url: 'https://static.klipy.com/cat.gif', fileType: 'image' },
    ])
  })

  it('adds a GIF from the picker to the draft and posts it after the typed text', async () => {
    const wrapper = mountForm()
    input(wrapper).vm.$emit('update:modelValue', 'look at this')
    input(wrapper).vm.$emit('toggleGiphy')
    await flushPromises()
    wrapper.findComponent({ name: 'MediaPickerPopup' }).vm.$emit('sendGif', gif('https://static.klipy.com/clip.mp4'))
    await flushPromises()

    expect(createPost).not.toHaveBeenCalled()
    expect(picks(wrapper)).toHaveLength(1)
    expect(wrapper.find('[data-testid="media-picker"]').exists()).toBe(false)
    expect(input(wrapper).props('modelValue')).toBe('look at this')

    await pressPost(wrapper)
    expect(composer.send).toHaveBeenCalledTimes(1)
    expect(createPost).toHaveBeenCalledTimes(1)
    expect(createPost.mock.calls[0][0].content).toEqual([
      { type: 'text', text: 'look at this' },
      { type: 'file', url: 'https://static.klipy.com/clip.mp4', fileType: 'video' },
    ])
  })

  it('adds a sticker from the picker to the draft', async () => {
    const wrapper = mountForm()
    input(wrapper).vm.$emit('toggleGiphy')
    await flushPromises()
    wrapper.findComponent({ name: 'MediaPickerPopup' }).vm.$emit('sendSticker', sticker)
    await flushPromises()

    expect(createPost).not.toHaveBeenCalled()
    expect(picks(wrapper)).toHaveLength(1)

    await pressPost(wrapper)
    expect(createPost.mock.calls[0][0].content).toMatchObject([
      { type: 'sticker', id: 's1' },
      { type: 'file', stickerId: 's1' },
    ])
  })

  it('removes a pick', async () => {
    const wrapper = mountForm()
    input(wrapper).vm.$emit('sendGif', gif())
    await flushPromises()
    await picks(wrapper)[0].find('button').trigger('click')

    expect(picks(wrapper)).toHaveLength(0)
    await pressPost(wrapper)
    expect(createPost).not.toHaveBeenCalled()
  })

  it('keeps the picks through a refusal', async () => {
    createPost.mockRejectedValue(new Error('boom'))
    const wrapper = mountForm()
    input(wrapper).vm.$emit('sendGif', gif())
    await flushPromises()
    await pressPost(wrapper)

    expect(errorText(wrapper).text()).toBe('forum.newPost.failed')
    expect(picks(wrapper)).toHaveLength(1)
  })

  it('says a message is missing when Post is pressed on an empty one', async () => {
    const wrapper = mountForm()
    await pressPost(wrapper)

    expect(createPost).not.toHaveBeenCalled()
    expect(composer.send).not.toHaveBeenCalled()
    expect(errorText(wrapper).text()).toBe('forum.newPost.messageRequired')
  })

  it('posts once while a create is in flight', async () => {
    let finish!: (value: { threadId: string; message: object }) => void
    createPost.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const wrapper = mountForm()
    await sendFromComposer(wrapper, 'hello')
    await sendFromComposer(wrapper, 'hello')
    await pressPost(wrapper)

    expect(createPost).toHaveBeenCalledTimes(1)
    finish({ threadId: 'thread-1', message: {} })
    await flushPromises()
    expect(wrapper.emitted('created')).toEqual([['thread-1']])
  })

  it('names the slow mode wait and hands it to the composer countdown', async () => {
    createPost.mockRejectedValue({ code: 'P0001', message: 'SLOWMODE_ACTIVE:42' })
    const hits: Array<{ seconds?: number; channelId?: string }> = []
    const onHit = (event: Event) => { hits.push((event as CustomEvent).detail) }
    window.addEventListener('harmony:slowmode-hit', onHit)
    const wrapper = mountForm()
    await sendFromComposer(wrapper, 'hello')
    window.removeEventListener('harmony:slowmode-hit', onHit)

    expect(errorText(wrapper).text()).toBe('message.composer.slowmodeToast {"seconds":42}')
    expect(hits).toEqual([{ seconds: 42, channelId: CHANNEL }])
    expect(composer.sent).not.toHaveBeenCalled()
  })
})
