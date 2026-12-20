/**
 * MessageInput under holdDraft: `send` emits and leaves the text, the attachments and the
 * slowmode countdown alone; the exposed `sent` clears them. Without it, `send` clears as it
 * emits. allowVoice false leaves the microphone out.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'

const CHANNEL = '66666666-0000-4000-8000-000000000006'
const toast = { error: vi.fn(), info: vi.fn() }
const forget = vi.fn()

vi.mock('@/services/instanceCapabilities', () => ({ hasCapability: () => true }))
vi.mock('@/composables/useViewport', () => ({
  useViewport: () => ({ isMobileViewport: ref(false), isTouchOnly: false }),
}))
vi.mock('@/composables/useAutoSuggest', async () => {
  const { ref: vueRef } = await import('vue')
  return {
    useAutoSuggest: () => ({
      state: vueRef({ isActive: false, selectedIndex: 0, position: { top: 0, left: 0 } }),
      suggestions: vueRef([]),
      headerText: vueRef(''),
      activeCommand: vueRef(null),
      activeBotCommand: vueRef(null),
      handleInput: vi.fn(),
      handleKeyDown: vi.fn(() => false),
      selectSuggestion: vi.fn(),
      closeSuggestions: vi.fn(),
      dismissActiveCommand: vi.fn(),
      dismissBotCommand: vi.fn(),
    }),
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
    channels: [{ id: '66666666-0000-4000-8000-000000000006', server_id: 'server-1', slowmode_seconds: 30 }],
    currentServerId: 'server-1',
    currentChannelId: null,
  }),
}))
vi.mock('@/stores/useInstanceSettings', () => ({
  useInstanceSettingsStore: () => ({ settings: { maxMessageLength: 2000, maxMediaAttachmentsPerPost: 10 } }),
}))
// SEND_MESSAGES is held; MANAGE_MESSAGES, which exempts from slowmode, is not.
vi.mock('@/services/RoleService', () => ({
  roleService: { hasPermission: vi.fn(async (_user: string, _server: string, permission: string) => permission !== 'MANAGE_MESSAGES') },
  Permission: { SEND_MESSAGES: 'SEND_MESSAGES', MANAGE_MESSAGES: 'MANAGE_MESSAGES' },
}))
vi.mock('@/services/privateMedia', () => ({
  mediaRoom: () => 'c/66666666-0000-4000-8000-000000000006',
  messageMediaPath: (room: string, uploader: string, name: string) => `${room}/${uploader}/${name}`,
  uploadMessageMedia: vi.fn(),
}))
vi.mock('@/services/messageMediaUpload', async () => {
  const { reactive: vueReactive } = await import('vue')
  return {
    UploadAbortedError: class extends Error {},
    forgetMessageMediaUpload: (path: string) => forget(path),
    prepareMessageMediaUploads: vi.fn(),
    startMessageMediaUpload: vi.fn((path: string) => ({
      path,
      state: vueReactive({ progress: 100, status: 'done', error: null }),
      result: Promise.resolve({ path, url: `https://signed/${path}` }),
      abort: vi.fn(),
    })),
  }
})
vi.mock('@/utils/ephemeralEmoji', () => ({ buildEphemeralEmojiFromGif: vi.fn(), registerEphemeralEmoji: vi.fn() }))
vi.mock('vue-toastification', () => ({ useToast: () => toast }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))

async function stub(name: string, emits: string[] = []) {
  const { defineComponent, h } = await import('vue')
  return { default: defineComponent({ name, emits, render: () => h('div') }) }
}
vi.mock('@/components/TypingIndicator.vue', () => stub('TypingIndicator'))
vi.mock('@/components/MessageReply.vue', () => stub('MessageReply'))
vi.mock('@/components/FilePreview.vue', () => stub('FilePreview', ['remove-file']))
vi.mock('@/components/InlineGifPicker.vue', () => stub('InlineGifPicker'))
vi.mock('@/components/FileUploadMenu.vue', () => stub('FileUploadMenu', ['files-selected', 'close']))
vi.mock('@/components/AutoSuggest.vue', () => stub('AutoSuggest'))
vi.mock('@/components/EmojiUI.vue', () => stub('EmojiUI'))
vi.mock('@/components/icons/Gif.vue', () => stub('GifIcon'))
vi.mock('@/components/common/Icon.vue', () => stub('Icon'))
vi.mock('@/components/icons/Plus.vue', () => stub('PlusIcon', ['click']))
vi.mock('@/components/VoiceRecorder.vue', () => stub('VoiceRecorder', ['recording-complete', 'recording-started', 'recording-cancelled']))
vi.mock('@/components/RichTextEditor.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      name: 'RichTextEditor',
      props: { modelValue: { type: String, default: '' } },
      emits: ['update:modelValue', 'input', 'keydown', 'focus', 'blur', 'cursor-position-changed', 'paste'],
      setup(props, { expose }) {
        expose({ focus: vi.fn(), clear: vi.fn(), getPlainText: () => props.modelValue })
        return () => h('div')
      },
    }),
  }
})

import MessageInput from '../MessageInput.vue'

let draft = 0
const mountInput = (props: Record<string, unknown> = {}) => {
  draft += 1
  return mount(MessageInput, {
    props: { modelValue: 'caption', channelId: CHANNEL, draftKey: `channel:hold-${draft}`, ...props },
    global: { mocks: { $t: (key: string) => key } },
  })
}

type Wrapper = ReturnType<typeof mountInput>

const attach = async (wrapper: Wrapper, name = 'a.png') => {
  URL.createObjectURL = vi.fn(() => `blob:${name}`)
  wrapper.findComponent({ name: 'FileUploadMenu' }).vm.$emit('files-selected', [new File(['x'], name, { type: 'image/png' })])
  await flushPromises()
}

const pressEnter = async (wrapper: Wrapper) => {
  wrapper.findComponent({ name: 'RichTextEditor' }).vm.$emit('keydown', new KeyboardEvent('keydown', { key: 'Enter' }))
  await flushPromises()
}

// The stub declares no props: `files` arrives as an attribute.
const shownFiles = (wrapper: Wrapper) =>
  (wrapper.findComponent({ name: 'FilePreview' }).vm.$attrs.files as Array<Record<string, unknown>>)

beforeEach(() => {
  toast.error.mockClear()
  toast.info.mockClear()
  forget.mockClear()
  URL.revokeObjectURL = vi.fn()
})

describe('MessageInput holdDraft', () => {
  it('emits on send and keeps the text, the attachments and the slowmode countdown', async () => {
    const wrapper = mountInput({ holdDraft: true })
    await attach(wrapper)

    await pressEnter(wrapper)

    const [[content, files]] = wrapper.emitted('sendMessage') as [[string, Array<Record<string, unknown>>]]
    expect(content).toBe('caption')
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({ name: 'a.png', uploadStatus: 'completed' })
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(shownFiles(wrapper)).toHaveLength(1)
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    expect(forget).not.toHaveBeenCalled()
    expect(wrapper.find('.slowmode-indicator').exists()).toBe(true)
    expect(wrapper.find('.slowmode-indicator.cooling').exists()).toBe(false)
  })

  it('emits the same draft again on a second send', async () => {
    const wrapper = mountInput({ holdDraft: true })
    await attach(wrapper)

    await pressEnter(wrapper)
    await pressEnter(wrapper)

    const sends = wrapper.emitted('sendMessage') as Array<[string, Array<Record<string, unknown>>]>
    expect(sends).toHaveLength(2)
    expect(sends[1][0]).toBe('caption')
    expect(sends[1][1]).toHaveLength(1)
  })

  it('clears the draft and starts the countdown on sent()', async () => {
    const wrapper = mountInput({ holdDraft: true })
    await attach(wrapper)
    await pressEnter(wrapper)

    ;(wrapper.vm as unknown as { sent: () => void }).sent()
    await flushPromises()

    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([''])
    expect(shownFiles(wrapper)).toHaveLength(0)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:a.png')
    expect(wrapper.find('.slowmode-indicator.cooling').exists()).toBe(true)
  })

  it('clears as it emits without holdDraft', async () => {
    const wrapper = mountInput()
    await attach(wrapper)

    await pressEnter(wrapper)

    expect(wrapper.emitted('sendMessage')).toHaveLength(1)
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([''])
    expect(shownFiles(wrapper)).toHaveLength(0)
    expect(wrapper.find('.slowmode-indicator.cooling').exists()).toBe(true)
  })
})

describe('MessageInput allowVoice', () => {
  it('offers the microphone by default', () => {
    expect(mountInput({ modelValue: '' }).findAllComponents({ name: 'VoiceRecorder' })).toHaveLength(1)
  })

  it('leaves the microphone out when allowVoice is false', () => {
    expect(mountInput({ modelValue: '', allowVoice: false }).findAllComponents({ name: 'VoiceRecorder' })).toHaveLength(0)
  })
})
