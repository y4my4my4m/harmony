import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'

// The side panel and the full view are reused across threads; the composer follows the thread
// shown. A reply that fails, by a refusal or a thrown error, comes back to the composer of the
// thread it was sent in while that thread is shown. After a switch it goes to that thread's draft
// instead, and the shown thread's composer and draft stay as they were. A first reply whose thread
// could not be created comes back to the draft it was typed in. A GIF answered after a switch lands
// in its own thread's cache, not in the list shown.
//
// Once the view is gone, a failed reply's text goes to its thread's draft too. While a thread is
// being created, a reply typed in another thread goes to that other one.

const state = vi.hoisted(() => ({
  threads: {} as Record<string, any>,
  send: null as null | Promise<unknown>,
  create: null as null | Promise<string>,
  cached: [] as Array<{ threadId: string; id: string }>,
  sent: [] as Array<[string, string]>,
}))
vi.mock('vue-i18n', async original => ({ ...await original<typeof import('vue-i18n')>(), useI18n: () => ({ t: (key: string) => key, locale: { value: 'en' } }) }))
vi.mock('vue-router', async original => ({ ...await original<typeof import('vue-router')>(), useRouter: () => ({ push: vi.fn(), back: vi.fn() }), useRoute: () => ({ query: {}, params: {}, path: '/channels/server/channel' }) }))
vi.mock('vue-toastification', () => ({ useToast: () => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }) }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'viewer' }) }))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => ({ currentServerId: 'server', channels: [{ id: 'channel', name: 'general', server_id: 'server' }], servers: [] }) }))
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
  realtimeConnectionManager: { subscribeBroadcast: () => vi.fn(), hasSubscription: () => false, getSubscriptionStatus: () => 'connected' },
}))
vi.mock('@/composables/useUserData', async () => {
  const { ref } = await import('vue')
  return { DEFAULT_USER_COLOR: '#fff', useUserData: () => ({ getUserDisplayName: () => ref('Name'), getUserAvatarUrl: () => ref('/a.png'), getUserColor: () => ref('#fff') }) }
})
vi.mock('@/services/ThreadService', async original => ({
  ...await original<typeof import('@/services/ThreadService')>(),
  threadService: {
    getCachedMessages: () => null,
    getThread: async (id: string) => state.threads[id] ?? null,
    getThreadMessages: async () => ({ messages: [], has_more: false }),
    sendThreadMessage: (threadId: string, parts: any[]) => { state.sent.push([threadId, parts[0]?.text ?? parts[0]?.url]); return state.send },
    createThread: () => state.create,
    addMessageToCache: (threadId: string, message: { id: string }) => { state.cached.push({ threadId, id: message.id }) },
    primeThread: vi.fn(),
  },
}))

import ThreadView from '../ThreadView.vue'
import ThreadFullView from '@/views/ThreadFullView.vue'
import { useDraftsStore } from '@/stores/drafts'

const shown: { messages: any[] } = { messages: [] }
const Display = defineComponent({
  name: 'MessageDisplay',
  props: { messages: { type: Array, default: () => [] } },
  setup(props, { expose }) {
    expose({ scrollToStart: vi.fn(), scrollToBottom: vi.fn() })
    return () => { shown.messages = props.messages as any[]; return h('div') }
  },
})

const parent = (id: string) => ({ id, channel_id: 'channel', user_id: 'author', content: [{ type: 'text', text: id }], created_at: new Date('2026-11-01T00:00:00Z') })
const thread = (id: string) => ({ id, channel_id: 'channel', name: id, parent_message_id: `p-${id}`, parent_message: parent(`p-${id}`), message_count: 1, is_member: true })

let wrapper: VueWrapper
beforeEach(() => {
  setActivePinia(createPinia())
  state.threads = { A: thread('A'), B: thread('B') }
  state.send = null
  state.create = null
  state.cached.length = 0
  state.sent.length = 0
  shown.messages = []
})
afterEach(() => { wrapper?.unmount() })

