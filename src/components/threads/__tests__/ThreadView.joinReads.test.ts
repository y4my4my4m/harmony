import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'

// Reply reads of a thread open. A read covers the topic's join only when it is sent after the join.
// A cached list whose topic is joining refreshes once, on the join: 2 reads -> 1. An uncached open
// reads its page, then the join reads after it. An own reply that realtime delivers after its send
// answer placed it counts as delivered: the next gap read starts at it.

type Topic = {
  channelName: string
  gapFillOnJoin?: boolean
  broadcasts: Array<{ event: string; handler: (payload: any) => unknown }>
  onStatusChange?: (status: string) => void
  onReconnected?: () => unknown
}
const state = vi.hoisted(() => ({
  thread: null as any,
  subscriptions: [] as Topic[],
  reads: [] as Array<Record<string, unknown>>,
  page: { messages: [] as any[], has_more: false },
  cached: null as null | { messages: any[]; has_more: boolean },
  status: 'connecting' as string | null,
  socketOpen: true,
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
    getSubscriptionStatus: () => state.status,
  },
}))
vi.mock('@/composables/useUserData', async () => {
  const { ref } = await import('vue')
  return { DEFAULT_USER_COLOR: '#fff', useUserData: () => ({ getUserDisplayName: () => ref('Name'), getUserAvatarUrl: () => ref('/a.png'), getUserColor: () => ref('#fff') }) }
})
vi.mock('@/stores/useThreads', async original => ({
  ...await original<typeof import('@/stores/useThreads')>(),
  useThreadsStore: () => ({ byId: { thread: state.thread }, upsert: (thread: any) => thread, remove: vi.fn() }),
}))
vi.mock('@/services/ThreadService', async original => ({
  ...await original<typeof import('@/services/ThreadService')>(),
  threadService: {
    getCachedMessages: () => state.cached,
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
import { supabase } from '@/supabase'
import { forgetAnswered } from '@/stores/shared/gapFill'

;(supabase as any).realtime = { isConnected: () => state.socketOpen }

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

/** RealtimeConnectionManager's first SUBSCRIBED of a gapFillOnJoin topic. */
async function join(topic: Topic) {
  state.status = 'connected'
  topic.onStatusChange?.('connected')
  await topic.onReconnected?.()
  await flushPromises()
}

let wrapper: VueWrapper
beforeEach(() => {
  setActivePinia(createPinia())
  forgetAnswered()
  state.subscriptions.length = 0
  state.reads.length = 0
  state.cached = null
  state.status = 'connecting'
  state.socketOpen = true
  shown.messages = []
  state.thread = { id: 'thread', channel_id: 'channel', name: 'Plans', parent_message_id: 'parent', parent_message: { id: 'parent', channel_id: 'channel', user_id: 'author', content: [], created_at: '2026-11-01T00:00:00Z' }, message_count: 1, is_member: true }
  state.page = { messages: [reply('r1', '2026-11-01T00:01:00Z'), reply('r2', '2026-11-01T00:02:00Z')], has_more: false }
})
afterEach(() => { wrapper?.unmount() })

async function open(kind: 'panel' | 'full') {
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

for (const kind of ['panel', 'full'] as const) describe(`${kind} thread open reads`, () => {
  it('a cached list whose topic is joining refreshes once, on the join', async () => {
    state.cached = { messages: [reply('r1', '2026-11-01T00:01:00Z')], has_more: false }
    const topic = await open(kind)
    expect(ids()).toEqual(['r1'])
    expect(state.reads).toEqual([])

    await join(topic)
    expect(state.reads).toEqual([{ force: true }])
    expect(ids()).toEqual(['r1', 'r2'])
  })

  it('a cached list with no open socket refreshes at once; the join reads after it', async () => {
    state.socketOpen = false
    state.cached = { messages: [reply('r1', '2026-11-01T00:01:00Z')], has_more: false }
    const topic = await open(kind)
    expect(state.reads).toEqual([{ force: true }])

    state.page = { messages: [], has_more: false }
    await join(topic)
    expect(state.reads).toEqual([{ force: true }, { after: '2026-11-01T00:02:00Z' }])
  })

  it('a join that fails before it subscribes leaves the refresh to a read at once', async () => {
    state.cached = { messages: [reply('r1', '2026-11-01T00:01:00Z')], has_more: false }
    const topic = await open(kind)
    expect(state.reads).toEqual([])

    state.status = 'error'
    topic.onStatusChange?.('error')
    await flushPromises()
    expect(state.reads).toEqual([{ force: true }])
    expect(ids()).toEqual(['r1', 'r2'])
  })

  it('an uncached list reads its page, then the join reads after it', async () => {
    const topic = await open(kind)
    expect(state.reads).toEqual([{ force: true }])
    state.page = { messages: [], has_more: false }
    await join(topic)
    expect(state.reads).toEqual([{ force: true }, { after: '2026-11-01T00:02:00Z' }])
  })

  it('an own reply realtime delivers after its send answer placed it starts the next gap read', async () => {
    const topic = await open(kind)
    await join(topic)
    state.sendResult = reply('own', '2026-11-01T00:05:00Z', 'viewer')
    wrapper.findComponent({ name: 'MessageInput' }).vm.$emit('send-message', 'own', [])
    await flushPromises()
    expect(ids()).toEqual(['r1', 'r2', 'own'])

    const messageEvent = topic.broadcasts.find((b) => b.event === 'message_event')!
    await messageEvent.handler({ op: 'INSERT', new: reply('own', '2026-11-01T00:05:00Z', 'viewer') })
    await flushPromises()
    expect(ids()).toEqual(['r1', 'r2', 'own'])

    state.reads.length = 0
    state.page = { messages: [], has_more: false }
    await topic.onReconnected!()
    await flushPromises()
    expect(state.reads).toEqual([{ after: '2026-11-01T00:05:00Z' }])
  })
})
