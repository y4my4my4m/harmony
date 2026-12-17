/**
 * Reads a DM open makes against its topic's join. The join reconciles a held list; a catch-up read
 * sent before the join covers less, so it is left to the join when one is under way on an open
 * socket. Rows the catch-up and the join's reconcile both read show once. A newest page asked for
 * before the join is reconciled once it answers, an empty one included. The join of a list shown
 * from the cache also re-reads its held rows, as a rejoin does.
 *
 * Requests per cached open while the topic joins: catch-up + reconcile -> reconcile, then the
 * held-row re-read (change columns; reactions).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => {
  const queries: Array<{ table: string; calls: Array<[string, any[]]> }> = []
  let rows: any[] = []
  const from = vi.fn((table: string) => {
    const q = { table, calls: [] as Array<[string, any[]]> }
    queries.push(q)
    const chain: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') return (res: any, rej: any) => Promise.resolve({ data: rows.map((r) => ({ ...r })), error: null }).then(res, rej)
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
  const messages = { loadConversationMessages: vi.fn() }
  const profiles = { hold: null as null | Promise<void> }
  return {
    queries, from, subs, realtime, realtimeConnectionManager, messages, profiles,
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
vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { connect: vi.fn(), on: vi.fn(() => () => {}) } }))
vi.mock('@/services/readState', () => ({ fetchUnreadCounts: vi.fn(async () => []), markConversationRead: vi.fn(async () => {}) }))
vi.mock('@/services/AutoModService', () => ({ isModerationRejectionCode: () => false }))
vi.mock('@/composables/useFloatingVideo', () => ({ releaseFloatingVideo: vi.fn() }))

import { useDMStore } from '@/stores/useDM'
import { forgetAnswered } from '@/stores/shared/gapFill'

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
  h.serve([])
  h.messages.loadConversationMessages.mockReset()
  h.messages.loadConversationMessages.mockResolvedValue({ messages: [], hasMore: false })
})

describe('DM cached open reads', () => {
  it('while the topic joins: no read until the join, then one reconcile read and the held-row re-read', async () => {
    h.serve([dbRow('m1', 1), dbRow('m2', 2), dbRow('m3', 3)])
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    await settle()
    expect(h.messages.loadConversationMessages).not.toHaveBeenCalled()
    expect(messageReads()).toHaveLength(0)

    h.realtime.status = 'connected'
    config().onStatusChange('connected', 'dm-conversation-c1')
    await settle()

    expect(h.messages.loadConversationMessages).not.toHaveBeenCalled()
    expect(messageReads()).toHaveLength(2)
    expect(messageReads().find((q) => q.calls.some(([name]) => name === 'gt'))!.calls)
      .toContainEqual(['gt', ['created_at', at(3).toISOString()]])
    expect(messageReads().find((q) => q.calls.some(([name]) => name === 'in'))!.calls)
      .toContainEqual(['in', ['id', ['m3', 'm2', 'm1']]])
    expect(ids(dm)).toEqual(['m1', 'm2', 'm3'])
  })

  it('a join that fails before it subscribes leaves the catch-up to a read at once', async () => {
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    await settle()

    h.realtime.status = 'error'
    config().onStatusChange('error', 'dm-conversation-c1')
    await settle()

    expect(h.messages.loadConversationMessages).toHaveBeenCalledTimes(1)
    expect(h.messages.loadConversationMessages).toHaveBeenCalledWith('c1', expect.objectContaining({ after: at(3).toISOString() }))
  })

  it('with no open socket, the catch-up and the join reconcile landing the same rows show each once', async () => {
    h.realtime.socketOpen = false
    const missed = [dbRow('n1', 10), dbRow('n2', 11)]
    let releaseProfiles: () => void = () => {}
    h.profiles.hold = new Promise<void>((r) => { releaseProfiles = r })
    h.messages.loadConversationMessages.mockImplementation(async () => ({ messages: missed.map((m) => ({ ...m })), hasMore: false }))
    h.serve([dbRow('m1', 1), dbRow('m2', 2), dbRow('m3', 3), ...missed])
    const dm = useDMStore()
    cacheC1(dm)
    await openCached(dm)
    // The catch-up read answered; it waits on the author's profile.
    await settle()
    expect(h.messages.loadConversationMessages).toHaveBeenCalledTimes(1)

    h.realtime.socketOpen = true
    h.realtime.status = 'connected'
    config().onStatusChange('connected', 'dm-conversation-c1')
    await settle()
    releaseProfiles()
    await settle()

    expect(ids(dm)).toEqual(['m1', 'm2', 'm3', 'n1', 'n2'])
    expect(dm.cachedConversation('c1')!.messages.map((m: any) => m.id)).toEqual(['m1', 'm2', 'm3', 'n1', 'n2'])
  })
})

describe('DM cold open against the join', () => {
  it('a join while the newest page is read reconciles once the page answers', async () => {
    let answer: (page: unknown) => void = () => {}
    h.messages.loadConversationMessages.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const dm = useDMStore()
    dm.setCurrentConversation('c1')
    dm.clearDMMessages()
    const page = dm.fetchConversationMessages('c1')
    await settle()

    h.realtime.status = 'connected'
    config().onStatusChange('connected', 'dm-conversation-c1')
    await settle()
    expect(messageReads()).toHaveLength(0)

    h.serve([dbRow('late', 5)])
    answer({ messages: [dbRow('m1', 1), dbRow('m2', 2)], hasMore: false })
    await page
    await settle()

    expect(messageReads()).toHaveLength(1)
    expect(messageReads()[0].calls).toContainEqual(['gt', ['created_at', at(2).toISOString()]])
    expect(ids(dm)).toEqual(['m1', 'm2', 'late'])
  })

  it('a join after an empty newest page reads every row', async () => {
    const dm = useDMStore()
    dm.setCurrentConversation('c1')
    dm.clearDMMessages()
    await dm.fetchConversationMessages('c1')

    h.serve([dbRow('first', 5)])
    h.realtime.status = 'connected'
    config().onStatusChange('connected', 'dm-conversation-c1')
    await settle()

    expect(messageReads()).toHaveLength(1)
    expect(messageReads()[0].calls.some(([name]) => name === 'gt')).toBe(false)
    expect(ids(dm)).toEqual(['first'])
  })

  it('a join before the newest page is asked for reads nothing more', async () => {
    const dm = useDMStore()
    dm.setCurrentConversation('c1')
    dm.clearDMMessages()
    h.realtime.status = 'connected'
    config().onStatusChange('connected', 'dm-conversation-c1')
    await settle()
    h.messages.loadConversationMessages.mockResolvedValueOnce({ messages: [dbRow('m1', 1)], hasMore: false })
    await dm.fetchConversationMessages('c1')
    await settle()

    expect(messageReads()).toHaveLength(0)
    expect(ids(dm)).toEqual(['m1'])
  })
})
