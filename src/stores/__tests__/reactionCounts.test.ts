/**
 * Counts of the first messages a forum's list shows. They come with the list and follow the
 * reactions of the forum's topic without a read per event; a message whose reactions were read
 * shows those. A click on a counted message reads its reactions before it writes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => ({
  config: null as any,
  reads: [] as string[][],
  server: {} as Record<string, any[]>,
  toggles: [] as Array<[string, string]>,
  refuse: false,
}))

vi.mock('@/services/RealtimeConnectionManager', () => ({
  realtimeConnectionManager: { hasSubscription: () => false, subscribeBroadcast: (config: any) => { h.config = config; return () => {} } },
}))
vi.mock('@/services', () => ({
  services: {
    messages: {
      getMessageReactions: async (id: string) => { h.reads.push([id]); return structuredClone(h.server[id] ?? []) },
      getBatchMessageReactions: async (ids: string[]) => {
        h.reads.push(ids)
        return Object.fromEntries(ids.map((id) => [id, structuredClone(h.server[id] ?? [])]))
      },
      toggleReaction: async (id: string, emoji: string) => {
        h.toggles.push([id, emoji])
        if (h.refuse) throw new Error('Missing permission: ADD_REACTIONS')
      },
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
import { reactionGroupOf } from '@/utils/reactionGroups'

const EMOJI = '00000000-0000-4000-8000-0000000000e1'
const settle = () => new Promise((r) => setTimeout(r, 0))
const counted = (emoji: string, count: number, mine = false) =>
  reactionGroupOf({ custom_emoji_content: emoji, reaction_count: count, current_user_reacted: mine })
const event = (messageId: string, user: string, op = 'INSERT', extra: Record<string, unknown> = { custom_emoji_content: '👍' }) =>
  h.config.broadcasts.find((b: any) => b.event === 'reaction_event').handler({
    type: `reaction:${op.toLowerCase()}`, op, reaction_id: `r-${user}`, message_id: messageId, user_id: user, ...extra,
  })
const shown = (id: string) => useReactionsStore().countedReactions(id)
  .map((g) => [g.emoji.content ?? g.emoji_id, g.count, !!g.current_user_reacted])

let release: () => void
beforeEach(() => {
  setActivePinia(createPinia())
  h.reads.length = 0
  h.toggles.length = 0
  h.server = {}
  h.refuse = false
  release?.()
  release = holdReactionTopic('forum')
  useReactionsStore().startReactionCounts()
})

describe('reaction counts of a forum list', () => {
  it('follow other members\' reactions on posts that are not open, with no read', async () => {
    useReactionsStore().setReactionCounts({ a: [counted('👍', 12), counted('🔥', 1)] })
    event('a', 'x')
    event('a', 'x', 'INSERT', { emoji_id: EMOJI, emoji_name: 'party', emoji_url: 'party.webp' })
    event('a', 'y', 'DELETE', { custom_emoji_content: '🔥' })
    expect(shown('a')).toEqual([['👍', 13, false], [EMOJI, 1, false]])
    expect(useReactionsStore().countedReactions('a')[1].emoji).toMatchObject({ name: 'party', url: 'party.webp' })
    await settle()
    expect(h.reads).toEqual([])
  })

  it('count a post opened since from its events', () => {
    event('new', 'bot-user')
    event('new', 'x')
    expect(shown('new')).toEqual([['👍', 2, false]])
  })

  it('hold the viewer\'s own reaction once, from this session or another', () => {
    useReactionsStore().setReactionCounts({ a: [counted('👍', 3, true)] })
    event('a', 'me')
    expect(shown('a')).toEqual([['👍', 3, true]])
    event('a', 'me', 'DELETE')
    event('a', 'me', 'DELETE')
    expect(shown('a')).toEqual([['👍', 2, false]])
  })

  it('are kept only while a list shows them', () => {
    useReactionsStore().setReactionCounts({ a: [counted('👍', 1)] })
    useReactionsStore().stopReactionCounts()
    event('a', 'x')
    expect(shown('a')).toEqual([])
  })
})

describe('reactions read earlier', () => {
  it('are read again in one call where a list read says otherwise', async () => {
    const store = useReactionsStore()
    h.server = { a: [counted('👍', 1)], b: [counted('👍', 1)], c: [counted('👍', 1)] }
    await store.fetchMultipleMessageReactions(['a', 'b', 'c'])
    h.reads.length = 0
    h.server.b = [counted('👍', 4)]
    h.server.c = [counted('👍', 1), counted('🔥', 2)]
    store.setReactionCounts({ a: h.server.a, b: h.server.b, c: h.server.c, d: [counted('👍', 7)] })
    await settle()
    expect(h.reads).toEqual([['b', 'c']])
    expect(shown('b')).toEqual([['👍', 4, false]])
    expect(shown('c')).toEqual([['👍', 1, false], ['🔥', 2, false]])
    expect(shown('d')).toEqual([['👍', 7, false]])
  })
})

describe('a click on a counted reaction', () => {
  it('counts at once, keeps the other reactions and writes one toggle on a double click', async () => {
    const store = useReactionsStore()
    h.server.a = [counted('🔥', 4), counted('👍', 2)]
    store.setReactionCounts({ a: h.server.a })
    const first = store.toggleCountedReaction('a', '🔥')
    expect(shown('a')).toEqual([['🔥', 5, true], ['👍', 2, false]])
    const second = await store.toggleCountedReaction('a', '🔥')
    expect(second.success).toBe(false)
    expect((await first).success).toBe(true)
    expect(shown('a')).toEqual([['🔥', 5, true], ['👍', 2, false]])
    expect(h.toggles).toEqual([['a', '🔥']])
  })

  it('takes the viewer\'s reaction away', async () => {
    const store = useReactionsStore()
    h.server.a = [{ ...counted('🔥', 2, true), reactions: [{ reaction_id: 'r1', user_id: 'me' }, { reaction_id: 'r2', user_id: 'x' }] }]
    store.setReactionCounts({ a: [counted('🔥', 2, true)] })
    const done = store.toggleCountedReaction('a', '🔥')
    expect(shown('a')).toEqual([['🔥', 1, false]])
    await done
    expect(shown('a')).toEqual([['🔥', 1, false]])
  })

  it('goes back when the server refuses it', async () => {
    const store = useReactionsStore()
    h.refuse = true
    h.server.a = [counted('🔥', 4)]
    store.setReactionCounts({ a: h.server.a })
    expect((await store.toggleCountedReaction('a', '🔥')).success).toBe(false)
    expect(shown('a')).toEqual([['🔥', 4, false]])
    store.stopReactionCounts()
    expect(shown('a')).toEqual([['🔥', 4, false]])
  })
})
