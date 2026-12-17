/**
 * Forum channels across instances (migrations 20261203100001, 20261203100002).
 *
 * A forum (channels.type 15) is described as a text channel, so an instance without forums keeps
 * a text channel whose "started a thread" notices open the posts as threads:
 *
 *   { "type": "harmony:TextChannel", "channelType": "text", ...,
 *     "harmony:forum": {
 *       "sort": "activity" | "creation", "layout": "list" | "gallery", "requireTag": boolean,
 *       "defaultReaction": null | { "emoji": "<unicode>" } | <Emoji>,
 *       "tags": [{ "id": "<uuid>", "name", "moderated": boolean,
 *                  "emoji"?: "<unicode>" | <Emoji> }]        position order, at most 20
 *     } }
 *
 * <Emoji> is { "type": "Emoji", "id": "<group>/emojis/<uuid>", "name": ":name:", "icon": { "url" } },
 * an emoji of harmony:emojis (copyMirror.ts). The property sits on a harmony:channels entry, the
 * channel document and a channel's Add or Update object. Every one replaces what a copy holds:
 * a tag absent from the list is deleted. Tag ids are the host's; a copy keeps them, so
 * threads.applied_tags names the same tags everywhere.
 *
 * ChatThread:
 *   "harmony:appliedTags": ["<tag uuid>"]   at most 5, in order; absent: the tags stay
 *   "harmony:pinned": boolean               absent: the pin stays
 *
 * A copy maps the property to type 15, forum_settings and forum_tags. A custom emoji resolves to
 * the copy's mirror of it (emojis.ap_id) in the copy's server; one not mirrored is dropped.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '../utils/logger.js';
import { getFullEmojiUrl } from '../utils/urlUtils.js';
import { emojiApId } from './copyMirror.js';

export const FORUM_CHANNEL_TYPE = 15;
export const HARMONY_FORUM = 'harmony:forum';
export const HARMONY_APPLIED_TAGS = 'harmony:appliedTags';
export const HARMONY_PINNED = 'harmony:pinned';
/** A closed ChatThread: the idle sweep closed it (threads.auto_archived), not a person. */
export const HARMONY_AUTO_ARCHIVED = 'harmony:autoArchived';

/** save_forum_tags: at most 20 tags in a forum. */
export const MAX_FORUM_TAGS = 20;
/** threads_applied_tags_limit. */
export const MAX_POST_TAGS = 5;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMOJI_NAME = /^[A-Za-z0-9_+-]{1,64}$/;
/** forum_tags_emoji_check, forum_settings_reaction_check. */
const UNICODE_EMOJI = /^\S{1,64}$/u;
/** forum_tags_name_length_check. */
const MAX_TAG_NAME = 20;

export type ForumSort = 'activity' | 'creation';
export type ForumLayout = 'list' | 'gallery';

export interface ApCustomEmoji {
  type: 'Emoji';
  id: string;
  name: string;
  icon: { type: 'Image'; url: string };
}

export type ApForumEmoji = string | ApCustomEmoji;

export interface ApForumTag {
  id: string;
  name: string;
  moderated: boolean;
  emoji?: ApForumEmoji;
}

export interface ApForum {
  sort: ForumSort;
  layout: ForumLayout;
  requireTag: boolean;
  defaultReaction: { emoji: string } | ApCustomEmoji | null;
  tags: ApForumTag[];
}

/** An emoji as a forum carries it: unicode text, or the id of a custom emoji of the Group. */
export interface ParsedForumEmoji {
  unicode?: string;
  apId?: string;
}

export interface ParsedForumTag {
  id: string;
  name: string;
  moderated: boolean;
  emoji: ParsedForumEmoji | null;
}

export interface ParsedForum {
  sort: ForumSort;
  layout: ForumLayout;
  requireTag: boolean;
  defaultReaction: ParsedForumEmoji | null;
  tags: ParsedForumTag[];
}

interface EmojiRow {
  id: string;
  name: string | null;
  url: string | null;
}

function customEmoji(serverUrl: string, row: EmojiRow | undefined): ApCustomEmoji | undefined {
  const url = getFullEmojiUrl(row?.url ?? null);
  if (!row || !url || typeof row.name !== 'string' || !EMOJI_NAME.test(row.name)) return undefined;
  return { type: 'Emoji', id: emojiApId(serverUrl, row.id), name: `:${row.name}:`, icon: { type: 'Image', url } };
}

