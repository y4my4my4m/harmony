import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'

// The cursor of a thread's gap read, in the side panel and the full view.
// - An own reply is delivered once realtime or a read placed it, whichever of realtime and its send
//   answer comes first: the next gap read starts at it.
// - A join during the page read leaves the gap read to the page's answer, from the page's newest
//   reply: a reply realtime delivered after the join is newer than replies committed between the
//   page's snapshot and the join.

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
  // Replies the server holds; a read with `after` answers those newer, oldest first.
  stored: [] as any[],
  // The next page read waits for this when set.
  gate: null as null | Promise<void>,
  status: 'connecting' as string | null,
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
vi.mock('@/stores/shared/reactionTopic', () => ({ holdReactionTopic: () => () => {} }))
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
    getCachedMessages: () => null,
    getThread: async () => state.thread,
    getThreadMessages: async (_id: string, options: Record<string, unknown> = {}) => {
      state.reads.push(options)
      const snapshot = state.stored.map((m) => ({ ...m }))
      if (state.gate) {
        const gate = state.gate
        state.gate = null
        await gate
      }
      const after = options.after as string | undefined
      return { messages: after ? snapshot.filter((m) => m.created_at > after) : snapshot, has_more: false }
    },
    sendThreadMessage: async () => state.sendResult,
    addMessageToCache: vi.fn(),
    readableMessages: async (rows: any[]) => rows,
  },
}))

import ThreadView from '../ThreadView.vue'
import ThreadFullView from '@/views/ThreadFullView.vue'
import { supabase } from '@/supabase'
import { forgetAnswered } from '@/stores/shared/gapFill'

;(supabase as any).realtime = { isConnected: () => true }

const shown: { messages: any[] } = { messages: [] }
const Display = defineComponent({
  name: 'MessageDisplay',
  props: { messages: { type: Array, default: () => [] } },
  setup(props, { expose }) {
    expose({ scrollToStart: vi.fn(), scrollToBottom: vi.fn() })
    return () => { shown.messages = props.messages as any[]; return h('div') }
  },
})

const at = (minute: number) => `2026-11-01T00:${String(minute).padStart(2, '0')}:00.000Z`
const reply = (id: string, minute: number, userId = 'author') => ({
  id, thread_id: 'thread', channel_id: 'channel', user_id: userId, content: [{ type: 'text', text: id }], created_at: at(minute),
})
const ids = () => shown.messages.map((m) => m.id)

let wrapper: VueWrapper
beforeEach(() => {
  setActivePinia(createPinia())
  forgetAnswered()
  state.subscriptions.length = 0
  state.reads.length = 0
  state.gate = null
  state.status = 'connecting'
  shown.messages = []
  state.thread = { id: 'thread', channel_id: 'channel', name: 'Plans', parent_message_id: 'parent', parent_message: { id: 'parent', channel_id: 'channel', user_id: 'author', content: [], created_at: at(0) }, message_count: 2, is_member: true }
  state.stored = [reply('r1', 1), reply('r2', 2)]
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

/** RealtimeConnectionManager's SUBSCRIBED of a gapFillOnJoin topic. */
async function join(topic: Topic) {
  state.status = 'connected'
  topic.onStatusChange?.('connected')
  await topic.onReconnected?.()
  await flushPromises()
}

const insert = async (topic: Topic, row: any) => {
  await topic.broadcasts.find((b) => b.event === 'message_event')!.handler({ op: 'INSERT', new: row })
  await flushPromises()
}

for (const kind of ['panel', 'full'] as const) describe(`${kind}: gap read cursor`, () => {
  for (const order of ['realtime first', 'answer first'] as const) {
    it(`an own reply, ${order}, starts the next gap read`, async () => {
      const topic = await open(kind)
      await join(topic)
      let answer: (row: unknown) => void = () => {}
      state.sendResult = new Promise((resolve) => { answer = resolve })
      wrapper.findComponent({ name: 'MessageInput' }).vm.$emit('send-message', 'own', [])
      await flushPromises()

      const own = reply('own', 5, 'viewer')
      state.stored.push(own)
      if (order === 'realtime first') {
        await insert(topic, own)
        answer({ ...own })
        await flushPromises()
      } else {
        answer({ ...own })
        await flushPromises()
        await insert(topic, own)
      }
      expect(ids()).toEqual(['r1', 'r2', 'own'])

      state.reads.length = 0
      await topic.onReconnected!()
      await flushPromises()
      expect(state.reads).toEqual([{ after: at(5) }])
    })
  }

  it('a join during the page read reads from the page\'s newest reply once it answers', async () => {
    let release: () => void = () => {}
    state.gate = new Promise((resolve) => { release = resolve })
    const topic = await open(kind)
    expect(state.reads).toEqual([{ force: true }])

    // The page's snapshot holds r1, r2. x commits, the topic joins, y commits and arrives.
    state.stored.push(reply('x', 3))
    await join(topic)
    state.stored.push(reply('y', 4))
    await insert(topic, reply('y', 4))
    release()
    await flushPromises()

    expect(state.reads).toEqual([{ force: true }, { after: at(2) }])
    expect(ids()).toEqual(['r1', 'r2', 'x', 'y'])
  })
})
