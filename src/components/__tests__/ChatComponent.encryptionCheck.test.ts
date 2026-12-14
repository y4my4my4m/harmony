/**
 * The composer's encryption tag answers for the channel or conversation open now: a check of
 * one opened before, answered late, applies nothing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { reactive, ref } from 'vue'

const SERVER = '11111111-0000-4000-8000-000000000001'
const CHANNEL = '66666666-0000-4000-8000-000000000006'
const OTHER_CHANNEL = '66666666-0000-4000-8000-000000000007'
const PROFILE = 'bbbbbbbb-0000-4000-8000-000000000002'
const DM_ENCRYPTED = 'cccccccc-0000-4000-8000-000000000001'
const DM_PLAIN = 'cccccccc-0000-4000-8000-000000000002'

const shared = vi.hoisted(() => ({
  toast: { error: vi.fn(), info: vi.fn() },
  restoreAttachments: vi.fn(),
  drafts: {} as Record<string, string>,
  auth: { session: { user: { id: 'aaaaaaaa-0000-4000-8000-000000000001' } } as { user: { id: string } } | null },
  channelEncrypted: false,
  activities: [] as string[],
  openLauncher: vi.fn(),
  voice: { currentChannelId: null as string | null, currentServerId: null as string | null, isFederatedChannel: false },
  // Channel or conversation ids whose encryption answer is held back until released.
  encryptedChannels: new Set<string>(),
  heldChannels: new Set<string>(),
  held: new Map<string, () => void>(),
}))

const chatStore = {
  sendMessage: vi.fn(async (..._args: unknown[]): Promise<{ id: string } | undefined> => ({ id: 'real-1' })),
  discardFailedMessage: vi.fn(),
  retryMessage: vi.fn(),
  addReaction: vi.fn(),
}
const dmStore = reactive({
  currentConversationId: null as string | null,
  conversations: [] as { id: string; type: string }[],
  getCurrentConversation: null,
  sendDMMessage: vi.fn(),
  discardFailedDMMessage: vi.fn(),
  retryDMMessage: vi.fn(),
})
const serverChannelStore = reactive({
  currentServerId: SERVER as string | null,
  currentChannelId: CHANNEL as string | null,
  currentServer: null as { is_local_server?: boolean } | null,
  channels: [
    { id: CHANNEL, server_id: SERVER, name: 'general', type: 0 as number | string | undefined },
    { id: OTHER_CHANNEL, server_id: SERVER, name: 'random' },
  ],
})

vi.mock('@/stores/useChat', () => ({ useChatStore: () => chatStore }))
vi.mock('@/stores/useDM', () => ({ useDMStore: () => dmStore }))
vi.mock('@/stores/useActivityPub', () => ({ useActivityPubStore: () => ({ isBlocked: () => false, unblockUser: vi.fn() }) }))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => serverChannelStore }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => shared.auth }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: PROFILE }) }))
vi.mock('@/stores/useTheme', () => ({ useThemeStore: () => ({ playAudio: vi.fn() }) }))
vi.mock('@/stores/drafts', () => ({
  useDraftsStore: () => ({
    makeKey: (kind: string, id: string) => `${kind}:${id}`,
    getDraft: (key: string) => shared.drafts[key] ?? '',
    saveDraft: (key: string, value: string) => {
      if (value.trim()) shared.drafts[key] = value
      else delete shared.drafts[key]
    },
    clearDraft: (key: string) => { delete shared.drafts[key] },
  }),
}))
vi.mock('@/stores/playTogether', () => ({
  usePlayTogetherStore: () => ({ loadApps: vi.fn(), openLauncher: shared.openLauncher, appsFor: (context: string) => (shared.activities.includes(context) ? [{ id: 'drawinphone' }] : []) }),
}))
vi.mock('@/stores/unifiedVoiceChannel', () => ({ useUnifiedVoiceChannelStore: () => shared.voice }))
vi.mock('@/stores/useServerWelcome', () => ({
  useServerWelcomeStore: () => ({ mustAccept: () => false, open: vi.fn(), handleRulesRejection: vi.fn() }),
}))
vi.mock('@/stores/useThreads', () => ({ useThreadsStore: () => ({ threadForMessage: vi.fn(), upsert: vi.fn() }) }))
vi.mock('@/stores/useChannelEncryption', () => ({
  useChannelEncryptionStore: () => ({ applyEffective: vi.fn(), isMessagesEncrypted: () => shared.channelEncrypted }),
}))
vi.mock('@/services/ChannelEncryptionService', () => ({
  fetchEffectiveChannelEncryption: vi.fn((channelId: string) => new Promise((resolve) => {
    const answer = () => resolve({ channelId, messagesEncrypted: shared.encryptedChannels.has(channelId), serverMode: 'enabled' })
    if (shared.heldChannels.has(channelId)) shared.held.set(channelId, answer)
    else answer()
  })),
  fetchServerForceKeySetup: vi.fn(async () => false),
  invalidateServerForceKeySetup: vi.fn(),
}))
vi.mock('@/services/core/channelMessageEncryption', () => ({
  getEncryptionService: vi.fn(async () => ({ isInitialized: () => true, isUnlocked: () => true, hasRecoveryKey: async () => true })),
}))
vi.mock('@/services/conversationEncryption', () => ({
  fetchConversationEncryption: vi.fn((conversationId: string) => new Promise((resolve) => {
    const answer = () => resolve(shared.encryptedChannels.has(conversationId))
    if (shared.heldChannels.has(conversationId)) shared.held.set(conversationId, answer)
    else answer()
  })),
}))
vi.mock('@/services/encryption/MegolmMessageEncryptionService', () => ({
  megolmMessageEncryptionService: { isInitialized: () => true, isUnlocked: () => true, hasRecoveryKey: async () => true },
}))
vi.mock('@/services/core/CoreMessageService', () => ({ coreMessageService: { postThreadCreatedNotice: vi.fn() } }))
vi.mock('@/services/ThreadService', () => ({ threadService: { getThreadForMessage: vi.fn() } }))
vi.mock('@/composables/useEncryptionAction', () => ({ ENCRYPTION_STATE_CHANGED_EVENT: 'harmony:encryption-state-changed' }))
vi.mock('@/composables/useEncryptionFallbackPrompt', () => ({
  useEncryptionFallbackPrompt: () => ({
    runWithEncryptionFallback: async (send: (args: { allowPlaintextFallback: boolean }) => Promise<unknown>) => {
      try {
        return { result: await send({ allowPlaintextFallback: false }), status: 'ok' }
      } catch (error) {
        return { status: 'error', error }
      }
    },
  }),
}))
vi.mock('@/composables/useServerPermissions', () => ({
  useServerPermissions: () => ({ hasCurrentUserPermission: () => true, Permission: {}, isCurrentUserServerOwner: ref(false) }),
}))
vi.mock('@/composables/useReactionLimits', () => ({
  useMessageReactionLimit: () => ({ isEmojiBlocked: () => false, limitNotice: ref(null) }),
}))
vi.mock('@/utils/unifiedContentProcessing', () => ({
  parseContentToMessageParts: vi.fn(async (input: string) => [{ type: 'text', text: input }]),
  resolveMentionsUserData: vi.fn(async () => ({})),
  resolveEmojisData: vi.fn(async () => ({})),
  resolveRoleMentionsData: vi.fn(async () => ({})),
}))
vi.mock('@/utils/chatParseOptions', () => ({ buildChatParseOptions: () => ({}), resolveChatMassMentions: async () => undefined }))
vi.mock('@/services/emojiService', () => ({ recordEmojiUsage: vi.fn() }))
vi.mock('@/services/emojiShortcodeResolver', () => ({ getEmojiShortcodeForInsert: vi.fn() }))
vi.mock('@tauri-apps/plugin-fs', () => ({ readFile: vi.fn() }))
vi.mock('@/services/instanceConfig', () => ({ isTauriRuntime: () => false, getStoredInstance: () => null }))
vi.mock('@/utils/fileUpload', () => ({ getMimeTypeFromFilename: vi.fn() }))
vi.mock('@/utils/klipyAttribution', () => ({ isVideoMessageUrl: () => false }))
vi.mock('@/i18n', () => ({ i18n: { global: { t: (key: string) => key } } }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('vue-toastification', () => ({ useToast: () => shared.toast }))
vi.mock('@/utils/uploadValidation', () => ({
  validateUploadSize: vi.fn(async () => null),
  getBucketLimits: vi.fn(async () => ({ maxBytes: 0, allowedMime: null, label: 'file' })),
  humanizeUploadError: (error: { message?: string }) => error?.message || 'Upload failed',
}))
vi.mock('@/services/privateMedia', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/privateMedia')>()),
  preloadRemoteImageSource: vi.fn(async () => true),
}))

async function stub(name: string) {
  const { defineComponent: define, h: render } = await import('vue')
  return { default: define({ name, render: () => render('div') }) }
}
vi.mock('@/components/common/Icon.vue', () => stub('Icon'))
vi.mock('@/components/moderation/KickBanModal.vue', () => stub('KickBanModal'))
vi.mock('@/components/welcome/RulesAcceptPrompt.vue', () => stub('RulesAcceptPrompt'))
vi.mock('@/components/dm/BlockedPeerPrompt.vue', () => stub('BlockedPeerPrompt'))
vi.mock('@/components/MediaPickerPopup.vue', () => stub('MediaPickerPopup'))
vi.mock('@/components/EmojiPopup.vue', () => stub('EmojiPopup'))
vi.mock('@/components/threads/ThreadView.vue', () => stub('ThreadView'))
// Loaded through defineAsyncComponent, which unwraps `default` only from an ES module.
vi.mock('@/components/polls/PollCreateModal.vue', async () => ({ __esModule: true, ...(await stub('PollCreateModal')) }))
vi.mock('@/components/MessageDisplay.vue', async () => {
  const { defineComponent: define, h: render } = await import('vue')
  return {
    default: define({
      name: 'MessageDisplay',
      props: { messages: { type: Array, default: () => [] } },
      render: () => render('div'),
    }),
  }
})
vi.mock('@/components/MessageInput.vue', async () => {
  const { defineComponent: define, h: render } = await import('vue')
  return {
    default: define({
      name: 'MessageInput',
      props: { backgroundSend: Boolean, modelValue: String, allowPolls: Boolean, allowActivities: Boolean, encryptedRoom: Boolean },
      emits: ['sendMessage', 'queueVoiceMessage', 'update:modelValue', 'createPoll', 'openActivities'],
      setup(_props, { expose, slots }) {
        expose({ restoreAttachments: shared.restoreAttachments })
        return () => render('div', slots['status-end']?.())
      },
    }),
  }
})

import ChatComponent from '../ChatComponent.vue'

const tags = (wrapper: ReturnType<typeof mount>) => wrapper.findAll('.encryption-status-tag')

beforeEach(() => {
  setActivePinia(createPinia())
  serverChannelStore.currentChannelId = CHANNEL
  shared.encryptedChannels.clear()
  shared.heldChannels.clear()
  shared.held.clear()
})
enableAutoUnmount(afterEach)

describe('ChatComponent encryption tag', () => {
  it('stays off an unencrypted channel when the encrypted one opened before answers late', async () => {
    shared.encryptedChannels.add(CHANNEL)
    shared.heldChannels.add(CHANNEL)
    const wrapper = mount(ChatComponent, {
      props: { messages: [], channelId: CHANNEL, isLoading: false },
      global: { stubs: { Teleport: true } },
    })
    await flushPromises()
    await wrapper.setProps({ channelId: OTHER_CHANNEL })
    await flushPromises()
    expect(tags(wrapper)).toHaveLength(0)

    shared.held.get(CHANNEL)!()
    await flushPromises()
    expect(tags(wrapper)).toHaveLength(0)
    expect(wrapper.findComponent({ name: 'MessageInput' }).props('encryptedRoom')).toBe(false)
  })

  it('shows the lock of the encrypted channel opened last', async () => {
    shared.encryptedChannels.add(OTHER_CHANNEL)
    shared.heldChannels.add(CHANNEL)
    const wrapper = mount(ChatComponent, {
      props: { messages: [], channelId: CHANNEL, isLoading: false },
      global: { stubs: { Teleport: true } },
    })
    await flushPromises()
    await wrapper.setProps({ channelId: OTHER_CHANNEL })
    await flushPromises()
    shared.held.get(CHANNEL)!()
    await flushPromises()
    expect(tags(wrapper)).toHaveLength(1)
    expect(tags(wrapper)[0].classes()).toContain('active')
    expect(wrapper.findComponent({ name: 'MessageInput' }).props('encryptedRoom')).toBe(true)
  })

  it('stays off an unencrypted conversation when the encrypted one opened before answers late', async () => {
    shared.encryptedChannels.add(DM_ENCRYPTED)
    shared.heldChannels.add(DM_ENCRYPTED)
    const wrapper = mount(ChatComponent, {
      props: { messages: [], isDM: true, conversationId: DM_ENCRYPTED, isLoading: false },
      global: { stubs: { Teleport: true } },
    })
    await flushPromises()
    await wrapper.setProps({ conversationId: DM_PLAIN })
    await flushPromises()
    shared.held.get(DM_ENCRYPTED)!()
    await flushPromises()
    expect(tags(wrapper)).toHaveLength(0)
  })
})