/**
 * harmony:forum per forum channel among `channelIds`; other channels map to nothing.
 * `serverUrl` is the Group of the channels' server. A read failure throws: a document without
 * the property leaves a copy's forum as it is, one with a partial tag list deletes tags.
 */
export async function forumProperties(
  supabase: SupabaseClient,
  channelIds: string[],
  serverUrl: string,
): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  if (channelIds.length === 0) return out;
  const { data: forums, error: forumError } = await supabase
    .from('channels')
    .select('id')
    .in('id', channelIds)
    .eq('type', FORUM_CHANNEL_TYPE);
  if (forumError) throw new Error(`Forum channels not read: ${forumError.message}`);
  const ids = (forums ?? []).map((c: any) => c.id as string);
  if (ids.length === 0) return out;

  const [settings, tags] = await Promise.all([
    supabase.from('forum_settings').select('*').in('channel_id', ids),
    supabase.from('forum_tags').select('*').in('channel_id', ids)
      .order('position', { ascending: true }).order('created_at', { ascending: true }),
  ]);
  if (settings.error) throw new Error(`Forum settings not read: ${settings.error.message}`);
  if (tags.error) throw new Error(`Forum tags not read: ${tags.error.message}`);

  const emojiIds = [
    ...(settings.data ?? []).map((s: any) => s.default_reaction_emoji_id),
    ...(tags.data ?? []).map((t: any) => t.emoji_id),
  ].filter((id): id is string => typeof id === 'string');
  const emojis = new Map<string, EmojiRow>();
  if (emojiIds.length > 0) {
    const { data, error } = await supabase
      .from('emojis')
      .select('id, name, url')
      .in('id', [...new Set(emojiIds)])
      .is('deleted_at', null);
    if (error) throw new Error(`Forum emojis not read: ${error.message}`);
    for (const e of data ?? []) emojis.set(e.id, e as EmojiRow);
  }

  const settingsOf = new Map((settings.data ?? []).map((s: any) => [s.channel_id, s]));
  for (const id of ids) {
    const s: any = settingsOf.get(id) ?? {};
    const reaction = s.default_reaction_emoji_id
      ? customEmoji(serverUrl, emojis.get(s.default_reaction_emoji_id)) ?? null
      : (typeof s.default_reaction_emoji === 'string' ? { emoji: s.default_reaction_emoji } : null);
    const forum: ApForum = {
      sort: s.default_sort === 'creation' ? 'creation' : 'activity',
      layout: s.default_layout === 'gallery' ? 'gallery' : 'list',
      requireTag: s.require_tag === true,
      defaultReaction: reaction,
      tags: (tags.data ?? [])
        .filter((t: any) => t.channel_id === id)
        .sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0))
        .slice(0, MAX_FORUM_TAGS)
        .map((t: any) => {
          const emoji = t.emoji_id ? customEmoji(serverUrl, emojis.get(t.emoji_id)) : (t.emoji ?? undefined);
          return { id: t.id, name: t.name, moderated: t.moderated === true, ...(emoji ? { emoji } : {}) };
        }),
    };
    out.set(id, { [HARMONY_FORUM]: forum });
  }
  return out;
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return trimmed ? [...trimmed].slice(0, max).join('') : null;
}

/** An emoji of a forum: unicode text, or a custom emoji under `groupUrl`. */
function parseEmoji(value: unknown, groupUrl: string): ParsedForumEmoji | null {
  if (typeof value === 'string') {
    const emoji = value.trim();
    return UNICODE_EMOJI.test(emoji) ? { unicode: emoji } : null;
  }
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.emoji === 'string') return parseEmoji(v.emoji, groupUrl);
  const prefix = `${groupUrl}/emojis/`;
  if (v.type !== 'Emoji' || typeof v.id !== 'string' || !v.id.startsWith(prefix)) return null;
  return UUID.test(v.id.slice(prefix.length)) ? { apId: v.id } : null;
}

/**
 * harmony:forum of a channel entry or object of the Group `groupUrl`; null when it carries none
 * (a text or voice channel, or a host without forums).
 */