function mount(props: Record<string, unknown>, view: 'panel' | 'full' = 'panel') {
  wrapper = shallowMount(view === 'panel' ? ThreadView : ThreadFullView, {
    props,
    attachTo: document.body,
    global: { mocks: { $t: (key: string) => key }, directives: { 'click-outside': {} }, stubs: { Teleport: true, Transition: false, MessageDisplay: Display } },
  })
}

const composer = () => wrapper.findComponent({ name: 'MessageInput' })
const ids = () => shown.messages.map((m) => m.id)

const props = (view: 'panel' | 'full', id: string) =>
  (view === 'panel' ? { isVisible: true, threadId: id, initialThread: state.threads[id] } : { serverId: 'server', threadId: id })

for (const view of ['panel', 'full'] as const) {
  for (const outcome of ['refused', 'thrown'] as const) {
    it(`${view}: a reply ${outcome} after a switch goes to its own thread's draft; the shown composer stays empty`, async () => {
      mount(props(view, 'A'), view)
      await flushPromises()
      let answer: (row: unknown) => void = () => {}
      let fail: (error: Error) => void = () => {}
      state.send = new Promise((resolve, reject) => { answer = resolve; fail = reject })
      composer().vm.$emit('send-message', 'answer', [])
      await flushPromises()

      await wrapper.setProps(props(view, 'B'))
      await flushPromises()
      if (outcome === 'refused') answer(null)
      else fail(new Error('offline'))
      await flushPromises()

      const drafts = useDraftsStore()
      expect(composer().props('modelValue')).toBe('')
      expect(drafts.getDraft(drafts.makeKey('thread', 'B'))).toBe('')
      expect(drafts.getDraft(drafts.makeKey('thread', 'A'))).toBe('answer')

      await wrapper.setProps(props(view, 'A'))
      await flushPromises()
      expect(composer().props('modelValue')).toBe('answer')
    })
  }
}

describe('ThreadView: a failed reply', () => {
  it('a send that throws comes back to the composer, and its optimistic row goes', async () => {
    mount({ isVisible: true, threadId: 'A', initialThread: state.threads.A })
    await flushPromises()
    state.send = Promise.reject(new Error('offline'))
    state.send.catch(() => {})
    composer().vm.$emit('send-message', 'answer', [])
    await flushPromises()

    expect(composer().props('modelValue')).toBe('answer')
    expect(ids().filter((id) => id.startsWith('temp-'))).toEqual([])
  })

  it('comes back in the thread it was sent in', async () => {
    mount({ isVisible: true, threadId: 'A', initialThread: state.threads.A })
    await flushPromises()
    state.send = Promise.resolve(null)
    composer().vm.$emit('send-message', 'answer', [])
    await flushPromises()

    expect(composer().props('modelValue')).toBe('answer')
  })

  it('a GIF answered after a switch lands in its thread\'s cache, not in the list shown', async () => {
    mount({ isVisible: true, threadId: 'A', initialThread: state.threads.A })
    await flushPromises()
    let answer: (row: unknown) => void = () => {}
    state.send = new Promise((resolve) => { answer = resolve })
    composer().vm.$emit('send-gif', { media_formats: { gif: { url: 'https://media.example/cat.gif' } } })
    await flushPromises()

    await wrapper.setProps({ threadId: 'B', initialThread: state.threads.B })
    await flushPromises()
    answer({ id: 'gif-row', thread_id: 'A', channel_id: 'channel', user_id: 'viewer', content: [], created_at: new Date() })
    await flushPromises()

    expect(ids()).not.toContain('gif-row')
    expect(state.cached).toEqual([{ threadId: 'A', id: 'gif-row' }])
  })

  it('a first reply whose thread was not created comes back to the draft', async () => {
    state.create = Promise.reject(new Error('refused'))
    state.create.catch(() => {})
    mount({ isVisible: true, draftParentMessage: parent('starter'), channelId: 'channel' })
    await flushPromises()
    composer().vm.$emit('send-message', 'first', [])
    await flushPromises()

    expect(composer().props('modelValue')).toBe('first')
  })
})

