/**
 * A channel shown from its cache entry was not joined while away: edits, deletes, pins, reactions
 * and votes made then reached no transport. The topic's join after such an open re-reads the held
 * rows as a rejoin does: their reactions, and the change columns of the newest held rows, then the
 * full rows that changed. A cold open's join reads none of it.
 *
 * Requests a cached open adds at its join: a reactions read and a change-column read, plus a
 * full-row read when a held row changed (and a batched poll read when held rows show polls). The
 * first open of a page prefetched less than 10 s before adds none.
 *
 * A channel of a server on another instance takes the changed rows too; a row with no local copy is
 * no delete there. A jump made while the join reads keeps its window. An entry that lacks rows of a
 * gap (read skipped or failed) is read again at the next open. Its pending and failed rows follow
 * the page that replaces it, unless the page holds their message.
 */
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => ({
  configs: [] as any[],
  status: 'connecting' as string | null,
  socketOpen: true,
  // Rows the server holds, by id.
  stored: new Map<string, any>(),
  selects: [] as Array<{ columns: string; ids: string[] }>,
  reactionReads: [] as string[][],
  localServer: true,
}))
const messages = vi.hoisted(() => ({ loadChannelMessages: vi.fn(), loadMessageWindow: vi.fn(), loadMessagesFrom: vi.fn(), refreshRemoteChannel: vi.fn(async () => false) }))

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
  useServerChannelStore: () => ({ channels: [{ id: 'X', server_id: 's1' }, { id: 'Y', server_id: 's1' }], servers: [{ id: 's1', is_local_server: h.localServer }], _structureCacheByServer: {} }),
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
  h.localServer = true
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

const ids = (store: ReturnType<typeof useChatStore>) => store.messages.map((m: any) => m.id)

describe('channel of a server on another instance, opened from its cache', () => {
  it('shows an edit and a delete made while away, and keeps a row with no local copy', async () => {
    h.localServer = false
    h.stored.set('a', { ...dbRow(held[0]), is_deleted: true })
    h.stored.set('b', dbRow(row('b', 2, { content: [{ type: 'text', text: 'b edited' }], updated_at: at(10) })))
    h.stored.delete('c')
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(held))
    await openCached(store)
    await join()
    await settle()

    expect(store.messages.map((m: any) => m.content[0].text)).toEqual(['b edited', 'c'])
    expect(store.messageCache.get('X')!.messages.map((m: any) => m.content[0].text)).toEqual(['b edited', 'c'])
    expect(h.reactionReads).toHaveLength(1)
    expect(changeReads()).toHaveLength(1)
    expect(fullReads()).toEqual([{ columns: '*', ids: ['b', 'a'] }])
  })
})

describe('channel opened after a hover', () => {
  afterEach(() => { vi.useRealTimers() })
  const prefetched = async () => {
    messages.loadChannelMessages.mockResolvedValueOnce({ messages: held.map((r) => ({ ...r })), hasMore: false })
    const store = useChatStore()
    await store.prefetchChannelMessages('X')
    return store
  }

  it('re-reads no held row at its first join, and does at the next open', async () => {
    const store = await prefetched()
    await openCached(store)
    await join()
    await settle()
    expect(ids(store)).toEqual(['a', 'b', 'c'])
    // The prefetched page, then the join's read of newer rows.
    expect(messages.loadChannelMessages).toHaveBeenCalledTimes(2)
    expect(h.reactionReads).toEqual([])
    expect(h.selects).toEqual([])

    h.status = 'connecting'
    store.subscribeToMessages('Y')
    await openCached(store)
    await join()
    await settle()
    expect(h.reactionReads).toHaveLength(1)
    expect(changeReads()).toHaveLength(1)
  })

  it('re-reads them when the prefetch is 10 s old', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
    const store = await prefetched()
    vi.setSystemTime(Date.now() + 10_000)
    await openCached(store)
    await join()
    await settle()
    expect(h.reactionReads).toHaveLength(1)
    expect(changeReads()).toHaveLength(1)
  })
})

const deferred = () => {
  let resolve!: () => void
  return { promise: new Promise<void>((r) => { resolve = r }), resolve: () => resolve() }
}

