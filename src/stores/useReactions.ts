import { defineStore } from 'pinia'
import { computed, shallowReactive } from 'vue'
import { services } from '@/services'
import type { ReactionGroup, ReactionActor, Emoji } from '@/types'
import { useEmojiCacheStore } from '@/stores/useEmojiCache'
import { useProfileStore } from '@/stores/useProfile'
import { useUnifiedEmoji } from '@/services/unifiedEmojiService'
import { discordCustomEmojiUrlFromIdentifier, remoteReactionEmojiUrl } from '@/utils/emojiUtils'
import { createReactionEngine } from '@/stores/shared/reactionEngine'
import { isReactionLimitError, MESSAGE_REACTION_KINDS } from '@/utils/reactionLimits'
import { moderationRejectionFromError } from '@/services/AutoModService'
import { i18n } from '@/i18n'
import { useToast } from 'vue-toastification'
import { reactionGroupContent, reactionGroupKey } from '@/utils/reactionUsers'
import { sameReactionCounts } from '@/utils/reactionGroups'
import { debug } from '@/utils/debug'
import { getBridgedAuthor } from '@/utils/messageAuthor'

interface MessageReactionInput {
  emojiId: string
  emojiData?: Emoji
}

/** Identity a reaction is attributed to (current user, remote user, or bot). */
type ActorInput = Pick<ReactionActor, 'bot_id' | 'username' | 'display_name' | 'avatar_url' | 'metadata'> & {
  id?: string | null
}

const isUuid = (str: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str)

const bridgedKey = (actor: ActorInput): string => {
  const author = getBridgedAuthor(actor)
  return author?.id ? `${author.platform}:${author.id}` : ''
}
const actorKey = (actor: ActorInput): string =>
  bridgedKey(actor) || actor.id || actor.bot_id || ''

const reactionKey = (r: ReactionActor): string =>
  bridgedKey(r) || r.user_id || r.bot_id || r.reaction_id || ''

// A pill fetched from the server carries a non-uuid content in emoji_id (a Discord
// identifier with an image); one built from realtime carries it in emoji.content.
function matchesEmoji(group: ReactionGroup, emojiId: string): boolean {
  if (isUuid(emojiId)) return group.emoji_id === emojiId
  if (group.emoji_id && isUuid(group.emoji_id)) return false
  return group.emoji_id === emojiId || reactionGroupContent(group) === emojiId
}

/** The chip a picked emoji id toggles. */
export const matchesMessageReactionGroup = matchesEmoji

