/**
 * The reaction topic a view holds carries the reactions of every message of the channel. In a forum
 * most are replies of posts this client has not opened: those are dropped, and no reaction read
 * answers them. A message whose reactions were read is held, also when it has none.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => ({
  config: null as any,
  reads: [] as string[][],
  hold: null as null | Promise<void>,
}))

vi.mock('@/services/RealtimeConnectionManager', () => ({
  realtimeConnectionManager: { hasSubscription: () => false, subscribeBroadcast: (config: any) => { h.config = config; return () => {} } },
}))
vi.mock('@/services', () => ({
  services: {
    messages: {
      getMessageReactions: async (id: string) => { h.reads.push([id]); await h.hold; return [] },
      getBatchMessageReactions: async (ids: string[]) => { h.reads.push(ids); await h.hold; return Object.fromEntries(ids.map((id) => [id, []])) },
    },
  },
}))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/stores/useEmojiCache', () => ({ useEmojiCacheStore: () => ({ getEmojiById: () => null }) }))
vi.mock('@/stores/useMessagePolls', () => ({ useMessagePollsStore: () => ({ applyRealtime: vi.fn() }) }))
vi.mock('@/services/AutoModService', () => ({ moderationRejectionFromError: () => null }))
vi.mock('vue-toastification', () => ({ useToast: () => ({ info: vi.fn() }) }))

import { holdReactionTopic } from '@/stores/shared/reactionTopic'
import { useReactionsStore } from '@/stores/useReactions'

const settle = () => new Promise((r) => setTimeout(r, 0))
const react = (messageId: string, op = 'INSERT') =>
  h.config.broadcasts.find((b: any) => b.event === 'reaction_event').handler({
    type: `reaction:${op.toLowerCase()}`, op, reaction_id: `r-${messageId}`, message_id: messageId, user_id: 'them', custom_emoji_content: '👍',
  })
const counts = (messageId: string) => useReactionsStore().getMessageReactions(messageId).map((g) => g.count)

let release: () => void
beforeEach(() => {
  setActivePinia(createPinia())
  h.reads.length = 0
  h.hold = null
  release?.()
  release = holdReactionTopic('forum')
})

describe('a reaction on the topic a forum holds', () => {
  it('reads nothing for messages this client does not hold', async () => {
    for (let i = 0; i < 20; i++) react(`unopened-${i}`)
    await settle()
    expect(h.reads).toEqual([])
    expect(counts('unopened-0')).toEqual([])
  })

  it('shows the first reaction on an open reply that has none, with no read, and its removal', async () => {
    await useReactionsStore().fetchMultipleMessageReactions(['reply', 'other'])
    expect(h.reads).toEqual([['reply', 'other']])
    expect(counts('reply')).toEqual([])

    react('reply')
    await settle()
    expect(counts('reply')).toEqual([1])
    react('reply', 'DELETE')
    await settle()
    expect(counts('reply')).toEqual([])
    expect(h.reads).toHaveLength(1)
  })

  it('shows while the reply\'s reactions are being read', async () => {
    let answer!: () => void
    const read = new Promise<void>((r) => { answer = r })
    h.hold = read
    const loading = useReactionsStore().fetchMultipleMessageReactions(['reply', 'other'])
    react('reply')
    await settle()
    expect(counts('reply')).toEqual([1])
    expect(h.reads).toHaveLength(1)
    answer()
    await loading
  })
})
