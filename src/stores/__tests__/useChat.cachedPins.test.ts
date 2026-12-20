/**
 * The header's pin badge over a channel shown from its cache entry. The header reads the count when
 * the channel opens; the rows the join re-reads carry the same pins, unpins and deletes, and leave
 * the count alone. A rejoin of an open channel and realtime events move it: no count read follows.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => ({
  configs: [] as any[],
  status: 'connecting' as string | null,
  // Rows the server holds, by id.
  stored: new Map<string, any>(),
}))
const messages = vi.hoisted(() => ({ loadChannelMessages: vi.fn(async () => ({ messages: [], hasMore: false })) }))
const pinService = vi.hoisted(() => ({ getPinnedCount: vi.fn(), pinMessage: vi.fn(async () => {}) }))

vi.mock('@/services', () => ({ services: { messages } }))
vi.mock('@/services/MessageService', () => ({ messageService: pinService }))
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
    realtime: { isConnected: () => true },
    from: () => ({
      select: () => ({
        in: async (_column: string, ids: string[]) =>
          ({ data: ids.filter((id) => h.stored.has(id)).map((id) => ({ ...h.stored.get(id) })), error: null }),
      }),
    }),
  },
}))
vi.mock('@/stores/useServerUsers', () => ({ useServerUsersStore: () => ({ fetchMultipleUserProfiles: vi.fn(async () => {}) }) }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ channels: [{ id: 'X', server_id: 's1' }], servers: [{ id: 's1', is_local_server: true }], _structureCacheByServer: {} }),
}))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/stores/useDM', () => ({ useDMStore: () => ({ currentDMMessages: [], patchMessageFields: vi.fn() }) }))
vi.mock('@/stores/useReactions', () => ({
  useReactionsStore: () => ({ fetchMultipleMessageReactions: vi.fn(async () => {}), handleRealtimeUpdate: vi.fn() }),
  seedNoReactions: vi.fn(),
}))
vi.mock('@/stores/useMessagePolls', () => ({ useMessagePollsStore: () => ({ request: vi.fn(), applyRealtime: vi.fn() }) }))
vi.mock('@/utils/messageEmbedUtils', () => ({ ensureMessageEmbeds: vi.fn() }))

import { useChatStore } from '@/stores/useChat'
import { usePinsStore } from '@/stores/usePins'

const row = (id: string, minute: number, pinned = false) => ({
  id, channel_id: 'X', user_id: 'author', content: [{ type: 'text', text: id }],
  created_at: new Date(Date.parse('2026-12-14T00:00:00Z') + minute * 60_000).toISOString(), is_pinned: pinned,
}) as any
const badge = () => usePinsStore().pinnedCount('channel:X')
const settle = () => new Promise((r) => setTimeout(r, 0))
const join = async () => {
  h.status = 'connected'
  h.configs.at(-1).onStatusChange?.('connected', 'channel-messages-X')
  await h.configs.at(-1).onReconnected()
  await settle()
}
const live = (payload: any) => h.configs.at(-1).broadcasts.find((b: any) => b.event === 'message_event').handler(payload)

/** The channel reopened from an entry holding `cached` while the server holds `stored`. */
async function reopen(cached: any[], stored: any[]) {
  h.stored = new Map(stored.map((r) => [r.id, r]))
  pinService.getPinnedCount.mockResolvedValue(stored.filter((r) => r.is_pinned).length)
  const store = useChatStore()
  store.messageCache.set('X', {
    messages: cached, lastFetchedAt: new Date(), lastModified: new Date(), oldestMessageId: cached[0].id, allMessagesLoaded: true,
  } as any)
  store.loadCachedMessages('X')
  store.subscribeToMessages('X')
  await store.fetchMessages('X', '')
  await usePinsStore().loadCount('X', null, { entering: true })
  return store
}

beforeEach(() => {
  setActivePinia(createPinia())
  h.configs.length = 0
  h.status = 'connecting'
  pinService.getPinnedCount.mockReset()
})

describe('the pin badge of a channel opened from its cache', () => {
  it('counts a message pinned while away once, and its unpin after', async () => {
    const store = await reopen([row('a', 1), row('b', 2), row('c', 3, true)], [row('a', 1), row('b', 2, true), row('c', 3, true)])
    await join()
    expect(badge()).toBe(2)
    expect(store.messages[1].is_pinned).toBe(true)

    await live({ op: 'UPDATE', new: row('b', 2) })
    expect(badge()).toBe(1)
  })

  it('takes a pinned message unpinned, and one deleted, off once', async () => {
    const store = await reopen([row('a', 1, true), row('b', 2, true), row('c', 3, true)], [row('a', 1, true), row('b', 2)])
    await join()
    expect(badge()).toBe(1)
    expect(store.messages.map((m: any) => m.id)).toEqual(['a', 'b'])
    expect(pinService.getPinnedCount).toHaveBeenCalledTimes(1)
  })

  it('counts the viewer\'s own pin of a message edited while away once', async () => {
    const store = await reopen([row('a', 1), row('b', 2)], [row('a', 1), row('b', 2)])
    let stored!: () => void
    pinService.pinMessage.mockImplementationOnce(() => new Promise<void>((r) => { stored = r }))
    const pinning = usePinsStore().setPinned(store.messages[1], true)
    expect(badge()).toBe(1)
    h.stored.set('b', { ...row('b', 2, true), updated_at: '2026-12-14T00:10:00Z' })
    await join()
    expect(badge()).toBe(1)
    stored()
    await pinning
    expect(badge()).toBe(1)
  })
})

describe('the pin badge of an open channel', () => {
  it('moves with the pins a rejoin re-reads', async () => {
    await reopen([row('a', 1), row('b', 2)], [row('a', 1), row('b', 2)])
    await join()
    expect(badge()).toBe(0)
    h.stored.set('b', row('b', 2, true))
    await join()
    expect(badge()).toBe(1)
  })
})
