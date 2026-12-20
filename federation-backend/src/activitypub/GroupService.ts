/**
 * GroupService - Servers as ActivityPub Groups
 * 
 * Implements federated Discord servers using ActivityPub Group actors.
 * Enables users from multiple Harmony instances to join the same server.
 * 
 * Protocol Design:
 * - Servers are exposed as ActivityPub `Group` actors
 * - Channels are embedded as `harmony:channels` extension
 * - Messages reference channels via `context` property
 * - Join/Leave activities control membership
 * - Private servers and channels @everyone cannot view are served only to a
 *   signed remote member that can view them (groupAccess.ts)
 */

import { withInteractionActors } from './interactionLine.js';
import { Router, Request, Response } from 'express';
import { getSupabaseClient } from '../config/supabase.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { logger } from '../utils/logger.js';
import config from '../config/index.js';
import { SignatureService } from './SignatureService.js';
import { DeliveryQueue } from './DeliveryQueue.js';
import { activityIdHeldByAnother, activityIdIsStorable } from './inboxClaim.js';
import { clientIp, inboxLimiter, instanceInboxLimit, signerInstanceKey } from '../middleware/rateLimit.js';
import { getFullEmojiUrl, getFullServerBannerUrl, getFullServerIconUrl } from '../utils/urlUtils.js';
import { PUBLIC_AUDIENCE } from '../utils/privateMedia.js';
import {
  canReadServer,
  historyFilter,
  isPublicView,
  loadGroupAccess,
  loadHistoryCutoffs,
  readableChannelIds,
  verifiedSigner,
  type GroupAccess,
} from './groupAccess.js';
import { getServerActorKeys, serverActorPublicKey } from './ServerActor.js';
import { loadSystemPeople, systemNote, SYSTEM_NOTE_TYPES } from './systemNotes.js';
import { HARMONY_CONTEXT, HARMONY_NS } from './harmonyContext.js';
import { categoryFlagProperties, channelFlagProperties } from './channelFlags.js';
import { forumProperties } from './forumFederation.js';
import { groupDiscoverability, instanceFederationOpen } from './serverDirectory.js';
import { channelMessageActivity, messageObjectId, withParentObjectIds } from './channelMessageActivity.js';
import { HARMONY_DRIVE_LINKS, withDriveLinkFiles } from './driveLinkFiles.js';
import { withCardActors } from '../utils/cardUsers.js';
import { withMessagePolls } from './messagePolls.js';
import { groupAuthorOf } from './groupAuthor.js';
import { addresses } from './audience.js';
import {
  emojisToAp,
  HARMONY_CROSS_SERVER_EMOJIS,
  HARMONY_EMOJIS,
  HARMONY_MEMBER_ROLES,
  HARMONY_PINNED_AT,
  HARMONY_PINS,
  HARMONY_ROLES,
  MAX_EMOJIS,
  MAX_PINS,
  pinsAdvert,
  pinsCollectionId,
  roleApId,
  rolesToAp,
  summarizePins,
  type ApEmoji,
  type ApRole,
  type PinSummary,
} from './copyMirror.js';
import {
  HARMONY_INSTANCE_RULES,
  HARMONY_WELCOME,
  instanceRulesToAp,
  welcomeToAp,
  type ApWelcome,
} from './groupWelcome.js';

const router = Router();

// channels.type: 0 = text, 1 = voice, 2 = category, 15 = forum (described as text, forumFederation.ts).
const CHANNEL_TYPE_VOICE = 1;
const CHANNEL_TYPE_CATEGORY = 2;

/** Rows per read; PostgREST answers at most max-rows (1000 on Supabase) to one request. */
const READ_PAGE = 1000;

/** Channel ids per pinned-row read: the `in` list stays under 2 KB of query string. */
const PIN_CHANNEL_CHUNK = 50;

/**
 * Convert server to ActivityPub Group
 */
