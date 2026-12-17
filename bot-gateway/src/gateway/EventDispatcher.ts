import { config, supabase } from '../config/supabase.js'
import type { WebSocketGateway } from './WebSocketGateway.js'
import { TTLCache } from '../utils/TTLCache.js'
import { OutgoingWebhookRoutes, OUTGOING_WEBHOOK_REFRESH_MS } from './outgoingWebhooks.js'
import { withSignedMessageMedia } from '../utils/messageMedia.js'
import { absoluteAvatarUrl } from '../utils/avatarUrl.js'
import { upstream } from '../utils/upstreamBackoff.js'
import { archivedForInactivity, loadForums } from '../utils/forums.js'
import { type FeedFailure, type RepeatedSince, StampFeed, timestampMicros } from './stampFeed.js'
import { bridgedMessageAuthor } from '../bridge/bridgeAuthors.js'
import { bridgeMappingOf } from '../bridge/bridgeMapping.js'
import {
  type ConsentSource,
  bridgeReaders,
  consentSubjects,
  consentingReaders,
  WITHHELD_THREAD_NAME,
  namedThreadId,
  threadNameSubjects,
  threadNameWithheldAmong,
  threadNameWithheldFrom,
  withoutThreadName,
} from '../bridge/memberConsent.js'
import { absoluteEmojiUrl, isAnimatedEmojiUrl, isDiscordCdnUrl } from '../utils/emojiUrl.js'
import {
  type EveryoneLayer,
  type InstallRow,
  botCanReadChannel,
  botReadsHistory,
  loadEveryoneLayer,
} from '../auth/botPermissions.js'

// Cached bot_server_permissions row, every column: see loadInstall().
type BotPermissionRow = InstallRow & { bot_id: string }

// A reactions row as MESSAGE_REACTION_ADD and MESSAGE_REACTION_REMOVE describe it.
interface ReactionRow {
  id: string
  message_id: string
  channel_id: string | null
  user_id?: string | null
  bot_id?: string | null
  emoji_id?: string | null
  custom_emoji_content?: string | null
  metadata?: Record<string, unknown> | null
}

const REACTION_COLUMNS = 'id, message_id, channel_id, user_id, bot_id, emoji_id, custom_emoji_content, metadata, created_at'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// role_mention roleId of @here (db_schema/migrations/20261011600001_here_mention.sql).
const HERE_ROLE_ID = 'here'

// A server's install rows as one comparable string; column and row order are not significant.
function installsFingerprint(rows: BotPermissionRow[]): string {
  return JSON.stringify(
    rows
      .map(row => JSON.stringify(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))))
      .sort(),
  )
}

function reactionRow(r: ReactionRow): ReactionRow {
  return {
    id: r.id,
    message_id: r.message_id,
    channel_id: r.channel_id,
    user_id: r.user_id ?? null,
    bot_id: r.bot_id ?? null,
    emoji_id: r.emoji_id ?? null,
    custom_emoji_content: r.custom_emoji_content ?? null,
    metadata: r.metadata ?? null,
  }
}

// Without these caches each handled message costs two extra DB
// queries (channel → server, then server → bot permissions), across three
// handlers (create/update/delete), on top of the polling baseline.
//
// channel.server_id changes only through admin moves between servers, so the
// 1 hour TTL keeps the cache warm for the life of the gateway.
//
// bot_server_permissions changes when a server owner installs, edits or removes
// a bot. The web client writes it directly, so no change reaches this process:
// refreshBotPermissions re-reads every cached server each
// BOT_PERMISSIONS_REFRESH_MS and drops entries that differ, which bounds how
// long a removed or narrowed install keeps receiving events. The TTL bounds the
// refreshed set to servers with recent traffic.
const CHANNEL_TO_SERVER_TTL_MS = 60 * 60 * 1000
const CHANNEL_TO_SERVER_MAX = 10_000
const BOT_PERMISSIONS_TTL_MS = 5 * 60 * 1000
const BOT_PERMISSIONS_MAX = 1_000
const BOT_PERMISSIONS_REFRESH_MS = 10 * 1000
// server_id values per refresh query; 100 UUIDs keep the PostgREST URL near 4 KB.
const BOT_PERMISSIONS_REFRESH_BATCH = 100
// @everyone's channel layer decides whether a bot sees a channel. A channel hidden from
// @everyone stops reaching bots within this bound.
const CHANNEL_LAYER_TTL_MS = 10 * 1000
const CHANNEL_LAYER_MAX = 10_000
// user_servers.nickname per server and user. A nickname change reaches message events within
// this bound.
const NICKNAME_TTL_MS = 60 * 1000
const NICKNAME_MAX = 20_000
// channel_message_changes (migration 20261009000001): edited and soft-deleted channel messages
// ordered by (updated_at, id). updated_at moves only on a content change or a soft delete.
const CHANGE_PAGE = 500
const CHANGE_PAGES_PER_TICK = 10
// updated_at is stamped at transaction start and visible at commit, so a row can appear behind
// the cursor. Each tick re-reads this far behind it; changeSeen drops the repeats.
const CHANGE_OVERLAP_MS = 30_000
const CHANGE_SEEN_MAX = 50_000
// Ids already sent MESSAGE_DELETE, soft or hard.
const DELETED_MAX = 10_000
const DELETED_TTL_MS = 24 * 60 * 60 * 1000
// server_member_changes ids re-read behind the cursor: joins and leaves committing out of id order.
const MEMBER_ID_OVERLAP = 50
const MODERATION_PAGE = 200
const MODERATION_PAGES_PER_TICK = 10
const NIL_UUID = '00000000-0000-0000-0000-000000000000'

interface FeedPosition {
  at: string
  id: string
}

export { timestampMicros }

// A page's ids go into one PostgREST `in` filter (discordThreadPairs, loadForums): 50 uuids are
// 1.9 KB of URL. The journey stack (nginx before PostgREST 14.18) answers 200 for 3.6 KB (95
// uuids), 502 for 3.8 KB (100) and 414 for 7.9 KB (200). 2,000 rows a tick.
const STAMP_FEED_PAGES = { page: 50, pagesPerTick: 40 }

/** A threads row as thread_state_changes answers it (20261203200001_forum_bridge_feed.sql). */
interface ThreadStateRow extends Record<string, unknown> {
  id: string
  channel_id: string
  parent_message_id: string | null
  created_by: string | null
  name: string
  archived: boolean | null
  locked: boolean | null
  created_at: string
  applied_tags: string[] | null
  pinned: boolean | null
  state_changed_at: string
  auto_archived: boolean | null
  auto_archive_duration: number | null
}

interface ForumStampRow extends Record<string, unknown> {
  channel_id: string
  updated_at: string
}

