import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'

// A reply committed between the thread's first read and the first join of its topic reaches the
// open thread once the topic is joined; an older page read for another thread stays out of it.
// The manager fires onReconnected on the first join of a gapFillOnJoin subscription.

type Page = { messages: any[]; has_more: boolean }
const state = vi.hoisted(() => ({
  threads: {} as Record<string, any>,
  subscriptions: [] as Array<{ channelName: string; gapFillOnJoin?: boolean; onReconnected?: () => unknown }>,
  reads: [] as Array<{ threadId: string; options: Record<string, unknown>; answer: (page: Page) => void }>,
}))
vi.mock('vue-i18n', async original => ({ ...await original<typeof import('vue-i18n')>(), useI18n: () => ({ t: (key: string) => key, locale: { value: 'en' } }) }))
vi.mock('vue-router', async original => ({ ...await original<typeof import('vue-router')>(), useRouter: () => ({ push: vi.fn(), back: vi.fn() }), useRoute: () => ({ query: {}, params: {}, path: '/chat/server/thread/t1' }) }))
vi.mock('vue-toastification', () => ({ useToast: () => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }) }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'viewer' }) }))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => ({ currentServerId: 'server', channels: [{ id: 'channel', name: 'general' }], servers: [] }) }))
vi.mock('@/stores/useChat', () => ({ useChatStore: () => ({ messages: [], addReaction: vi.fn() }) }))
vi.mock('@/composables/useServerPermissions', async () => { const { ref } = await import('vue'); return { useServerPermissions: () => ({ canManageChannels: ref(false) }) } })
vi.mock('@/composables/useInstanceMediaHidden', async () => { const { ref } = await import('vue'); return { useServerMediaHidden: () => ref(false) } })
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
    getThread: async (id: string) => state.threads[id] ?? null,
    getThreadMessages: (threadId: string, options: Record<string, unknown> = {}) =>
      new Promise<Page>((answer) => state.reads.push({ threadId, options, answer })),
    addMessageToCache: vi.fn(),
  },
}))

import ThreadView from '../ThreadView.vue'
import ThreadFullView from '@/views/ThreadFullView.vue'

const shown: { messages: any[] } = { messages: [] }
const Display = defineComponent({
  name: 'MessageDisplay',
  props: { messages: { type: Array, default: () => [] } },
  setup(props, { expose, slots }) {
    expose({ scrollToStart: vi.fn(), scrollToBottom: vi.fn() })
    return () => { shown.messages = props.messages as any[]; return h('div', slots['list-start']?.()) }
  },
})

const reply = (id: string, threadId: string, at: string) => ({
  id, thread_id: threadId, channel_id: 'channel', user_id: 'author', content: [{ type: 'text', text: id }], created_at: at,
})
const thread = (id: string) => ({
  id, channel_id: 'channel', name: id, parent_message_id: `parent-${id}`,
  parent_message: { id: `parent-${id}`, channel_id: 'channel', user_id: 'author', content: [], created_at: '2026-11-01T00:00:00Z' },
  message_count: 1, is_member: true,
})
const ids = () => shown.messages.map((m) => m.id)
const topicOf = (id: string) => state.subscriptions.filter((s) => s.channelName === `thread-messages-${id}`).at(-1)
const pendingRead = (threadId: string) => state.reads.find((r) => r.threadId === threadId)!

let wrapper: VueWrapper
beforeEach(() => {
  setActivePinia(createPinia())
  state.threads = { t1: thread('t1'), t2: thread('t2') }
  state.subscriptions.length = 0
  state.reads.length = 0
  shown.messages = []
})
afterEach(() => { wrapper?.unmount() })