function serverToGroup(
  server: any, 
  channels: any[], 
  memberCount: number,
  ownerProfile: any | null,
  hostDomain: string,
  publicKeyPem: string | null,
  display: {
    roles: ApRole[] | null;
    pins: Map<string, PinSummary> | null;
    flags?: Map<string, Record<string, unknown>>;
    emojis?: ApEmoji[] | null;
    welcome?: ApWelcome | null;
    instanceRules?: string[];
  } = { roles: null, pins: null },
  instanceOpen = false,
): any {
  const serverUrl = `https://${hostDomain}/servers/${server.id}`;
  
  const ownerApId = ownerProfile?.federated_id || 
    (ownerProfile?.username ? `https://${hostDomain}/users/${ownerProfile.username}` : null);

  return {
    '@context': [
      'https://www.w3.org/ns/activitystreams',
      'https://w3id.org/security/v1',
      {
        toot: 'http://joinmastodon.org/ns#',
        discoverable: 'toot:discoverable',
        Emoji: 'toot:Emoji',
        harmony: HARMONY_NS,
        'ChatServer': 'harmony:ChatServer',
        'TextChannel': 'harmony:TextChannel',
        'VoiceChannel': 'harmony:VoiceChannel',
        'channels': 'harmony:channels',
        'forum': 'harmony:forum',
        'memberCount': 'harmony:memberCount',
        'federationEnabled': 'harmony:federationEnabled',
      },
    ],
    id: serverUrl,
    type: 'Group',
    'harmony:type': 'ChatServer',
    // WebFinger handle (acct:{preferredUsername}@domain). Lets remote instances
    // resolve and verify this Group the standard Fediverse way.
    preferredUsername: server.slug || undefined,
    name: server.name,
    summary: server.description || '',
    inbox: `${serverUrl}/inbox`,
    outbox: `${serverUrl}/outbox`,
    members: `${serverUrl}/members`,
    followers: `${serverUrl}/followers`,
    
    // Server owner
    attributedTo: ownerApId,
    
    published: server.created_at,
    updated: server.updated_at || server.created_at,
    
    // Member count for discovery
    'harmony:memberCount': memberCount,
    // False: a Join from another instance is refused.
    'harmony:federationEnabled': server.federation_enabled === true,
    // Flags naming a message of the server reach its moderators (1.8.12); older hosts drop them.
    'harmony:acceptsReports': true,
    // Polls in its channels federate (1.9.3, activitypub/messagePolls.ts): a copy's members vote
    // through this Group. Older hosts keep a poll on the instance it was posted on.
    'harmony:polls': true,
    // A Drive link's file part is a link, not an upload (1.9.10, driveLinkFiles.ts): a copy's
    // members send their Drive links' files.
    [HARMONY_DRIVE_LINKS]: true,
    'harmony:suspended': server.suspended_at
      ? { at: server.suspended_at, reason: server.suspended_reason ?? null }
      : null,
    
    // Icon - omit default so remote instances use their own fallback
    icon: (() => {
      const url = getFullServerIconUrl(server.icon);
      return url ? { type: 'Image', url, mediaType: 'image/webp' } : undefined;
    })(),
    
    // Banner (ActivityPub uses 'image' for header/banner)
    image: (() => {
      const url = getFullServerBannerUrl(server.banner);
      return url ? { type: 'Image', url } : undefined;
    })(),
    
    // Display-only roles of the server (copyMirror.ts); absent when unread.
    ...(display.roles ? { [HARMONY_ROLES]: display.roles } : {}),
    // Custom emojis of the server (copyMirror.ts); absent when unread.
    ...(display.emojis ? { [HARMONY_EMOJIS]: display.emojis } : {}),
    [HARMONY_CROSS_SERVER_EMOJIS]: server.allow_cross_server_emojis !== false,
    // Welcome screen and rules (groupWelcome.ts); absent when unread.
    ...(display.welcome ? { [HARMONY_WELCOME]: display.welcome } : {}),
    ...(display.instanceRules?.length ? { [HARMONY_INSTANCE_RULES]: display.instanceRules } : {}),

    // Harmony extension: Channel structure
    'harmony:channels': channels.map(c => {
      let channelType: string;
      if (c.type === CHANNEL_TYPE_CATEGORY) {
        channelType = 'category';
      } else if (c.type === CHANNEL_TYPE_VOICE) {
        channelType = 'voice';
      } else {
        channelType = 'text';
      }
      
      return {
        type: channelType === 'category' ? 'harmony:Category' : 
              (channelType === 'voice' ? 'harmony:VoiceChannel' : 'harmony:TextChannel'),
        id: `${serverUrl}/channels/${c.id}`,
        localId: c.id,
        name: c.name,
        position: c.order || c.position || 0,
        order: c.order || c.position || 0,
        category: c.category ? `${serverUrl}/channels/${c.category}` : null,
        categoryId: c.category,
        description: c.description || undefined,
        channelType, // 'text', 'voice', or 'category'
        ...(display.flags?.get(c.id) ?? {}),
        ...(channelType !== 'category' && display.pins?.has(c.id)
          ? { [HARMONY_PINS]: pinsAdvert(`${serverUrl}/channels/${c.id}`, display.pins.get(c.id)!) }
          : {}),
      };
    }),
    
    // Listed across federation, and open to anyone (serverDirectory.ts).
    ...groupDiscoverability(server, instanceOpen),
    manuallyApprovesFollowers: false, // Auto-accept joins for public servers
    
    // Key of the Group's own activities (ServerActor.ts).
    publicKey: publicKeyPem ? serverActorPublicKey(server.id, publicKeyPem) : undefined,
  };
}

/**
 * Group document for a caller who may not read the server: what a remote
 * Join by invite needs (id, inbox, key, and the name its reference row
 * stores) and no channels, member count or owner.
 */
function serverToJoinStub(server: any, hostDomain: string, publicKeyPem: string | null): any {
  const serverUrl = `https://${hostDomain}/servers/${server.id}`;
  return {
    '@context': [
      'https://www.w3.org/ns/activitystreams',
      'https://w3id.org/security/v1',
      {
        harmony: HARMONY_NS,
        'ChatServer': 'harmony:ChatServer',
        'federationEnabled': 'harmony:federationEnabled',
      },
    ],
    id: serverUrl,
    type: 'Group',
    'harmony:type': 'ChatServer',
    // A server closed to other instances keeps only what verifies its Reject: id, inbox, key.
    ...(server.federation_enabled === true ? { name: server.name } : {}),
    inbox: `${serverUrl}/inbox`,
    'harmony:federationEnabled': server.federation_enabled === true,
    'harmony:acceptsReports': true,
    discoverable: false,
    manuallyApprovesFollowers: true,
    publicKey: publicKeyPem ? serverActorPublicKey(server.id, publicKeyPem) : undefined,
  };
}

/** PEM of the Group's key, generated on first use; null when it cannot be read or stored. */
async function groupPublicKey(serverId: string): Promise<string | null> {
  try {
    return (await getServerActorKeys(serverId)).publicKey;
  } catch (error) {
    logger.error(`Group key of server ${serverId} unavailable:`, error);
    return null;
  }
}

const PRIVATE_CACHE = 'private, no-store';

/**
 * 404 for an unknown id and for one the caller may not read alike: same
 * status, body and headers, so a response never confirms a private id.
 */
function notFound(res: Response, what: 'Server' | 'Channel'): void {
  res.status(404).json({ error: `${what} not found` });
}

/**
 * Cache-Control for a response. Public only when it holds nothing beyond what
 * an unsigned caller reads; `Vary: Signature` where a signed caller can be
 * served more at the same URL.
 */
function setCaching(res: Response, shareable: boolean, publicValue: string, variesBySigner: boolean): void {
  if (!shareable) {
    res.setHeader('Cache-Control', PRIVATE_CACHE);
    return;
  }
  res.setHeader('Cache-Control', publicValue);
  if (variesBySigner) res.setHeader('Vary', 'Signature');
}