describe('a jump to an older message while the join reads more than a page of missed ones', () => {
  const missed = Array.from({ length: 50 }, (_, i) => row(`n${i}`, 100 + i))
  const window = { messages: [row('o1', -900), row('o2', -899), row('o3', -898)], hasNewer: true, allOlderLoaded: false }

  for (const landed of [true, false]) {
    it(`keeps its window, the jump ${landed ? 'landed' : 'still loading'} when the read answers`, async () => {
      for (const r of [...missed, ...window.messages]) h.stored.set(r.id, dbRow(r))
      const read = deferred()
      const shown = deferred()
      messages.loadChannelMessages.mockImplementation(async (_channel: string, options: any) => {
        if (options.after) await read.promise
        return { messages: (options.after ? missed : missed.slice(-20)).map((r) => ({ ...r })), hasMore: true }
      })
      messages.loadMessageWindow.mockImplementationOnce(async () => { await shown.promise; return window })
      const store = useChatStore()
      store.messageCache.set('X', freshEntry(held))
      await openCached(store)
      const joining = join()
      await settle()
      const jump = store.jumpToMessage('o2', 'X')
      const steps = landed ? [shown, read] : [read, shown]
      for (const step of steps) {
        step.resolve()
        await settle()
        await settle()
      }
      await joining
      expect(await jump).toBe(true)
      expect(ids(store)).toEqual(['o1', 'o2', 'o3'])
      expect(store.hasNewerMessages).toBe(true)
      // The entry either holds the newest page or is read again at the next open.
      expect(store.isMessageCached('X') ? store.messageCache.get('X')!.messages.at(-1)!.id : 'stale').toBe(landed ? 'stale' : 'n49')
    })
  }
})

describe('a gap whose rows the entry lacks', () => {
  const server = [...held, row('x', 4), row('y', 5)]
  const copies = (rows: any[]) => rows.map((r) => ({ ...r }))
  const live = (r: any) =>
    h.configs.at(-1).broadcasts.find((b: any) => b.event === 'message_event').handler({ op: 'INSERT', new: dbRow(r), old: null })

  /** X opened as ChatView does: from its entry when valid, else from its page. */
  async function reopen(store: ReturnType<typeof useChatStore>) {
    for (const r of server) h.stored.set(r.id, dbRow(r))
    messages.loadChannelMessages.mockResolvedValue({ messages: copies(server), hasMore: false })
    store.subscribeToMessages('Y')
    h.status = 'connecting'
    if (store.isMessageCached('X')) {
      messages.loadChannelMessages.mockResolvedValue({ messages: [], hasMore: false })
      await openCached(store)
    } else {
      store.clearMessages()
      await store.fetchMessages('X', '')
      store.subscribeToMessages('X')
    }
    await join()
    await settle()
  }

  it('a jump that landed before the join: the missed message shows at the next open', async () => {
    const window = [row('o1', -900), row('o2', -899)]
    for (const r of window) h.stored.set(r.id, dbRow(r))
    messages.loadMessageWindow.mockResolvedValueOnce({ messages: window, hasNewer: true, allOlderLoaded: false })
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(held))
    await openCached(store)
    expect(await store.jumpToMessage('o2', 'X')).toBe(true)
    await join()
    await live(row('y', 5))
    expect(ids(store)).toEqual(['o1', 'o2'])

    await reopen(store)
    expect(ids(store)).toEqual(['a', 'b', 'c', 'x', 'y'])
  })

  it('a failed read: the missed message shows at the next open, after an older page too', async () => {
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(held))
    await openCached(store)
    messages.loadChannelMessages.mockRejectedValueOnce(new Error('unavailable'))
    await join()
    await live(row('y', 5))
    messages.loadChannelMessages.mockResolvedValueOnce({ messages: [row('older', 0)], hasMore: false })
    await store.fetchMessages('X', 'a')
    expect(ids(store)).toEqual(['older', 'a', 'b', 'c', 'y'])

    await reopen(store)
    expect(ids(store)).toEqual(['a', 'b', 'c', 'x', 'y'])
  })

  it('a topic that joins while the next channel\'s first page loads: the missed message shows at the next open', async () => {
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(held))
    await openCached(store)
    const page = deferred()
    messages.loadChannelMessages.mockImplementationOnce(async () => {
      await page.promise
      return { messages: [row('y1', 5, { channel_id: 'Y' })], hasMore: false }
    })
    store.clearMessages()
    const loading = store.fetchMessages('Y', '')
    await join()
    await live(row('y', 5))
    page.resolve()
    await loading

    await reopen(store)
    expect(ids(store)).toEqual(['a', 'b', 'c', 'x', 'y'])
  })
})

describe('a jump still loading while a catch-up with no join under way reads', () => {
  it('lands when more than a page was missed', async () => {
    const missed = Array.from({ length: 50 }, (_, i) => row(`n${i}`, 100 + i))
    h.socketOpen = false
    const read = deferred()
    messages.loadChannelMessages.mockImplementation(async (_channel: string, options: any) => {
      if (options.after) await read.promise
      return { messages: (options.after ? missed : missed.slice(-20)).map((r) => ({ ...r })), hasMore: true }
    })
    const shown = deferred()
    messages.loadMessageWindow.mockImplementationOnce(async () => {
      await shown.promise
      return { messages: [row('o1', -900), row('o2', -899)], hasNewer: true, allOlderLoaded: false }
    })
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(held))
    await openCached(store)
    const jump = store.jumpToMessage('o2', 'X')
    read.resolve()
    await settle()
    await settle()
    shown.resolve()
    expect(await jump).toBe(true)
    expect(ids(store)).toEqual(['o1', 'o2'])
  })
})

