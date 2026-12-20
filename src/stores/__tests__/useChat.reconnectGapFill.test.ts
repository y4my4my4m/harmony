/**
 * A channel's realtime reconnect reads the messages sent after the newest row on screen. The
 * read can return after the person opened another channel: its rows stay out of that list and
 * go to the cache entry of the channel they belong to.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const messages = vi.hoisted(() => ({ loadChannelMessages: vi.fn(), refreshRemoteChannel: vi.fn() }))
const realtime = vi.hoisted(() => ({ configs: [] as any[] }))

vi.mock('@/services', () => ({ services: { messages } }))
vi.mock('@/services/RealtimeConnectionManager', () => ({
  realtimeConnectionManager: {
    subscribeBroadcast: (config: any) => {
      realtime.configs.push(config)
      return () => {}
    },
    hasSubscription: () => false,
    unsubscribe: vi.fn(),
  },
}))
vi.mock('@/stores/useServerUsers', () => ({ useServerUsersStore: () => ({ fetchMultipleUserProfiles: vi.fn(async () => {}) }) }))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => ({ channels: [], servers: [], _structureCacheByServer: {} }) }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/stores/useReactions', () => ({
  useReactionsStore: () => ({ fetchMultipleMessageReactions: vi.fn(async () => {}), handleRealtimeUpdate: vi.fn() }),
  seedNoReactions: vi.fn(),
}))
vi.mock('@/utils/messageEmbedUtils', () => ({ ensureMessageEmbeds: vi.fn() }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { useChatStore } from '@/stores/useChat'

const row = (channel: string, id: string, minute: number) => ({
  id,
  channel_id: channel,
  user_id: 'author',
  content: [{ type: 'text', text: id }],
  created_at: new Date(Date.parse('2026-12-14T00:00:00Z') + minute * 60_000),
}) as any

const shown = (store: ReturnType<typeof useChatStore>) => store.messages.map((m: any) => `${m.channel_id}/${m.id}`)

function cacheEntry(rows: any[]) {
  return { messages: rows, lastFetchedAt: new Date(), lastModified: new Date(), oldestMessageId: rows[0]?.id ?? null, allMessagesLoaded: true } as any
}

describe('useChat reconnect gap-fill', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    realtime.configs.length = 0
    messages.loadChannelMessages.mockReset()
  })

  it('adds the missed rows to the open channel', async () => {
    messages.loadChannelMessages.mockResolvedValueOnce({ messages: [row('X', 'x2', 7)], hasMore: false })
    const store = useChatStore()
    store.currentChannelId = 'X'
    store.messages = [row('X', 'x1', 1)]
    store.subscribeToMessages('X')

    await realtime.configs.at(-1).onReconnected()

    expect(shown(store)).toEqual(['X/x1', 'X/x2'])
    expect(messages.loadChannelMessages).toHaveBeenCalledWith('X', expect.objectContaining({ after: row('X', 'x1', 1).created_at.toISOString() }))
  })

  it('keeps the rows out of a channel opened during the read', async () => {
    let answer: (value: any) => void = () => {}
    messages.loadChannelMessages.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const store = useChatStore()
    store.currentChannelId = 'X'
    store.messages = [row('X', 'x1', 1)]
    store.messageCache.set('X', cacheEntry([row('X', 'x1', 1)]))
    store.subscribeToMessages('X')

    const reconnected = realtime.configs.at(-1).onReconnected()
    store.currentChannelId = 'Y'
    store.messages = [row('Y', 'y1', 5), row('Y', 'y2', 6)]
    answer({ messages: [row('X', 'x2', 7)], hasMore: false })
    await reconnected

    expect(shown(store)).toEqual(['Y/y1', 'Y/y2'])
    expect(store.messageCache.get('X')!.messages.map((m: any) => m.id)).toEqual(['x1', 'x2'])
  })

  it('reads nothing while another channel is on screen', async () => {
    const store = useChatStore()
    store.currentChannelId = 'X'
    store.subscribeToMessages('X')
    store.currentChannelId = 'Y'
    store.messages = [row('Y', 'y1', 5)]

    await realtime.configs.at(-1).onReconnected()

    expect(messages.loadChannelMessages).not.toHaveBeenCalled()
    expect(shown(store)).toEqual(['Y/y1'])
  })
})
