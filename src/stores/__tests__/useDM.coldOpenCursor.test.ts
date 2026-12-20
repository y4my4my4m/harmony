/**
 * DM cold open with the topic joining during the newest-page read: the reconcile once the page
 * answers starts at the page's newest row. A row realtime delivered after the join is newer than
 * rows committed between the page's snapshot and the join; as the cursor it skips them.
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
            let limit = Infinity
            for (const [name, args] of q.calls) {
              if (name === 'gt') data = data.filter((r) => String(r[args[0]]) > String(args[1]))
              if (name === 'eq') data = data.filter((r) => r[args[0]] === args[1])
              if (name === 'limit') limit = args[0]
            }
            data.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
            return Promise.resolve({ data: data.slice(0, limit), error: null }).then(res, rej)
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
  return { queries, from, subs, realtime, realtimeConnectionManager, messages, serve: (next: any[]) => { rows = next } }
})

vi.mock('@/supabase', () => ({
  supabase: { from: h.from, rpc: vi.fn(), removeChannel: vi.fn(), realtime: { isConnected: () => h.realtime.socketOpen } },
}))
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
const ids = (dm: ReturnType<typeof useDMStore>) => dm.currentDMMessages.map((m: any) => m.id)
const messageReads = () => h.queries.filter((q) => q.table === 'messages')
const config = () => h.subs.at(-1)

beforeEach(() => {
  setActivePinia(createPinia())
  forgetAnswered()
  h.queries.length = 0
  h.subs.length = 0
  h.realtime.status = 'connecting'
  h.realtime.socketOpen = true
  h.serve([])
  h.messages.loadConversationMessages.mockReset()
})

describe('DM cold open, join during the page read', () => {
  it('rows committed between the page snapshot and the join land when a realtime row arrives before the page answers', async () => {
    let answer: (page: unknown) => void = () => {}
    h.messages.loadConversationMessages.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const dm = useDMStore()
    dm.setCurrentConversation('c1')
    dm.clearDMMessages()
    const page = dm.fetchConversationMessages('c1')
    await settle()

    // Page snapshot taken (m1, m2). x commits. The topic joins while the page read runs.
    h.realtime.status = 'connected'
    config().onStatusChange('connected', 'dm-conversation-c1')
    await settle()

    // y commits after the join; realtime delivers it before the page answers.
    const event = config().broadcasts.find((b: any) => b.event === 'message_event')
    await event.handler({ op: 'INSERT', new: dbRow('y', 31) })
    await settle()

    h.serve([dbRow('m1', 1), dbRow('m2', 2), dbRow('x', 30), dbRow('y', 31)])
    answer({ messages: [dbRow('m1', 1), dbRow('m2', 2)], hasMore: false })
    await page
    await settle()

    expect(messageReads()).toHaveLength(1)
    expect(messageReads()[0].calls).toContainEqual(['gt', ['created_at', at(2).toISOString()]])
    expect(ids(dm)).toEqual(['m1', 'm2', 'x', 'y'])
  })

  it('with no realtime row in the window, x lands', async () => {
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
    h.serve([dbRow('m1', 1), dbRow('m2', 2), dbRow('x', 30)])
    answer({ messages: [dbRow('m1', 1), dbRow('m2', 2)], hasMore: false })
    await page
    await settle()
    expect(ids(dm)).toEqual(['m1', 'm2', 'x'])
  })

  it('after an empty page, every row is read though a realtime row arrived before it answered', async () => {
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
    const event = config().broadcasts.find((b: any) => b.event === 'message_event')
    await event.handler({ op: 'INSERT', new: dbRow('y', 31) })
    await settle()

    h.serve([dbRow('x', 30), dbRow('y', 31)])
    answer({ messages: [], hasMore: false })
    await page
    await settle()

    expect(messageReads()).toHaveLength(1)
    expect(messageReads()[0].calls).toContainEqual(['gt', ['created_at', new Date(0).toISOString()]])
    expect(ids(dm)).toEqual(['x', 'y'])
  })
})