/** The server's id and name, as a message's Note names them. */
async function serverNameRow(supabase: ReturnType<typeof getSupabaseClient>, serverId: string): Promise<{ id: string; name: string | null }> {
  const { data } = await supabase.from('servers').select('id, name').eq('id', serverId).maybeSingle();
  return { id: serverId, name: data?.name ?? null };
}

async function accessFor(req: Request): Promise<GroupAccess | null> {
  return loadGroupAccess(req.params.serverId, await verifiedSigner(req));
}

/** The server's roles as harmony:roles lists them; null when they cannot be read. */
export async function loadApRoles(supabase: ReturnType<typeof getSupabaseClient>, serverId: string, serverUrl: string): Promise<ApRole[] | null> {
  const { data, error } = await supabase
    .from('server_roles')
    .select('id, name, color, position, hoist, mentionable, unicode_emoji, is_default')
    .eq('server_id', serverId);
  if (error) {
    logger.error(`Roles of server ${serverId} not read: ${error.message}`);
    return null;
  }
  return rolesToAp(serverUrl, data || []);
}

/**
 * The server's custom emojis as harmony:emojis lists them, oldest first; null when they cannot be
 * read. Removed emojis (deleted_at) are left out.
 */
export async function loadApEmojis(supabase: ReturnType<typeof getSupabaseClient>, serverId: string, serverUrl: string): Promise<ApEmoji[] | null> {
  const { data, error } = await supabase
    .from('emojis')
    .select('id, name, url')
    .eq('server_id', serverId)
    .eq('scope', 'server')
    .is('deleted_at', null)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(MAX_EMOJIS);
  if (error) {
    logger.error(`Emojis of server ${serverId} not read: ${error.message}`);
    return null;
  }
  return emojisToAp(serverUrl, (data || []).map((e: any) => ({ id: e.id, name: e.name, url: getFullEmojiUrl(e.url) })));
}

/**
 * The server's welcome screen as harmony:welcome carries it; `serverRules` (servers.rules) stands
 * in for a server with no screen row. Null when the screen cannot be read.
 */
export async function loadApWelcome(
  supabase: ReturnType<typeof getSupabaseClient>,
  serverId: string,
  serverRules: unknown,
): Promise<ApWelcome | null> {
  const { data, error } = await supabase
    .from('server_welcome_screens')
    .select('enabled, message, rules, require_acceptance, enabled_at, acceptance_required_at')
    .eq('server_id', serverId)
    .maybeSingle();
  if (error) {
    logger.error(`Welcome screen of server ${serverId} not read: ${error.message}`);
    return null;
  }
  return welcomeToAp(data ?? null, serverRules);
}

/** This instance's rules as harmony:instanceRules lists them; empty when unread or unset. */
export async function loadInstanceRules(supabase: ReturnType<typeof getSupabaseClient>): Promise<string[]> {
  const { data, error } = await supabase
    .from('instance_config')
    .select('config_value')
    .eq('config_key', 'instance_rules')
    .maybeSingle();
  if (error) {
    logger.warn(`Instance rules not read: ${error.message}`);
    return [];
  }
  return instanceRulesToAp(data?.config_value);
}

/**
 * A pinned row the pins collection serves a Note of: a notice of a type with a Note, or a message
 * someone speaks for. The rows channelNotes drops are exactly the others.
 */
function servesNote(row: any): boolean {
  if (row.is_system) return SYSTEM_NOTE_TYPES.has(row.metadata?.type);
  if (row.author?.username) return true;
  return !!row.bot_id && groupAuthorOf(row, row.bot) !== null;
}

/** Newest pin first, a pin with no time last: the order of the pins collection. */
function byPinnedAtDesc(a: any, b: any): number {
  const ta = a.pinned_at ? Date.parse(a.pinned_at) : NaN;
  const tb = b.pinned_at ? Date.parse(b.pinned_at) : NaN;
  if (Number.isNaN(ta)) return Number.isNaN(tb) ? 0 : 1;
  if (Number.isNaN(tb)) return -1;
  return tb - ta;
}

/**
 * Pinned rows of a channel its pins collection serves the reader, from `since` on, newest pin
 * first; null when they cannot be read.
 */
async function pinnedRows(
  supabase: ReturnType<typeof getSupabaseClient>,
  channelId: string,
  since: string | undefined,
): Promise<any[] | null> {
  let query = supabase
    .from('messages')
    .select(NOTE_ROW_SELECT)
    .eq('channel_id', channelId)
    .eq('is_pinned', true)
    .eq('is_deleted', false);
  if (since !== undefined) query = query.gte('created_at', since);
  const { data, error } = await query
    .order('pinned_at', { ascending: false, nullsFirst: false })
    .limit(MAX_PINS);
  if (error) {
    logger.error(`Pins of channel ${channelId} not read: ${error.message}`);
    return null;
  }
  return (data || []).filter(servesNote);
}

/**
 * What each channel's pins collection serves a reader without a history cutoff (pinnedRows): the
 * count and newest pin, read a chunk of channels and a page of rows at a time. Null when any read
 * fails: a short count would have copies unpin what the host still pins.
 */
