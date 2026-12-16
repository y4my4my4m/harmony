/**
 * Escape in the New Post title. The Escape that cancels an input method's conversion stays in the
 * title (Chromium: isComposing; WebKit: keyCode 229 right after compositionend); a plain Escape
 * closes the form, once, and goes no further.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

const createPost = vi.fn()
const composer = { send: vi.fn(), sent: vi.fn(), restoreAttachments: vi.fn(), insertAtCaret: vi.fn(() => true) }
const drafts = { cleared: [] as string[] }
const attached: Array<Record<string, unknown>> = []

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

const mounted: Array<ReturnType<typeof mount>> = []
const mountForm = () => {
  const wrapper = mount(ForumNewPost, {
    props: { channelId: 'f0f00000-0000-4000-8000-000000000001', serverId: 'server-1', tags: [], canModerate: false, requireTag: false, initialTitle: '' },
    attachTo: document.body,
  })
  mounted.push(wrapper)
  return wrapper
}
const title = (wrapper: ReturnType<typeof mountForm>) => wrapper.get('[data-testid="forum-new-post-title"]')

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
})

describe('ForumNewPost title Escape', () => {
  it('keeps the Escape that cancels a conversion in Chromium (isComposing), then closes on a plain Escape', async () => {
    const wrapper = mountForm()
    const field = title(wrapper)
    await field.trigger('compositionstart')
    await field.setValue('にほんご')
    await field.trigger('keydown', { key: 'Escape', keyCode: 229, isComposing: true })
    expect(wrapper.emitted('cancel')).toBeUndefined()
    await field.trigger('compositionend')

    await field.trigger('keydown', { key: 'Escape', keyCode: 27 })
    expect(wrapper.emitted('cancel')).toHaveLength(1)
  })

  it('keeps the Escape WebKit sends after compositionend (keyCode 229)', async () => {
    const wrapper = mountForm()
    const field = title(wrapper)
    await field.trigger('compositionstart')
    await field.setValue('題名')
    await field.trigger('compositionend')
    await field.trigger('keydown', { key: 'Escape', keyCode: 229, isComposing: false })
    expect(wrapper.emitted('cancel')).toBeUndefined()

    await field.trigger('keydown', { key: 'Escape', keyCode: 27 })
    expect(wrapper.emitted('cancel')).toHaveLength(1)
  })

  it('closes on a plain Escape and keeps it from the page', async () => {
    const wrapper = mountForm()
    const onPage = vi.fn()
    document.addEventListener('keydown', onPage)
    try {
      const event = new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true, cancelable: true })
      title(wrapper).element.dispatchEvent(event)
      expect(wrapper.emitted('cancel')).toHaveLength(1)
      expect(event.defaultPrevented).toBe(true)
      expect(onPage).not.toHaveBeenCalled()
    } finally {
      document.removeEventListener('keydown', onPage)
    }
  })

  it('keeps an Escape of a conversion from the page too', async () => {
    const wrapper = mountForm()
    const onPage = vi.fn()
    document.addEventListener('keydown', onPage)
    try {
      await title(wrapper).trigger('compositionstart')
      title(wrapper).element.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }))
      expect(wrapper.emitted('cancel')).toBeUndefined()
      expect(onPage).not.toHaveBeenCalled()
    } finally {
      document.removeEventListener('keydown', onPage)
    }
  })
})