export class EventDispatcher {
  private subscriptions: any[] = []
  private pollingInterval: NodeJS.Timeout | null = null
  private editPollingInterval: NodeJS.Timeout | null = null
  private reactionPollingInterval: NodeJS.Timeout | null = null
  private permissionRefreshInterval: NodeJS.Timeout | null = null
  private webhookRefreshInterval: NodeJS.Timeout | null = null
  private memberPollingInterval: NodeJS.Timeout | null = null
  private moderationPollingInterval: NodeJS.Timeout | null = null
  private threadPollingInterval: NodeJS.Timeout | null = null
  private forumPollingInterval: NodeJS.Timeout | null = null
  private pollsInFlight = new Set<string>()
  // A thread's name, archive, lock, pin or tags (THREAD_UPDATE), and a forum's settings or tags
  // (FORUM_UPDATE). Both resume where this gateway's stopped, or start at the change feed's
  // database clock.
  private threadFeed = new StampFeed<ThreadStateRow>({
    name: 'THREAD_UPDATE', rpc: 'thread_state_changes', column: 'state_changed_at', key: 'id',
    gateway: config.gatewayId, ...STAMP_FEED_PAGES,
  })
  private forumFeed = new StampFeed<ForumStampRow>({
    name: 'FORUM_UPDATE', rpc: 'forum_setting_changes', column: 'updated_at', key: 'channel_id',
    gateway: config.gatewayId, ...STAMP_FEED_PAGES,
  })
  // Highest server_member_changes.id handled; null until read at start. Ids are taken at insert
  // and seen at commit, so each read goes MEMBER_ID_OVERLAP behind it; memberSeen holds the ids
  // handled inside that window and is pruned as the window moves, not by age: a row stays in the
  // window for as long as fewer than MEMBER_ID_OVERLAP newer rows exist.
  private memberCursor: number | null = null
  // Rows at or below the start position predate this process and are not sent.
  private memberFloor = 0
  private memberSeen = new Set<number>()
  // server_membership_events: created_at of the newest handled row, and the ids handled inside the
  // 5 s re-read window with their created_at (ms), pruned as the window moves.
  private moderationCursor = new Date()
  private moderationSeen = new Map<string, number>()
  private lastProcessedTimestamp: Date = new Date()
  private lastReactionTimestamp: Date = new Date()
  private processedMessageIds: Set<string> = new Set()

  // Highest (updated_at, id) handled from channel_message_changes; null until the database
  // clock is read. Rows stamped at or before changeFloorMicros predate start and are not sent.
  private changeCursor: FeedPosition | null = null
  private changeFloorMicros = 0
  // Keyset position of a drain cut short by CHANGE_PAGES_PER_TICK or an error.
  private changeResume: FeedPosition | null = null
  // id -> updated_at last handled, for rows inside the overlap window.
  private changeSeen = new Map<string, string>()
  private deletedIds = new TTLCache<string, true>(DELETED_MAX, DELETED_TTL_MS)

  // Reactions are hard-deleted. Removals are detected by diffing a window of
  // known reaction IDs against what exists.
  // The row is kept so a removal describes the reaction as its add did.
  private knownReactionIds: Set<string> = new Set()
  private reactionContext: Map<string, ReactionRow> = new Map()
  // emoji_id -> custom emoji name and url. Read-mostly.
  private emojiCache = new TTLCache<string, { name: string | null; url: string | null }>(5_000, 30 * 60 * 1000)

  // Read-mostly lookup caches; see CHANNEL_TO_SERVER_TTL_MS above. Null is
  // cached as well, so deleted or inaccessible channels are not re-queried.
  private channelToServerCache = new TTLCache<string, string | null>(
    CHANNEL_TO_SERVER_MAX,
    CHANNEL_TO_SERVER_TTL_MS,
  )
  private botPermissionsCache = new TTLCache<string, BotPermissionRow[]>(
    BOT_PERMISSIONS_MAX,
    BOT_PERMISSIONS_TTL_MS,
  )
  private channelLayerCache = new TTLCache<string, EveryoneLayer>(
    CHANNEL_LAYER_MAX,
    CHANNEL_LAYER_TTL_MS,
  )
  // Author (user or bot) lookup cache. Username/display_name/avatar are
  // read-mostly; 10 minutes of staleness costs nothing for event dispatch and
  // saves one DB roundtrip per message.
  private authorCache = new TTLCache<string, {
    id: string
    username: string
    display_name: string
    avatar_url: string | null
    isBot: boolean
  } | null>(5_000, 10 * 60 * 1000)
  // Key `${server_id}:${user_id}`; null is cached for an author without a nickname.
  private nicknameCache = new TTLCache<string, string | null>(NICKNAME_MAX, NICKNAME_TTL_MS)
  
  constructor(private gateway: WebSocketGateway, private webhooks = new OutgoingWebhookRoutes()) {}
  
  async start() {
    console.log('Starting Event Dispatcher...')
    
    await this.initializeChangeFeed()
    await this.initializeKnownReactions()
    await this.initializeMemberFeed()
    await this.webhooks.refresh()
    
    // Polling for all events; more reliable than Realtime.
    this.startPolling()
    
    console.log('Event Dispatcher started with polling mode (creates, edits, deletes, reactions)')
  }
  
  /** Starts the change feed at the database clock: nothing earlier is dispatched. */
  private async initializeChangeFeed(): Promise<boolean> {
    const { data, error } = await supabase.rpc('channel_message_changes', {
      p_after_at: null,
      p_after_id: null,
      p_limit: 1,
    })
    if (error || typeof data?.now !== 'string') {
      console.error('channel_message_changes: no database clock; edits and deletes wait:', error?.message)
      return false
    }
    this.changeCursor = { at: data.now, id: NIL_UUID }
    this.changeFloorMicros = timestampMicros(data.now)
    await Promise.all([this.threadFeed.resume(data.now), this.forumFeed.resume(data.now)])
    return true
  }

  private startPolling() {
    console.log('Starting polling mode for all message events...')
    
    this.pollingInterval = this.schedulePoll('messages', 1000, () => this.pollMessages())

    this.editPollingInterval = this.schedulePoll('edits', 2000, () => this.pollMessageChanges())

    // Reaction polling feeds MESSAGE_REACTION_ADD / MESSAGE_REACTION_REMOVE to
    // bots and the Discord bridge.
    this.reactionPollingInterval = this.schedulePoll('reactions', 2000, () => this.pollReactions())

    this.permissionRefreshInterval = this.schedulePoll(
      'permissions',
      BOT_PERMISSIONS_REFRESH_MS,
      () => this.refreshBotPermissions(),
    )

    this.memberPollingInterval = this.schedulePoll('members', 2000, () => this.pollMemberChanges())
    this.moderationPollingInterval = this.schedulePoll('moderation', 2000, () => this.pollModerationEvents())
    this.threadPollingInterval = this.schedulePoll('threads', 2000, () => this.pollThreadChanges())
    this.forumPollingInterval = this.schedulePoll('forums', 2000, () => this.pollForumChanges())
    this.webhookRefreshInterval = this.schedulePoll('webhook-routes', OUTGOING_WEBHOOK_REFRESH_MS, () => this.webhooks.refresh())
  }

  /**
   * Sends an event to its reading bots' connections and queues it for the webhooks taking it. The
   * readers in `reduced` get its `d` instead. With `since` (StampFeed), only the connections opened
   * since get it, and no webhook.
   */
  private async dispatch(
    type: string,
    serverId: string,
    channelId: string | null,
    botIds: string[],
    d: Record<string, unknown>,
    reduced: { readers: ReadonlySet<string>; d: Record<string, unknown> } | null = null,
    since?: number,
  ) {
    const full = reduced ? botIds.filter(id => !reduced.readers.has(id)) : botIds
    if (full.length > 0) this.gateway.sendToMultipleBots(full, { op: 0, t: type, d }, since)
    if (since !== undefined) return
    await this.webhooks.enqueue(type, serverId, channelId, full, d)
    if (!reduced || full.length === botIds.length) return
    const rest = botIds.filter(id => reduced.readers.has(id))
    this.gateway.sendToMultipleBots(rest, { op: 0, t: type, d: reduced.d })
    await this.webhooks.enqueue(type, serverId, channelId, rest, reduced.d, true)
  }