async function pinSummaries(
  supabase: ReturnType<typeof getSupabaseClient>,
  channelIds: string[],
): Promise<Map<string, PinSummary> | null> {
  const rowsOf = new Map<string, any[]>(channelIds.map(id => [id, []]));
  for (let i = 0; i < channelIds.length; i += PIN_CHANNEL_CHUNK) {
    const chunk = channelIds.slice(i, i + PIN_CHANNEL_CHUNK);
    for (let from = 0; ; from += READ_PAGE) {
      const { data, error } = await supabase
        .from('messages')
        .select(`id, channel_id, pinned_at, is_system, bot_id,
          system_type:metadata->>type, webhook:metadata->webhook, discord_user:metadata->discord_user, matrix_user:metadata->matrix_user,
          author:profiles!messages_user_id_fkey(username),
          bot:bots!messages_bot_id_fkey(id, username, display_name, avatar_url)`)
        .in('channel_id', chunk)
        .eq('is_pinned', true)
        .eq('is_deleted', false)
        // Not by id alone: the primary key would satisfy that order and scan every message.
        .order('pinned_at', { ascending: false, nullsFirst: false })
        .order('id')
        .range(from, from + READ_PAGE - 1);
      if (error) {
        logger.error(`Pinned messages not read: ${error.message}`);
        return null;
      }
      for (const row of (data || []) as any[]) {
        const metadata = { type: row.system_type, webhook: row.webhook, discord_user: row.discord_user, matrix_user: row.matrix_user };
        rowsOf.get(row.channel_id)?.push({ ...row, metadata });
      }
      if ((data || []).length < READ_PAGE) break;
    }
  }
  const summaries = new Map<string, PinSummary>();
  for (const [channelId, rows] of rowsOf) {
    const served = rows.sort(byPinnedAtDesc).slice(0, MAX_PINS).filter(servesNote);
    summaries.set(channelId, summarizePins(served.map(r => r.pinned_at)));
  }
  return summaries;
}

/**
 * GET /servers/:serverId - Server as ActivityPub Group
 *
 * A caller who may not read the server gets the Group stub a remote Join
 * needs. Everyone else gets the channels it may read.
 */
router.get(
  '/servers/:serverId',
  asyncHandler(async (req: Request, res: Response) => {
    const { serverId } = req.params;
    const supabase = getSupabaseClient();

    const access = await accessFor(req);
    if (!access) {
      notFound(res, 'Server');
      return;
    }

    const { data: server } = await supabase
      .from('servers')
      .select('*')
      .eq('id', serverId)
      .maybeSingle();

    if (!server) {
      notFound(res, 'Server');
      return;
    }

    const publicKeyPem = await groupPublicKey(server.id);

    if (!canReadServer(access)) {
      res.setHeader('Content-Type', 'application/activity+json');
      res.setHeader('Cache-Control', PRIVATE_CACHE);
      res.json(serverToJoinStub(server, config.INSTANCE_DOMAIN, publicKeyPem));
      return;
    }

    let ownerProfile = null;
    if (server.owner) {
      const { data: owner } = await supabase
        .from('profiles')
        .select('id, username, federated_id')
        .eq('id', server.owner)
        .single();
      ownerProfile = owner;
    }

    const { data: categories } = await supabase
      .from('channel_categories')
      .select('*')
      .eq('server_id', serverId)
      .order('order', { ascending: true });

    const { data: channelsData } = await supabase
      .from('channels')
      .select('*')
      .eq('server_id', serverId)
      .not('is_remote', 'is', true)
      .order('category', { ascending: true, nullsFirst: true })
      .order('order', { ascending: true });

    const readable = readableChannelIds(access);
    const allChannels = channelsData || [];
    const listedChannels = allChannels.filter(c => readable.has(c.id));

    // A category is listed when it holds a listed channel, as
    // channel_categories RLS shows it to a local member: an empty or private
    // category would name what it hides.
    const listedCategoryIds = new Set(listedChannels.map(c => c.category).filter(Boolean));
    const listedCategories = (categories || []).filter(cat => listedCategoryIds.has(cat.id));

    // Categories are exported as type 2 alongside channels.
    const channels = [
      ...listedCategories.map(cat => ({
        id: cat.id,
        name: cat.name,
        type: CHANNEL_TYPE_CATEGORY,
        order: cat.order || 0,
        category: null,
        description: null,
        server_id: serverId,
      })),
      ...listedChannels,
    ];

    const { count: memberCount } = await supabase
      .from('user_servers')
      .select('*', { count: 'exact', head: true })
      .eq('server_id', serverId)
      .eq('status', 'accepted');

    const serverUrl = `https://${config.INSTANCE_DOMAIN}/servers/${server.id}`;
    // Pins are advertised for the channels the reader reads whole: under a history cutoff the
    // count would follow whichever member signs. None without the cutoffs.
    const cutoffs = await loadHistoryCutoffs(serverId, access);
    const pins = cutoffs
      ? await pinSummaries(supabase, listedChannels.filter(c => !cutoffs.has(c.id)).map(c => c.id))
      : null;
    const flags = new Map([
      ...await channelFlagProperties(supabase, listedChannels.map(c => c.id)),
      ...await categoryFlagProperties(supabase, listedCategories.map(cat => cat.id)),
    ]);
    for (const [id, forum] of await forumProperties(supabase, listedChannels.map(c => c.id), serverUrl)) {
      flags.set(id, { ...(flags.get(id) ?? {}), ...forum });
    }

    const group = serverToGroup(
      server,
      channels,
      memberCount || 0,
      ownerProfile,
      config.INSTANCE_DOMAIN,
      publicKeyPem,
      {
        roles: await loadApRoles(supabase, server.id, serverUrl),
        pins,
        flags,
        emojis: await loadApEmojis(supabase, server.id, serverUrl),
        welcome: await loadApWelcome(supabase, server.id, server.rules),
        instanceRules: await loadInstanceRules(supabase),
      },
      await instanceFederationOpen(),
    );

    res.setHeader('Content-Type', 'application/activity+json');
    // 60s: name, channels and member count change rarely.
    setCaching(res, isPublicView(access, listedChannels.map(c => c.id)), 'public, max-age=60', true);
    res.json(group);
  })
);

/**
 * GET /servers/:serverId/channels/:channelId - Channel details
 * Returns channel as ActivityPub object that can be used as context for messages
 */
