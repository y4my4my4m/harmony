/**
 * A channel's reactions and poll votes reach channel-messages-<channel id> only. A view that shows
 * the channel's messages without the chat store's subscription holds that topic for both events;
 * holds of one channel share one subscription, and the last release leaves it. A topic already
 * subscribed is left to its subscription.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  configs: [] as any[],
  released: [] as string[],
  held: new Set<string>(),
  reaction: vi.fn(),
  poll: vi.fn(),
}))

vi.mock('@/services/RealtimeConnectionManager', () => ({
  realtimeConnectionManager: {
    hasSubscription: (name: string) => h.held.has(name),
    subscribeBroadcast: (config: any) => {
      h.configs.push(config)
      return () => { h.released.push(config.channelName) }
    },
  },
}))
vi.mock('@/stores/useReactions', () => ({ useReactionsStore: () => ({ countReactionEvent: () => {}, handleRealtimeUpdate: h.reaction, reactionsByMessage: new Map([['m1', []]]), isLoadingReactions: () => false }) }))
vi.mock('@/stores/useMessagePolls', () => ({ useMessagePollsStore: () => ({ applyRealtime: h.poll }) }))

import { holdReactionTopic } from '@/stores/shared/reactionTopic'

beforeEach(() => {
  h.configs.length = 0
  h.released.length = 0
  h.held.clear()
  h.reaction.mockReset()
  h.poll.mockReset()
})

describe('holdReactionTopic', () => {
  it('joins the channel topic for reaction_event and poll_event only, and hands both to their stores', () => {
    const release = holdReactionTopic('F')
    expect(h.configs.map((c) => c.channelName)).toEqual(['channel-messages-F'])
    expect(h.configs[0].broadcasts.map((b: any) => b.event)).toEqual(['reaction_event', 'poll_event'])
    expect(h.configs[0].private).not.toBe(false)

    const reaction = { type: 'reaction:insert', message_id: 'm1' }
    const poll = { type: 'poll:vote', poll_id: 'p1' }
    h.configs[0].broadcasts[0].handler(reaction)
    h.configs[0].broadcasts[1].handler(poll)
    expect(h.reaction).toHaveBeenCalledWith(reaction)
    expect(h.poll).toHaveBeenCalledWith(poll)
    release()
  })

  it('two holds of a channel share one subscription; the last release leaves it', () => {
    const first = holdReactionTopic('F')
    const second = holdReactionTopic('F')
    expect(h.configs).toHaveLength(1)

    first()
    first()
    expect(h.released).toEqual([])
    second()
    expect(h.released).toEqual(['channel-messages-F'])

    holdReactionTopic('F')()
    expect(h.configs).toHaveLength(2)
  })

  it('a topic already subscribed is left to that subscription', () => {
    h.held.add('channel-messages-T')
    const release = holdReactionTopic('T')
    expect(h.configs).toHaveLength(0)
    release()
    expect(h.released).toEqual([])
  })
})
