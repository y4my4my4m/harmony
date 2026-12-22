// broadcast_message_reaction_event and broadcast_message_poll_event send to
// channel-messages-<channel_id> only; a thread reply and a forum post's message carry the id of
// their channel.

import { realtimeConnectionManager } from '@/services/RealtimeConnectionManager'
import { useReactionsStore } from '@/stores/useReactions'
import { useMessagePollsStore } from '@/stores/useMessagePolls'

/**
 * Counts the reaction for the lists that show counts, and applies it to a message this client
 * holds: one whose reactions were read, an empty answer included, or are being read. The others are
 * read with their post.
 */
function applyHeldReaction(payload: { message_id?: string }): void {
  const reactions = useReactionsStore()
  const id = payload?.message_id
  reactions.countReactionEvent(payload)
  if (!id || !(reactions.reactionsByMessage.has(id) || reactions.isLoadingReactions(id))) return
  void reactions.handleRealtimeUpdate(payload)
}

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
            { event: 'reaction_event', handler: applyHeldReaction },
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
