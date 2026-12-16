/**
 * A conversation shown from its cache entry was not joined while away: edits, deletes, pins,
 * reactions and votes made then reached no transport. The topic's join after such an open re-reads
 * the held rows as a rejoin does: their reactions, and the change columns of the newest held rows,
 * then the full rows that changed. A cold open's join reads none of it.
 *
 * Requests a cached open adds at its join: a reactions read and a change-column read, plus a
 * full-row read when a held row changed (and a batched poll read when held rows show polls). The
 * first open of a page prefetched less than 10 s before adds none.
 *
 * Rows the join recovers land in the cache entry too, and a jump made meanwhile keeps its window.
 * An entry that lacks rows of a gap (read skipped or failed) is read again at the next open. Its
 * pending and failed rows follow the page that replaces it, unless the page holds their message.
 */
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => {
  const queries: Array<{ table: string; calls: Array<[string, any[]]> }> = []
  let rows: any[] = []
  // Row reads answer, with the rows of their request, once this settles.
  const hold = { reads: null as null | Promise<void>, fail: false }
  const from = vi.fn((table: string) => {
    const q = { table, calls: [] as Array<[string, any[]]> }
    queries.push(q)
    const chain: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') {
          return (res: any, rej: any) => {
            let data = rows.map((r) => ({ ...r }))
            for (const [name, args] of q.calls) {
              if (name === 'gt') data = data.filter((r) => String(r[args[0]]) > String(args[1]))
              if (name === 'in') data = data.filter((r) => args[1].includes(r[args[0]]))
            }
            const answer = hold.fail ? { data: null, error: { message: 'unavailable' } } : { data, error: null }
            return Promise.resolve(hold.reads).then(() => answer).then(res, rej)
          }
        }
        return (...args: any[]) => { q.calls.push([prop, args]); return chain }
      },
    })
    return chain
  })
  const subs: any[] = []
  const realtime = { status: 'connecting' as string | null, socketOpen: true }
  const realtimeConnectionManager = {
    hasSubscription: vi.fn(() => false),
    getSubscriptionStatus: vi.fn(() => realtime.status),
    unsubscribe: vi.fn(),
    subscribeBroadcast: vi.fn((cfg: any) => { subs.push(cfg); return vi.fn() }),
  }
  const messages = { loadConversationMessages: vi.fn(), loadMessageWindow: vi.fn(), loadMessagesFrom: vi.fn() }
  const profiles = { hold: null as null | Promise<void> }
  const reactions = vi.fn(async (_ids: string[], _force?: boolean) => {})
  return {
    queries, from, subs, realtime, realtimeConnectionManager, messages, profiles, reactions, hold,
    serve: (next: any[]) => { rows = next },
  }
})

vi.mock('@/supabase', () => ({
  supabase: { from: h.from, rpc: vi.fn(), removeChannel: vi.fn(), realtime: { isConnected: () => h.realtime.socketOpen } },
}))
vi.mock('@/services', () => ({ services: { messages: h.messages } }))
vi.mock('@/services/core/CoreMessageService', () => ({ coreMessageService: {} }))
vi.mock('@/stores/useServerUsers', () => ({
  useServerUsersStore: () => ({ fetchMultipleUserProfiles: vi.fn(async () => { if (h.profiles.hold) await h.profiles.hold }), getUserProfile: () => null }),
}))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/stores/useReactions', () => ({
  useReactionsStore: () => ({ handleRealtimeUpdate: vi.fn(), fetchMultipleMessageReactions: h.reactions }),
  seedNoReactions: vi.fn(),
}))
vi.mock('@/stores/usePins', () => ({ usePinsStore: () => ({ applyRealtimeRow: vi.fn(), applyRealtimeDelete: vi.fn(), overlayPending: (m: any) => m }) }))
vi.mock('@/services/userDataService', () => ({
  userDataService: { getCurrentUser: () => ({ id: 'me' }), addEventListener: vi.fn(), removeEventListener: vi.fn() },
}))
vi.mock('@/utils/unifiedContentProcessing', () => ({ extractMentionsFromMessageParts: vi.fn(() => []) }))
vi.mock('@/utils/messageEmbedUtils', () => ({ ensureMessageEmbeds: vi.fn() }))
vi.mock('@/utils/messageDecryption', () => ({ processMessageDecryption: vi.fn(async (m: any[]) => m) }))
vi.mock('@/services/RealtimeConnectionManager', () => ({ realtimeConnectionManager: h.realtimeConnectionManager }))
vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { connect: vi.fn(), on: vi.fn(() => () => {}) } }))
vi.mock('@/services/readState', () => ({ fetchUnreadCounts: vi.fn(async () => []), markConversationRead: vi.fn(async () => {}) }))
vi.mock('@/services/AutoModService', () => ({ isModerationRejectionCode: () => false }))
vi.mock('@/composables/useFloatingVideo', () => ({ releaseFloatingVideo: vi.fn() }))

