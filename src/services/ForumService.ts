import { supabase } from '@/supabase'
import type { Message, ReactionGroup } from '@/types'
import { authContextService } from '@/services/AuthContextService'
import {
  channelEncryptionError,
  channelRequiresEncryption,
  encryptAfterPlaintextRefusal,
  encryptChannelContent,
  isChannelEncryptedRefusal,
  type EncryptedChannelPayload,
} from '@/services/core/channelMessageEncryption'
import { messageTextLength } from '@/utils/messageContentUtils'
import { messageLimits } from '@/services/core/messageLimits'
import { describeBlockNotice, moderationRejectionFromError, type AutoModBlockNotice } from '@/services/AutoModService'
import { threadService } from '@/services/ThreadService'
import { reactionGroupOf, type ReactionRow } from '@/utils/reactionGroups'

export { FORUM_CHANNEL_TYPE, isForumChannel } from '@/utils/forumChannel'

/** forum_post_tags_checked: at most 5 tags on a post. */
export const FORUM_POST_TAG_LIMIT = 5
/** save_forum_tags: at most 20 tags in a forum. */
export const FORUM_TAG_LIMIT = 20
/** forum_tags_name_length_check. */
export const FORUM_TAG_NAME_MAX = 20

export type ForumSort = 'activity' | 'creation'
export type ForumLayout = 'list' | 'gallery'

export interface ForumTag {
  id: string
  channel_id: string
  name: string
  /** Unicode emoji; null with a custom emoji or none. */
  emoji: string | null
  /** Custom emoji of the server; null with a unicode emoji or none. */
  emoji_id: string | null
  moderated: boolean
  position: number
}

export interface ForumSettings {
  channel_id: string
  default_sort: ForumSort
  default_layout: ForumLayout
  require_tag: boolean
  default_reaction_emoji: string | null
  default_reaction_emoji_id: string | null
}

export interface ForumPost {
  id: string
  channel_id: string
  name: string
  created_by: string | null
  created_at: string
  archived: boolean
  /** The idle sweep archived it (threads.auto_archived): listed with the open posts. */
  auto_archived: boolean
  locked: boolean
  pinned: boolean
  applied_tags: string[]
  message_count: number
  member_count: number
  last_message_at: string | null
  sort_at: string
  is_member: boolean
  /** First message of the post, readable; null when deleted or outside the reader's history. */
  starter: Message | null
  /** Counts of the starter's reactions, without reactors, when the list was read. */
  starter_reactions: ReactionGroup[]
  /** The reader's marker (thread_read_state), else when the reader joined the server. */
  last_read_at: string | null
}

export interface ForumPostPage {
  posts: ForumPost[]
  hasMore: boolean
  /** The sort the page was read under: the one asked for, else as sortOfRows; null when unknown. */
  sort: ForumSort | null
}

export interface ListForumPostsOptions {
  /** The viewer's pick; without it list_forum_posts takes the forum's default sort. */
  sort?: ForumSort
  tagIds?: string[]
  query?: string
  archived?: boolean
  limit?: number
  /** The last post of the previous page. */
  after?: Pick<ForumPost, 'id' | 'sort_at'> | null
}

/** Refusal codes of the forum RPCs (forum_post_tags_checked, save_forum_tags). */
export type ForumErrorCode =
  | 'FORUM_TAG_LIMIT'
  | 'FORUM_TAG_UNKNOWN'
  | 'FORUM_TAG_MODERATED'
  | 'FORUM_TAG_REQUIRED'
  | 'FORUM_TAGS_LIMIT'
  | 'FORUM_TAG_NAME'
  | 'FORUM_TAG_DUPLICATE'
  | 'FORUM_EMOJI_UNKNOWN'

const FORUM_ERROR = /\b(FORUM_TAGS_LIMIT|FORUM_TAG_LIMIT|FORUM_TAG_UNKNOWN|FORUM_TAG_MODERATED|FORUM_TAG_REQUIRED|FORUM_TAG_NAME|FORUM_TAG_DUPLICATE|FORUM_EMOJI_UNKNOWN)\b/

export function forumErrorCode(error: unknown): ForumErrorCode | null {
  const e = error as { message?: unknown; code?: unknown } | null
  const text = [e?.message, e?.code].filter((v) => typeof v === 'string').join(' ')
  const match = FORUM_ERROR.exec(text)
  return match ? (match[1] as ForumErrorCode) : null
}