  /** Of `readers`, those a thread_created notice reaches without its thread's name; none for any other row. */
  private async threadNameWithheld(message: ConsentSource, readers: string[], serverId: string, channelId: string): Promise<ReadonlySet<string>> {
    const threadId = namedThreadId(message)
    if (threadId === null) return new Set()
    return (await threadNameWithheldFrom(readers, serverId, channelId, [threadId])).get(threadId)!
  }

  /** MESSAGE_CREATE or MESSAGE_UPDATE of a row, to `botIds`. */
  private async dispatchMessage(type: 'MESSAGE_CREATE' | 'MESSAGE_UPDATE', message: any, serverId: string, botIds: string[]) {
    const d = await this.formatMessage(message, serverId)
    const withheld = await this.threadNameWithheld(message, botIds, serverId, message.channel_id)
    await this.dispatch(type, serverId, message.channel_id, botIds, d,
      withheld.size > 0 ? { readers: withheld, d: { ...d, metadata: withoutThreadName(message).metadata } } : null)
  }

  // Members and moderation

  /** Starts the member feed after its newest row: nothing earlier is dispatched. */
  private async initializeMemberFeed() {
    const { data, error } = await supabase
      .from('server_member_changes')
      .select('id')
      .order('id', { ascending: false })
      .limit(1)
    if (error) {
      console.error('server_member_changes: no start position; member events wait:', error.message)
      return
    }
    this.memberCursor = Number(data?.[0]?.id ?? 0)
    this.memberFloor = this.memberCursor
  }

  private async memberPayload(serverId: string, userId: string | null) {
    const user = userId ? await this.resolveAuthor(userId, null) : null
    return {
      server_id: serverId,
      user: user
        ? { id: user.id, username: user.username, display_name: user.display_name, avatar_url: this.formatAvatarUrl(user.avatar_url) ?? null }
        : { id: userId, username: null, display_name: null, avatar_url: null },
    }
  }

  /** SERVER_MEMBER_ADD and SERVER_MEMBER_REMOVE, in the order the memberships changed. */
  private async pollMemberChanges() {
    if (this.memberCursor === null) {
      await this.initializeMemberFeed()
      return
    }
    const { data, error } = await supabase
      .from('server_member_changes')
      .select('id, server_id, user_id, change, created_at')
      .gt('id', Math.max(0, this.memberCursor - MEMBER_ID_OVERLAP))
      .order('id', { ascending: true })
      .limit(200 + MEMBER_ID_OVERLAP)
    if (error) {
      console.error('Error polling member changes:', error.message)
      return
    }
    for (const row of data ?? []) {
      const id = Number(row.id)
      if (id > this.memberCursor) this.memberCursor = id
      if (id <= this.memberFloor || this.memberSeen.has(id)) continue
      this.memberSeen.add(id)
      const type = row.change === 'join' ? 'SERVER_MEMBER_ADD' : 'SERVER_MEMBER_REMOVE'
      const botIds = (await this.resolveBotPermissions(row.server_id)).map((r) => r.bot_id)
      if (botIds.length > 0 || this.webhooks.wants(type, row.server_id, botIds)) {
        await this.dispatch(type, row.server_id, null, botIds, await this.memberPayload(row.server_id, row.user_id))
      }
    }
    const below = this.memberCursor - MEMBER_ID_OVERLAP
    for (const id of this.memberSeen) if (id <= below) this.memberSeen.delete(id)
  }

  /**
   * SERVER_MEMBER_KICK, SERVER_BAN_ADD and SERVER_BAN_REMOVE from server_membership_events. Each
   * tick reads from 5 s behind the cursor (rows commit after their created_at), in (created_at, id)
   * order a page at a time, so a full window of seen rows never holds the cursor back; a page of
   * one timestamp is drained by id.
   */
  private async pollModerationEvents() {
    try {
      await this.readModerationEvents()
    } finally {
      const below = this.moderationCursor.getTime() - 5_000
      for (const [id, at] of this.moderationSeen) if (at < below) this.moderationSeen.delete(id)
    }
  }

  private async readModerationEvents() {
    const columns = 'id, server_id, user_id, event_type, created_at'
    const types = ['kick', 'ban', 'unban']
    let from = new Date(this.moderationCursor.getTime() - 5_000).toISOString()
    let after: string | null = null
    let strict = false
    for (let page = 0; page < MODERATION_PAGES_PER_TICK; page++) {
      let query = supabase.from('server_membership_events').select(columns).in('event_type', types)
      query = after !== null
        ? query.eq('created_at', from).gt('id', after).order('id', { ascending: true })
        : (strict ? query.gt('created_at', from) : query.gte('created_at', from))
            .order('created_at', { ascending: true }).order('id', { ascending: true })
      const { data, error } = await query.limit(MODERATION_PAGE)
      if (error) {
        console.error('Error polling moderation events:', error.message)
        return
      }
      const rows = data ?? []
      await this.dispatchModerationRows(rows)
      const last = rows[rows.length - 1]
      if (after !== null) {
        if (rows.length < MODERATION_PAGE || !last) {
          after = null
          strict = true
          continue
        }
        after = last.id
        continue
      }
      if (rows.length < MODERATION_PAGE || !last) return
      if (last.created_at === from) {
        after = last.id
        continue
      }
      from = last.created_at
      strict = false
    }
  }

  private async dispatchModerationRows(rows: Array<{ id: string; server_id: string; user_id: string | null; event_type: string; created_at: string }>) {
    for (const row of rows) {
      const createdAt = new Date(row.created_at)
      if (createdAt > this.moderationCursor) this.moderationCursor = createdAt
      if (this.moderationSeen.has(row.id)) continue
      this.moderationSeen.set(row.id, createdAt.getTime())
      const type = row.event_type === 'kick' ? 'SERVER_MEMBER_KICK' : row.event_type === 'ban' ? 'SERVER_BAN_ADD' : 'SERVER_BAN_REMOVE'
      const botIds = (await this.resolveBotPermissions(row.server_id)).map((r) => r.bot_id)
      if (botIds.length > 0 || this.webhooks.wants(type, row.server_id, botIds)) {
        await this.dispatch(type, row.server_id, null, botIds, await this.memberPayload(row.server_id, row.user_id))
      }
    }
  }

  // Threads and forums

  private pollThreadChanges() {
    return this.threadFeed.poll((rows, since) => this.dispatchThreadUpdates(rows, since))
  }

  private pollForumChanges() {
    return this.forumFeed.poll((rows, since) => this.dispatchForumUpdates(rows, since))
  }