import { useDMStore } from '@/stores/useDM'
import { forgetAnswered } from '@/stores/shared/gapFill'
import { processMessageDecryption } from '@/utils/messageDecryption'

const settle = () => new Promise(r => setTimeout(r, 0))
const at = (minute: number) => new Date(Date.parse('2026-12-14T09:00:00Z') + minute * 60_000)
const dbRow = (id: string, minute: number) =>
  ({ id, user_id: 'them', conversation_id: 'c1', content: [{ type: 'text', text: id }], created_at: at(minute).toISOString() })
const heldRow = (id: string, minute: number) =>
  ({ ...dbRow(id, minute), channel_id: '', created_at: at(minute), reactions: [] }) as any
const ids = (dm: ReturnType<typeof useDMStore>) => dm.currentDMMessages.map((m: any) => m.id)
const messageReads = () => h.queries.filter((q) => q.table === 'messages')
const config = () => h.subs.at(-1)

/** A cache entry for c1 holding m1..m3, made while another conversation is open. */
function cacheC1(dm: ReturnType<typeof useDMStore>) {
  for (const [id, minute] of [['m1', 1], ['m2', 2], ['m3', 3]] as const) dm.addMessageToCache(heldRow(id, minute))
}

/** ChatView's cached DM path: setCurrentConversation, loadCachedMessages, fetchConversationMessages. */
async function openCached(dm: ReturnType<typeof useDMStore>) {
  dm.setCurrentConversation('c1')
  dm.loadCachedMessages('c1')
  await dm.fetchConversationMessages('c1')
}

beforeEach(() => {
  setActivePinia(createPinia())
  forgetAnswered()
  h.queries.length = 0
  h.subs.length = 0
  h.realtime.status = 'connecting'
  h.realtime.socketOpen = true
  h.profiles.hold = null
  h.hold.reads = null
  h.hold.fail = false
  h.serve([])
  h.messages.loadConversationMessages.mockReset()
  h.messages.loadConversationMessages.mockResolvedValue({ messages: [], hasMore: false })
  h.reactions.mockClear()
})

const changeReads = () => messageReads().filter((q) => q.calls.some(([name, args]) => name === 'select' && args[0] !== '*'))
const fullRowReadsOf = (id: string) => messageReads().filter((q) => q.calls.some(([name, args]) => name === 'in' && args[1].includes(id)) && q.calls.some(([name, args]) => name === 'select' && args[0] === '*'))

describe('DM opened from its cache', () => {
  it('re-reads the held rows on its join: an edit and a delete made while away show', async () => {
    h.serve([dbRow('m1', 1), { ...dbRow('m2', 2), content: [{ type: 'text', text: 'm2 edited' }], updated_at: at(10).toISOString() }])
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    await settle()
    expect(messageReads()).toHaveLength(0)

    h.realtime.status = 'connected'
    config().onStatusChange('connected', 'dm-conversation-c1')
    await settle()
    await settle()

    expect(h.reactions).toHaveBeenCalledTimes(1)
    expect(h.reactions.mock.calls[0][0]).toEqual(['m1', 'm2', 'm3'])
    expect(changeReads()).toHaveLength(1)
    expect(fullRowReadsOf('m2')).toHaveLength(1)
    expect(ids(dm)).toEqual(['m1', 'm2'])
    expect((dm.currentDMMessages[1] as any).content[0].text).toBe('m2 edited')
  })
})

