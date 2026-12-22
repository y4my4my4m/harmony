import type { ReactionActor, ReactionGroup } from '@/types'
import { discordCustomEmojiUrlFromIdentifier, isPurgedEmojiReaction, remoteReactionEmojiUrl } from '@/utils/emojiUtils'
import { reactionGroupKey } from '@/utils/reactionUsers'

/**
 * One emoji of a message, as get_batch_message_reactions, get_message_page.reactions and the
 * starter.reactions of list_forum_posts give it. The last carries no reactors (`users`):
 * `emoji_removed` stands for their metadata.
 */
export interface ReactionRow {
  emoji_id?: string | null
  emoji_name?: string | null
  emoji_url?: string | null
  custom_emoji_content?: string | null
  reaction_count?: number | null
  current_user_reacted?: boolean | null
  users?: unknown
  emoji_removed?: boolean | null
}

export function reactionGroupOf(row: ReactionRow): ReactionGroup {
  // Without an emoji_id emoji_url is metadata.remote_emoji_url, kept on Discord's CDN.
  // Nativeness follows the url, not the presence of emoji_id.
  const url = row.emoji_id
    ? row.emoji_url || discordCustomEmojiUrlFromIdentifier(row.custom_emoji_content) || ''
    : remoteReactionEmojiUrl(row.custom_emoji_content, row.emoji_url) || ''
  const removed = !row.emoji_id
    && (row.emoji_removed === true || isPurgedEmojiReaction(row.custom_emoji_content, row.users))
  return {
    emoji_id: row.emoji_id || null,
    emoji: {
      id: row.emoji_id || row.custom_emoji_content,
      name: row.emoji_name || row.custom_emoji_content || 'unknown',
      url,
      content: row.custom_emoji_content,
      is_native: !url,
      ...(removed ? { removed } : {}),
    } as unknown as ReactionGroup['emoji'],
    count: row.reaction_count || 0,
    current_user_reacted: row.current_user_reacted === true,
    reactions: Array.isArray(row.users) ? row.users as ReactionActor[] : [],
  }
}

/** The same emoji with the same counts, in any order. */
export function sameReactionCounts(a: readonly ReactionGroup[], b: readonly ReactionGroup[]): boolean {
  if (a.length !== b.length) return false
  const counts = new Map(a.map((group) => [reactionGroupKey(group), group]))
  return b.every((group) => {
    const other = counts.get(reactionGroupKey(group))
    return !!other && other.count === group.count && !!other.current_user_reacted === !!group.current_user_reacted
  })
}

/**
 * The reaction a forum post's card shows: the most used one on its first message; on a tie the
 * forum's default, then the one added first. Without any, the default at a count of 0. An emoji an
 * admin purged has no image and is passed over.
 */
export function cardReaction(groups: readonly ReactionGroup[], fallback: ReactionGroup | null): ReactionGroup | null {
  const defaultKey = fallback ? reactionGroupKey(fallback) : null
  let top: ReactionGroup | null = null
  for (const group of groups) {
    if (group.count <= 0 || (group.emoji as { removed?: boolean } | undefined)?.removed) continue
    if (!top || group.count > top.count || (group.count === top.count && reactionGroupKey(group) === defaultKey)) top = group
  }
  return top ?? fallback
}
