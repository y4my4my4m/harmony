/**
 * A forum shows ForumView in place of the message list: opening one reads no message page and
 * joins no channel-messages topic. Leaving a text channel for a forum releases the text channel's
 * topic; the text channel loads as before on the way back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'

const h = vi.hoisted(() => ({
  route: null as any,
  channels: null as any,
  subscribed: [] as string[],
  released: [] as string[],
}))
const messages = vi.hoisted(() => ({ loadChannelMessages: vi.fn(), refreshRemoteChannel: vi.fn() }))

vi.mock('vue-router', async original => ({
  ...await original<typeof import('vue-router')>(),
  useRoute: () => h.route,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('vue-i18n', async original => ({ ...await original<typeof import('vue-i18n')>(), useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@/components/common/UnifiedContentArea.vue', () => ({ default: { name: 'UnifiedContentArea', render: () => null } }))
vi.mock('@/components/common/EmptyState.vue', () => ({ default: { name: 'EmptyState', render: () => null } }))
vi.mock('@/components/forum/ForumView.vue', () => ({ default: { name: 'ForumView', render: () => null } }))
vi.mock('@/components/voice/CallChatElsewhere.vue', () => ({ default: { name: 'CallChatElsewhere', render: () => null } }))
vi.mock('@/components/voice/callChat', () => ({ useCallChat: () => ({ hosts: () => false }) }))
vi.mock('@/composables/useLeaveServer', () => ({ useLeaveServer: () => ({ leaveServer: vi.fn() }) }))
vi.mock('@/utils/remoteServerStatus', () => ({ checkRemoteServer: vi.fn(), isRemoteServerClosed: () => false }))
vi.mock('@/utils/remoteServerSync', () => ({ syncRemoteServerCopy: vi.fn() }))
vi.mock('@/services', () => ({ services: { messages } }))
vi.mock('@/services/RealtimeConnectionManager', () => ({
  realtimeConnectionManager: {
    subscribeBroadcast: (config: any) => {
      h.subscribed.push(config.channelName)
      return () => { h.released.push(config.channelName) }
    },
    hasSubscription: () => false,
    getSubscriptionStatus: () => 'connecting',
    unsubscribe: vi.fn(),
  },
}))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({
    channels: h.channels,
    servers: [{ id: 's1', is_local_server: true }],
    _structureCacheByServer: {},
    currentChannelId: null,
    setCurrentChannel: vi.fn(),
  }),
}))
vi.mock('@/stores/useDM', () => ({
  useDMStore: () => ({ currentConversationId: null, currentDMMessages: [], setCurrentConversation: vi.fn(), trimCachedConversation: vi.fn() }),
}))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: { user: { id: 'me' } } }) }))
vi.mock('@/stores/useNotification', () => ({ useNotificationStore: () => ({ notifications: [] }) }))
vi.mock('@/stores/useServerUsers', () => ({ useServerUsersStore: () => ({ fetchMultipleUserProfiles: vi.fn(async () => {}) }) }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/stores/useReactions', () => ({
  useReactionsStore: () => ({ fetchMultipleMessageReactions: vi.fn(async () => {}), handleRealtimeUpdate: vi.fn() }),
  seedNoReactions: vi.fn(),
}))
vi.mock('@/stores/useMessagePolls', () => ({ useMessagePollsStore: () => ({ request: vi.fn(), applyRealtime: vi.fn() }) }))
vi.mock('@/utils/messageEmbedUtils', () => ({ ensureMessageEmbeds: vi.fn() }))

import ChatView from '@/views/ChatView.vue'

const text = { id: 'T', server_id: 's1', name: 'general', type: 0 }
const forum = { id: 'F', server_id: 's1', name: 'ideas', type: 15 }
const row = (id: string) => ({ id, channel_id: 'T', user_id: 'u', content: [], created_at: new Date('2026-12-14T00:00:00Z') })
const pageReads = (channelId: string) => messages.loadChannelMessages.mock.calls.filter((c) => c[0] === channelId).length

let wrapper: VueWrapper
beforeEach(() => {
  setActivePinia(createPinia())
  h.route = reactive({ params: { serverId: 's1', channelId: 'F' }, query: {} })
  h.channels = reactive([text, forum])
  h.subscribed.length = 0
  h.released.length = 0
  messages.loadChannelMessages.mockReset()
  messages.loadChannelMessages.mockImplementation(async (channelId: string) => ({ messages: channelId === 'T' ? [row('t1')] : [], hasMore: false }))
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(() => fn(0), 0))
})
afterEach(() => {
  wrapper?.unmount()
  vi.unstubAllGlobals()
})

async function mount() {
  wrapper = shallowMount(ChatView, { props: { isDM: false } })
  await flushPromises()
}

describe('ChatView on a forum', () => {
  it('reads no message page and joins no message topic for the forum', async () => {
    await mount()
    expect(wrapper.findComponent({ name: 'ForumView' }).exists()).toBe(true)
    expect(pageReads('F')).toBe(0)
    expect(h.subscribed).toEqual([])
  })

  it('a text channel opened from the forum loads, and going back reads nothing for the forum', async () => {
    await mount()
    h.route.params = { serverId: 's1', channelId: 'T' }
    await flushPromises()
    expect(pageReads('T')).toBe(1)
    expect(h.subscribed).toEqual(['channel-messages-T'])

    h.route.params = { serverId: 's1', channelId: 'F' }
    await flushPromises()
    expect(pageReads('F')).toBe(0)
    expect(h.released).toEqual(['channel-messages-T'])
    expect(h.subscribed).toEqual(['channel-messages-T'])
  })

  it('a forum known only once the channel list loads drops the message load it started', async () => {
    h.channels.splice(1, 1)
    let answer: (page: unknown) => void = () => {}
    messages.loadChannelMessages.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    await mount()
    expect(pageReads('F')).toBe(1)

    h.channels.push(forum)
    await flushPromises()
    answer({ messages: [], hasMore: false })
    await flushPromises()

    expect(wrapper.findComponent({ name: 'ForumView' }).exists()).toBe(true)
    expect(pageReads('F')).toBe(1)
    expect(h.subscribed).toEqual([])
  })
})
