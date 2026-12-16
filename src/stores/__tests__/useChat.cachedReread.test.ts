/**
 * A channel shown from its cache entry was not joined while away: edits, deletes, pins, reactions
 * and votes made then reached no transport. The topic's join after such an open re-reads the held
 * rows as a rejoin does: their reactions, and the change columns of the newest held rows, then the
 * full rows that changed. A cold open's join reads none of it.
 *
 * Requests a cached open adds at its join: a reactions read and a change-column read, plus a
 * full-row read when a held row changed (and a batched poll read when held rows show polls).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => ({
  configs: [] as any[],
  status: 'connecting' as string | null,
  socketOpen: true,
  // Rows the server holds, by id.
  stored: new Map<string, any>(),
  selects: [] as Array<{ columns: string; ids: string[] }>,
  reactionReads: [] as string[][],
}))
const messages = vi.hoisted(() => ({ loadChannelMessages: vi.fn(), refreshRemoteChannel: vi.fn() }))

vi.mock('@/services', () => ({ services: { messages } }))
vi.mock('@/services/RealtimeConnectionManager', () => ({
  realtimeConnectionManager: {
    subscribeBroadcast: (config: any) => { h.configs.push(config); return () => {} },
    hasSubscription: () => false,
    getSubscriptionStatus: () => h.status,
    unsubscribe: vi.fn(),
  },
}))
vi.mock('@/supabase', () => ({
  supabase: {
    realtime: { isConnected: () => h.socketOpen },
    from: () => {
      let columns = ''
      const chain: any = {
        select: (c: string) => { columns = c; return chain },
        in: (_column: string, ids: string[]) => {
          h.selects.push({ columns, ids: [...ids] })
          const data = ids.filter((id) => h.stored.has(id)).map((id) => ({ ...h.stored.get(id) }))
          return Promise.resolve({ data, error: null })
        },
      }
      return chain
    },
  },
}))
vi.mock('@/stores/useServerUsers', () => ({ useServerUsersStore: () => ({ fetchMultipleUserProfiles: vi.fn(async () => {}) }) }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ channels: [{ id: 'X', server_id: 's1' }, { id: 'Y', server_id: 's1' }], servers: [{ id: 's1', is_local_server: true }], _structureCacheByServer: {} }),
}))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/stores/useReactions', () => ({
  useReactionsStore: () => ({
    fetchMultipleMessageReactions: vi.fn(async (ids: string[]) => { h.reactionReads.push([...ids]) }),
    handleRealtimeUpdate: vi.fn(),
  }),
  seedNoReactions: vi.fn(),
}))
vi.mock('@/stores/useMessagePolls', () => ({ useMessagePollsStore: () => ({ request: vi.fn(), applyRealtime: vi.fn() }) }))
vi.mock('@/stores/usePins', () => ({ usePinsStore: () => ({ applyRealtimeRow: vi.fn(), applyRealtimeDelete: vi.fn(), pending: {} }) }))
vi.mock('@/utils/messageEmbedUtils', () => ({ ensureMessageEmbeds: vi.fn() }))

import { useChatStore } from '@/stores/useChat'
import { forgetAnswered } from '@/stores/shared/gapFill'

const at = (minute: number) => new Date(Date.parse('2026-12-14T00:00:00Z') + minute * 60_000)
const row = (id: string, minute: number, extra: Record<string, unknown> = {}) => ({
  id, channel_id: 'X', user_id: 'author', content: [{ type: 'text', text: id }], created_at: at(minute), ...extra,
}) as any
const dbRow = (r: any) => ({ ...r, created_at: r.created_at.toISOString(), updated_at: r.updated_at?.toISOString?.() ?? r.updated_at ?? null, is_deleted: false, is_pinned: false, thread_id: null })
const config = () => h.configs.at(-1)
const join = async () => {
  h.status = 'connected'
  config().onStatusChange?.('connected', config().channelName)
  await config().onReconnected()
}
const settle = () => new Promise((r) => setTimeout(r, 0))
const held = [row('a', 1), row('b', 2), row('c', 3)]
const freshEntry = (rows: any[]) => ({ messages: rows.map((r) => ({ ...r })), lastFetchedAt: new Date(), lastModified: new Date(), oldestMessageId: rows[0]?.id ?? null, allMessagesLoaded: true }) as any
const changeReads = () => h.selects.filter((s) => s.columns !== '*')
const fullReads = () => h.selects.filter((s) => s.columns === '*')

/** ChatView's cached path: loadCachedMessages, subscribeToMessages, fetchMessages. */
async function openCached(store: ReturnType<typeof useChatStore>, channelId = 'X') {
  store.loadCachedMessages(channelId)
  store.subscribeToMessages(channelId)
  await store.fetchMessages(channelId, '')
}

