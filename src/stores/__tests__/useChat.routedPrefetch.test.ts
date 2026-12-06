// The startup prefetch: the routed text channel's newest page starts loading before the
// layout's profile/userData gate, and the channel view reuses it instead of a second load.
// A DM, social, thread or settings route, a voice channel, or an id the loaded structure
// does not know starts nothing.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const messages = vi.hoisted(() => ({ loadChannelMessages: vi.fn() }))
const structure = vi.hoisted(() => ({
  currentUserId: 'user-a' as string | null,
  channels: [
    { id: 'text-1', server_id: 'server-1', type: 0 },
    { id: 'voice-1', server_id: 'server-1', type: 1 },
  ],
  servers: [{ id: 'server-1', is_local_server: true }],
  _structureCacheByServer: {},
}))

vi.mock('@/services', () => ({ services: { messages } }))
vi.mock('@/stores/useServerUsers', () => ({ useServerUsersStore: () => ({ fetchMultipleUserProfiles: vi.fn(async () => {}) }) }))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => structure }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/utils/messageEmbedUtils', () => ({ ensureMessageEmbeds: vi.fn() }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { useChatStore } from '@/stores/useChat'

const row = (id: string) => ({
  id,
  channel_id: 'text-1',
  user_id: 'author',
  content: [{ type: 'text', text: id }],
  created_at: new Date(Date.parse('2026-10-01T00:00:00Z') + Number(id.slice(1)) * 60_000).toISOString(),
}) as any

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

describe('useChat routed startup prefetch', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    messages.loadChannelMessages.mockReset()
    structure.currentUserId = 'user-a'
  })

  it('starts a text channel on a server-channel route before anything awaits', () => {
    messages.loadChannelMessages.mockResolvedValue({ messages: [row('m1')], hasMore: false })
    const store = useChatStore()

    store.prefetchRoutedChannel('server-channel', 'text-1')

    // The request is in flight synchronously: no userData/profile await has run.
    expect(messages.loadChannelMessages).toHaveBeenCalledTimes(1)
    expect(messages.loadChannelMessages).toHaveBeenCalledWith('text-1', expect.objectContaining({ limit: 20 }))
  })

  it('reuses the pending prefetch when the view fetches the same channel', async () => {
    const pending = deferred<{ messages: any[]; hasMore: boolean }>()
    // First call is the prefetch; the view must reuse it and not ask for the page again.
    messages.loadChannelMessages.mockReturnValueOnce(pending.promise)
    messages.loadChannelMessages.mockResolvedValue({ messages: [], hasMore: false })
    const store = useChatStore()

    store.prefetchRoutedChannel('server-channel', 'text-1')
    const view = store.fetchMessages('text-1')
    pending.resolve({ messages: [row('m1'), row('m2')], hasMore: false })
    await view

    // The catch-up revalidate (limit 50) may follow, but the newest page (limit 20) is fetched once.
    const pageLoads = messages.loadChannelMessages.mock.calls.filter(([, opts]: any[]) => opts?.limit === 20)
    expect(pageLoads).toHaveLength(1)
    expect(store.currentChannelId).toBe('text-1')
    expect(store.messages.map((m: any) => m.id)).toEqual(['m1', 'm2'])
  })

  it('starts nothing for a voice channel', () => {
    const store = useChatStore()
    store.prefetchRoutedChannel('server-channel', 'voice-1')
    expect(messages.loadChannelMessages).not.toHaveBeenCalled()
  })

  it('starts nothing for a channel id the loaded structure does not know', () => {
    const store = useChatStore()
    store.prefetchRoutedChannel('server-channel', 'missing')
    expect(messages.loadChannelMessages).not.toHaveBeenCalled()
  })

  it.each(['dm', 'dm-list', 'social', 'settings', 'other'])('starts nothing on a %s route', (routeType) => {
    const store = useChatStore()
    store.prefetchRoutedChannel(routeType, 'text-1')
    expect(messages.loadChannelMessages).not.toHaveBeenCalled()
  })

  it('drops the rows of an account that signed out during the load', async () => {
    const pending = deferred<{ messages: any[]; hasMore: boolean }>()
    messages.loadChannelMessages.mockReturnValueOnce(pending.promise)
    const store = useChatStore()

    const work = store.prefetchChannelMessages('text-1')
    // Sign-out resets the structure store, then the load answers.
    structure.currentUserId = null
    pending.resolve({ messages: [row('m1')], hasMore: false })
    await work

    expect(store.messageCache.has('text-1')).toBe(false)
  })

  it('a cache clear does not let an old prefetch cache or block the next account', async () => {
    const old = deferred<{ messages: any[]; hasMore: boolean }>()
    const next = deferred<{ messages: any[]; hasMore: boolean }>()
    messages.loadChannelMessages
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(next.promise)
      .mockResolvedValue({ messages: [], hasMore: false })
    const store = useChatStore()

    const oldWork = store.prefetchChannelMessages('text-1')
    // The account switch clears caches before it resets the structure store, so
    // currentUserId still names the old account here.
    store.clearAllCaches()
    expect(structure.currentUserId).toBe('user-a')

    // The next account's prefetch for the same channel is not queued behind the old one.
    const nextWork = store.prefetchChannelMessages('text-1')
    expect(messages.loadChannelMessages).toHaveBeenCalledTimes(2)

    old.resolve({ messages: [row('a1')], hasMore: false })
    await oldWork
    expect(store.messageCache.has('text-1')).toBe(false)

    // The view reuses the next account's pending load; the old finally did not remove it.
    const view = store.fetchMessages('text-1')
    next.resolve({ messages: [row('b1')], hasMore: false })
    await Promise.all([nextWork, view])

    const pageLoads = messages.loadChannelMessages.mock.calls.filter(([, opts]: any[]) => opts?.limit === 20)
    expect(pageLoads).toHaveLength(2)
    expect(store.messageCache.get('text-1')?.messages.map((m: any) => m.id)).toEqual(['b1'])
  })
})