const pendingSend = () => {
  let answer!: (row: unknown) => void
  let fail!: (error: Error) => void
  state.send = new Promise((resolve, reject) => { answer = resolve; fail = reject })
  return { answer, fail }
}
const draftOf = (key: string) => useDraftsStore().getDraft(key)

describe('a reply answered after its view is gone', () => {
  for (const view of ['panel', 'full'] as const) {
    for (const outcome of ['refused', 'thrown'] as const) {
      it(`${view}: ${outcome}, its text is the thread's draft and the composer's at the next open`, async () => {
        mount(props(view, 'A'), view)
        await flushPromises()
        const { answer, fail } = pendingSend()
        composer().vm.$emit('send-message', 'answer', [])
        await flushPromises()
        wrapper.unmount()
        if (outcome === 'refused') answer(null)
        else fail(new Error('offline'))
        await flushPromises()
        expect(draftOf('thread:A')).toBe('answer')

        mount(props(view, 'A'), view)
        await flushPromises()
        expect(composer().props('modelValue')).toBe('answer')
      })
    }

    it(`${view}: stored, no draft is left`, async () => {
      mount(props(view, 'A'), view)
      await flushPromises()
      const { answer } = pendingSend()
      composer().vm.$emit('send-message', 'answer', [])
      await flushPromises()
      wrapper.unmount()
      answer({ id: 'r1', thread_id: 'A', channel_id: 'channel', user_id: 'viewer', content: [], created_at: new Date() })
      await flushPromises()
      expect(useDraftsStore().drafts).toEqual({})
    })
  }

  it('a thread with no starter message: the text is back when the closed panel opens again', async () => {
    Object.assign(state.threads.A, { parent_message_id: null, parent_message: null })
    mount({ isVisible: true, threadId: 'A', channelId: 'channel' })
    await flushPromises()
    const { fail } = pendingSend()
    composer().vm.$emit('send-message', 'answer', [])
    await flushPromises()
    await wrapper.setProps({ isVisible: false, threadId: undefined })
    await flushPromises()
    fail(new Error('offline'))
    await flushPromises()
    await wrapper.setProps({ isVisible: true, threadId: 'A' })
    await flushPromises()
    expect(composer().props('modelValue')).toBe('answer')
  })
})

describe('while a thread is being created', () => {
  const startThread = async (starter: string) => {
    let created!: (id: string) => void
    state.create = new Promise((resolve) => { created = resolve })
    state.threads.NEW = thread('NEW')
    state.send = Promise.resolve(null)
    mount({ isVisible: true, draftParentMessage: parent(starter), channelId: 'channel' })
    await flushPromises()
    composer().vm.$emit('send-message', 'first', [])
    await flushPromises()
    return created
  }

  it('a reply and a GIF sent in another thread go to that thread', async () => {
    const created = await startThread('starter-1')
    await wrapper.setProps({ threadId: 'B', initialThread: state.threads.B, draftParentMessage: null })
    await flushPromises()
    composer().vm.$emit('send-message', 'for B', [])
    composer().vm.$emit('send-gif', { media_formats: { gif: { url: 'https://media.example/cat.gif' } } })
    await flushPromises()
    expect(state.sent).toEqual([['B', 'for B'], ['B', 'https://media.example/cat.gif']])
    created('NEW')
    await flushPromises()
    await flushPromises()
    expect(state.sent.slice(2)).toEqual([['NEW', 'first']])
  })

  it('a second reply in it follows it to its id', async () => {
    const created = await startThread('starter-2')
    composer().vm.$emit('send-message', 'second', [])
    await flushPromises()
    expect(state.sent).toEqual([])
    created('NEW')
    await flushPromises()
    await flushPromises()
    expect(state.sent).toEqual([['NEW', 'first'], ['NEW', 'second']])
  })
})