describe('DM cold open', () => {
  it('its first join re-reads no held row', async () => {
    h.messages.loadConversationMessages.mockResolvedValueOnce({ messages: [dbRow('m1', 1)], hasMore: false })
    h.serve([dbRow('m1', 1)])
    const dm = useDMStore()
    dm.setCurrentConversation('c1')
    dm.clearDMMessages()
    await dm.fetchConversationMessages('c1')
    h.realtime.status = 'connected'
    config().onStatusChange('connected', 'dm-conversation-c1')
    await settle()

    expect(h.reactions).not.toHaveBeenCalled()
    expect(messageReads().some((q) => q.calls.some(([name]) => name === 'in'))).toBe(false)
  })
})

/** The topic joins: RealtimeConnectionManager's SUBSCRIBED. */
async function joined() {
  h.realtime.status = 'connected'
  config().onStatusChange('connected', 'dm-conversation-c1')
  await settle()
  await settle()
}
/** Leaves c1 for another conversation and opens it again from its entry. */
async function leaveAndReturn(dm: ReturnType<typeof useDMStore>) {
  dm.setCurrentConversation('c2')
  await settle()
  h.realtime.status = 'connecting'
  await openCached(dm)
}
const live = (row: any) =>
  config().broadcasts.find((b: any) => b.event === 'message_event').handler({ op: 'INSERT', new: row, old: null })
const entryIds = (dm: ReturnType<typeof useDMStore>) => dm.cachedConversation('c1')!.messages.map((m: any) => m.id)
const deferred = () => {
  let resolve!: () => void
  return { promise: new Promise<void>((r) => { resolve = r }), resolve: () => resolve() }
}

describe('a message the join recovers', () => {
  const server = [dbRow('m1', 1), dbRow('m2', 2), dbRow('m3', 3), dbRow('x', 4)]

  it('is in the conversation opened again from its cache, after a later live message', async () => {
    h.serve(server)
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    await joined()
    expect(ids(dm)).toEqual(['m1', 'm2', 'm3', 'x'])
    await live(dbRow('y', 5))
    expect(ids(dm)).toEqual(['m1', 'm2', 'm3', 'x', 'y'])

    h.serve([...server, dbRow('y', 5)])
    await leaveAndReturn(dm)
    expect(ids(dm)).toEqual(['m1', 'm2', 'm3', 'x', 'y'])
    await joined()
    expect(ids(dm)).toEqual(['m1', 'm2', 'm3', 'x', 'y'])
  })

  it('after a cold open whose page read the join overtook, too', async () => {
    const page = deferred()
    h.messages.loadConversationMessages.mockImplementationOnce(async () => {
      await page.promise
      return { messages: [dbRow('m1', 1), dbRow('m2', 2)], hasMore: false }
    })
    const dm = useDMStore()
    dm.setCurrentConversation('c1')
    dm.clearDMMessages()
    const load = dm.fetchConversationMessages('c1')
    await settle()
    h.serve([dbRow('m1', 1), dbRow('m2', 2), dbRow('x', 3), dbRow('y', 4)])
    await joined()
    await live(dbRow('y', 4))
    page.resolve()
    await load
    await settle()
    expect(ids(dm)).toEqual(['m1', 'm2', 'x', 'y'])

    await leaveAndReturn(dm)
    expect(ids(dm)).toEqual(['m1', 'm2', 'x', 'y'])
  })

  it('is kept readable in an encrypted conversation', async () => {
    const sealed = { ...dbRow('x', 4), encrypted: true, content: [{ type: 'text', text: 'Y2lwaGVy' }] }
    vi.mocked(processMessageDecryption).mockImplementation(async (rows: any[]) =>
      rows.map((m) => (m.encrypted ? { ...m, decrypted: true, content: [{ type: 'text', text: 'readable' }] } : m)))
    h.serve([...server.slice(0, 3), sealed])
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    await joined()
    await leaveAndReturn(dm)
    expect(ids(dm)).toEqual(['m1', 'm2', 'm3', 'x'])
    expect((dm.currentDMMessages[3] as any).content[0].text).toBe('readable')
    expect((dm.currentDMMessages[3] as any).decrypted).toBe(true)
    vi.mocked(processMessageDecryption).mockImplementation(async (rows: any[]) => rows)
  })

  it('is in the entry of a conversation left while it was read', async () => {
    h.serve(server)
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    const read = deferred()
    h.hold.reads = read.promise
    await joined()
    dm.setCurrentConversation('c2')
    read.resolve()
    await settle()
    await settle()
    expect(entryIds(dm)).toEqual(['m1', 'm2', 'm3', 'x'])
    expect(ids(dm)).not.toContain('x')
  })
})