export const DEFAULT_FORUM_SETTINGS: Omit<ForumSettings, 'channel_id'> = {
  default_sort: 'activity',
  default_layout: 'list',
  require_tag: false,
  default_reaction_emoji: null,
  default_reaction_emoji_id: null,
}

export interface NewForumTag {
  id?: string
  name: string
  emoji?: string | null
  emoji_id?: string | null
  moderated?: boolean
}

/**
 * The sort list_forum_posts read `rows` under, as their sort keys show: 'activity' when a key is not
 * the creation time, 'creation' when it is the creation time of a post with a later message. Null
 * when no row tells.
 */
export function sortOfRows(rows: ReadonlyArray<Pick<ForumPost, 'created_at' | 'last_message_at' | 'sort_at'>>): ForumSort | null {
  for (const row of rows) {
    if (row.sort_at !== row.created_at) return 'activity'
    if (row.last_message_at && Date.parse(row.last_message_at) > Date.parse(row.created_at)) return 'creation'
  }
  return null
}

class ForumService {
  async getForum(channelId: string): Promise<{ settings: ForumSettings; tags: ForumTag[] }> {
    const [settings, tags] = await Promise.all([
      supabase.from('forum_settings').select('*').eq('channel_id', channelId).maybeSingle(),
      supabase.from('forum_tags').select('*').eq('channel_id', channelId)
        .order('position', { ascending: true }).order('created_at', { ascending: true }),
    ])
    if (settings.error) throw settings.error
    if (tags.error) throw tags.error
    return {
      settings: { channel_id: channelId, ...DEFAULT_FORUM_SETTINGS, ...(settings.data ?? {}) } as ForumSettings,
      tags: (tags.data ?? []) as ForumTag[],
    }
  }

  async listPosts(channelId: string, options: ListForumPostsOptions = {}): Promise<ForumPostPage> {
    const limit = options.limit ?? 30
    const { data, error } = await supabase.rpc('list_forum_posts', {
      p_channel_id: channelId,
      ...(options.sort ? { p_sort: options.sort } : {}),
      p_tag_ids: options.tagIds?.length ? options.tagIds : null,
      p_query: options.query?.trim() || null,
      p_archived: options.archived ?? false,
      p_limit: limit + 1,
      p_before_at: options.after?.sort_at ?? null,
      p_before_id: options.after?.id ?? null,
    })
    if (error) throw error
    const rows = (data ?? []) as Array<Omit<ForumPost, 'starter' | 'starter_reactions'> & {
      starter: (Record<string, unknown> & { reactions?: ReactionRow[] }) | null
    }>
    const page = rows.slice(0, limit)
    const starters = page.map((row) => {
      if (!row.starter) return null
      const { reactions: _counts, ...starter } = row.starter
      return { ...starter, channel_id: row.channel_id, thread_id: row.id } as unknown as Message
    })
    const sealed = starters.filter((m): m is Message => !!m)
    const readable = sealed.length ? await threadService.readableMessages(sealed) : []
    const byId = new Map(readable.map((m) => [m.id, m]))
    return {
      posts: page.map((row, i) => ({
        ...row,
        applied_tags: row.applied_tags ?? [],
        auto_archived: row.auto_archived === true,
        last_read_at: row.last_read_at ?? null,
        starter: starters[i] ? (byId.get(starters[i]!.id) ?? starters[i]) : null,
        starter_reactions: (row.starter?.reactions ?? []).map(reactionGroupOf),
      })),
      hasMore: rows.length > limit,
      sort: options.sort ?? sortOfRows(rows),
    }
  }

