import { supabase } from '../config/supabase.js'

/** channels.type of a forum (Discord GUILD_FORUM). */
export const FORUM_CHANNEL_TYPE = 15

export interface ForumTagRow {
  id: string
  channel_id?: string
  created_at?: string
  name: string
  emoji: string | null
  emoji_id: string | null
  moderated: boolean
  position: number
}

export interface ForumSettingsRow {
  require_tag: boolean
  default_sort: string
  default_layout: string
  default_reaction_emoji: string | null
  default_reaction_emoji_id: string | null
}

const SETTINGS_COLUMNS = 'channel_id, require_tag, default_sort, default_layout, default_reaction_emoji, default_reaction_emoji_id'
const TAG_COLUMNS = 'id, channel_id, name, emoji, emoji_id, moderated, position, created_at'

/** A forum tag as the bot API answers it. */
export function formatForumTag(tag: ForumTagRow) {
  return {
    id: tag.id,
    name: tag.name,
    emoji: tag.emoji ?? null,
    emoji_id: tag.emoji_id ?? null,
    moderated: !!tag.moderated,
    position: tag.position ?? 0,
  }
}

/** The forum object of GET /channels/:id/forum and FORUM_UPDATE; tags in position order. */
export function forumPayload(channelId: string, settings: ForumSettingsRow | null, tags: ForumTagRow[]) {
  return {
    channel_id: channelId,
    require_tag: !!settings?.require_tag,
    default_sort: settings?.default_sort ?? 'activity',
    default_layout: settings?.default_layout ?? 'list',
    default_reaction_emoji: settings?.default_reaction_emoji ?? null,
    default_reaction_emoji_id: settings?.default_reaction_emoji_id ?? null,
    tags: [...tags]
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')))
      .map(formatForumTag),
  }
}

export type ForumPayload = ReturnType<typeof forumPayload>

/** threads columns of the thread object's idle fields. */
export const THREAD_IDLE_COLUMNS = 'auto_archived, auto_archive_duration'

export interface ThreadIdleFields {
  archived: boolean | null
  auto_archived?: boolean | null
  auto_archive_duration?: number | null
}

/** Whether auto_archive_threads() closed the thread (threads.auto_archived), not a person. */
export function archivedForInactivity(thread: ThreadIdleFields): boolean {
  return thread.archived === true && thread.auto_archived === true
}

/**
 * The forum objects of `channelIds` that are forums, tags in position order. Throws when a read
 * fails.
 */
export async function loadForums(channelIds: string[]): Promise<Map<string, ForumPayload>> {
  const out = new Map<string, ForumPayload>()
  if (channelIds.length === 0) return out
  const { data: channels, error: channelError } = await supabase
    .from('channels')
    .select('id, type')
    .in('id', channelIds)
  if (channelError) throw new Error(channelError.message)
  const forumIds = ((channels ?? []) as Array<{ id: string; type: number }>)
    .filter((c) => c.type === FORUM_CHANNEL_TYPE)
    .map((c) => c.id)
  if (forumIds.length === 0) return out
  const [{ data: settings, error: settingsError }, { data: tags, error: tagsError }] = await Promise.all([
    supabase.from('forum_settings').select(SETTINGS_COLUMNS).in('channel_id', forumIds),
    supabase
      .from('forum_tags')
      .select(TAG_COLUMNS)
      .in('channel_id', forumIds)
      .order('position', { ascending: true })
      .order('created_at', { ascending: true }),
  ])
  if (settingsError) throw new Error(settingsError.message)
  if (tagsError) throw new Error(tagsError.message)
  for (const id of forumIds) {
    const row = ((settings ?? []) as Array<ForumSettingsRow & { channel_id: string }>).find((s) => s.channel_id === id) ?? null
    out.set(id, forumPayload(id, row, ((tags ?? []) as ForumTagRow[]).filter((t) => t.channel_id === id)))
  }
  return out
}