router.get(
  '/servers/:serverId/channels/:channelId',
  asyncHandler(async (req: Request, res: Response) => {
    const { serverId, channelId } = req.params;
    const supabase = getSupabaseClient();

    const access = await accessFor(req);
    if (!access || !readableChannelIds(access).has(channelId)) {
      notFound(res, 'Channel');
      return;
    }

    const { data: channel } = await supabase
      .from('channels')
      .select('*')
      .eq('id', channelId)
      .eq('server_id', serverId)
      .not('is_remote', 'is', true)
      .maybeSingle();

    if (!channel) {
      notFound(res, 'Channel');
      return;
    }

    const hostDomain = config.INSTANCE_DOMAIN;
    const serverUrl = `https://${hostDomain}/servers/${serverId}`;
    const channelUrl = `${serverUrl}/channels/${channelId}`;

    // Channel type: 0 = text, 1 = voice
    const channelType = channel.type === CHANNEL_TYPE_VOICE
      ? 'harmony:VoiceChannel'
      : 'harmony:TextChannel';
    const flags = await channelFlagProperties(supabase, [channelId]);
    const forum = (await forumProperties(supabase, [channelId], serverUrl)).get(channelId) ?? {};

    res.setHeader('Content-Type', 'application/activity+json');
    // 60s: channel metadata changes rarely.
    setCaching(res, isPublicView(access, [channelId]), 'public, max-age=60', false);
    res.json({
      '@context': [
        'https://www.w3.org/ns/activitystreams',
        {
          harmony: HARMONY_NS,
          'TextChannel': 'harmony:TextChannel',
          'VoiceChannel': 'harmony:VoiceChannel',
          'forum': 'harmony:forum',
        },
      ],
      id: channelUrl,
      type: channelType,
      name: channel.name,
      summary: channel.description || undefined,
      // The server this channel belongs to
      context: serverUrl,
      attributedTo: serverUrl,
      // Channel metadata
      position: channel.order || 0,
      published: channel.created_at,
      ...(flags.get(channelId) ?? {}),
      ...forum,
      // Collection of messages in this channel
      replies: `${channelUrl}/messages`,
    });
  })
);

/** Columns channelNotes reads of a message row. */
const NOTE_ROW_SELECT = `
  *,
  author:profiles!messages_user_id_fkey(id, username, federated_id, display_name, avatar_url),
  bot:bots!messages_bot_id_fkey(id, username, display_name, avatar_url)
`;

/**
 * Notes of a channel's rows (NOTE_ROW_SELECT), in row order. A system row of a type without a
 * Note (an AutoMod alert) and a row nobody speaks for are left out.
 */
async function channelNotes(
  supabase: ReturnType<typeof getSupabaseClient>,
  rows: any[],
  ctx: { serverId: string; channelId: string; channelName: string | null; mediaAudience: string },
): Promise<any[]> {
  const hostDomain = config.INSTANCE_DOMAIN;
  await withParentObjectIds(supabase, rows.filter((m: any) => !m.is_system));
  await withDriveLinkFiles(supabase, rows.filter((m: any) => !m.is_system));
  await withCardActors(supabase, rows.filter((m: any) => !m.is_system));
  await withInteractionActors(supabase, rows.filter((m: any) => !m.is_system));
  await withMessagePolls(supabase, rows);
  const people = await loadSystemPeople(supabase, rows.filter((m: any) => m.is_system));
  const server = await serverNameRow(supabase, ctx.serverId);
  return rows.flatMap((message: any) => {
    if (message.is_system) {
      const note = systemNote(message, { hostDomain, serverId: ctx.serverId, channelId: ctx.channelId, people });
      return note ? [note] : [];
    }
    // A bot, webhook or bridged message is the Group's (groupAuthor.ts).
    if (!message.author?.username) {
      const groupAuthor = message.bot_id ? groupAuthorOf(message, message.bot) : null;
      if (!groupAuthor) return [];
      message.groupAuthor = groupAuthor;
    }
    // The Note live delivery sends: attachments, emoji, threads, encryption.
    return [channelMessageActivity(message, server, ctx.channelId, ctx.channelName, 'Create', ctx.mediaAudience).object];
  });
}

/**
 * GET /servers/:serverId/channels/:channelId/messages - Channel message collection
 * GET /servers/:serverId/channels/:channelId/outbox   - the same collection
 *
 * The outbox alias is served in place rather than redirected: a signature
 * covers the request path, so a signed GET cannot follow a redirect.
 */
router.get(
  ['/servers/:serverId/channels/:channelId/messages', '/servers/:serverId/channels/:channelId/outbox'],
  asyncHandler(async (req: Request, res: Response) => {
    const { serverId, channelId } = req.params;
    const page = req.query.page ? parseInt(req.query.page as string) : undefined;
    const supabase = getSupabaseClient();
    const hostDomain = config.INSTANCE_DOMAIN;
    const messagesUrl = `https://${hostDomain}/servers/${serverId}/channels/${channelId}/messages`;

    const signer = await verifiedSigner(req);
    const access = await loadGroupAccess(serverId, signer);
    if (!access || !readableChannelIds(access).has(channelId)) {
      notFound(res, 'Channel');
      return;
    }
    // File URLs name the member's instance; anyone else reads public channels only.
    const mediaAudience = access.memberId && signer
      ? new URL(signer).host.toLowerCase()
      : PUBLIC_AUDIENCE;

    const { data: channel } = await supabase
      .from('channels')
      .select('id, name')
      .eq('id', channelId)
      .eq('server_id', serverId)
      .not('is_remote', 'is', true)
      .maybeSingle();

    if (!channel) {
      notFound(res, 'Channel');
      return;
    }

    const shareable = isPublicView(access, [channelId]);

    // Without READ_MESSAGE_HISTORY the reader gets messages from its membership on, as a local
    // member does from its join.
    const cutoffs = await loadHistoryCutoffs(serverId, access);
    if (!cutoffs) {
      notFound(res, 'Channel');
      return;
    }
    const since = cutoffs.get(channelId);

    if (!page) {
      let countQuery = supabase
        .from('messages')
        .select('*', { count: 'exact', head: true })
        .eq('channel_id', channelId)
        .eq('is_deleted', false);
      if (since !== undefined) countQuery = countQuery.gte('created_at', since);
      const { count } = await countQuery;

      res.setHeader('Content-Type', 'application/activity+json');
      // 10s: live messages are pushed; this absorbs simultaneous backfills.
      setCaching(res, shareable, 'public, max-age=10', false);
      res.json({
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: messagesUrl,
        type: 'OrderedCollection',
        totalItems: count || 0,
        first: `${messagesUrl}?page=1`,
      });
      return;
    }

    const limit = 50;
    const offset = (page - 1) * limit;

    let pageQuery = supabase
      .from('messages')
      .select(NOTE_ROW_SELECT)
      .eq('channel_id', channelId)
      .eq('is_deleted', false);
    if (since !== undefined) pageQuery = pageQuery.gte('created_at', since);
    const { data: messages } = await pageQuery
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    const items = await channelNotes(supabase, messages || [], { serverId, channelId, channelName: channel.name, mediaAudience });

    res.setHeader('Content-Type', 'application/activity+json');
    // 10s: live messages are pushed; pages serve backfill and sync. File URLs vary by signer.
    setCaching(res, shareable, 'public, max-age=10', true);
    res.json({
      '@context': ['https://www.w3.org/ns/activitystreams', HARMONY_CONTEXT],
      id: `${messagesUrl}?page=${page}`,
      type: 'OrderedCollectionPage',
      partOf: messagesUrl,
      orderedItems: items,
      next: (messages || []).length === limit ? `${messagesUrl}?page=${page + 1}` : undefined,
      prev: page > 1 ? `${messagesUrl}?page=${page - 1}` : undefined,
    });
  })
);