export function parseForum(object: unknown, groupUrl: string): ParsedForum | null {
  const value = (object as Record<string, unknown> | null | undefined)?.[HARMONY_FORUM];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const f = value as Record<string, unknown>;
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const tags: ParsedForumTag[] = [];
  for (const entry of Array.isArray(f.tags) ? f.tags : []) {
    if (tags.length >= MAX_FORUM_TAGS) break;
    if (!entry || typeof entry !== 'object') continue;
    const t = entry as Record<string, unknown>;
    const name = text(t.name, MAX_TAG_NAME);
    if (typeof t.id !== 'string' || !UUID.test(t.id) || !name) continue;
    const id = t.id.toLowerCase();
    if (seenIds.has(id) || seenNames.has(name.toLowerCase())) continue;
    seenIds.add(id);
    seenNames.add(name.toLowerCase());
    tags.push({ id, name, moderated: t.moderated === true, emoji: parseEmoji(t.emoji, groupUrl) });
  }
  return {
    sort: f.sort === 'creation' ? 'creation' : 'activity',
    layout: f.layout === 'gallery' ? 'gallery' : 'list',
    requireTag: f.requireTag === true,
    defaultReaction: parseEmoji(f.defaultReaction, groupUrl),
    tags,
  };
}

/** Copy emoji rows of `serverId` mirroring the Group emojis `apIds`. */
async function mirroredEmojis(
  supabase: SupabaseClient,
  serverId: string,
  apIds: string[],
): Promise<Map<string, string>> {
  if (apIds.length === 0) return new Map();
  const { data, error } = await supabase
    .from('emojis')
    .select('id, ap_id')
    .eq('server_id', serverId)
    .in('ap_id', [...new Set(apIds)])
    .is('deleted_at', null)
    .is('ap_removed_at', null);
  if (error) {
    logger.warn(`Forum emojis of copy ${serverId} not read: ${error.message}`);
    return new Map();
  }
  return new Map((data ?? []).map((e: any) => [e.ap_id as string, e.id as string]));
}

/**
 * A copy's forum `channelId` of server `serverId` as `forum` describes it: forum_settings, and
 * forum_tags with the host's ids, a tag absent from the list deleted. A tag id held by another
 * channel is skipped.
 */
export async function applyForumToCopy(
  supabase: SupabaseClient,
  channelId: string,
  serverId: string,
  forum: ParsedForum,
): Promise<void> {
  const apIds = [forum.defaultReaction?.apId, ...forum.tags.map((t) => t.emoji?.apId)]
    .filter((id): id is string => typeof id === 'string');
  const emojiOf = await mirroredEmojis(supabase, serverId, apIds);
  const columns = (emoji: ParsedForumEmoji | null) => {
    const emojiId = emoji?.apId ? emojiOf.get(emoji.apId) ?? null : null;
    return { emoji: emojiId ? null : (emoji?.unicode ?? null), emoji_id: emojiId };
  };

  const reaction = columns(forum.defaultReaction);
  const { error: settingsError } = await supabase.from('forum_settings').upsert({
    channel_id: channelId,
    default_sort: forum.sort,
    default_layout: forum.layout,
    require_tag: forum.requireTag,
    default_reaction_emoji: reaction.emoji,
    default_reaction_emoji_id: reaction.emoji_id,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'channel_id' });
  if (settingsError) logger.warn(`Forum settings of ${channelId} not stored: ${settingsError.message}`);

  const { data: held, error: heldError } = await supabase
    .from('forum_tags')
    .select('id, channel_id')
    .or(`channel_id.eq.${channelId}${forum.tags.length ? `,id.in.(${forum.tags.map((t) => t.id).join(',')})` : ''}`);
  if (heldError) {
    logger.warn(`Forum tags of ${channelId} not read: ${heldError.message}`);
    return;
  }
  const ownerOf = new Map((held ?? []).map((t: any) => [t.id as string, t.channel_id as string]));
  const listed = new Set(forum.tags.map((t) => t.id));
  const gone = [...ownerOf].filter(([id, owner]) => owner === channelId && !listed.has(id)).map(([id]) => id);
  if (gone.length > 0) {
    const { error } = await supabase.from('forum_tags').delete().in('id', gone);
    if (error) logger.warn(`Forum tags of ${channelId} not removed: ${error.message}`);
  }

  const rows = forum.tags
    .map((t, position) => ({ t, position }))
    .filter(({ t }) => (ownerOf.get(t.id) ?? channelId) === channelId)
    .map(({ t, position }) => ({
      id: t.id,
      channel_id: channelId,
      name: t.name,
      moderated: t.moderated,
      position,
      ...columns(t.emoji),
    }));
  if (rows.length < forum.tags.length) {
    logger.warn(`Forum ${channelId}: ${forum.tags.length - rows.length} tag id(s) held by another channel skipped`);
  }
  if (rows.length > 0) {
    const { error } = await supabase.from('forum_tags').upsert(rows, { onConflict: 'id' });
    if (error) logger.warn(`Forum tags of ${channelId} not stored: ${error.message}`);
  }
}