describe('a newest page that replaces an entry with unsent rows', () => {
  const unsent = (id: string, nonce: string, fields: Record<string, unknown>) =>
    row(id, 6, { user_id: 'me', metadata: { client_nonce: nonce }, ...fields })
  const page = (rows: any[]) => messages.loadChannelMessages.mockResolvedValue({ messages: rows.map((r) => ({ ...r })), hasMore: false })
  const kept = ['a', 'b', 'c', 'temp-failed', 'temp-sending']

  /** An expired entry of X: a, b, c, a failed row and one still being sent. */
  function expired(store: ReturnType<typeof useChatStore>) {
    store.messageCache.set('X', {
      ...freshEntry([
        ...held,
        unsent('temp-failed', 'n1', { sending: false, failed: true }),
        unsent('temp-sending', 'n2', { sending: true }),
      ]),
      lastFetchedAt: new Date(0),
    })
  }
  async function openCold(store: ReturnType<typeof useChatStore>) {
    store.clearMessages()
    await store.fetchMessages('X', '')
  }

  it('keeps them, in the list and in the entry', async () => {
    const store = useChatStore()
    expired(store)
    page(held)
    await openCold(store)
    expect(ids(store)).toEqual(kept)
    expect(store.messageCache.get('X')!.messages.map((m: any) => m.id)).toEqual(kept)
  })

  it('keeps them through a prefetch', async () => {
    const store = useChatStore()
    expired(store)
    page(held)
    await store.prefetchChannelMessages('X')
    await openCached(store)
    expect(ids(store)).toEqual(kept)
  })

  it('drops one whose message the page holds, and keeps a failed copy of an older message\'s text', async () => {
    const store = useChatStore()
    expired(store)
    page([
      row('same-text', 4, { user_id: 'me', content: [{ type: 'text', text: 'temp-failed' }], metadata: { client_nonce: 'n0' } }),
      row('stored', 6, { user_id: 'me', metadata: { client_nonce: 'n2' } }),
    ])
    await openCold(store)
    expect(ids(store)).toEqual(['same-text', 'stored', 'temp-failed'])
  })

  it('a row still being sent settles once, in the list and in the entry', async () => {
    const store = useChatStore()
    expired(store)
    page(held)
    await openCold(store)
    store._replaceTempWithReal('temp-sending', { ...row('sent', 7), user_id: 'me' }, 'me', 'X', [{ type: 'text', text: 'sent' }])
    expect(ids(store)).toEqual(['a', 'b', 'c', 'temp-failed', 'sent'])
    expect(store.messageCache.get('X')!.messages.map((m: any) => m.id)).toEqual(['a', 'b', 'c', 'temp-failed', 'sent'])
  })

  it('signing out leaves none', async () => {
    const store = useChatStore()
    expired(store)
    store.clearAllCaches()
    page(held)
    await openCold(store)
    expect(ids(store)).toEqual(['a', 'b', 'c'])
  })
})

describe('a jump to a message already in the list, with more than a page missed', () => {
  const missed = Array.from({ length: 50 }, (_, i) => row(`n${i}`, 100 + i))
  const serve = () => {
    for (const r of missed) h.stored.set(r.id, dbRow(r))
    messages.loadChannelMessages.mockImplementation(async (_channel: string, options: any) =>
      ({ messages: (options.after ? missed : missed.slice(-20)).map((r) => ({ ...r })), hasMore: true }))
  }

  it('keeps the list, detached where the gap starts; the next page follows it', async () => {
    serve()
    messages.loadMessagesFrom.mockResolvedValueOnce({ messages: missed.map((r) => ({ ...r })) })
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(held))
    await openCached(store)
    expect(await store.jumpToMessage('b', 'X')).toBe(true)
    await join()
    expect(ids(store)).toEqual(['a', 'b', 'c'])
    expect(store.hasNewerMessages).toBe(true)

    await store.fetchNewerMessages('X')
    expect(ids(store)).toEqual(['a', 'b', 'c', ...missed.map((m) => m.id)])
  })

  it('without a jump, shows the newest page', async () => {
    serve()
    const store = useChatStore()
    store.messageCache.set('X', freshEntry(held))
    await openCached(store)
    await join()
    expect(ids(store)).toEqual(missed.slice(-20).map((m) => m.id))
    expect(store.hasNewerMessages).toBe(false)
  })
})
