/**
 * The composer and the /gif strip: a result sent from the strip, by Enter on a focused result or
 * by a click, closes the strip and puts focus back in the text field, which the strip's
 * unmount would otherwise leave on <body>. An AI emoji goes into the text field instead.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'

const h = vi.hoisted(() => ({
  focus: null as unknown as ReturnType<typeof vi.fn>,
  activeCommand: null as null | { value: { name: string; params: unknown[] } | null },
}))

vi.mock('@/services/instanceCapabilities', () => ({ hasCapability: () => true }))
vi.mock('@/composables/useViewport', () => ({
  useViewport: () => ({ isMobileViewport: ref(false), isTouchOnly: false }),
}))
vi.mock('@/composables/useAutoSuggest', async () => {
  const { ref: vueRef } = await import('vue')
  return {
    useAutoSuggest: () => {
      const activeCommand = vueRef<{ name: string; params: unknown[] } | null>({ name: 'gif', params: [] })
      h.activeCommand = activeCommand
      return {
        state: vueRef({ isActive: false, selectedIndex: 0, position: { top: 0, left: 0 } }),
        suggestions: vueRef([]),
        headerText: vueRef(''),
        activeCommand,
        activeBotCommand: vueRef(null),
        handleInput: vi.fn(),
        handleKeyDown: vi.fn(() => false),
        selectSuggestion: vi.fn(),
        closeSuggestions: vi.fn(),
        dismissActiveCommand: () => { activeCommand.value = null },
        dismissBotCommand: vi.fn(),
      }
    },
  }
})
vi.mock('@/composables/useHapticSettings', () => ({ useHapticSettings: () => ({ triggerMessage: vi.fn() }) }))
vi.mock('@/composables/useTypingIndicator', async () => {
  const { ref: vueRef } = await import('vue')
  return { useTypingIndicator: () => ({ typingUsers: vueRef([]), startTyping: vi.fn(), stopTyping: vi.fn() }) }
})
vi.mock('@/composables/useFrequentEmojis', () => ({ useFrequentEmojis: () => ({ recordEmojiUsage: vi.fn() }) }))
vi.mock('@/composables/useUserData', () => ({ useUserData: () => ({ getUserDisplayName: () => ({ value: 'Unknown User' }) }) }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: { user: { id: 'uid-1' } } }) }))
vi.mock('@/stores/photoDetailsSettings', () => ({ usePhotoDetailsSettingsStore: () => ({ keepByDefault: false, ready: async () => {} }) }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({
    channels: [{ id: '11111111-1111-4111-8111-111111111111', server_id: 'server-1', type: 0, name: 'general' }],
    currentServerId: 'server-1',
    currentChannelId: null,
  }),
}))
vi.mock('@/stores/useInstanceSettings', () => ({
  useInstanceSettingsStore: () => ({ settings: { maxMessageLength: 2000, maxMediaAttachmentsPerPost: 10 } }),
}))
vi.mock('@/services/RoleService', () => ({
  roleService: { hasPermission: vi.fn(async () => true) },
  Permission: { SEND_MESSAGES: 'SEND_MESSAGES', MANAGE_MESSAGES: 'MANAGE_MESSAGES', SEND_MESSAGES_IN_THREADS: 'SEND_MESSAGES_IN_THREADS' },
}))
vi.mock('@/services/privateMedia', () => ({ mediaRoom: () => 'c/x', messageMediaPath: vi.fn(), uploadMessageMedia: vi.fn() }))
vi.mock('@/services/messageMediaUpload', () => ({
  UploadAbortedError: class extends Error {},
  forgetMessageMediaUpload: vi.fn(),
  prepareMessageMediaUploads: vi.fn(),
  startMessageMediaUpload: vi.fn(),
}))
vi.mock('@/utils/ephemeralEmoji', () => ({
  buildEphemeralEmojiFromGif: () => ({ id: 'e1', name: 'wave_1', url: 'https://static.klipy.test/e.gif' }),
  registerEphemeralEmoji: vi.fn(),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ error: vi.fn(), info: vi.fn() }) }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))

async function stub(name: string, emits: string[] = [], props: string[] = []) {
  const { defineComponent, h: render } = await import('vue')
  return { default: defineComponent({ name, emits, props, render: () => render('div') }) }
}
vi.mock('@/components/TypingIndicator.vue', () => stub('TypingIndicator'))
vi.mock('@/components/MessageReply.vue', () => stub('MessageReply'))
vi.mock('@/components/FilePreview.vue', () => stub('FilePreview', [], ['files']))
vi.mock('@/components/InlineGifPicker.vue', () => stub('InlineGifPicker', ['selectGif', 'exit'], ['query', 'mediaType']))
vi.mock('@/components/FileUploadMenu.vue', () => stub('FileUploadMenu'))
vi.mock('@/components/AutoSuggest.vue', () => stub('AutoSuggest'))
vi.mock('@/components/EmojiUI.vue', () => stub('EmojiUI'))
vi.mock('@/components/icons/Gif.vue', () => stub('GifIcon'))
vi.mock('@/components/common/Icon.vue', () => stub('Icon'))
vi.mock('@/components/icons/Plus.vue', () => stub('PlusIcon'))
vi.mock('@/components/VoiceRecorder.vue', () => stub('VoiceRecorder'))
vi.mock('@/components/BotCommandBar.vue', async () => ({ __esModule: true, ...(await stub('BotCommandBar')) }))
vi.mock('@/components/RichTextEditor.vue', async () => {
  const { defineComponent, h: render } = await import('vue')
  return {
    default: defineComponent({
      name: 'RichTextEditor',
      props: { modelValue: { type: String, default: '' } },
      emits: ['update:modelValue', 'keydown'],
      setup(props, { expose }) {
        expose({ focus: h.focus, clear: vi.fn(), renderContent: vi.fn(), getPlainText: () => props.modelValue })
        return () => render('div', { class: 'rte' })
      },
    }),
  }
})

import MessageInput from '../MessageInput.vue'
import { buildGifMessageUrl } from '@/utils/klipyAttribution'

const gif = (url: string) => ({
  kind: 'gif',
  id: 'g1',
  title: 'wave',
  media_formats: { gif: { url }, gifpreview: { url }, mp4: { url }, webm: { url } },
})

const mountInput = () => mount(MessageInput, {
  props: { modelValue: '/gif wave', channelId: '11111111-1111-4111-8111-111111111111' },
  global: { mocks: { $t: (key: string) => key } },
})

beforeEach(() => {
  h.focus = vi.fn()
})

describe('MessageInput /gif strip', () => {
  it('sends a result, closes the strip and returns focus to the text field', async () => {
    const wrapper = mountInput()
    await flushPromises()
    const strip = wrapper.findComponent({ name: 'InlineGifPicker' })
    expect(strip.exists()).toBe(true)

    strip.vm.$emit('selectGif', gif('https://static.klipy.test/g1.gif'))
    await flushPromises()

    expect(wrapper.emitted('sendGif')?.[0]?.[0]).toMatchObject({ id: 'g1' })
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([''])
    expect(wrapper.findComponent({ name: 'InlineGifPicker' }).exists()).toBe(false)
    expect(h.focus).toHaveBeenCalledTimes(1)
  })

  it('puts an AI emoji in the text field, focused, without sending', async () => {
    const wrapper = mountInput()
    await flushPromises()
    wrapper.findComponent({ name: 'InlineGifPicker' }).vm.$emit('selectGif', gif(buildGifMessageUrl('https://static.klipy.test/e.gif', { kind: 'ai-emoji' })))
    await flushPromises()

    expect(wrapper.emitted('sendGif')).toBeUndefined()
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([':wave_1:'])
    expect(h.focus).toHaveBeenCalledTimes(1)
  })
})