  /**
   * THREAD_UPDATE to the bots reading each thread's channel: the thread object of GET /threads/:id.
   * A bridge reader the name is withheld from gets WITHHELD_THREAD_NAME; the bot whose Discord
   * bridge paired the thread gets its discord_thread_id, every other reader null. Answers the rows
   * whose server, readers, name consent or dispatch failed: an unknown consent sends no name.
   * Throws when the pairs cannot be read.
   */
  private async dispatchThreadUpdates(rows: ThreadStateRow[], since: RepeatedSince<ThreadStateRow>): Promise<FeedFailure<ThreadStateRow>[]> {
    this.refuseClosedGateway()
    const pairs = await this.discordThreadPairs(rows.map((r) => r.id))
    // The page's starter messages, one read, made for the first row a bridge reads.
    let subjects: Promise<Map<string, string[]>> | null = null
    const failed: FeedFailure<ThreadStateRow>[] = []
    for (const row of rows) {
      try {
        const serverId = await this.readServerId(row.channel_id)
        if (!serverId) continue
        const readers = await this.resolveReaders(serverId, row.channel_id, undefined, true)
        if (readers.length === 0) continue
        const bridges = await bridgeReaders(readers, row.channel_id, true)
        const withheld = bridges.length === 0
          ? new Set<string>()
          : await threadNameWithheldAmong(bridges, serverId, row.channel_id, (await (subjects ??= threadNameSubjects(rows))).get(row.id), true)
        const pair = pairs.get(row.id) ?? null
        const payload = (named: boolean, paired: boolean): Record<string, unknown> => ({
          id: row.id,
          channel_id: row.channel_id,
          parent_message_id: row.parent_message_id,
          name: named ? row.name : WITHHELD_THREAD_NAME,
          archived: !!row.archived,
          auto_archived: archivedForInactivity(row),
          locked: !!row.locked,
          created_at: row.created_at,
          applied_tags: row.applied_tags ?? [],
          pinned: !!row.pinned,
          auto_archive_duration: row.auto_archive_duration ?? 1440,
          discord_thread_id: paired && pair ? pair.discordThreadId : null,
        })
        const groups = new Map<string, { named: boolean; paired: boolean; ids: string[] }>()
        for (const botId of readers) {
          const named = !withheld.has(botId)
          const paired = pair?.botId === botId
          const key = `${named}:${paired}`
          const group = groups.get(key) ?? { named, paired, ids: [] }
          group.ids.push(botId)
          groups.set(key, group)
        }
        // The named, unpaired payload also goes to the server's webhooks; the others to bots only.
        const plain = groups.get('true:false')
        await this.dispatch('THREAD_UPDATE', serverId, row.channel_id, plain?.ids ?? [], payload(true, false), null, since(row))
        for (const [key, group] of groups) {
          if (key === 'true:false') continue
          const d = payload(group.named, group.paired)
          this.gateway.sendToMultipleBots(group.ids, { op: 0, t: 'THREAD_UPDATE', d }, since(row))
          if (since(row) === undefined) await this.webhooks.enqueue('THREAD_UPDATE', serverId, row.channel_id, group.ids, d, true)
        }
      } catch (error) {
        failed.push({ row, error })
      }
    }
    return failed
  }

  /** Throws once the gateway's connections are closed: a feed row sent to none stays undelivered. */
  private refuseClosedGateway() {
    if (this.gateway.closed) throw new Error('Gateway shut down')
  }

  /**
   * thread id -> the Discord bridge pair of it: the bridge's bot and the Discord thread. Throws
   * when a read fails.
   */
  private async discordThreadPairs(threadIds: string[]): Promise<Map<string, { botId: string; discordThreadId: string }>> {
    const out = new Map<string, { botId: string; discordThreadId: string }>()
    if (threadIds.length === 0) return out
    const { data: pairs, error } = await supabase
      .from('discord_bridge_threads')
      .select('thread_id, bridge_id, discord_thread_id')
      .in('thread_id', threadIds)
    if (error) throw new Error(`discord_bridge_threads: ${error.message}`)
    if (!Array.isArray(pairs) || pairs.length === 0) return out
    const bridgeIds = [...new Set(pairs.map((p: any) => p.bridge_id as string))]
    const { data: bridges, error: bridgeError } = await supabase.from('discord_bridges').select('id, bot_id').in('id', bridgeIds)
    if (bridgeError) throw new Error(`discord_bridges: ${bridgeError.message}`)
    const botOf = new Map(((bridges ?? []) as Array<{ id: string; bot_id: string | null }>).map((b) => [b.id, b.bot_id]))
    for (const p of pairs as Array<{ thread_id: string; bridge_id: string; discord_thread_id: string }>) {
      const botId = botOf.get(p.bridge_id)
      if (botId) out.set(p.thread_id, { botId, discordThreadId: p.discord_thread_id })
    }
    return out
  }

  /**
   * FORUM_UPDATE to the bots reading each forum: the forum object of GET /channels/:id/forum.
   * Answers the rows whose server, readers or dispatch failed; throws when the forums cannot be
   * read.
   */
  private async dispatchForumUpdates(rows: ForumStampRow[], since: RepeatedSince<ForumStampRow>): Promise<FeedFailure<ForumStampRow>[]> {
    this.refuseClosedGateway()
    const forums = await loadForums([...new Set(rows.map((r) => r.channel_id))])
    const failed: FeedFailure<ForumStampRow>[] = []
    for (const row of rows) {
      const forum = forums.get(row.channel_id)
      if (!forum) continue
      try {
        const serverId = await this.readServerId(row.channel_id)
        if (!serverId) continue
        const readers = await this.resolveReaders(serverId, row.channel_id, undefined, true)
        if (readers.length > 0) await this.dispatch('FORUM_UPDATE', serverId, row.channel_id, readers, forum, null, since(row))
      } catch (error) {
        failed.push({ row, error })
      }
    }
    return failed
  }

  // A tick that finds its previous run unfinished is skipped. Overlapping runs
  // read the same cursor window and dispatch the same event twice. A tick while
  // the API is down is skipped too (upstreamBackoff); cursors hold their place.
  private schedulePoll(name: string, periodMs: number, poll: () => Promise<void>): NodeJS.Timeout {
    return setInterval(async () => {
      if (this.pollsInFlight.has(name) || !upstream.ready()) return
      this.pollsInFlight.add(name)
      try {
        await poll()
      } finally {
        this.pollsInFlight.delete(name)
      }
    }, periodMs)
  }

  // Reactions

  private async initializeKnownReactions() {
    // Seeds the known-reaction window: historical reactions are not replayed
    // as adds on startup, and removals become detectable.
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
    const { data: reactions } = await supabase
      .from('reactions')
      .select(REACTION_COLUMNS)
      .gt('created_at', twentyFourHoursAgo)
      .order('created_at', { ascending: false })
      .limit(5000)
      .returns<ReactionRow[]>()

    if (reactions) {
      for (const r of reactions) {
        this.knownReactionIds.add(r.id)
        this.reactionContext.set(r.id, reactionRow(r))
      }
      console.log(`Initialized ${reactions.length} known reactions for add/remove tracking (last 24h)`)
    }
  }

