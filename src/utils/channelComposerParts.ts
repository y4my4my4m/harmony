import { parseContentToMessageParts, resolveEmojisData, resolveMentionsUserData, resolveRoleMentionsData } from '@/utils/unifiedContentProcessing'
import { buildChatParseOptions, resolveChatMassMentions } from '@/utils/chatParseOptions'
import type { MessagePart } from '@/types'

/**
 * Message parts of composer text in a server channel, a thread or a forum post: mentions,
 * role mentions, emoji and @everyone/@here as the channel composer (ChatComponent) parses them.
 */
export async function channelComposerParts(
  input: string,
  target: { serverId?: string | null; channelId?: string | null },
): Promise<MessagePart[]> {
  const serverId = target.serverId ?? undefined
  const channelId = target.channelId ?? undefined
  const [userDataMap, emojiDataMap, roleDataMap, massMentions] = await Promise.all([
    resolveMentionsUserData(input),
    resolveEmojisData(input),
    resolveRoleMentionsData(input, serverId),
    resolveChatMassMentions(input, serverId, channelId),
  ])
  return parseContentToMessageParts(
    input, userDataMap, emojiDataMap, {}, roleDataMap, { ...buildChatParseOptions(false), massMentions })
}