/**
 * GET /servers/:serverId/channels/:channelId/pins - the channel's pinned Notes, newest pin
 * first, each with harmony:pinnedAt (copyMirror.ts). Read under the channel's rules and history
 * cutoff, as its messages are; one page: a channel holds at most 50 pins.
 */
router.get(
  '/servers/:serverId/channels/:channelId/pins',
  asyncHandler(async (req: Request, res: Response) => {
    const { serverId, channelId } = req.params;
    const supabase = getSupabaseClient();
    const channelUrl = `https://${config.INSTANCE_DOMAIN}/servers/${serverId}/channels/${channelId}`;

    const signer = await verifiedSigner(req);
    const access = await loadGroupAccess(serverId, signer);
    if (!access || !readableChannelIds(access).has(channelId)) {
      notFound(res, 'Channel');
      return;
    }
    const mediaAudience = access.memberId && signer
      ? new URL(signer).host.toLowerCase()
      : PUBLIC_AUDIENCE;

    const { data: channel } = await supabase
      .from('channels')
      .select('id, name')
      .eq('id', channelId)
      .eq('server_id', serverId)
      .not('is_remote', 'is', true)
      .maybeSingle();
    const cutoffs = channel ? await loadHistoryCutoffs(serverId, access) : null;
    if (!channel || !cutoffs) {
      notFound(res, 'Channel');
      return;
    }

    const rows = await pinnedRows(supabase, channelId, cutoffs.get(channelId));
    if (!rows) {
      // An empty collection would have copies unpin everything.
      res.setHeader('Cache-Control', PRIVATE_CACHE);
      res.status(503).json({ error: 'Pins unavailable' });
      return;
    }
    const notes = await channelNotes(supabase, rows, { serverId, channelId, channelName: channel.name, mediaAudience });
    const pinnedAt = new Map(rows.map((r: any) => [messageObjectId(r.id, r.metadata?.ap_id), r.pinned_at]));
    const items = notes.map((note: any) => ({ ...note, [HARMONY_PINNED_AT]: pinnedAt.get(note.id) ?? null }));

    res.setHeader('Content-Type', 'application/activity+json');
    // 10s, as the messages collection: pins are pushed.
    setCaching(res, isPublicView(access, [channelId]), 'public, max-age=10', true);
    res.json({
      '@context': ['https://www.w3.org/ns/activitystreams', HARMONY_CONTEXT],
      id: pinsCollectionId(channelUrl),
      type: 'OrderedCollection',
      totalItems: items.length,
      orderedItems: items,
    });
  })
);

/** Members per page of a Group's members collection. */
export const MEMBERS_PAGE_SIZE = 500;

/** User ids per role lookup: an id list in the query string stays under 4 KB. */
const ROLE_LOOKUP_CHUNK = 100;

/**
 * harmony:memberRoles of a members page: each member holding a role other than the default one.
 * Null when an assignment cannot be read: a short list would strip copies' members of roles.
 */
async function memberRoleEntries(
  supabase: ReturnType<typeof getSupabaseClient>,
  serverId: string,
  serverUrl: string,
  members: { userId: string; actor: string }[],
): Promise<{ member: string; roles: string[] }[] | null> {
  const rolesOf = new Map<string, string[]>();
  for (let i = 0; i < members.length; i += ROLE_LOOKUP_CHUNK) {
    const chunk = members.slice(i, i + ROLE_LOOKUP_CHUNK).map(m => m.userId);
    for (let from = 0; ; from += READ_PAGE) {
      const { data, error } = await supabase
        .from('user_roles')
        .select('user_id, role_id, role:server_roles!inner(is_default)')
        .eq('server_id', serverId)
        .in('user_id', chunk)
        .order('user_id')
        .order('role_id')
        .range(from, from + READ_PAGE - 1);
      if (error) {
        logger.error(`Role assignments of server ${serverId} not read: ${error.message}`);
        return null;
      }
      for (const row of data || []) {
        if ((row as any).role?.is_default === true) continue;
        rolesOf.set(row.user_id, [...(rolesOf.get(row.user_id) ?? []), roleApId(serverUrl, row.role_id)]);
      }
      if ((data || []).length < READ_PAGE) break;
    }
  }
  return members
    .filter(m => rolesOf.has(m.userId))
    .map(m => ({ member: m.actor, roles: rolesOf.get(m.userId)!.sort() }));
}

/**
 * GET /servers/:serverId/members - Member collection
 */