  private async pollReactions() {
    try {
      // --- new reactions (adds) ---
      const { data: newReactions, error } = await supabase
        .from('reactions')
        .select(REACTION_COLUMNS)
        .gt('created_at', this.lastReactionTimestamp.toISOString())
        .order('created_at', { ascending: true })
        .limit(100)
        .returns<Array<ReactionRow & { created_at: string }>>()

      if (error) {
        console.error('Error polling reactions:', error)
      } else if (newReactions?.length) {
        for (const r of newReactions) {
          if (!this.knownReactionIds.has(r.id)) {
            await this.handleReactionEvent('MESSAGE_REACTION_ADD', r)
            this.knownReactionIds.add(r.id)
            this.reactionContext.set(r.id, reactionRow(r))
          }
          this.lastReactionTimestamp = new Date(r.created_at)
        }

        // Keep the tracking set bounded.
        if (this.knownReactionIds.size > 10000) {
          const ids = Array.from(this.knownReactionIds).slice(-10000)
          this.knownReactionIds = new Set(ids)
          const ctx = new Map<string, ReactionRow>()
          for (const id of ids) {
            const c = this.reactionContext.get(id)
            if (c) ctx.set(id, c)
          }
          this.reactionContext = ctx
        }
      }

      // --- removed reactions (hard deletes) ---
      // Any ID in the recent window that no longer exists was removed.
      const idsToCheck = Array.from(this.knownReactionIds).slice(-200)
      if (idsToCheck.length > 0) {
        const { data: stillThere, error: presentError } = await supabase
          .from('reactions')
          .select('id')
          .in('id', idsToCheck)

        // A failed lookup reads as every reaction gone; nothing is removed until one succeeds.
        if (presentError || !Array.isArray(stillThere)) {
          console.error('Error checking reaction removals:', presentError?.message)
          return
        }
        const present = new Set(stillThere.map(r => r.id))
        for (const id of idsToCheck) {
          if (!present.has(id)) {
            const ctx = this.reactionContext.get(id)
            this.knownReactionIds.delete(id)
            this.reactionContext.delete(id)
            if (ctx) {
              await this.handleReactionEvent('MESSAGE_REACTION_REMOVE', ctx)
            }
          }
        }
      }
    } catch (err) {
      console.error('pollReactions exception:', err)
    }
  }

  /**
   * Resolves a custom emoji's shortcode name and image url; cached. Native/unicode reactions
   * store the character in custom_emoji_content and have no emoji_id. A failed lookup is not
   * cached.
   */
  private async resolveEmoji(emojiId: string): Promise<{ name: string | null; url: string | null }> {
    const cached = this.emojiCache.get(emojiId)
    if (cached !== undefined) return cached
    const { data, error } = await supabase
      .from('emojis')
      .select('name, url')
      .eq('id', emojiId)
      .single()
    if (error && error.code !== 'PGRST116') return { name: null, url: null }
    const entry = { name: data?.name ?? null, url: data?.url ?? null }
    this.emojiCache.set(emojiId, entry)
    return entry
  }

  /** ADD and REMOVE carry the same description of the reaction; REMOVE uses the row seen at add. */
  private async handleReactionEvent(type: 'MESSAGE_REACTION_ADD' | 'MESSAGE_REACTION_REMOVE', reaction: ReactionRow) {
    const channelId = reaction.channel_id
    const serverId = await this.resolveServerId(channelId)
    if (!channelId || !serverId) return

    // A removal reaches every reader: a bridge that relayed the reaction removes its copy.
    const readers = await this.resolveReaders(serverId, channelId)
    const botIds = type === 'MESSAGE_REACTION_ADD'
      ? await consentingReaders(readers, serverId, channelId, reaction.user_id ? [reaction.user_id] : [])
      : readers
    if (botIds.length === 0 && !this.webhooks.wants(type, serverId, botIds)) return

    // { id, name, url, animated }. A custom emoji has its emojis row's id, name and absolute url.
    // A reaction without an emoji_id has id null and name its custom_emoji_content, a unicode
    // character or a bridged identifier (discord:name:id); its url is metadata.remote_emoji_url
    // when that is on Discord's CDN, else null.
    let emoji: { id: string | null, name: string | null, url: string | null, animated: boolean }
    if (reaction.emoji_id) {
      const resolved = await this.resolveEmoji(reaction.emoji_id)
      const url = absoluteEmojiUrl(resolved.url)
      emoji = { id: reaction.emoji_id, name: resolved.name, url, animated: isAnimatedEmojiUrl(url) }
    } else {
      const remote = reaction.metadata?.remote_emoji_url
      const url = isDiscordCdnUrl(remote) ? remote : null
      emoji = { id: null, name: reaction.custom_emoji_content ?? null, url, animated: isAnimatedEmojiUrl(url) }
    }

    await this.dispatch(type, serverId, channelId, botIds, {
      reaction_id: reaction.id,
      message_id: reaction.message_id,
      server_id: serverId,
      channel_id: reaction.channel_id,
      user_id: reaction.user_id ?? null,
      bot_id: reaction.bot_id ?? null,
      emoji,
      metadata: reaction.metadata ?? {},
    })
    console.log(`Dispatched ${type} to ${botIds.length} bots`)
  }

  // Cached lookups

  /**
   * Resolves a channel's server_id. Cached for 1 hour; channels rarely move
   * between servers.
   *
   * Caching semantics:
   * - Channel found with server_id: cached.
   * - PGRST116 "no rows": `null` cached, so deleted/orphan channels stop
   *   re-querying.
   * - Any other error (network, RLS denial, schema reload, transient
   *   Postgres issue): not cached; returns null and retries next call.
   *   Caching a transient null locks out a working channel for the full TTL.
   */
  private async resolveServerId(channelId: string | null | undefined): Promise<string | null> {
    if (!channelId) return null
    try {
      return await this.readServerId(channelId)
    } catch (error) {
      console.warn(`channels lookup for ${channelId} returned a transient error; skipping cache:`, error)
      return null
    }
  }

  /** resolveServerId, throwing the lookup's error where that answers null for a failed read. */
  private async readServerId(channelId: string): Promise<string | null> {
    const cached = this.channelToServerCache.get(channelId)
    if (cached !== undefined) return cached

    const { data: channel, error } = await supabase
      .from('channels')
      .select('server_id')
      .eq('id', channelId)
      .single()

    // PGRST116 = no row returned by .single(); the channel does not exist.
    // Any other error is transient and must not be cached as a negative.
    if (error && error.code !== 'PGRST116') throw error

    const serverId = channel?.server_id ?? null
    this.channelToServerCache.set(channelId, serverId)
    return serverId
  }

  /**
   * Resolves the bots holding read_messages in a server. Cached for 5
   * minutes; refreshBotPermissions drops entries that change sooner.
   *
   * As in `resolveServerId`, only clean responses are cached. Caching `[]`
   * from a transient error silences every bot on that server for the TTL.
   * `strict` throws that error.
   */
  private async resolveBotPermissions(serverId: string, strict = false): Promise<BotPermissionRow[]> {
    const cached = this.botPermissionsCache.get(serverId)
    if (cached !== undefined) return cached

    // '*': allowed_channel_ids exists in production only; naming it fails the query elsewhere.
    const { data: botPermissions, error } = await supabase
      .from('bot_server_permissions')
      .select('*')
      .eq('server_id', serverId)
      .eq('read_messages', true)
      .eq('is_active', true)

    if (error) {
      if (strict) throw error
      console.warn(`bot_server_permissions lookup for ${serverId} returned a transient error; skipping cache:`, error)
      return []
    }

    const list = (botPermissions ?? []) as BotPermissionRow[]
    this.botPermissionsCache.set(serverId, list)
    return list
  }