  /**
   * Opens a post: title, tags and its first message in one call (create_forum_post). The
   * message is encrypted as a thread reply of the forum is (ThreadService.sendThreadMessage).
   * A post AutoMod blocks comes back without a thread and with the block notice, and is
   * thrown as the AUTOMOD_BLOCKED rejection of a blocked channel message.
   */
  async createPost(params: {
    channelId: string
    serverId: string | null
    title: string
    tagIds: string[]
    content: any[]
    metadata?: Record<string, unknown>
  }): Promise<{ threadId: string; message: Message }> {
    const [limits, profileId] = await Promise.all([messageLimits(), authContextService.getCurrentProfileId()])
    const textLen = messageTextLength(params.content as any)
    if (textLen > limits.maxLength) {
      throw Object.assign(
        new Error(`Message is too long (${textLen.toLocaleString()} / ${limits.maxLength.toLocaleString()} characters).`),
        { code: 'MESSAGE_TOO_LONG' },
      )
    }
    if (params.content.filter((p: any) => p?.type === 'file').length > limits.maxMedia) {
      throw new Error(`Maximum ${limits.maxMedia} media attachments per message`)
    }

    const encryptionParams = () => ({
      serverId: params.serverId,
      channelId: params.channelId,
      senderId: profileId,
      content: params.content,
    })
    const messageOf = (payload: EncryptedChannelPayload | null) => ({
      content: payload ? payload.content : params.content,
      encrypted: !!payload,
      encryption_metadata: payload ? payload.encryption_metadata : null,
      ...(payload ? { media_paths: payload.media_paths } : {}),
      metadata: { created_via: 'harmony_client', ...(params.metadata ?? {}) },
    })
    const call = (message: ReturnType<typeof messageOf>) =>
      supabase.rpc('create_forum_post', {
        p_channel_id: params.channelId,
        p_title: params.title.trim(),
        p_tag_ids: params.tagIds,
        p_message: message,
      })

    const encrypt = await channelRequiresEncryption(params.channelId)
    let message = messageOf(encrypt ? await encryptChannelContent(encryptionParams()) : null)
    let { data, error } = await call(message)
    if (error && !encrypt && isChannelEncryptedRefusal(error)) {
      message = messageOf(await encryptAfterPlaintextRefusal(encryptionParams(), error))
      ;({ data, error } = await call(message))
    }
    if (error) {
      if (isChannelEncryptedRefusal(error)) throw channelEncryptionError('changed', error)
      const rejection = moderationRejectionFromError(error)
      if (rejection) throw Object.assign(new Error(rejection.message), { code: rejection.code, details: rejection.details })
      throw error
    }
    const result = data as unknown as {
      thread_id: string | null
      message: Message | null
      blocked?: Partial<AutoModBlockNotice> | null
    }
    if (!result?.thread_id || !result.message) {
      const notice = result?.blocked && Object.keys(result.blocked).length ? result.blocked : null
      throw Object.assign(new Error(describeBlockNotice(notice)), { code: 'AUTOMOD_BLOCKED', details: notice })
    }
    const row = result.message
    const shown: Message = row.encrypted ? { ...row, content: params.content, decrypted: true } : row
    return { threadId: result.thread_id, message: shown }
  }

  /** Marks a post read for this account (mark_thread_as_read). Returns the marker; null when the post cannot be viewed. */
  async markPostRead(threadId: string): Promise<string | null> {
    const { data, error } = await supabase.rpc('mark_thread_as_read', { p_thread_id: threadId })
    if (error) throw error
    return (data as string | null) ?? null
  }

  async setPostTags(threadId: string, tagIds: string[]): Promise<string[]> {
    const { data, error } = await supabase.rpc('set_forum_post_tags', { p_thread_id: threadId, p_tag_ids: tagIds })
    if (error) throw error
    return (data ?? []) as string[]
  }

  async setPostPinned(threadId: string, pinned: boolean): Promise<void> {
    const { error } = await supabase.rpc('set_forum_post_pinned', { p_thread_id: threadId, p_pinned: pinned })
    if (error) throw error
  }

  /**
   * Changes the listed tags that carry an id, adds the others and deletes `removedIds`. A tag
   * in neither list is left as it is (save_forum_tags).
   */
  async saveTags(channelId: string, tags: NewForumTag[], removedIds: string[] = []): Promise<ForumTag[]> {
    const { data, error } = await supabase.rpc('save_forum_tags', {
      p_channel_id: channelId,
      p_removed: removedIds,
      p_tags: tags.map((tag) => ({
        ...(tag.id ? { id: tag.id } : {}),
        name: tag.name,
        emoji: tag.emoji_id ? null : (tag.emoji ?? null),
        emoji_id: tag.emoji_id ?? null,
        moderated: !!tag.moderated,
      })),
    })
    if (error) throw error
    return (data ?? []) as ForumTag[]
  }

  async updateSettings(channelId: string, settings: Omit<ForumSettings, 'channel_id'>): Promise<ForumSettings> {
    const { data, error } = await supabase.rpc('update_forum_settings', {
      p_channel_id: channelId,
      p_default_sort: settings.default_sort,
      p_default_layout: settings.default_layout,
      p_require_tag: settings.require_tag,
      p_default_reaction_emoji: settings.default_reaction_emoji_id ? null : settings.default_reaction_emoji,
      p_default_reaction_emoji_id: settings.default_reaction_emoji_id,
    }).single()
    if (error) throw error
    return data as ForumSettings
  }
}

export const forumService = new ForumService()