router.get(
  '/servers/:serverId/members',
  asyncHandler(async (req: Request, res: Response) => {
    const { serverId } = req.params;
    const page = req.query.page ? parseInt(req.query.page as string) : undefined;
    const supabase = getSupabaseClient();
    const hostDomain = config.INSTANCE_DOMAIN;
    const membersUrl = `https://${hostDomain}/servers/${serverId}/members`;

    const access = await accessFor(req);
    if (!access || !canReadServer(access)) {
      notFound(res, 'Server');
      return;
    }

    if (!page) {
      const { count } = await supabase
        .from('user_servers')
        .select('*', { count: 'exact', head: true })
        .eq('server_id', serverId)
        .eq('status', 'accepted');

      res.setHeader('Content-Type', 'application/activity+json');
      // 60s: membership changes occasionally.
      setCaching(res, access.isPublic, 'public, max-age=60', false);
      res.json({
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: membersUrl,
        type: 'OrderedCollection',
        totalItems: count || 0,
        first: `${membersUrl}?page=1`,
      });
      return;
    }

    // Paginated member list. Harmony before 1.8.12 reads page 1 only, once, when one of its
    // users joins: one page holds every member of most servers.
    const limit = MEMBERS_PAGE_SIZE;
    const offset = (page - 1) * limit;

    const { data: memberships } = await supabase
      .from('user_servers')
      .select(`
        user_id,
        created_at,
        member_instance,
        profile:profiles!user_servers_user_id_fkey(id, username, federated_id, display_name, avatar_url, is_local)
      `)
      .eq('server_id', serverId)
      .eq('status', 'accepted')
      .order('created_at', { ascending: true })
      .range(offset, offset + limit - 1);

    const members = (memberships || []).map((m: any) => ({
      userId: m.user_id as string,
      actor: (m.profile?.federated_id ||
        (m.profile?.is_local ? `https://${hostDomain}/users/${m.profile?.username}` : null)) as string | null,
    })).filter((m): m is { userId: string; actor: string } => !!m.actor);
    const items = members.map(m => m.actor);
    const memberRoles = await memberRoleEntries(supabase, serverId, `https://${hostDomain}/servers/${serverId}`, members);

    res.setHeader('Content-Type', 'application/activity+json');
    // 60s: membership changes occasionally.
    setCaching(res, access.isPublic, 'public, max-age=60', false);
    res.json({
      '@context': ['https://www.w3.org/ns/activitystreams', HARMONY_CONTEXT],
      id: `${membersUrl}?page=${page}`,
      type: 'OrderedCollectionPage',
      partOf: membersUrl,
      orderedItems: items,
      ...(memberRoles ? { [HARMONY_MEMBER_ROLES]: memberRoles } : {}),
      next: items.length === limit ? `${membersUrl}?page=${page + 1}` : undefined,
    });
  })
);

/**
 * GET /servers/:serverId/outbox - Server outbox (messages of the channels the
 * caller may read, as Create activities)
 */
router.get(
  '/servers/:serverId/outbox',
  asyncHandler(async (req: Request, res: Response) => {
    const { serverId } = req.params;
    const supabase = getSupabaseClient();
    const page = req.query.page ? parseInt(req.query.page as string) : undefined;

    const hostDomain = config.INSTANCE_DOMAIN;
    const serverUrl = `https://${hostDomain}/servers/${serverId}`;
    const outboxUrl = `${serverUrl}/outbox`;

    const signer = await verifiedSigner(req);
    const access = await loadGroupAccess(serverId, signer);
    if (!access || !canReadServer(access)) {
      notFound(res, 'Server');
      return;
    }
    // Attachment URLs name the member's instance; anyone else reads public channels only.
    const mediaAudience = access.memberId && signer
      ? new URL(signer).host.toLowerCase()
      : PUBLIC_AUDIENCE;

    const channelIds = [...readableChannelIds(access)];
    const shareable = isPublicView(access, channelIds);
    const cutoffs = await loadHistoryCutoffs(serverId, access);
    const inHistory = cutoffs ? historyFilter(channelIds, cutoffs) : null;

    if (!page) {
      let total = 0;
      if (inHistory) {
        const { count } = await supabase
          .from('messages')
          .select('*', { count: 'exact', head: true })
          .or(inHistory)
          .eq('is_deleted', false);
        total = count || 0;
      }

      res.setHeader('Content-Type', 'application/activity+json');
      // 15s: backfill only.
      setCaching(res, shareable, 'public, max-age=15', true);
      res.json({
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: outboxUrl,
        type: 'OrderedCollection',
        totalItems: total,
        first: `${outboxUrl}?page=1`,
      });
      return;
    }

    const limit = 20;
    const offset = (page - 1) * limit;

    let messages: any[] = [];
    if (inHistory) {
      const { data } = await supabase
        .from('messages')
        .select(`
          *,
          channel:channels!messages_channel_id_fkey(id, name),
          author:profiles!messages_user_id_fkey(id, username, federated_id, display_name),
          bot:bots!messages_bot_id_fkey(id, username, display_name, avatar_url)
        `)
        .or(inHistory)
        .eq('is_deleted', false)
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);
      messages = data || [];
    }

    await withParentObjectIds(supabase, messages.filter((m: any) => !m.is_system));
    await withDriveLinkFiles(supabase, messages.filter((m: any) => !m.is_system));
    await withCardActors(supabase, messages.filter((m: any) => !m.is_system));
    await withInteractionActors(supabase, messages.filter((m: any) => !m.is_system));
    await withMessagePolls(supabase, messages);
    const server = await serverNameRow(supabase, serverId);
    const people = await loadSystemPeople(supabase, messages.filter((m: any) => m.is_system));
    const items = messages.flatMap((message: any) => {
      if (message.is_system) {
        const note = systemNote(message, {
          hostDomain, serverId, channelId: message.channel?.id, people, html: true,
        });
        if (!note) return [];
        return [{
          '@context': [
            'https://www.w3.org/ns/activitystreams',
            HARMONY_CONTEXT,
          ],
          id: `${serverUrl}/activities/${message.id}`,
          type: 'Create',
          actor: serverUrl,
          published: message.created_at,
          to: [`${serverUrl}/members`],
          cc: [],
          object: { ...note, audience: serverUrl, 'harmony:channelName': message.channel?.name, 'harmony:serverId': serverId },
        }];
      }
      // A bot, webhook or bridged message is the Group's (groupAuthor.ts).
      if (!message.author?.username) {
        const groupAuthor = message.bot_id ? groupAuthorOf(message, message.bot) : null;
        if (!groupAuthor) return [];
        message.groupAuthor = groupAuthor;
      }
      // The Create live delivery sends: attachments, emoji, threads, encryption.
      return [channelMessageActivity(message, server, message.channel?.id, message.channel?.name, 'Create', mediaAudience)];
    });

    res.setHeader('Content-Type', 'application/activity+json');
    // 15s: backfill only.
    setCaching(res, shareable, 'public, max-age=15', true);
    res.json({
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: `${outboxUrl}?page=${page}`,
      type: 'OrderedCollectionPage',
      partOf: outboxUrl,
      orderedItems: items,
      next: messages.length === limit ? `${outboxUrl}?page=${page + 1}` : undefined,
      prev: page > 1 ? `${outboxUrl}?page=${page - 1}` : undefined,
    });
  })
);