  /**
   * Re-reads the installs of every cached server, with resolveBotPermissions' filters, and
   * deletes each entry whose rows differ in any column; the next event for that server
   * queries again.
   *
   * A batch that errors keeps its entries. A batch truncated by PostgREST max-rows reads as
   * changed: it costs a re-query, never a stale grant.
   */
  async refreshBotPermissions(): Promise<void> {
    const cached = this.botPermissionsCache.entries()

    for (let i = 0; i < cached.length; i += BOT_PERMISSIONS_REFRESH_BATCH) {
      const batch = cached.slice(i, i + BOT_PERMISSIONS_REFRESH_BATCH)

      const { data, error } = await supabase
        .from('bot_server_permissions')
        .select('*')
        .in('server_id', batch.map(([serverId]) => serverId))
        .eq('read_messages', true)
        .eq('is_active', true)

      if (error) {
        console.warn('bot_server_permissions refresh returned a transient error; keeping cache:', error)
        continue
      }

      const current = new Map<string, BotPermissionRow[]>()
      for (const row of (data ?? []) as BotPermissionRow[]) {
        const serverId = row.server_id as string
        const rows = current.get(serverId)
        if (rows) rows.push(row)
        else current.set(serverId, [row])
      }

      for (const [serverId, rows] of batch) {
        if (installsFingerprint(rows) !== installsFingerprint(current.get(serverId) ?? [])) {
          this.botPermissionsCache.delete(serverId)
        }
      }
    }
  }

  /** The next event of the channel's server reads its installs again. */
  async installsChanged(channelId: string): Promise<void> {
    const serverId = await this.resolveServerId(channelId)
    if (serverId) this.botPermissionsCache.delete(serverId)
  }

  /**
   * @everyone's layer on a channel. Failed lookups are not cached; `strict` throws theirs, and
   * where the stored masks do not parse.
   */
  private async resolveEveryoneLayer(serverId: string, channelId: string, strict = false): Promise<EveryoneLayer | null> {
    const cached = this.channelLayerCache.get(channelId)
    if (cached !== undefined) return cached
    let failure = `Channel ${channelId}: visibility unknown`
    const layer = strict
      ? await loadEveryoneLayer(serverId, channelId, (what, detail) => { failure = `${what}: ${detail}` })
      : await loadEveryoneLayer(serverId, channelId)
    if (!layer && strict) throw new Error(failure)
    if (layer) this.channelLayerCache.set(channelId, layer)
    return layer
  }

  /**
   * Bots that may read a channel: read_messages, the install's allowed_channel_ids, and
   * VIEW_CHANNEL as a holder of @everyone (botCanReadChannel). None when visibility cannot be
   * established. With `createdAt`, only bots whose history of the channel reaches that message:
   * READ_MESSAGE_HISTORY (botReadsHistory) or an install no later than it, as the REST
   * history gate (BotRestAPI.historySince). `strict` throws where a failed lookup answers none.
   */
  private async resolveReaders(serverId: string, channelId: string, createdAt?: string, strict = false): Promise<string[]> {
    const botPermissions = await this.resolveBotPermissions(serverId, strict)
    if (botPermissions.length === 0) return []

    const layer = await this.resolveEveryoneLayer(serverId, channelId, strict)
    if (!layer) {
      console.warn(`Channel ${channelId}: visibility unknown, dispatching to no bot`)
      return []
    }

    const at = createdAt === undefined ? NaN : Date.parse(createdAt)
    return botPermissions
      .filter(row => botCanReadChannel(row, layer, channelId))
      .filter(row => {
        if (createdAt === undefined || botReadsHistory(row, layer, channelId)) return true
        const floor = typeof row.installed_at === 'string' ? Date.parse(row.installed_at) : NaN
        return Number.isFinite(at) && Number.isFinite(floor) && at >= floor
      })
      .map(row => row.bot_id)
  }
  
  /**
   * Where a tick reads from: CHANGE_OVERLAP_MS behind the cursor, never before start, rounded
   * down to the millisecond the query is sent with. `micros` is that rounded value, so the
   * dedupe prune never drops a row the next read returns.
   */
  private changeWindowStart(cursor: FeedPosition): { position: FeedPosition; micros: number } {
    const ms = Math.floor(Math.max(timestampMicros(cursor.at) - CHANGE_OVERLAP_MS * 1000, this.changeFloorMicros) / 1000)
    return { position: { at: new Date(ms).toISOString(), id: NIL_UUID }, micros: ms * 1000 }
  }

  /**
   * Dispatches MESSAGE_UPDATE for each content edit and MESSAGE_DELETE for each soft delete since
   * the cursor, CHANGE_PAGE rows per query and at most CHANGE_PAGES_PER_TICK queries per tick.
   */
  private async pollMessageChanges() {
    try {
      if (!this.changeCursor && !(await this.initializeChangeFeed())) return
      const window = this.changeWindowStart(this.changeCursor!)
      let after = this.changeResume ?? window.position

      for (let page = 0; page < CHANGE_PAGES_PER_TICK; page++) {
        const { data, error } = await supabase.rpc('channel_message_changes', {
          p_after_at: after.at,
          p_after_id: after.id,
          p_limit: CHANGE_PAGE,
        })
        if (error || !Array.isArray(data?.messages)) {
          console.error('channel_message_changes error:', error?.message)
          if (page > 0) this.changeResume = after
          return
        }

        // The cursor never passes the database clock: a row a privileged writer stamped in the
        // future would otherwise move every later edit behind the overlap window.
        const nowMicros = typeof data.now === 'string' ? timestampMicros(data.now) : Infinity
        const rows: any[] = data.messages
        for (const row of rows) {
          await this.handleMessageChange(row)
          after = { at: row.updated_at, id: row.id }
          const at = timestampMicros(row.updated_at)
          if (at > timestampMicros(this.changeCursor!.at) && at <= nowMicros) {
            this.changeCursor = after
          }
        }

        if (rows.length < CHANGE_PAGE) {
          // Drained: every row visible at the database clock is read, so the cursor moves to it
          // and a quiet feed re-reads CHANGE_OVERLAP_MS of history, not the last burst forever.
          if (nowMicros !== Infinity && nowMicros > timestampMicros(this.changeCursor!.at)) {
            this.changeCursor = { at: data.now, id: NIL_UUID }
          }
          this.changeResume = null
          this.pruneChangeSeen(this.changeWindowStart(this.changeCursor!).micros)
          return
        }
      }
      this.changeResume = after
    } catch (error) {
      console.error('pollMessageChanges exception:', error)
    }
  }

  /** One feed row: MESSAGE_DELETE once per soft-deleted id, else MESSAGE_UPDATE once per updated_at. */
  private async handleMessageChange(row: any) {
    if (this.changeSeen.get(row.id) === row.updated_at) return
    this.changeSeen.delete(row.id)
    this.changeSeen.set(row.id, row.updated_at)
    if (timestampMicros(row.updated_at) <= this.changeFloorMicros) return

    try {
      if (row.is_deleted) {
        if (this.deletedIds.get(row.id)) return
        this.deletedIds.set(row.id, true)
        await this.handleMessageDelete({
          old: {
            id: row.id, channel_id: row.channel_id, thread_id: row.thread_id ?? null,
            user_id: row.user_id, bot_id: row.bot_id, is_system: row.is_system, metadata: row.metadata,
          },
        })
      } else {
        await this.handleMessageUpdate({ new: row, old: { id: row.id } })
      }
    } catch (err) {
      console.error(`Change dispatch failed for ${row.id}:`, err)
    }
  }

