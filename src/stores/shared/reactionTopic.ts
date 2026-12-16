// broadcast_message_reaction_event and broadcast_message_poll_event send to
// channel-messages-<channel_id> only; a thread reply and a forum post's message carry the id of
// their channel.

import { realtimeConnectionManager } from '@/services/RealtimeConnectionManager'
import { useReactionsStore } from '@/stores/useReactions'
import { useMessagePollsStore } from '@/stores/useMessagePolls'

const holds = new Map<string, { count: number; leave: (() => void) | null }>()

/**
 * Holds a channel's message topic for reaction_event and poll_event, for a view that shows messages
 * of the channel without the chat store's subscription of it (a forum's posts, a thread's full
 * view). A topic already subscribed is left to that subscription. The returned function releases
 * the hold; the last release leaves the topic.
 */
export function holdReactionTopic(channelId: string): () => void {
  let hold = holds.get(channelId)
  if (!hold) {
    const channelName = `channel-messages-${channelId}`
    hold = {
      count: 0,
      leave: realtimeConnectionManager.hasSubscription(channelName)
        ? null
        : realtimeConnectionManager.subscribeBroadcast({
          channelName,
          broadcasts: [
            { event: 'reaction_event', handler: (payload) => void useReactionsStore().handleRealtimeUpdate(payload) },
            { event: 'poll_event', handler: (payload) => useMessagePollsStore().applyRealtime(payload) },
          ],
        }),
    }
    holds.set(channelId, hold)
  }
  hold.count++
  let released = false
  return () => {
    if (released) return
    released = true
    const current = holds.get(channelId)
    if (!current || --current.count > 0) return
    holds.delete(channelId)
    current.leave?.()
  }
}
