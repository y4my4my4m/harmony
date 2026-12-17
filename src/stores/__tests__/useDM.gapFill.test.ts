/**
 * DM list and conversation reads against realtime:
 * - the join read starts after the newest delivered row, not a send answered during the drop;
 * - a full join read leaves no hole: the newest page is read;
 * - the first page keeps rows realtime delivered during it;
 * - unread:change events during a list read survive the read;
 * - a sign-out leaves no list read for the next account to join;
 * - an open whose read returns after another conversation was chosen changes nothing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

type Answer = { data: any; error: any }

const h = vi.hoisted(() => {
  const handlers = new Map<string, Set<(d: any) => void>>()
  const userEventChannel = {
    connect: vi.fn(),
    on: vi.fn((type: string, fn: (d: any) => void) => {
      if (!handlers.has(type)) handlers.set(type, new Set())
      handlers.get(type)!.add(fn)
      return () => { handlers.get(type)?.delete(fn) }
    }),
  }
  const emit = (type: string, data: any) => handlers.get(type)?.forEach(fn => fn({ type, ...data }))

  // supabase.from(...) chain: each query records its calls; `respond` answers it when awaited.
  const queries: Array<{ table: string; calls: Array<[string, any[]]> }> = []
  let respond: (q: { table: string; calls: Array<[string, any[]]> }) => Answer | Promise<Answer> = () => ({ data: [], error: null })
  const from = vi.fn((table: string) => {
    const q = { table, calls: [] as Array<[string, any[]]> }
    queries.push(q)
    const chain: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') return (res: any, rej: any) => Promise.resolve(respond(q)).then(res, rej)
        return (...args: any[]) => { q.calls.push([prop, args]); return chain }
      },
    })
    return chain
  })
  const rpc = vi.fn()

  const subs: any[] = []
  const realtimeConnectionManager = {
    hasSubscription: vi.fn(() => false),
    getSubscriptionStatus: vi.fn(() => null),
    unsubscribe: vi.fn(),
    subscribeBroadcast: vi.fn((cfg: any) => { subs.push(cfg); return vi.fn() }),
  }
  const messages = { loadConversationMessages: vi.fn(), sendDMMessage: vi.fn() }
  return {
    handlers, userEventChannel, emit, queries, from, rpc, subs, realtimeConnectionManager, messages,
    setRespond: (fn: typeof respond) => { respond = fn },
  }
})

vi.mock('@/supabase', () => ({ supabase: { from: h.from, rpc: h.rpc, removeChannel: vi.fn() } }))
vi.mock('@/services', () => ({ services: { messages: h.messages } }))
vi.mock('@/services/core/CoreMessageService', () => ({ coreMessageService: {} }))
vi.mock('@/stores/useServerUsers', () => ({
  useServerUsersStore: () => ({ fetchMultipleUserProfiles: vi.fn(async () => {}), getUserProfile: () => null }),
}))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/stores/useReactions', () => ({
  useReactionsStore: () => ({ handleRealtimeUpdate: vi.fn(), fetchMultipleMessageReactions: vi.fn(async () => {}) }),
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
vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: h.userEventChannel }))
vi.mock('@/services/readState', () => ({ fetchUnreadCounts: vi.fn(async () => []), markConversationRead: vi.fn(async () => {}) }))
vi.mock('@/services/AutoModService', () => ({ isModerationRejectionCode: () => false }))
vi.mock('@/composables/useFloatingVideo', () => ({ releaseFloatingVideo: vi.fn() }))
vi.mock('@/services/AuthContextService', () => ({
  authContextService: { getCurrentContext: async () => ({ isAuthenticated: true, profileId: 'me' }) },
}))

import { useDMStore } from '@/stores/useDM'
import { forgetAnswered } from '@/stores/shared/gapFill'
import { resetSendOrder } from '@/stores/shared/sendOrder'

const flush = () => new Promise(r => setTimeout(r, 0))
const at = (minute: number) => new Date(Date.parse('2026-12-14T09:00:00Z') + minute * 60_000)
const dbRow = (id: string, minute: number) =>
  ({ id, user_id: 'them', conversation_id: 'c1', content: [{ type: 'text', text: id }], created_at: at(minute).toISOString() })
const heldRow = (id: string, minute: number, extra: Record<string, unknown> = {}) =>
  ({ ...dbRow(id, minute), channel_id: '', created_at: at(minute), reactions: [], ...extra }) as any
const ids = (dm: ReturnType<typeof useDMStore>) => dm.currentDMMessages.map((m: any) => m.id)

const conversation = (id: string, extra: Record<string, unknown> = {}) => ({
  id, created_at: '2026-10-01T00:00:00Z', type: 'direct', unread_count: 0, last_activity: '2026-10-01T00:00:00Z', ...extra,
})
const rpcRow = (id: string, unread = 0) => ({
  conversation_id: id, created_at: '2026-10-01T00:00:00Z', type: 'direct', unread_messages: unread, other_participants: [],
})

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

beforeEach(() => {
  setActivePinia(createPinia())
  resetSendOrder()
  forgetAnswered()
  h.handlers.clear()
  h.queries.length = 0
  h.subs.length = 0
  h.from.mockClear()
  h.rpc.mockReset()
  h.messages.loadConversationMessages.mockReset()
  h.messages.sendDMMessage.mockReset()
  h.setRespond(() => ({ data: [], error: null }))
})

const joinRead = () => h.queries.filter(q => q.table === 'messages' && q.calls.some(([m]) => m === 'order'))

describe('DM join read cursor', () => {
  it('reads after the newest delivered row, past a send answered while the topic was down', async () => {
    const dm = useDMStore()
    dm.conversations = [conversation('c1')] as any
    dm.setCurrentConversation('c1')
    dm.currentDMMessages = [heldRow('m1', 0)]
    h.messages.sendDMMessage.mockResolvedValueOnce({ ...dbRow('mine', 10), user_id: 'me' })
    await dm.sendDMMessage('c1', 'me', [{ type: 'text', text: 'mine' }] as any)
    expect(ids(dm)).toEqual(['m1', 'mine'])

    h.setRespond(() => ({ data: [dbRow('m5', 5), { ...dbRow('mine', 10), user_id: 'me' }], error: null }))
    const cfg = h.subs.find(s => s.channelName === 'dm-conversation-c1')
    cfg.onStatusChange('connected', 'dm-conversation-c1')
    await flush()

    expect(joinRead()[0].calls).toContainEqual(['gt', ['created_at', at(0).toISOString()]])
    expect(ids(dm)).toEqual(['m1', 'm5', 'mine'])
  })

  it('reads the newest page when the join read comes back full', async () => {
    const dm = useDMStore()
    dm.conversations = [conversation('c1')] as any
    dm.setCurrentConversation('c1')
    dm.currentDMMessages = [heldRow('m0', 0)]
    h.setRespond(() => ({ data: Array.from({ length: 50 }, (_, i) => dbRow(`a${i}`, i + 1)), error: null }))
    h.messages.loadConversationMessages.mockResolvedValueOnce({ messages: [dbRow('n1', 70), dbRow('n2', 71)], hasMore: true })

    const cfg = h.subs.find(s => s.channelName === 'dm-conversation-c1')
    cfg.onStatusChange('connected', 'dm-conversation-c1')
    await flush()
    await flush()

    expect(h.messages.loadConversationMessages).toHaveBeenCalledWith('c1', { limit: 20 })
    expect(ids(dm)).toEqual(['n1', 'n2'])
  })
})

describe('DM first page', () => {
  it('keeps a row realtime delivered while the page was read', async () => {
    const dm = useDMStore()
    dm.conversations = [conversation('c1')] as any
    dm.setCurrentConversation('c1')
    const page = deferred<any>()
    h.messages.loadConversationMessages.mockReturnValueOnce(page.promise)
    const load = dm.fetchConversationMessages('c1')

    const cfg = h.subs.find(s => s.channelName === 'dm-conversation-c1')
    await cfg.broadcasts.find((b: any) => b.event === 'message_event').handler({ op: 'INSERT', new: dbRow('live', 9) })
    page.resolve({ messages: [dbRow('p1', 1), dbRow('p2', 2)], hasMore: false })
    await load

    expect(ids(dm)).toEqual(['p1', 'p2', 'live'])
  })
})

describe('DM list read and unread:change', () => {
  it('applies a count received during the read over the rows it returns', async () => {
    const dm = useDMStore()
    await dm.registerGlobalBroadcastHandlers('me')
    dm.conversations = [conversation('c1')] as any
    const read = deferred<any>()
    h.rpc.mockReturnValueOnce(read.promise)
    const listing = dm.fetchUserConversations('me')

    h.emit('unread:change', { count: { conversation_id: 'c1', unread_messages: 2 } })
    read.resolve({ data: [rpcRow('c1', 0)], error: null })
    await listing

    expect(dm.conversations.find(c => c.id === 'c1')!.unread_count).toBe(2)
  })

  it('reads the list again when a conversation a count names is missing from the read', async () => {
    const dm = useDMStore()
    await dm.registerGlobalBroadcastHandlers('me')
    dm.conversations = [conversation('c1')] as any
    const read = deferred<any>()
    h.rpc.mockReturnValueOnce(read.promise)
    h.rpc.mockResolvedValueOnce({ data: [rpcRow('c1'), rpcRow('c2', 1)], error: null })
    const listing = dm.fetchUserConversations('me')

    h.emit('unread:change', { count: { conversation_id: 'c2', unread_messages: 1 } })
    read.resolve({ data: [rpcRow('c1')], error: null })
    await listing
    await flush()
    await flush()

    expect(h.rpc).toHaveBeenCalledTimes(2)
    expect(dm.conversations.map(c => c.id)).toEqual(['c1', 'c2'])
  })
})

describe('DM sign-out', () => {
  it('leaves no list read for the next account to wait on, and stores nothing of the old one', async () => {
    const dm = useDMStore()
    const old = deferred<any>()
    h.rpc.mockReturnValueOnce(old.promise)
    const oldListing = dm.fetchUserConversations('me')

    dm.cleanup()
    h.rpc.mockResolvedValueOnce({ data: [rpcRow('next')], error: null })
    await dm.fetchUserConversations('next-account')
    old.resolve({ data: [rpcRow('previous')], error: null })
    await oldListing

    expect(h.rpc).toHaveBeenCalledTimes(2)
    expect(dm.conversations.map(c => c.id)).toEqual(['next'])
  })
})

describe('DM open order', () => {
  it('an open whose read returns after another conversation was chosen leaves it current', async () => {
    const dm = useDMStore()
    dm.conversations = [conversation('B')] as any
    const participation = deferred<Answer>()
    h.setRespond((q) => {
      if (q.table === 'conversation_participants' && q.calls.some(([m]) => m === 'maybeSingle')) return participation.promise
      if (q.table === 'conversation_participants') return { data: [{ user_id: 'me' }], error: null }
      return { data: null, error: null }
    })
    const openA = dm.initializeDMEnvironmentForDirectAccess('me', 'A')
    await flush()

    await dm.initializeDMEnvironmentForDirectAccess('me', 'B')
    expect(dm.currentConversationId).toBe('B')
    participation.resolve({
      data: { conversation_id: 'A', role: 'member', joined_at: '2026-10-01T00:00:00Z', conversations: { id: 'A', created_at: '2026-10-01T00:00:00Z', type: 'group', name: 'A', metadata: {} } },
      error: null,
    })

    expect(await openA).toBeNull()
    expect(dm.currentConversationId).toBe('B')
  })
})