describe('a jump to an older message while the join reads', () => {
  const window = { messages: [dbRow('o1', -900), dbRow('o2', -899), dbRow('o3', -898)], hasNewer: true, allOlderLoaded: false }
  const missed = (count: number) => Array.from({ length: count }, (_, i) => dbRow(`n${i}`, 100 + i))

  it('keeps its window: the recovered message waits in the cache entry', async () => {
    h.serve([dbRow('m1', 1), dbRow('m2', 2), dbRow('m3', 3), dbRow('x', 4)])
    h.messages.loadMessageWindow.mockResolvedValueOnce(window)
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    const read = deferred()
    h.hold.reads = read.promise
    await joined()
    expect(await dm.jumpToMessage('o2')).toBe(true)
    read.resolve()
    await settle()
    await settle()
    expect(ids(dm)).toEqual(['o1', 'o2', 'o3'])
    expect(dm.hasNewerMessages).toBe(true)
    expect(entryIds(dm)).toEqual(['m1', 'm2', 'm3', 'x'])
  })

  for (const landed of [true, false]) {
    it(`keeps its window when more than a page was missed, the jump ${landed ? 'landed' : 'still loading'} when the read answers`, async () => {
      h.serve(missed(50))
      h.messages.loadConversationMessages.mockResolvedValue({ messages: missed(50).slice(-20), hasMore: true })
      const shown = deferred()
      h.messages.loadMessageWindow.mockImplementationOnce(async () => { await shown.promise; return window })
      const dm = useDMStore()
      cacheC1(dm)
      await openCached(dm)
      const read = deferred()
      h.hold.reads = read.promise
      await joined()
      const jump = dm.jumpToMessage('o2')
      const steps = landed ? [shown, read] : [read, shown]
      for (const step of steps) {
        step.resolve()
        await settle()
        await settle()
      }
      expect(await jump).toBe(true)
      expect(ids(dm)).toEqual(['o1', 'o2', 'o3'])
      // The entry either holds the newest page or is read again at the next open.
      expect(dm.isCacheValid('c1') ? entryIds(dm).at(-1) : 'stale').toBe(landed ? 'stale' : 'n49')
    })
  }
})

describe('DM opened after a hover', () => {
  afterEach(() => { vi.useRealTimers() })
  const prefetched = async () => {
    h.messages.loadConversationMessages.mockResolvedValueOnce({ messages: [dbRow('m1', 1)], hasMore: false })
    h.serve([dbRow('m1', 1)])
    const dm = useDMStore()
    await dm.prefetchConversationMessages('c1')
    return dm
  }

  it('re-reads no held row at its first join, and does at the next open', async () => {
    const dm = await prefetched()
    await openCached(dm)
    await joined()
    expect(ids(dm)).toEqual(['m1'])
    expect(h.reactions).not.toHaveBeenCalled()
    expect(changeReads()).toHaveLength(0)

    await leaveAndReturn(dm)
    await joined()
    expect(h.reactions).toHaveBeenCalledTimes(1)
    expect(changeReads()).toHaveLength(1)
  })

  it('re-reads them when the prefetch is 10 s old', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
    const dm = await prefetched()
    vi.setSystemTime(Date.now() + 10_000)
    await openCached(dm)
    await joined()
    expect(h.reactions).toHaveBeenCalledTimes(1)
    expect(changeReads()).toHaveLength(1)
  })
})

