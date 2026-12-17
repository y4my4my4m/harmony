/**
 * Reads a channel open makes, in ChatView's order. A read covers the topic's join only when it is
 * sent after the join: rows committed between an earlier read and the join reach neither.
 *
 * Requests per open (loadChannelMessages calls), 1.9.10 head -> now:
 *   cold, history:        page + join read          -> page + join read
 *   cold, empty channel:  page + page               -> page + join read (after the epoch)
 *   fresh cache, joining: catch-up + join read      -> join read
 *   fresh cache, no socket: catch-up (+ join read once joined)  -> unchanged
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const messages = vi.hoisted(() => ({ loadChannelMessages: vi.fn(), refreshRemoteChannel: vi.fn() }))
const realtime = vi.hoisted(() => ({ configs: [] as any[], status: 'connecting' as string | null }))
const profiles = vi.hoisted(() => ({ hold: null as null | Promise<void> }))

vi.mock('@/services', () => ({ services: { messages } }))
vi.mock('@/services/RealtimeConnectionManager', () => ({
  realtimeConnectionManager: {
    subscribeBroadcast: (config: any) => {
      realtime.configs.push(config)
      return () => {}
    },
    hasSubscription: () => false,
    getSubscriptionStatus: () => realtime.status,
    unsubscribe: vi.fn(),
  },
}))
vi.mock('@/stores/useServerUsers', () => ({ useServerUsersStore: () => ({ fetchMultipleUserProfiles: vi.fn(async () => { if (profiles.hold) await profiles.hold }) }) }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ channels: [{ id: 'X', server_id: 's1' }], servers: [{ id: 's1', is_local_server: true }], _structureCacheByServer: {} }),
}))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/stores/useReactions', () => ({
  useReactionsStore: () => ({ fetchMultipleMessageReactions: vi.fn(async () => {}), handleRealtimeUpdate: vi.fn() }),
  seedNoReactions: vi.fn(),
}))
vi.mock('@/stores/useMessagePolls', () => ({ useMessagePollsStore: () => ({ request: vi.fn(), applyRealtime: vi.fn() }) }))
vi.mock('@/utils/messageEmbedUtils', () => ({ ensureMessageEmbeds: vi.fn() }))

import { supabase } from '@/supabase'
import { useChatStore } from '@/stores/useChat'
import { forgetAnswered } from '@/stores/shared/gapFill'

const socket = { open: true }
;(supabase as any).realtime = { isConnected: () => socket.open }

const at = (minute: number) => new Date(Date.parse('2026-12-14T00:00:00Z') + minute * 60_000)
const row = (id: string, minute: number, extra: Record<string, unknown> = {}) => ({
  id, channel_id: 'X', user_id: 'author', content: [{ type: 'text', text: id }], created_at: at(minute), ...extra,
}) as any
const page = (n: number) => Array.from({ length: n }, (_, i) => row(`x${i}`, i))
const config = () => realtime.configs.at(-1)
// RealtimeConnectionManager fires onReconnected on the first SUBSCRIBED of a gapFillOnJoin topic.
const join = async () => {
  realtime.status = 'connected'
  config().onStatusChange?.('connected', 'channel-messages-X')
  if (config().gapFillOnJoin) await config().onReconnected()
}
const settle = () => new Promise((r) => setTimeout(r, 0))
const reads = () => messages.loadChannelMessages.mock.calls.map((c) => c[1])
const freshEntry = (rows: any[]) => ({ messages: rows, lastFetchedAt: new Date(), lastModified: new Date(), oldestMessageId: rows[0]?.id ?? null, allMessagesLoaded: false }) as any

/** ChatView's cached path: loadCachedMessages, subscribeToMessages, fetchMessages. */
async function openCached(store: ReturnType<typeof useChatStore>) {
  store.loadCachedMessages('X')
  store.subscribeToMessages('X')
  await store.fetchMessages('X', '')
}

beforeEach(() => {
  profiles.hold = null
  socket.open = true
  realtime.status = 'connecting'
  setActivePinia(createPinia())
  realtime.configs.length = 0
  messages.loadChannelMessages.mockReset()
  forgetAnswered()
})

