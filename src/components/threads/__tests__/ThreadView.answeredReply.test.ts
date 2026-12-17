import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'

// An own reply answered over HTTP while the thread topic is down is newer than the replies others
// sent during the drop: the gap-fill read starts at the newest reply delivered, not at it. The
// first join of the topic reads once, through the manager's gapFillOnJoin.

type Topic = {
  channelName: string
  gapFillOnJoin?: boolean
  onStatusChange?: (status: string) => void
  onReconnected?: () => unknown
}
const state = vi.hoisted(() => ({
  thread: null as any,
  subscriptions: [] as Topic[],
  reads: [] as Array<Record<string, unknown>>,
  page: { messages: [] as any[], has_more: false },
  sendResult: null as any,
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
      ({ status: 'ok', result: await fn({ allowPlaintextFallback: false }) }),
  }),
}))
vi.mock('@/utils/channelComposerParts', () => ({
  channelComposerParts: async (text: string) => [{ type: 'text', text }],
}))
vi.mock('@/services/RealtimeConnectionManager', () => ({
  realtimeConnectionManager: {
    subscribeBroadcast: (config: any) => { state.subscriptions.push(config); return vi.fn() },
    hasSubscription: () => false,
  },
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
    getThreadMessages: async (_id: string, options: Record<string, unknown> = {}) => {
      state.reads.push(options)
      return state.page
    },
    sendThreadMessage: async () => state.sendResult,
    addMessageToCache: vi.fn(),
  },
}))

import ThreadView from '../ThreadView.vue'
import ThreadFullView from '@/views/ThreadFullView.vue'
import { forgetAnswered } from '@/stores/shared/gapFill'

const shown: { messages: any[] } = { messages: [] }
const Display = defineComponent({
  name: 'MessageDisplay',
  props: { messages: { type: Array, default: () => [] } },
  setup(props, { expose }) {
    expose({ scrollToStart: vi.fn(), scrollToBottom: vi.fn() })
    return () => { shown.messages = props.messages as any[]; return h('div') }
  },
})

const reply = (id: string, at: string, userId = 'author') => ({
  id, thread_id: 'thread', channel_id: 'channel', user_id: userId, content: [{ type: 'text', text: id }], created_at: at,
})
const ids = () => shown.messages.map((m) => m.id)

/** RealtimeConnectionManager's SUBSCRIBED: status first, then onReconnected when a gap is pending. */
function join(topic: Topic, pending: boolean) {
  topic.onStatusChange?.('connected')
  if (pending) void topic.onReconnected?.()
}

let wrapper: VueWrapper
beforeEach(() => {
  setActivePinia(createPinia())
  forgetAnswered()
  state.subscriptions.length = 0
  state.reads.length = 0
  shown.messages = []
})
afterEach(() => { wrapper?.unmount() })

async function open(kind: 'panel' | 'full') {
  state.thread = { id: 'thread', channel_id: 'channel', name: 'Plans', parent_message_id: 'parent', parent_message: { id: 'parent', channel_id: 'channel', user_id: 'author', content: [], created_at: '2026-11-01T00:00:00Z' }, message_count: 1, is_member: true }
  state.page = { messages: [reply('r1', '2026-11-01T00:01:00.000123+00:00')], has_more: false }
  wrapper = shallowMount(kind === 'panel' ? ThreadView : ThreadFullView, {
    props: kind === 'panel' ? { isVisible: true, initialThread: state.thread } : { serverId: 'server', threadId: 'thread' },
    attachTo: document.body,
    global: { mocks: { $t: (key: string) => key }, directives: { 'click-outside': {} }, stubs: { Teleport: true, Transition: false, MessageDisplay: Display } },
  })
  await flushPromises()
  const topic = state.subscriptions.filter((s) => s.channelName === 'thread-messages-thread').at(-1)
  expect(topic).toBeDefined()
  return topic!
}

for (const kind of ['panel', 'full'] as const) describe(`${kind} thread`, () => {
  it('reads a gap from the newest delivered reply, not from an own reply answered over HTTP', async () => {
    const topic = await open(kind)
    state.sendResult = reply('own', '2026-11-01T00:05:00Z', 'viewer')
    wrapper.findComponent({ name: 'MessageInput' }).vm.$emit('send-message', 'own', [])
    await flushPromises()
    expect(ids()).toEqual(['r1', 'own'])

    state.reads.length = 0
    state.page = { messages: [reply('r2', '2026-11-01T00:03:00Z'), reply('own', '2026-11-01T00:05:00Z', 'viewer')], has_more: false }
    await topic.onReconnected!()
    await flushPromises()
    expect(state.reads).toEqual([{ after: '2026-11-01T00:01:00.000123+00:00' }])
    expect(ids()).toEqual(['r1', 'r2', 'own'])

    // Delivered by the read: the next gap starts at it.
    state.reads.length = 0
    state.page = { messages: [], has_more: false }
    await topic.onReconnected!()
    await flushPromises()
    expect(state.reads).toEqual([{ after: '2026-11-01T00:05:00Z' }])
  })

  it('reads once on a first join that follows a refused attempt', async () => {
    const topic = await open(kind)
    expect(topic.gapFillOnJoin).toBe(true)
    state.reads.length = 0
    topic.onStatusChange?.('error')
    join(topic, true)
    await flushPromises()
    expect(state.reads).toEqual([{ after: '2026-11-01T00:01:00.000123+00:00' }])
  })
})