describe('a gap whose rows the entry lacks', () => {
  const server = [dbRow('m1', 1), dbRow('m2', 2), dbRow('m3', 3), dbRow('x', 4), dbRow('y', 5)]
  const window = { messages: [dbRow('o1', -900), dbRow('o2', -899)], hasNewer: true, allOlderLoaded: false }

  /** c1 left and opened again as ChatView does: from its entry when valid, else from its page. */
  async function reopen(dm: ReturnType<typeof useDMStore>) {
    h.serve(server)
    h.messages.loadConversationMessages.mockResolvedValue({ messages: server, hasMore: false })
    dm.setCurrentConversation('c2')
    await settle()
    h.realtime.status = 'connecting'
    if (dm.isCacheValid('c1')) return openCached(dm)
    dm.setCurrentConversation('c1')
    dm.clearDMMessages()
    await dm.fetchConversationMessages('c1')
  }

  it('a jump that landed before the join: the missed message shows at the next open', async () => {
    h.serve([...window.messages, ...server.slice(0, 4)])
    h.messages.loadMessageWindow.mockResolvedValueOnce(window)
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    expect(await dm.jumpToMessage('o2')).toBe(true)
    await joined()
    await live(dbRow('y', 5))
    expect(ids(dm)).toEqual(['o1', 'o2'])

    await reopen(dm)
    await joined()
    expect(ids(dm)).toEqual(['m1', 'm2', 'm3', 'x', 'y'])
  })

  it('a failed read: the missed message shows at the next open, after an older page too', async () => {
    h.serve(server.slice(0, 4))
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    h.hold.fail = true
    await joined()
    h.hold.fail = false
    await live(dbRow('y', 5))
    h.messages.loadConversationMessages.mockResolvedValueOnce({ messages: [dbRow('m0', 0)], hasMore: false })
    await dm.fetchConversationMessages('c1', 'm1')
    expect(ids(dm)).toEqual(['m0', 'm1', 'm2', 'm3', 'y'])

    await reopen(dm)
    await joined()
    expect(ids(dm)).toEqual(['m1', 'm2', 'm3', 'x', 'y'])
  })

  it('a jump into the missed messages during the read: the entry gets every one of them', async () => {
    h.serve(server)
    h.messages.loadMessageWindow.mockResolvedValueOnce({ ...window, messages: [dbRow('o2', -899), dbRow('x', 4)] })
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    const read = deferred()
    h.hold.reads = read.promise
    await joined()
    expect(await dm.jumpToMessage('o2')).toBe(true)
    read.resolve()
    await settle()
    await settle()
    expect(ids(dm)).toEqual(['o2', 'x'])
    expect(entryIds(dm)).toEqual(['m1', 'm2', 'm3', 'x', 'y'])
  })
})

describe('a jump still loading while a catch-up with no join under way reads', () => {
  it('lands when more than a page was missed', async () => {
    const missed = Array.from({ length: 50 }, (_, i) => dbRow(`n${i}`, 100 + i))
    h.realtime.socketOpen = false
    const read = deferred()
    h.messages.loadConversationMessages.mockImplementation(async (_id: string, options: any) => {
      if (options.after) await read.promise
      return { messages: options.after ? missed : missed.slice(-20), hasMore: true }
    })
    const shown = deferred()
    h.messages.loadMessageWindow.mockImplementationOnce(async () => {
      await shown.promise
      return { messages: [dbRow('o1', -900), dbRow('o2', -899)], hasNewer: true, allOlderLoaded: false }
    })
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    const jump = dm.jumpToMessage('o2')
    read.resolve()
    await settle()
    await settle()
    shown.resolve()
    expect(await jump).toBe(true)
    expect(ids(dm)).toEqual(['o1', 'o2'])
  })
})