beforeEach(() => {
  setActivePinia(createPinia())
  forgetAnswered()
  h.configs.length = 0
  h.status = 'connecting'
  h.socketOpen = true
  h.selects.length = 0
  h.reactionReads.length = 0
  h.stored = new Map(held.map((r) => [r.id, dbRow(r)]))
  messages.loadChannelMessages.mockReset()
  messages.loadChannelMessages.mockResolvedValue({ messages: [], hasMore: false })
})

describe('channel opened from its cache', () => {
  it('re-reads the held rows on its join: an edit and a delete made while away show', async () => {
    h.stored.set('b', dbRow(row('b', 2, { content: [{ type: 'text', text: 'b edited' }], updated_at: at(10) })))
    h.stored.delete('c')
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(held))
    await openCached(store)
    await settle()
    expect(h.selects).toEqual([])

    await join()
    await settle()

    expect(messages.loadChannelMessages).toHaveBeenCalledTimes(1)
    expect(h.reactionReads).toEqual([['a', 'b', 'c']])
    expect(changeReads()).toEqual([{ columns: expect.stringContaining('updated_at'), ids: ['c', 'b', 'a'] }])
    expect(fullReads()).toEqual([{ columns: '*', ids: ['b'] }])
    expect(store.messages.map((m: any) => m.id)).toEqual(['a', 'b'])
    expect(store.messages[1].content[0].text).toBe('b edited')
  })

  it('with no open socket, catches up at once and re-reads once the topic joins', async () => {
    h.socketOpen = false
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(held))
    await openCached(store)
    await settle()
    expect(messages.loadChannelMessages).toHaveBeenCalledTimes(1)
    expect(changeReads()).toEqual([])

    h.socketOpen = true
    await join()
    await settle()
    expect(h.reactionReads).toHaveLength(1)
    expect(changeReads()).toHaveLength(1)
    expect(fullReads()).toEqual([])
  })

  it('left before its topic joined: the next channel\'s cold open re-reads nothing', async () => {
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(held))
    await openCached(store)
    messages.loadChannelMessages.mockResolvedValueOnce({ messages: [row('y1', 5, { channel_id: 'Y' })], hasMore: false })
    store.clearMessages()
    await store.fetchMessages('Y', '')
    store.subscribeToMessages('Y')
    await join()
    await settle()

    expect(h.reactionReads).toEqual([])
    expect(h.selects).toEqual([])
  })
})

describe('cold open', () => {
  it('its first join reads after the page and re-reads no held row', async () => {
    messages.loadChannelMessages.mockResolvedValueOnce({ messages: held.map((r) => ({ ...r })), hasMore: false })
    const store = useChatStore()
    store.clearMessages()
    await store.fetchMessages('X', '')
    store.subscribeToMessages('X')
    await join()
    await settle()

    expect(messages.loadChannelMessages).toHaveBeenCalledTimes(2)
    expect(h.reactionReads).toEqual([])
    expect(h.selects).toEqual([])
  })
})