function makeReactionEntry(actor: ActorInput, reactionId?: string): ReactionActor {
  return {
    reaction_id: reactionId || `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    user_id: actor.id ?? undefined,
    bot_id: actor.bot_id ?? undefined,
    username: actor.username,
    display_name: actor.display_name,
    avatar_url: actor.avatar_url,
    metadata: actor.metadata,
  }
}

function resolveEmojiForGroup(emojiId: string, providedEmojiData?: Emoji): Emoji {
  // Custom emoji are keyed by emoji_id, so the display name doesn't affect
  // matching. Use the caller's data, backfilling the url from cache so the chip
  // image renders instantly even when the caller (e.g. a frequent pick) omits it.
  if (isUuid(emojiId)) {
    const cached = useEmojiCacheStore().getEmojiById(emojiId)
    if (providedEmojiData) {
      return providedEmojiData.url || !cached ? providedEmojiData : { ...providedEmojiData, url: cached.url }
    }
    return cached ?? ({ id: emojiId, name: 'unknown', url: '', server_id: '', uploader: '', usage_count: 0 } as Emoji)
  }

  // Bridged Discord custom emoji (discord:name:id): rebuild the permanent CDN
  // url so the chip renders as an image instead of being (mis)resolved to a
  // unicode/twemoji glyph derived from the identifier's codepoints.
  const discordEmojiUrl = discordCustomEmojiUrlFromIdentifier(emojiId)
  if (discordEmojiUrl) {
    return {
      id: emojiId,
      name: providedEmojiData?.name || emojiId,
      content: emojiId,
      url: providedEmojiData?.url || discordEmojiUrl,
      is_native: false,
      server_id: '',
      uploader: '',
      usage_count: 0,
    } as Emoji
  }

  // Unicode/shortcode: the server stores the raw id in custom_emoji_content and
  // echoes it as both emoji.name and emoji.content. The optimistic group must
  // match that (not the display name like "thumbs up") so matchesEmoji/groupKey
  // stay stable through reconcile - otherwise the chip can't toggle off and
  // jumps position when the server row arrives.
  const resolved = useUnifiedEmoji().resolveEmoji(emojiId)
  return {
    id: emojiId,
    name: emojiId,
    content: emojiId,
    url: providedEmojiData?.url || (resolved.display.type === 'svg' ? resolved.display.content : ''),
    native: resolved.unicode,
    unicode: resolved.unicode,
    // A default emoji; its url is the pack's image, not a custom upload.
    is_native: true,
    server_id: '',
    uploader: '',
    usage_count: 0,
  } as Emoji
}

function buildOptimisticGroups(
  base: ReactionGroup[],
  emojiId: string,
  actor: ActorInput,
  operation: 'add' | 'remove',
  isCurrentUser: boolean,
  providedEmojiData?: Emoji,
  reactionId?: string,
): ReactionGroup[] {
  const result = JSON.parse(JSON.stringify(base)) as ReactionGroup[]
  const index = result.findIndex(g => matchesEmoji(g, emojiId))
  const key = actorKey(actor)

  if (operation === 'remove') {
    if (index >= 0) {
      const group = result[index]
      const reactions = group.reactions ?? []
      const remaining = reactions.filter(r => reactionKey(r) !== key)
      // realtime.send() bypasses broadcast.self, so the actor also receives his
      // own delete. Decrement only when the entry was still there.
      if (remaining.length < reactions.length) {
        group.reactions = remaining
        group.count = Math.max(0, (group.count || 1) - 1)
        if (isCurrentUser) group.current_user_reacted = false
        if (group.count === 0) result.splice(index, 1)
      }
    }
    return result
  }

  if (index >= 0) {
    const group = result[index]
    group.reactions = group.reactions ?? []
    if (!group.reactions.some(r => reactionKey(r) === key)) {
      group.reactions.push(makeReactionEntry(actor, reactionId))
      group.count = (group.count || 0) + 1
      if (isCurrentUser) group.current_user_reacted = true
    }
    return result
  }

  result.push({
    emoji_id: isUuid(emojiId) ? emojiId : null,
    emoji: resolveEmojiForGroup(emojiId, providedEmojiData),
    count: 1,
    current_user_reacted: isCurrentUser,
    reactions: [makeReactionEntry(actor, reactionId)],
  })
  return result
}

interface ReactionEvent {
  emojiId: string
  operation: 'add' | 'remove'
  /** Written by the viewer, in this session or another. */
  mine: boolean
  bridged: boolean
  emojiData?: Emoji
  metadata?: ReactionActor['metadata']
}

/** A reaction_event broadcast (broadcast_message_reaction_event); null without an emoji or an actor. */
function readReactionEvent(payload: any): ReactionEvent | null {
  const emojiId: string | undefined = payload?.emoji_id || payload?.custom_emoji_content
  if (!emojiId || !(payload?.user_id || payload?.bot_id)) return null
  const metadata = payload.metadata ?? undefined
  const bridged = !!getBridgedAuthor({ metadata })
  // Custom (server) emoji carry name/url in the payload so a brand-new chip
  // renders even when this client hasn't cached the emoji. A row without an emoji_id
  // takes its image from metadata.remote_emoji_url, Discord's CDN only.
  const remoteUrl = payload.emoji_id
    ? null
    : remoteReactionEmojiUrl(emojiId, payload.emoji_url ?? metadata?.remote_emoji_url)
  return {
    emojiId,
    operation: payload.op === 'DELETE' || payload.type === 'reaction:delete' ? 'remove' : 'add',
    mine: !bridged && !!payload.user_id && payload.user_id === (useProfileStore().profileId || ''),
    bridged,
    metadata,
    emojiData: payload.emoji_id
      ? ({ id: payload.emoji_id, name: payload.emoji_name, url: payload.emoji_url } as Emoji)
      : remoteUrl
        ? ({ id: emojiId, name: payload.emoji_name || emojiId, url: remoteUrl } as Emoji)
        : undefined,
  }
}

/**
 * Counts without reactors after one reaction. The viewer's own changes a count once, however often
 * it is applied: at the click, and again from the broadcast, which reaches its sender too.
 */
function changeCount(base: ReactionGroup[], event: Pick<ReactionEvent, 'emojiId' | 'operation' | 'mine' | 'emojiData'>): ReactionGroup[] {
  const index = base.findIndex((group) => matchesEmoji(group, event.emojiId))
  const held = index >= 0 ? base[index] : null
  if (event.operation === 'remove') {
    if (!held || (event.mine && !held.current_user_reacted)) return base
    if (held.count <= 1) return base.filter((group) => group !== held)
    return base.map((group) => group !== held ? group : {
      ...group, count: group.count - 1, current_user_reacted: event.mine ? false : group.current_user_reacted,
    })
  }
  if (!held) {
    return [...base, {
      emoji_id: isUuid(event.emojiId) ? event.emojiId : null,
      emoji: resolveEmojiForGroup(event.emojiId, event.emojiData),
      count: 1,
      current_user_reacted: event.mine,
      reactions: [],
    }]
  }
  if (event.mine && held.current_user_reacted) return base
  return base.map((group) => group !== held ? group : {
    ...group, count: group.count + 1, current_user_reacted: event.mine || group.current_user_reacted,
  })
}

export const useReactionsStore = defineStore('reactions', () => {
  const engine = createReactionEngine<ReactionGroup, MessageReactionInput>({
    async fetchBatch(messageIds) {
      if (messageIds.length === 1) {
        const groups = await services.messages.getMessageReactions(messageIds[0])
        return { [messageIds[0]]: groups as unknown as ReactionGroup[] }
      }
      return await services.messages.getBatchMessageReactions(messageIds) as unknown as Record<string, ReactionGroup[]>
    },
    async toggleOnServer(messageId, emoji) {
      await services.messages.toggleReaction(messageId, emoji.emojiId)
    },
    applyOptimistic(base, emoji, operation) {
      const actorId = useProfileStore().profileId || ''
      return buildOptimisticGroups(base, emoji.emojiId, { id: actorId }, operation, true, emoji.emojiData)
    },
    applyRealtimeDelta(base, payload) {
      const event = readReactionEvent(payload)
      if (!event) return null
      return buildOptimisticGroups(
        base,
        event.emojiId,
        {
          id: payload.user_id,
          bot_id: payload.bot_id,
          username: payload.username,
          display_name: payload.display_name,
          avatar_url: payload.avatar_url,
          metadata: event.metadata,
        },
        event.operation,
        event.mine,
        event.emojiData,
        event.bridged ? payload.reaction_id : undefined,
      )
    },
    matchesEmoji: (group, emoji) => matchesEmoji(group, emoji.emojiId),
    hasReacted: (group) => group.current_user_reacted ?? false,
    groupKey: (g) => reactionGroupKey(g),
    emojiKey: (emoji) => emoji.emojiId,
    entityIdFromRealtime: (payload) => payload?.message_id || payload?.new?.message_id || payload?.old?.message_id,
    realtimeReconcileDelayMs: 400,
  })

  const hasUserReacted = computed(() =>
    (messageId: string, emojiId: string, _userId?: string): boolean =>
      engine.hasUserReacted.value(messageId, { emojiId }))

  const toggleReaction = async (messageId: string, emojiId: string, _userId?: string, emojiData?: Emoji) => {
    const result = await engine.toggle(messageId, { emojiId, emojiData })
    const rejection = result.success ? null : moderationRejectionFromError({ message: result.reason })
    // check_message_emoji_reaction_limit refused a 21st emoji.
    if (!result.success && isReactionLimitError(result.reason)) {
      useToast().info(i18n.global.t('emoji.messageReactionLimit', { count: MESSAGE_REACTION_KINDS }))
    } else if (rejection) {
      // enforce_reaction_add_permission: the reactor is timed out in the server.
      // antispam_write_guard: account_reactions_per_minute.
      useToast().info(rejection.message)
    } else if (!result.success && result.reason?.includes('Missing permission: ADD_REACTIONS')) {
      // enforce_reaction_add_permission: a new emoji without ADD_REACTIONS in the channel.
      useToast().info(i18n.global.t('emoji.reactionNotAllowed'))
    } else if (!result.success && result.reason?.includes('Missing permission: USE_EXTERNAL_EMOJIS')) {
      // enforce_reaction_external_emoji: another server's emoji without USE_EXTERNAL_EMOJIS.
      useToast().info(i18n.global.t('emoji.externalNotAllowed'))
    } else if (!result.success && result.reason?.includes('REACTION_EMOJI')) {
      // check_reaction_emoji: no emoji, or a removed one.
      useToast().info(i18n.global.t('emoji.reactionNotEmoji'))
    }
    return result
  }

  // Counts per emoji without reactors, of messages a list shows without opening them (the first
  // message of each forum post): from the list read, then from every reaction_event of the topic
  // held. A message posted since is counted from its events alone. Kept while a list shows them.
  const counts = shallowReactive(new Map<string, ReactionGroup[]>())
  let counting = false
  const togglingCounts = new Set<string>()
  function startReactionCounts(): void {
    counts.clear()
    counting = true
  }
  function stopReactionCounts(): void {
    counts.clear()
    counting = false
  }

  /** The message's reactions when this client read them, else their counts. */
  const countedReactions = (messageId: string | null | undefined): ReactionGroup[] => {
    if (!messageId) return []
    return engine.reactionsByEntity.has(messageId)
      ? engine.getReactions.value(messageId)
      : counts.get(messageId) ?? []
  }

  /** Counts of a list read. Reactions read earlier that say otherwise are read again, in one call. */
  function setReactionCounts(data: Record<string, ReactionGroup[]>): void {
    const outdated: string[] = []
    for (const [messageId, groups] of Object.entries(data)) {
      counts.set(messageId, groups)
      const read = engine.reactionsByEntity.get(messageId)
      if (read && !sameReactionCounts(read, groups)) outdated.push(messageId)
    }
    if (outdated.length) {
      engine.fetchMultiple(outdated, true).catch((error) => debug.warn('Failed to read reactions again:', error))
    }
  }

  function countReactionEvent(payload: any): void {
    if (!counting || !payload?.message_id) return
    const event = readReactionEvent(payload)
    if (!event) return
    const base = counts.get(payload.message_id) ?? []
    const changed = changeCount(base, event)
    if (changed !== base) counts.set(payload.message_id, changed)
  }

  /**
   * toggleReaction for a message known by its counts. The count changes at once; the reactions are
   * read before the write, so the engine toggles on what the message has.
   */
  async function toggleCountedReaction(messageId: string, emojiId: string, emojiData?: Emoji) {
    if (togglingCounts.has(messageId)) return { success: false, reason: 'duplicate_request' }
    if (engine.reactionsByEntity.has(messageId)) return toggleReaction(messageId, emojiId, undefined, emojiData)
    togglingCounts.add(messageId)
    const before = counts.get(messageId) ?? []
    const reacted = !!before.find((group) => matchesEmoji(group, emojiId))?.current_user_reacted
    const change = { emojiId, mine: true, emojiData }
    counts.set(messageId, changeCount(before, { ...change, operation: reacted ? 'remove' : 'add' }))
    await engine.fetch(messageId).catch((error) => debug.warn('Failed to read reactions:', error))
    const result = await toggleReaction(messageId, emojiId, undefined, emojiData)
    togglingCounts.delete(messageId)
    if (!result.success) {
      counts.set(messageId, changeCount(counts.get(messageId) ?? [], { ...change, operation: reacted ? 'add' : 'remove' }))
    }
    return result
  }

  return {
    reactionsByMessage: engine.reactionsByEntity,
    getMessageReactions: engine.getReactions,
    isLoadingReactions: engine.isLoadingReactions,
    hasUserReacted,

    fetchMessageReactions: (messageId: string, force = false) => engine.fetch(messageId, force),
    fetchMultipleMessageReactions: (messageIds: string[], force = false) => engine.fetchMultiple(messageIds, force),

    toggleReaction,

    countedReactions,
    setReactionCounts,
    countReactionEvent,
    toggleCountedReaction,
    startReactionCounts,
    stopReactionCounts,

    handleRealtimeUpdate: engine.handleRealtimeUpdate,
    clearOptimisticState: engine.clearOptimisticState,
    bulkSetReactions: engine.bulkSet,
    $dispose: () => {
      stopReactionCounts()
      engine.dispose()
    },
  }
})

/** A message this client inserted a moment ago has no reactions; its row skips the reaction read. */
export function seedNoReactions(messageId: string | null | undefined): void {
  if (!messageId) return
  const store = useReactionsStore()
  if (store.getMessageReactions(messageId).length === 0) store.bulkSetReactions({ [messageId]: [] })
}