/**
 * POST /servers/:serverId/inbox - Receive Join/Leave/Message activities
 */
router.post(
  '/servers/:serverId/inbox',
  inboxLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const { serverId } = req.params;
    const activity = req.body;
    const actorUrl = typeof activity.actor === 'string' ? activity.actor : activity.actor?.id;
    let verifiedSigner: string | null = null;

    const signature = req.headers.signature as string;
    if (!signature) {
      if (config.REQUIRE_VALID_SIGNATURES) {
        logger.warn(`Rejecting unsigned server inbox activity from ${actorUrl}`);
        res.status(401).json({ error: 'Missing HTTP Signature' });
        return;
      }
      logger.warn(`Accepting unsigned server inbox activity from ${actorUrl} (REQUIRE_VALID_SIGNATURES=false)`);
    } else {
      const rawBody = (req as any).rawBody as Buffer | undefined;
      const verification = await SignatureService.verifySignature(
        signature,
        req.headers as Record<string, string>,
        req.method,
        req.originalUrl || req.path,
        rawBody || activity,
        req.protocol,
      );

      if (!verification.verified) {
        if (config.REQUIRE_VALID_SIGNATURES) {
          logger.warn(`Rejecting server inbox activity with invalid signature: ${verification.error}`);
          res.status(401).json({ error: `Invalid HTTP Signature: ${verification.error}` });
          return;
        }
        logger.warn(`Accepting invalid signature on server inbox (REQUIRE_VALID_SIGNATURES=false)`);
      } else if (verification.actorUrl) {
        // Strict match, as on the user inbox. Every handler here
        // treats `activity.actor` as the member acting; same-domain
        // delegation would let any user on a host act as any other user on
        // it. Harmony peers sign server-inbox deliveries with the actor's key.
        const actorMatch = !!actorUrl && SignatureService.verifyActorMatch(actorUrl, verification.actorUrl);
        if (!actorMatch && config.REQUIRE_VALID_SIGNATURES) {
          logger.warn(`Rejecting: actor mismatch on server inbox. Activity: ${actorUrl}, Signer: ${verification.actorUrl}`);
          res.status(403).json({ error: 'Actor mismatch' });
          return;
        }
        verifiedSigner = verification.actorUrl;
      }
    }

    // Per-instance budget, keyed on the verified signer, never on the body.
    if (!(await instanceInboxLimit(res, signerInstanceKey(verifiedSigner, clientIp(req))))) {
      return;
    }
    DeliveryQueue.noteSignedRequest(verifiedSigner);

    // Store + claim for idempotency, same machinery as the user inbox: a
    // redelivered activity must not run its side effects twice. Activities
    // that can't be stored (missing id, ap_type outside the DB constraint)
    // are processed without a claim rather than dropped.
    const supabase = getSupabaseClient();
    let claimedForProcessing = false;
    if (activityIdIsStorable(activity.id, actorUrl)) {
      let originDomain: string | null = null;
      try {
        originDomain = actorUrl ? new URL(actorUrl).hostname.toLowerCase() : null;
      } catch {
        originDomain = null;
      }
      const normalizedType = activity.type === 'EmojiReact' ? 'EmojiReaction' : activity.type;
      const { error: storeError } = await supabase.rpc('upsert_ap_activity', {
        p_ap_id: activity.id,
        p_ap_type: normalizedType,
        p_actor_ap_id: actorUrl,
        p_activity_data: activity,
        p_origin_domain: originDomain,
        p_to_addresses: addresses(activity.to),
        p_cc_addresses: addresses(activity.cc),
        p_is_local: false,
      });
      if (storeError) {
        logger.warn(`Could not store server inbox activity ${activity.id}: ${storeError.message}`);
      } else {
        const { data: claimed, error: claimError } = await supabase.rpc('claim_ap_activity', {
          p_ap_id: activity.id,
        });
        if (!claimError && claimed === false && !(await activityIdHeldByAnother(supabase, activity.id, actorUrl))) {
          logger.info(`Skipping already-processed server inbox activity ${activity.id}`);
          res.status(202).json({ message: 'Activity already processed' });
          return;
        }
        claimedForProcessing = !claimError && claimed !== false;
      }
    }

    const { processServerInboxActivity } = await import('./ServerInboxHandler.js');
    try {
      await processServerInboxActivity(serverId, activity, { verifiedSigner });
    } catch (error) {
      if (claimedForProcessing) {
        await supabase.rpc('complete_ap_activity', {
          p_ap_id: activity.id,
          p_success: false,
          p_error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
    if (claimedForProcessing) {
      await supabase.rpc('complete_ap_activity', { p_ap_id: activity.id, p_success: true });
    }

    res.status(202).json({ message: 'Activity accepted' });
  })
);

export default router;