  /** Drops entries stamped before `windowMicros`, then the oldest beyond CHANGE_SEEN_MAX. */
  private pruneChangeSeen(windowMicros: number) {
    for (const [id, at] of this.changeSeen) {
      if (timestampMicros(at) < windowMicros) this.changeSeen.delete(id)
    }
    for (const id of this.changeSeen.keys()) {
      if (this.changeSeen.size <= CHANGE_SEEN_MAX) break
      this.changeSeen.delete(id)
    }
  }

  /**
   * MESSAGE_DELETE for a row removed through the bot REST API. A hard-deleted row leaves nothing
   * in the change feed, so the caller passes what it read before the delete.
   */
  async messageHardDeleted(message: ConsentSource & { id: string; channel_id: string | null; thread_id: string | null }) {
    if (this.deletedIds.get(message.id)) return
    this.deletedIds.set(message.id, true)
    await this.handleMessageDelete({ old: message })
  }

  private async pollMessages() {
    try {
      const { data: messages, error } = await supabase
        .from('messages')
        .select('*')
        .gt('created_at', this.lastProcessedTimestamp.toISOString())
        .order('created_at', { ascending: true })
        .limit(50)
      
      if (error) {
        console.error('Error polling messages:', error)
        return
      }
      
      if (messages && messages.length > 0) {
        const newMessages = messages.filter(m => !this.processedMessageIds.has(m.id))
        
        if (newMessages.length > 0) {
          console.log(`Polled ${newMessages.length} new messages`)
          
          for (const message of newMessages) {
            await this.handleMessageCreate({ new: message })
            this.processedMessageIds.add(message.id)
            // The cursor never passes the clock: behind a row stamped in the future, every
            // message created before that time would go unread.
            const createdAt = new Date(message.created_at)
            if (createdAt.getTime() <= Date.now()) this.lastProcessedTimestamp = createdAt
            
            // Bounded to the last 10000 IDs.
            if (this.processedMessageIds.size > 10000) {
              const idsArray = Array.from(this.processedMessageIds);
              this.processedMessageIds = new Set(idsArray.slice(-10000));
            }
          }
        }
      }
    } catch (error) {
      console.error('Polling error:', error)
    }
  }
  
  async handleMessageCreate(payload: any) {
    const message = payload.new
    
    console.log(`EventDispatcher: Message received`, {
      id: message.id,
      channel_id: message.channel_id,
      user_id: message.user_id,
      bot_id: message.bot_id,
      encrypted: message.encrypted
    });
    
    // Imported history is quiet: no MESSAGE_CREATE to bots, no outgoing webhooks. The row carries
    // the marker because the database-side flag is transaction-local.
    if (message.metadata?.history_import === true) return
    
    // Bots cannot read encrypted messages.
    if (message.encrypted) {
      console.log('Skipping encrypted message');
      return
    }
    
    // Bot messages are dispatched so other bots see them. Each bot filters its
    // own messages by author.id.
    
    const serverId = await this.resolveServerId(message.channel_id)
    if (!serverId) {
      console.log('No server ID found, skipping dispatch');
      return
    }
    
    const botIds = await consentingReaders(await this.resolveReaders(serverId, message.channel_id), serverId, message.channel_id, consentSubjects(message))
    
    console.log(`Found ${botIds.length} bots that can read channel ${message.channel_id} in server ${serverId}`);
    
    if (botIds.length === 0 && !this.webhooks.wants('MESSAGE_CREATE', serverId, botIds)) {
      return
    }
    
    await this.dispatchMessage('MESSAGE_CREATE', message, serverId, botIds)
    
    console.log(`Dispatched MESSAGE_CREATE to ${botIds.length} bots:`, botIds)
  }
  
  private async handleMessageUpdate(payload: any) {
    const message = payload.new
    
    if (!message || !message.id) return
    if (message.encrypted) return
    // Imported history is quiet: an edit inside the change feed's overlap window is not an event.
    if (message.metadata?.history_import === true) return
    // A row erased for its relayed author (bridge_privacy_erase_core) is no event either.
    if (message.metadata?.bridge_erased === true) return

    const serverId = await this.resolveServerId(message.channel_id)
    if (!serverId) return
    
    const botIds = await consentingReaders(
      await this.resolveReaders(serverId, message.channel_id, message.created_at), serverId, message.channel_id, consentSubjects(message))
    if (botIds.length === 0 && !this.webhooks.wants('MESSAGE_UPDATE', serverId, botIds)) return
    
    await this.dispatchMessage('MESSAGE_UPDATE', message, serverId, botIds)
    
    console.log(`Dispatched MESSAGE_UPDATE to ${botIds.length} bots`)
  }
  
  private async handleMessageDelete(payload: any) {
    const message = payload.old
    
    console.log(`EventDispatcher: Message deleted`, {
      id: message.id,
      channel_id: message.channel_id
    });

    // Imported history is quiet; the old row's metadata is passed through for this.
    if (message.metadata?.history_import === true) return
    // The tombstone of an erased relayed author: a MESSAGE_DELETE would have the bridge delete
    // the original on Discord.
    if (message.metadata?.bridge_erased === true) return

    const serverId = await this.resolveServerId(message.channel_id)
    if (!serverId) {
      console.log('No server ID found, skipping dispatch');
      return
    }

    const botIds = await this.resolveReaders(serverId, message.channel_id)
    if (botIds.length === 0 && !this.webhooks.wants('MESSAGE_DELETE', serverId, botIds)) {
      return
    }
    
    // A delete reaches every reader. One the row itself, or its thread's name, is withheld from gets
    // the mapping alone: metadata also holds link previews, a thread's name, a removal's reason.
    const readable = new Set(await consentingReaders(botIds, serverId, message.channel_id, consentSubjects(message)))
    const unnamed = await this.threadNameWithheld(message, botIds, serverId, message.channel_id)
    const d = {
      id: message.id,
      server_id: serverId,
      channel_id: message.channel_id,
      thread_id: message.thread_id ?? null,
      metadata: message.metadata
    }
    await this.dispatch('MESSAGE_DELETE', serverId, message.channel_id, botIds, d, {
      readers: new Set(botIds.filter(id => !readable.has(id) || unnamed.has(id))),
      d: { ...d, metadata: bridgeMappingOf(message.metadata) },
    })
    
    console.log(`Dispatched MESSAGE_DELETE to ${botIds.length} bots`)
  }
  
  // FORMATTERS
  
  private formatAvatarUrl(avatarPath: string | null | undefined): string | undefined {
    return absoluteAvatarUrl(avatarPath)
  }
  
