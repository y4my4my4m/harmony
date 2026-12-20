import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

// The full thread route is reused across threads. A reply goes to the thread and channel shown
// when Enter was pressed, whatever the route shows when its mentions are resolved; a reply with no
// row says so.

const state = vi.hoisted(() => ({
  threads: {} as Record<string, any>,
  parse: [] as Array<{ text: string; target: { serverId?: string | null; channelId?: string | null }; resolve: (parts: unknown[]) => void }>,
  sends: [] as Array<{ threadId: string; replyTo?: string }>,
  sendResult: null as any,
  toasts: [] as string[],
}))
vi.mock('vue-i18n', async original => ({ ...await original<typeof import('vue-i18n')>(), useI18n: () => ({ t: (key: string) => key, locale: { value: 'en' } }) }))
vi.mock('vue-router', async original => ({ ...await original<typeof import('vue-router')>(), useRouter: () => ({ push: vi.fn(), back: vi.fn() }), useRoute: () => ({ query: {}, params: {}, path: '/chat/server/thread/t1' }) }))
vi.mock('vue-toastification', () => ({ useToast: () => ({ error: (text: string) => state.toasts.push(text), info: vi.fn(), success: vi.fn() }) }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'viewer' }) }))
vi.mock('@/stores/useChat', () => ({ useChatStore: () => ({ messages: [], addReaction: vi.fn() }) }))
vi.mock('@/composables/useServerPermissions', async () => { const { ref } = await import('vue'); return { useServerPermissions: () => ({ canManageChannels: ref(false) }) } })
vi.mock('@/composables/useInstanceMediaHidden', async () => { const { ref } = await import('vue'); return { useServerMediaHidden: () => ref(false) } })
vi.mock('@/composables/useEncryptionFallbackPrompt', () => ({
  useEncryptionFallbackPrompt: () => ({
    runWithEncryptionFallback: async (fn: (options: { allowPlaintextFallback: boolean }) => Promise<unknown>) => {
      try {
        return { status: 'ok', result: await fn({ allowPlaintextFallback: false }) }
      } catch (error) {
        return { status: 'error', error }
      }
    },
  }),
}))
vi.mock('@/utils/channelComposerParts', () => ({
  channelComposerParts: (text: string, target: { serverId?: string | null; channelId?: string | null }) =>
    new Promise((resolve) => state.parse.push({ text, target, resolve })),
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
    getThread: async (id: string) => state.threads[id] ?? null,
    getThreadMessages: async () => ({ messages: [], has_more: false }),
    sendThreadMessage: async (threadId: string, _parts: unknown[], replyTo?: string) => {
      state.sends.push({ threadId, replyTo })
      return state.sendResult
    },
    addMessageToCache: vi.fn(),
  },
}))

import ThreadFullView from '@/views/ThreadFullView.vue'

const thread = (id: string, channelId: string) => ({
  id, channel_id: channelId, name: id, parent_message_id: `parent-${id}`,
  parent_message: { id: `parent-${id}`, channel_id: channelId, user_id: 'author', content: [], created_at: '2026-11-01T00:00:00Z' },
  message_count: 0, is_member: true,
})

let wrapper: VueWrapper
beforeEach(() => {
  setActivePinia(createPinia())
  state.threads = { t1: thread('t1', 'c1'), t2: thread('t2', 'c2') }
  state.parse.length = 0
  state.sends.length = 0
  state.toasts.length = 0
  state.sendResult = { id: 'stored', thread_id: 't1', channel_id: 'c1', user_id: 'viewer', content: [], created_at: '2026-11-01T00:05:00Z' }
})
afterEach(() => { wrapper?.unmount() })

async function openThread(id: string) {
  wrapper = shallowMount(ThreadFullView, {
    props: { serverId: 'server', threadId: id },
    global: { mocks: { $t: (key: string) => key }, directives: { 'click-outside': {} }, stubs: { Teleport: true } },
  })
  await flushPromises()
}

const composer = () => wrapper.findComponent({ name: 'MessageInput' })

describe('ThreadFullView send target', () => {
  it('sends to the thread and channel shown at Enter after the route moved to another thread', async () => {
    await openThread('t1')
    composer().vm.$emit('send-message', 'hello @someone', [])
    await flushPromises()
    expect(state.parse).toHaveLength(1)
    expect(state.parse[0].target).toEqual({ serverId: 'server', channelId: 'c1' })

    await wrapper.setProps({ threadId: 't2' })
    await flushPromises()
    state.parse[0].resolve([{ type: 'text', text: 'hello @someone' }])
    await flushPromises()

    expect(state.sends).toEqual([{ threadId: 't1', replyTo: undefined }])
    expect(state.toasts).toEqual([])
  })

  it('says so when the thread is gone and keeps the text for the thread shown', async () => {
    await openThread('t1')
    state.sendResult = null
    composer().vm.$emit('send-message', 'still here', [])
    await flushPromises()
    state.parse[0].resolve([{ type: 'text', text: 'still here' }])
    await flushPromises()

    expect(state.sends).toEqual([{ threadId: 't1', replyTo: undefined }])
    expect(state.toasts).toEqual(['chat.threadReplyFailed'])
    expect(composer().props('modelValue')).toBe('still here')
  })
})
