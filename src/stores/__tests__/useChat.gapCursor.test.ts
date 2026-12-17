/**
 * A channel's gap-fill reads after the newest row realtime or a read delivered. Failed sends and
 * sends answered while the topic was down are newer than what others sent during the drop. The
 * subscription fills on its first join too; a rejoin also re-reads held rows. A sign-out drops
 * the prefetches in flight.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { supabase } from '@/supabase'

const messages = vi.hoisted(() => ({ loadChannelMessages: vi.fn(), refreshRemoteChannel: vi.fn() }))
const realtime = vi.hoisted(() => ({ configs: [] as any[] }))
const polls = vi.hoisted(() => ({ request: vi.fn(), applyRealtime: vi.fn() }))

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
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ channels: [{ id: 'X', server_id: 's1' }], servers: [{ id: 's1', is_local_server: true }], _structureCacheByServer: {} }),
}))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/stores/useReactions', () => ({
  useReactionsStore: () => ({ fetchMultipleMessageReactions: vi.fn(async () => {}), handleRealtimeUpdate: vi.fn() }),
  seedNoReactions: vi.fn(),
}))
vi.mock('@/stores/useMessagePolls', () => ({ useMessagePollsStore: () => polls }))
vi.mock('@/utils/messageEmbedUtils', () => ({ ensureMessageEmbeds: vi.fn() }))

import { useChatStore } from '@/stores/useChat'
import { forgetAnswered } from '@/stores/shared/gapFill'

const at = (minute: number) => new Date(Date.parse('2026-12-14T00:00:00Z') + minute * 60_000)
const row = (id: string, minute: number, extra: Record<string, unknown> = {}) => ({
  id,
  channel_id: 'X',
  user_id: 'author',
  content: [{ type: 'text', text: id }],
  created_at: at(minute),
  ...extra,
}) as any

const shown = (store: ReturnType<typeof useChatStore>) => store.messages.map((m: any) => m.id)
const config = () => realtime.configs.at(-1)
const deliver = (payload: any) => config().broadcasts.find((b: any) => b.event === 'message_event').handler(payload)

beforeEach(() => {
  setActivePinia(createPinia())
  realtime.configs.length = 0
  messages.loadChannelMessages.mockReset()
  polls.request.mockReset()
  vi.mocked(supabase.from).mockReset()
  forgetAnswered()
})

describe('useChat gap-fill cursor', () => {
  it('reads after the newest delivered row, past a failed send and a send answered during the drop', async () => {
    const store = useChatStore()
    store.currentChannelId = 'X'
    store.messages = [row('x1', 1), row('temp-a', 9, { sending: true })]
    store.subscribeToMessages('X')
    store._replaceTempWithReal('temp-a', { ...row('x9', 9), created_at: at(9).toISOString() }, 'me', 'X', [])
    store.messages.push(row('temp-b', 10, { failed: true }))
    messages.loadChannelMessages.mockResolvedValueOnce({ messages: [row('x5', 5), row('x9', 9)], hasMore: false })

    await config().onReconnected()

    expect(messages.loadChannelMessages).toHaveBeenCalledWith('X', expect.objectContaining({ after: at(1).toISOString() }))
    expect(shown(store)).toEqual(['x1', 'x5', 'x9', 'temp-b'])
  })

  it('takes an answered send as the cursor once realtime delivers it', async () => {
    const store = useChatStore()
    store.currentChannelId = 'X'
    store.messages = [row('x1', 1), row('temp-a', 9, { sending: true })]
    store.subscribeToMessages('X')
    store._replaceTempWithReal('temp-a', { ...row('x9', 9), created_at: at(9).toISOString() }, 'me', 'X', [])
    await deliver({ op: 'INSERT', new: { ...row('x9', 9), created_at: at(9).toISOString() } })
    messages.loadChannelMessages.mockResolvedValueOnce({ messages: [], hasMore: false })

    await config().onReconnected()

    expect(messages.loadChannelMessages).toHaveBeenCalledWith('X', expect.objectContaining({ after: at(9).toISOString() }))
  })

  it('reloads the newest page when nothing delivered is held', async () => {
    const store = useChatStore()
    store.currentChannelId = 'X'
    store.messages = [row('temp-a', 9, { failed: true })]
    store.subscribeToMessages('X')
    messages.loadChannelMessages.mockResolvedValueOnce({ messages: [row('x2', 2)], hasMore: false })

    await config().onReconnected()

    expect(messages.loadChannelMessages).toHaveBeenCalledWith('X', expect.not.objectContaining({ after: expect.anything() }))
    expect(shown(store)).toEqual(['x2', 'temp-a'])
  })
})

describe('useChat first join', () => {
  it('asks for a gap-fill on the first SUBSCRIBED: rows committed after the first page reach no transport', async () => {
    const store = useChatStore()
    store.currentChannelId = 'X'
    store.messages = [row('x1', 1)]
    store.subscribeToMessages('X')
    expect(config().gapFillOnJoin).toBe(true)
    messages.loadChannelMessages.mockResolvedValueOnce({ messages: [row('x2', 2)], hasMore: false })

    await config().onReconnected()

    expect(shown(store)).toEqual(['x1', 'x2'])
    expect(supabase.from).not.toHaveBeenCalled()
    expect(polls.request).not.toHaveBeenCalled()
  })
})

describe('useChat rejoin', () => {
  it('applies edits, pins and deletes of held rows made during the drop, and reloads their polls', async () => {
    const store = useChatStore()
    store.currentChannelId = 'X'
    store.messages = [
      row('x1', 1, { updated_at: at(1) }),
      row('x2', 2, { updated_at: at(2), content: [{ type: 'poll', pollId: 'p1' }] }),
      row('x3', 3, { updated_at: at(3) }),
    ]
    store.subscribeToMessages('X')
    messages.loadChannelMessages.mockResolvedValue({ messages: [], hasMore: false })
    await config().onReconnected()

    const inIds = vi.fn(async () => ({
      data: [
        { ...row('x1', 1), created_at: at(1).toISOString(), updated_at: at(8).toISOString(), content: [{ type: 'text', text: 'edited' }] },
        { ...row('x2', 2), created_at: at(2).toISOString(), updated_at: at(2).toISOString(), content: [{ type: 'poll', pollId: 'p1' }], is_pinned: true },
      ],
      error: null,
    }))
    vi.mocked(supabase.from).mockImplementation(((table: string) => {
      if (table !== 'messages') throw new Error(`unexpected table ${table}`)
      return { select: () => ({ in: inIds }) }
    }) as any)
    await config().onReconnected()

    expect(inIds).toHaveBeenCalledWith('id', ['x3', 'x2', 'x1'])
    expect(shown(store)).toEqual(['x1', 'x2'])
    expect(store.messages[0].content).toEqual([{ type: 'text', text: 'edited' }])
    expect(store.messages[1].is_pinned).toBe(true)
    expect(polls.request).toHaveBeenCalledWith('p1', true)
  })
})

describe('useChat sign-out', () => {
  it('stores no page of a prefetch that was in flight', async () => {
    let answer: (value: any) => void = () => {}
    messages.loadChannelMessages.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const store = useChatStore()
    const prefetch = store.prefetchChannelMessages('Y')

    store.clearAllCaches()
    answer({ messages: [row('y1', 1, { channel_id: 'Y' })], hasMore: false })
    await prefetch

    expect(store.messageCache.has('Y')).toBe(false)
  })

  it('starts a new prefetch for the next account instead of joining the old one', async () => {
    messages.loadChannelMessages.mockImplementationOnce(() => new Promise(() => {}))
    const store = useChatStore()
    void store.prefetchChannelMessages('Y')
    store.clearAllCaches()

    messages.loadChannelMessages.mockResolvedValueOnce({ messages: [row('y2', 2, { channel_id: 'Y' })], hasMore: false })
    await store.prefetchChannelMessages('Y')

    expect(store.messageCache.get('Y')!.messages.map((m: any) => m.id)).toEqual(['y2'])
  })
})