/** channels.type of a channel entry or object: 15 with harmony:forum, else 1 or 0 by its type. */
export function copyChannelType(object: any, groupUrl: string): number {
  if (parseForum(object, groupUrl)) return FORUM_CHANNEL_TYPE;
  return object?.type === 'harmony:VoiceChannel' || object?.type === 1 || object?.channelType === 'voice' ? 1 : 0;
}

/** harmony:appliedTags of a ChatThread: tag uuids, in order, at most 5; undefined when absent. */
export function parseAppliedTags(object: unknown): string[] | undefined {
  const value = (object as Record<string, unknown> | null | undefined)?.[HARMONY_APPLIED_TAGS];
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== 'string' || !UUID.test(v)) continue;
    const id = v.toLowerCase();
    if (!out.includes(id)) out.push(id);
    if (out.length >= MAX_POST_TAGS) break;
  }
  return out;
}

/** harmony:pinned of a ChatThread; undefined when absent. */
export function parsePinned(object: unknown): boolean | undefined {
  const value = (object as Record<string, unknown> | null | undefined)?.[HARMONY_PINNED];
  return typeof value === 'boolean' ? value : undefined;
}

/** Thread properties of a forum post for a ChatThread. */
export function threadForumProperties(thread: { applied_tags?: unknown; pinned?: unknown }): Record<string, unknown> {
  return {
    [HARMONY_APPLIED_TAGS]: Array.isArray(thread.applied_tags) ? thread.applied_tags : [],
    [HARMONY_PINNED]: thread.pinned === true,
  };
}

export interface ForumTagRules {
  moderated: Set<string>;
  known: Set<string>;
  requireTag: boolean;
}

/** Tags and settings of forum `channelId`; null when the channel is not a forum. Throws when a read fails. */
export async function forumTagRules(supabase: SupabaseClient, channelId: string): Promise<ForumTagRules | null> {
  const { data: channel, error: channelError } = await supabase.from('channels').select('type').eq('id', channelId).maybeSingle();
  if (channelError) throw new Error(`channel ${channelId} not read: ${channelError.message}`);
  if (Number(channel?.type) !== FORUM_CHANNEL_TYPE) return null;
  const [{ data: tags, error: tagsError }, { data: settings, error: settingsError }] = await Promise.all([
    supabase.from('forum_tags').select('id, moderated').eq('channel_id', channelId),
    supabase.from('forum_settings').select('require_tag').eq('channel_id', channelId).maybeSingle(),
  ]);
  const failed = tagsError ?? settingsError;
  if (failed) throw new Error(`tags of forum ${channelId} not read: ${failed.message}`);
  return {
    known: new Set((tags ?? []).map((t: any) => t.id as string)),
    moderated: new Set((tags ?? []).filter((t: any) => t.moderated === true).map((t: any) => t.id as string)),
    requireTag: settings?.require_tag === true,
  };
}

/**
 * Tags a creator's post takes from `requested` on the host, given `current` (empty for a new
 * post), as forum_post_tags_checked: unknown tags dropped; a moderated tag added or removed
 * without MANAGE_THREADS keeps its current state; at most 5. `refusal` names a Create the host
 * refuses: a moderated tag applied without MANAGE_THREADS, or no tag in a forum requiring one.
 */
export function creatorPostTags(
  rules: ForumTagRules,
  requested: string[],
  current: string[],
  moderator: boolean,
): { tags: string[]; refusal: string | null } {
  const known = requested.filter((id) => rules.known.has(id));
  let refusal: string | null = null;
  let tags = known;
  if (!moderator) {
    const changed = [...rules.moderated].filter((id) => known.includes(id) !== current.includes(id));
    if (changed.length > 0) refusal = 'a moderated tag needs MANAGE_THREADS';
    tags = [
      ...known.filter((id) => !rules.moderated.has(id) || current.includes(id)),
      ...current.filter((id) => rules.moderated.has(id) && !known.includes(id)),
    ];
  }
  tags = tags.slice(0, MAX_POST_TAGS);
  if (!refusal && rules.requireTag && rules.known.size > 0 && tags.length === 0) {
    refusal = 'this forum requires a tag';
  }
  return { tags, refusal };
}