describe('reads per channel open', () => {
  it('cold open of a channel with history: the page, then one read after it on the join', async () => {
    messages.loadChannelMessages.mockResolvedValueOnce({ messages: page(20), hasMore: true })
    messages.loadChannelMessages.mockResolvedValue({ messages: [], hasMore: false })
    const store = useChatStore()
    store.clearMessages()
    await store.fetchMessages('X', '')
    store.subscribeToMessages('X')
    await join()

    expect(reads()).toEqual([
      expect.objectContaining({ limit: 20 }),
      expect.objectContaining({ after: at(19).toISOString(), limit: 50 }),
    ])
  })

  it('cold open of an empty channel reads its page once', async () => {
    messages.loadChannelMessages.mockResolvedValue({ messages: [], hasMore: false })
    const store = useChatStore()
    store.clearMessages()
    await store.fetchMessages('X', '')
    store.subscribeToMessages('X')
    await join()

    expect(reads()).toEqual([
      expect.objectContaining({ limit: 20 }),
      expect.objectContaining({ after: new Date(0).toISOString(), limit: 50 }),
    ])
    expect(reads()[0].after).toBeUndefined()
  })

  it('an empty channel lands what its join read finds', async () => {
    messages.loadChannelMessages.mockResolvedValueOnce({ messages: [], hasMore: false })
    messages.loadChannelMessages.mockResolvedValueOnce({ messages: [row('n1', 30)], hasMore: false })
    const store = useChatStore()
    store.clearMessages()
    await store.fetchMessages('X', '')
    store.subscribeToMessages('X')
    await join()

    expect(store.messages.map((m: any) => m.id)).toEqual(['n1'])
  })

  it('fresh cache open while the topic joins: one catch-up read, made on the join', async () => {
    messages.loadChannelMessages.mockResolvedValue({ messages: [], hasMore: false })
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(page(20)))
    await openCached(store)
    await settle()
    expect(reads()).toEqual([])

    await join()
    await settle()
    expect(reads()).toEqual([expect.objectContaining({ after: at(19).toISOString(), limit: 50 })])
  })

  it('fresh cache open with no open socket catches up at once', async () => {
    socket.open = false
    messages.loadChannelMessages.mockResolvedValue({ messages: [], hasMore: false })
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(page(20)))
    await openCached(store)
    await settle()

    expect(reads()).toEqual([expect.objectContaining({ after: at(19).toISOString(), limit: 50 })])
  })

  it('a join that fails before it subscribes leaves the catch-up to a read at once', async () => {
    messages.loadChannelMessages.mockResolvedValue({ messages: [row('n1', 30)], hasMore: false })
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(page(20)))
    await openCached(store)
    await settle()
    expect(reads()).toEqual([])

    realtime.status = 'error'
    config().onStatusChange('error', 'channel-messages-X')
    await settle()

    expect(reads()).toEqual([expect.objectContaining({ after: at(19).toISOString(), limit: 50 })])
    expect(store.messages.map((m: any) => m.id).slice(-2)).toEqual(['x19', 'n1'])
  })
})

describe('fresh-cache revisit with missed messages', () => {
  it('the catch-up and the join read landing the same rows show each once', async () => {
    socket.open = false
    const missed = [row('n1', 30, { user_id: 'new-author' }), row('n2', 31, { user_id: 'new-author' })]
    let releaseProfiles: () => void = () => {}
    profiles.hold = new Promise<void>((r) => { releaseProfiles = r })
    messages.loadChannelMessages.mockImplementation(async () => ({ messages: missed.map((m) => ({ ...m })), hasMore: false }))
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(page(20)))
    await openCached(store)
    // The catch-up read answered; it waits on the new authors' profiles.
    await settle()
    // The socket opens and the topic joins: its read lands the same rows.
    socket.open = true
    await join()
    releaseProfiles()
    await settle()

    expect(store.messages.map((m: any) => m.id).slice(-3)).toEqual(['x19', 'n1', 'n2'])
    expect(store.messageCache.get('X')!.messages.map((m: any) => m.id).slice(-3)).toEqual(['x19', 'n1', 'n2'])

    store.updateMessageInCache('n1', row('n1', 30, { content: [{ type: 'text', text: 'edited' }] }))
    const n1 = store.messages.filter((m: any) => m.id === 'n1')
    expect(n1).toHaveLength(1)
    expect(n1[0].content[0].text).toBe('edited')
  })
})