describe('a newest page that replaces an entry with unsent rows', () => {
  const unsent = (id: string, nonce: string, fields: Record<string, unknown>) =>
    ({ ...heldRow(id, 6), user_id: 'me', content: [{ type: 'text', text: id }], metadata: { client_nonce: nonce }, ...fields }) as any
  const page = (rows: any[]) => h.messages.loadConversationMessages.mockResolvedValue({ messages: rows, hasMore: false })
  const rows = [dbRow('m1', 1), dbRow('m2', 2), dbRow('m3', 3)]

  /** An expired entry of c1: m1..m3, a failed row and one still being sent. */
  function expired(dm: ReturnType<typeof useDMStore>) {
    cacheC1(dm)
    dm.addMessageToCache(unsent('temp-failed', 'n1', { sending: false, failed: true }))
    dm.addMessageToCache(unsent('temp-sending', 'n2', { sending: true }))
    dm.cachedConversation('c1')!.lastFetchedAt = new Date(0)
  }
  async function openCold(dm: ReturnType<typeof useDMStore>) {
    dm.setCurrentConversation('c1')
    dm.clearDMMessages()
    await dm.fetchConversationMessages('c1')
  }

  it('keeps them, in the list and in the entry', async () => {
    const dm = useDMStore()
    expired(dm)
    page(rows)
    await openCold(dm)
    expect(ids(dm)).toEqual(['m1', 'm2', 'm3', 'temp-failed', 'temp-sending'])
    expect(entryIds(dm)).toEqual(['m1', 'm2', 'm3', 'temp-failed', 'temp-sending'])
  })

  it('keeps them through a prefetch', async () => {
    const dm = useDMStore()
    expired(dm)
    page(rows)
    await dm.prefetchConversationMessages('c1')
    await openCached(dm)
    expect(ids(dm)).toEqual(['m1', 'm2', 'm3', 'temp-failed', 'temp-sending'])
  })

  it('drops one whose message the page holds, and keeps a failed copy of an older message\'s text', async () => {
    const dm = useDMStore()
    expired(dm)
    page([
      { ...dbRow('same-text', 4), user_id: 'me', content: [{ type: 'text', text: 'temp-failed' }], metadata: { client_nonce: 'n0' } },
      { ...dbRow('stored', 6), user_id: 'me', metadata: { client_nonce: 'n2' } },
    ])
    await openCold(dm)
    expect(ids(dm)).toEqual(['same-text', 'stored', 'temp-failed'])
  })

  it('signing out leaves none', async () => {
    const dm = useDMStore()
    expired(dm)
    dm.cleanup(true)
    page(rows)
    await openCold(dm)
    expect(ids(dm)).toEqual(['m1', 'm2', 'm3'])
  })
})

describe('a jump to a message already in the list, with more than a page missed', () => {
  const missed = Array.from({ length: 50 }, (_, i) => dbRow(`n${i}`, 100 + i))
  const newest = () => h.messages.loadConversationMessages.mockResolvedValue({ messages: missed.slice(-20), hasMore: true })

  it('keeps the list, detached where the gap starts; the next page follows it', async () => {
    h.serve([dbRow('m1', 1), dbRow('m2', 2), dbRow('m3', 3), ...missed])
    newest()
    h.messages.loadMessagesFrom.mockResolvedValueOnce({ messages: missed })
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    expect(await dm.jumpToMessage('m2')).toBe(true)
    await joined()
    expect(ids(dm)).toEqual(['m1', 'm2', 'm3'])
    expect(dm.hasNewerMessages).toBe(true)

    await dm.fetchNewerMessages('c1')
    expect(ids(dm)).toEqual(['m1', 'm2', 'm3', ...missed.map((m) => m.id)])
  })

  it('without a jump, shows the newest page', async () => {
    h.serve([dbRow('m1', 1), dbRow('m2', 2), dbRow('m3', 3), ...missed])
    newest()
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    await joined()
    expect(ids(dm)).toEqual(missed.slice(-20).map((m) => m.id))
    expect(dm.hasNewerMessages).toBe(false)
  })
})
