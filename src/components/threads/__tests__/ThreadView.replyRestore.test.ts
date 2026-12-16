import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'

// A reply that fails or is declined comes back with its reply target: the reply bar shows it again
// and the next send carries it.

const state = vi.hoisted(() => ({
  thread: null as any,
  sends: [] as Array<{ threadId: string; replyTo?: string }>,
  sendResult: null as any,
  outcome: 'ok' as 'ok' | 'declined',
}))
vi.mock('vue-i18n', async original => ({ ...await original<typeof import('vue-i18n')>(), useI18n: () => ({ t: (key: string) => key, locale: { value: 'en' } }) }))
vi.mock('vue-router', async original => ({ ...await original<typeof import('vue-router')>(), useRouter: () => ({ push: vi.fn(), back: vi.fn() }), useRoute: () => ({ query: {}, params: {}, path: '/channels/server/thread' }) }))
vi.mock('vue-toastification', () => ({ useToast: () => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }) }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'viewer' }) }))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => ({ currentServerId: 'server', channels: [{ id: 'channel', name: 'general' }], servers: [] }) }))
vi.mock('@/stores/useChat', () => ({ useChatStore: () => ({ messages: [], addReaction: vi.fn() }) }))
vi.mock('@/composables/useServerPermissions', async () => { const { ref } = await import('vue'); return { useServerPermissions: () => ({ canManageChannels: ref(false) }) } })
vi.mock('@/composables/useInstanceMediaHidden', async () => { const { ref } = await import('vue'); return { useServerMediaHidden: () => ref(false) } })
vi.mock('@/composables/useEncryptionFallbackPrompt', () => ({
  useEncryptionFallbackPrompt: () => ({
    runWithEncryptionFallback: async (fn: (options: { allowPlaintextFallback: boolean }) => Promise<unknown>) =>
      (state.outcome === 'declined' ? { status: 'declined' } : { status: 'ok', result: await fn({ allowPlaintextFallback: false }) }),
  }),
}))
vi.mock('@/utils/channelComposerParts', () => ({
  channelComposerParts: async (text: string) => [{ type: 'text', text }],
}))
vi.mock('@/services/RealtimeConnectionManager', () => ({
  realtimeConnectionManager: { subscribeBroadcast: () => vi.fn(), hasSubscription: () => false },
}))
vi.mock('@/composables/useUserData', async () => {
  const { ref } = await import('vue')
  return { DEFAULT_USER_COLOR: '#fff', useUserData: () => ({ getUserDisplayName: () => ref('Name'), getUserAvatarUrl: () => ref('/a.png'), getUserColor: () => ref('#fff') }) }
})
vi.mock('@/stores/useThreads', async original => ({
  ...await original<typeof import('@/stores/useThreads')>(),
  useThreadsStore: () => ({ byId: {}, upsert: (thread: any) => thread, remove: vi.fn() }),
}))
vi.mock('@/services/ThreadService', async original => ({
  ...await original<typeof import('@/services/ThreadService')>(),
  threadService: {
    getCachedMessages: () => null,
    getThread: async () => state.thread,
    getThreadMessages: async () => ({ messages: [reply('r1', '2026-11-01T00:01:00Z')], has_more: false }),
    sendThreadMessage: async (threadId: string, _parts: unknown[], replyTo?: string) => {
      state.sends.push({ threadId, replyTo })
      return state.sendResult
    },
    addMessageToCache: vi.fn(),
  },
}))

import ThreadView from '../ThreadView.vue'
import ThreadFullView from '@/views/ThreadFullView.vue'

const Display = defineComponent({
  name: 'MessageDisplay',
  props: { messages: { type: Array, default: () => [] } },
  emits: ['replying-to'],
  setup(_props, { expose }) {
    expose({ scrollToStart: vi.fn(), scrollToBottom: vi.fn() })
    return () => h('div')
  },
})

function reply(id: string, at: string, userId = 'author') {
  return { id, thread_id: 'thread', channel_id: 'channel', user_id: userId, content: [{ type: 'text', text: id }], created_at: at }
}

let wrapper: VueWrapper
beforeEach(() => {
  setActivePinia(createPinia())
  state.sends.length = 0
  state.sendResult = null
  state.outcome = 'ok'
  state.thread = { id: 'thread', channel_id: 'channel', name: 'Plans', parent_message_id: 'parent', parent_message: { id: 'parent', channel_id: 'channel', user_id: 'author', content: [], created_at: '2026-11-01T00:00:00Z' }, message_count: 1, is_member: true }
})
afterEach(() => { wrapper?.unmount() })

async function open(kind: 'panel' | 'full') {
  wrapper = shallowMount(kind === 'panel' ? ThreadView : ThreadFullView, {
    props: kind === 'panel' ? { isVisible: true, initialThread: state.thread } : { serverId: 'server', threadId: 'thread' },
    attachTo: document.body,
    global: { mocks: { $t: (key: string) => key }, directives: { 'click-outside': {} }, stubs: { Teleport: true, Transition: false, MessageDisplay: Display } },
  })
  await flushPromises()
}

const composer = () => wrapper.findComponent({ name: 'MessageInput' })
const display = () => wrapper.findComponent({ name: 'MessageDisplay' })

async function send(text: string) {
  composer().vm.$emit('send-message', text, [])
  await flushPromises()
}

for (const kind of ['panel', 'full'] as const) describe(`${kind} thread reply target`, () => {
  for (const outcome of ['failed', 'declined'] as const) {
    it(`a ${outcome} reply comes back with its reply target, and the next send carries it`, async () => {
      await open(kind)
      display().vm.$emit('replying-to', 'r1', 'Alice', 'author')
      await flushPromises()
      expect(composer().props('replyMessageId')).toBe('r1')

      if (outcome === 'declined') state.outcome = 'declined'
      await send('answer')
      expect(composer().props('modelValue')).toBe('answer')
      expect(composer().props('replyMessageId')).toBe('r1')

      state.outcome = 'ok'
      state.sendResult = reply('stored', '2026-11-01T00:05:00Z', 'viewer')
      state.sends.length = 0
      await send('answer')
      expect(state.sends).toEqual([{ threadId: 'thread', replyTo: 'r1' }])
      expect(composer().props('replyMessageId')).toBe('')
    })
  }

  it('a reply target picked while the send runs stays', async () => {
    await open(kind)
    display().vm.$emit('replying-to', 'r1', 'Alice', 'author')
    await flushPromises()
    composer().vm.$emit('send-message', 'answer', [])
    display().vm.$emit('replying-to', 'parent', 'Bob', 'author')
    await flushPromises()

    expect(composer().props('replyMessageId')).toBe('parent')
  })
})
