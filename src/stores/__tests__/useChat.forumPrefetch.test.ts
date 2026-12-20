/**
 * Hovering or focusing a channel row, or a server whose landing channel it is, prefetches the
 * channel's newest page. A forum lists its posts in place of that page: it reads none, whether its
 * row is in the open server or in a hovered server's cached structure.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const messages = vi.hoisted(() => ({ loadChannelMessages: vi.fn() }))
const structure = vi.hoisted(() => ({
  channels: [
    { id: 'text', server_id: 's1', type: 0 },
    { id: 'forum', server_id: 's1', type: 15 },
  ],
  cached: {
    s2: { channels: [{ id: 'landing-forum', server_id: 's2', type: 15 }, { id: 'landing-text', server_id: 's2', type: 0 }] },
  },
}))

vi.mock('@/services', () => ({ services: { messages } }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({
    channels: structure.channels,
    servers: [{ id: 's1', is_local_server: true }, { id: 's2', is_local_server: true }],
    _structureCacheByServer: structure.cached,
  }),
}))
vi.mock('@/stores/useServerUsers', () => ({ useServerUsersStore: () => ({ fetchMultipleUserProfiles: vi.fn(async () => {}) }) }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/utils/messageEmbedUtils', () => ({ ensureMessageEmbeds: vi.fn() }))

import { useChatStore } from '@/stores/useChat'

const reads = () => messages.loadChannelMessages.mock.calls.map(([channelId]) => channelId)

beforeEach(() => {
  setActivePinia(createPinia())
  messages.loadChannelMessages.mockReset()
  messages.loadChannelMessages.mockResolvedValue({
    messages: [{ id: 'm1', channel_id: 'text', user_id: 'u', content: [], created_at: new Date('2026-12-14T00:00:00Z') }],
    hasMore: false,
  })
})

describe('prefetchChannelMessages', () => {
  it('reads a text channel\'s page once and none of a forum in the open server', async () => {
    const store = useChatStore()
    await store.prefetchChannelMessages('forum')
    await store.prefetchChannelMessages('text')

    expect(reads()).toEqual(['text'])
    expect(store.messageCache.has('forum')).toBe(false)
  })

  it('reads none for a hovered server whose landing channel is a forum', async () => {
    const store = useChatStore()
    await store.prefetchChannelMessages('landing-forum')
    await store.prefetchChannelMessages('landing-text')

    expect(reads()).toEqual(['landing-text'])
  })
})
