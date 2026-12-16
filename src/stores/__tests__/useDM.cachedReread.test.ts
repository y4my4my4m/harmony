/**
 * A conversation shown from its cache entry was not joined while away: edits, deletes, pins,
 * reactions and votes made then reached no transport. The topic's join after such an open re-reads
 * the held rows as a rejoin does: their reactions, and the change columns of the newest held rows,
 * then the full rows that changed. A cold open's join reads none of it.
 *
 * Requests a cached open adds at its join: a reactions read and a change-column read, plus a
 * full-row read when a held row changed (and a batched poll read when held rows show polls).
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
        if (prop === 'then') {
          return (res: any, rej: any) => {
            let data = rows.map((r) => ({ ...r }))
            for (const [name, args] of q.calls) {
              if (name === 'gt') data = data.filter((r) => String(r[args[0]]) > String(args[1]))
              if (name === 'in') data = data.filter((r) => args[1].includes(r[args[0]]))
            }
            return Promise.resolve({ data, error: null }).then(res, rej)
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
  const messages = { loadConversationMessages: vi.fn() }
  const profiles = { hold: null as null | Promise<void> }
  const reactions = vi.fn(async (_ids: string[], _force?: boolean) => {})
  return {
    queries, from, subs, realtime, realtimeConnectionManager, messages, profiles, reactions,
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