  private async resolveAuthor(userId: string | null, botId: string | null) {
    const cacheKey = userId ? `u:${userId}` : botId ? `b:${botId}` : null
    if (!cacheKey) return null
    const cached = this.authorCache.get(cacheKey)
    if (cached !== undefined) return cached

    // Cache only on clean responses or a definitive
    // "row not found" (PGRST116). A transient error must not poison the
    // cache for the full 10 min TTL.
    if (userId) {
      const { data, error } = await supabase
        .from('profiles')
        .select('id, username, display_name, avatar_url')
        .eq('id', userId)
        .single()
      if (error && error.code !== 'PGRST116') {
        console.warn(`profiles lookup for ${userId} returned a transient error; skipping cache:`, error)
        return null
      }
      const entry = data ? { ...data, isBot: false } : null
      this.authorCache.set(cacheKey, entry)
      return entry
    } else {
      const { data, error } = await supabase
        .from('bots')
        .select('id, username, display_name, avatar_url')
        .eq('id', botId!)
        .single()
      if (error && error.code !== 'PGRST116') {
        console.warn(`bots lookup for ${botId} returned a transient error; skipping cache:`, error)
        return null
      }
      const entry = data ? { ...data, isBot: true } : null
      this.authorCache.set(cacheKey, entry)
      return entry
    }
  }

  /**
   * The author's user_servers.nickname in a server; null when unset, blank or not a member.
   * Failed lookups are not cached.
   */
  private async resolveNickname(serverId: string, userId: string): Promise<string | null> {
    const key = `${serverId}:${userId}`
    const cached = this.nicknameCache.get(key)
    if (cached !== undefined) return cached

    const { data, error } = await supabase
      .from('user_servers')
      .select('nickname')
      .eq('server_id', serverId)
      .eq('user_id', userId)
      .limit(1)
    if (error) {
      console.warn(`user_servers lookup for ${userId} in ${serverId} returned a transient error; skipping cache:`, error)
      return null
    }
    const raw = Array.isArray(data) ? data[0]?.nickname : null
    const nickname = typeof raw === 'string' && raw.trim() !== '' ? raw : null
    this.nicknameCache.set(key, nickname)
    return nickname
  }

  /** `serverId` is the channel's server; author.nickname is resolved in it. */
  private async formatMessage(message: any, serverId: string | null) {
    let author = bridgedMessageAuthor(message)

    if (!author && message.bot_id && typeof message.metadata?.webhook?.name === 'string') {
      // A channel webhook's message names its shown author; execute_channel_webhook writes it.
      const webhook = message.metadata.webhook
      author = {
        id: message.bot_id,
        username: webhook.name,
        display_name: webhook.name,
        avatar: typeof webhook.avatar_url === 'string' ? webhook.avatar_url : null,
        nickname: null,
        bot: true,
        webhook: true,
      }
    } else if (!author && (message.user_id || message.bot_id)) {
      const entry = await this.resolveAuthor(message.user_id ?? null, message.bot_id ?? null)
      if (entry) {
        author = {
          id: entry.id,
          username: entry.username,
          display_name: entry.display_name,
          avatar: this.formatAvatarUrl(entry.avatar_url),
          nickname: !entry.isBot && serverId ? await this.resolveNickname(serverId, entry.id) : null,
          bot: entry.isBot
        }
      }
    }
    
    return {
      id: message.id,
      server_id: serverId,
      channel_id: message.channel_id,
      thread_id: message.thread_id ?? null,
      author,
      content: this.contentToText(message.content),
      // Attachments of the message's room carry a signed url (utils/messageMedia.ts).
      content_raw: await withSignedMessageMedia(message.content, message),
      is_system: message.is_system === true,
      reply_to: message.reply_to ?? null,
      timestamp: message.created_at,
      edited_timestamp: message.updated_at,
      mentions: this.extractMentions(message.content),
      mention_everyone: await this.mentionsEveryone(message, serverId),
      metadata: message.metadata // Include metadata in event
    }
  }

  /**
   * Discord's Message.mention_everyone: the message carries @everyone (the server's default
   * role) or @here, and its author may ping them. The right is the one
   * handle_role_mention_notifications checks: MENTION_EVERYONE in the channel, or a bot's
   * mention_everyone. False on any failed lookup.
   */
  private async mentionsEveryone(message: any, serverId: string | null): Promise<boolean> {
    if (!serverId || !message.channel_id || !Array.isArray(message.content)) return false
    const roleIds: unknown[] = message.content
      .filter((part: any) => part?.type === 'role_mention')
      .map((part: any) => part.roleId)
    if (roleIds.length === 0) return false

    if (!roleIds.includes(HERE_ROLE_ID)) {
      const uuids = roleIds.filter((id): id is string => typeof id === 'string' && UUID_PATTERN.test(id))
      if (uuids.length === 0) return false
      const { data, error } = await supabase
        .from('server_roles')
        .select('id')
        .eq('server_id', serverId)
        .eq('is_default', true)
        .in('id', uuids)
      if (error || !data || data.length === 0) return false
    }

    const { data, error } = message.bot_id
      ? await supabase.rpc('check_bot_permission', {
          p_bot_id: message.bot_id, p_server_id: serverId, p_permission: 'mention_everyone',
        })
      : message.user_id
        ? await supabase.rpc('has_permission', {
            p_user_id: message.user_id, p_server_id: serverId,
            p_permission: 'MENTION_EVERYONE', p_channel_id: message.channel_id,
          })
        : { data: false, error: null }
    return !error && data === true
  }
  
  private contentToText(content: any): string {
    if (typeof content === 'string') return content

    if (Array.isArray(content)) {
      return content
        .filter(part => part && part.type === 'text')
        .map(part => part.text || part.value || '')
        .join(' ')
        .trim()
    }

    return ''
  }
  
  private extractMentions(content: any): string[] {
    if (!Array.isArray(content)) return []
    
    return content
      .filter(part => part.type === 'mention')
      .map(part => part.user_id)
      .filter(Boolean)
  }
  
  // SHUTDOWN

  /** Stops the THREAD_UPDATE and FORUM_UPDATE feeds after the pass in hand and saves where they stopped. */
  async stopFeeds() {
    for (const interval of [this.threadPollingInterval, this.forumPollingInterval]) {
      if (interval) clearInterval(interval)
    }
    this.threadPollingInterval = null
    this.forumPollingInterval = null
    await Promise.all([this.threadFeed.close(), this.forumFeed.close()])
  }

  async shutdown() {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval)
      this.pollingInterval = null
    }
    if (this.editPollingInterval) {
      clearInterval(this.editPollingInterval)
      this.editPollingInterval = null
    }
    if (this.reactionPollingInterval) {
      clearInterval(this.reactionPollingInterval)
      this.reactionPollingInterval = null
    }
    if (this.permissionRefreshInterval) {
      clearInterval(this.permissionRefreshInterval)
      this.permissionRefreshInterval = null
    }
    for (const interval of [this.memberPollingInterval, this.moderationPollingInterval, this.webhookRefreshInterval]) {
      if (interval) clearInterval(interval)
    }
    this.memberPollingInterval = null
    this.moderationPollingInterval = null
    this.webhookRefreshInterval = null
    await this.stopFeeds()

    for (const channel of this.subscriptions) {
      await channel.unsubscribe()
    }
    this.subscriptions = []
    this.channelToServerCache.clear()
    this.botPermissionsCache.clear()
    this.channelLayerCache.clear()
    this.authorCache.clear()
    this.emojiCache.clear()
    this.changeSeen.clear()
    this.deletedIds.clear()
    this.moderationSeen.clear()
    this.memberSeen.clear()
    console.log('Event Dispatcher shut down')
  }
}