function mountView(kind: 'panel' | 'full', id: string) {
  wrapper = shallowMount(kind === 'panel' ? ThreadView : ThreadFullView, {
    props: kind === 'panel' ? { isVisible: true, initialThread: state.threads[id] } : { serverId: 'server', threadId: id },
    attachTo: document.body,
    global: { mocks: { $t: (key: string) => key }, directives: { 'click-outside': {} }, stubs: { Teleport: true, Transition: false, MessageDisplay: Display } },
  })
}

for (const kind of ['panel', 'full'] as const) describe(`${kind} thread, first join of its topic`, () => {
  it('reads the replies newer than the first read once the topic is joined', async () => {
    mountView(kind, 't1')
    await flushPromises()
    const first = state.reads.shift()!
    first.answer({ messages: [reply('r1', 't1', '2026-11-01T00:01:00.000123+00:00')], has_more: false })
    await flushPromises()
    expect(ids()).toEqual(['r1'])

    const topic = topicOf('t1')!
    expect(topic.gapFillOnJoin).toBe(true)
    void topic.onReconnected!()
    await flushPromises()
    expect(state.reads.map((r) => r.options)).toEqual([{ after: '2026-11-01T00:01:00.000123+00:00' }])
    state.reads.shift()!.answer({ messages: [reply('r2', 't1', '2026-11-01T00:02:00Z')], has_more: false })
    await flushPromises()
    expect(ids()).toEqual(['r1', 'r2'])
  })
})

describe('panel thread, first join during its first read', () => {
  it('reads the replies newer than the first read once that read answers', async () => {
    mountView('panel', 't1')
    await flushPromises()
    void topicOf('t1')!.onReconnected!()
    await flushPromises()
    expect(state.reads).toHaveLength(1)
    state.reads.shift()!.answer({ messages: [reply('r1', 't1', '2026-11-01T00:01:00Z')], has_more: false })
    await flushPromises()
    expect(state.reads.map((r) => r.options)).toEqual([{ after: '2026-11-01T00:01:00Z' }])
    state.reads.shift()!.answer({ messages: [reply('r2', 't1', '2026-11-01T00:02:00Z')], has_more: false })
    await flushPromises()
    expect(ids()).toEqual(['r1', 'r2'])
  })
})

describe('full thread route, Load older', () => {
  it('drops an older page of the thread left', async () => {
    mountView('full', 't1')
    await flushPromises()
    state.reads.shift()!.answer({ messages: [reply('r1', 't1', '2026-11-01T00:01:00Z')], has_more: true })
    await flushPromises()
    await wrapper.get('.load-more-btn').trigger('click')
    const older = pendingRead('t1')
    expect(older.options.before).toBeDefined()

    await wrapper.setProps({ threadId: 't2' })
    await flushPromises()
    pendingRead('t2').answer({ messages: [reply('s1', 't2', '2026-11-01T00:03:00Z')], has_more: false })
    await flushPromises()
    expect(ids()).toEqual(['s1'])

    older.answer({ messages: [reply('r0', 't1', '2026-11-01T00:00:30Z')], has_more: false })
    await flushPromises()
    expect(ids()).toEqual(['s1'])
  })
})

describe('thread panel, Load older', () => {
  it('drops an older page of the thread left', async () => {
    mountView('panel', 't1')
    await flushPromises()
    state.reads.shift()!.answer({ messages: [reply('r1', 't1', '2026-11-01T00:01:00Z')], has_more: true })
    await flushPromises()
    await wrapper.get('.load-more-btn').trigger('click')
    const older = pendingRead('t1')
    expect(older.options.before).toBeDefined()

    await wrapper.setProps({ initialThread: state.threads.t2, threadId: 't2' })
    await flushPromises()
    pendingRead('t2').answer({ messages: [reply('s1', 't2', '2026-11-01T00:03:00Z')], has_more: false })
    await flushPromises()
    expect(ids()).toEqual(['s1'])

    older.answer({ messages: [reply('r0', 't1', '2026-11-01T00:00:30Z')], has_more: false })
    await flushPromises()
    expect(ids()).toEqual(['s1'])
  })
})
