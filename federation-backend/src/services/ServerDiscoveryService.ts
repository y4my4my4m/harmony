/**
 * ServerDiscoveryService - discovery, join and sync for servers hosted on
 * other Harmony instances.
 */

import { Router, Request, Response } from 'express';
import { getSupabaseClient, getSupabaseClientWithAuth } from '../config/supabase.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { logger } from '../utils/logger.js';
import { actorHostname } from '../utils/mentionParts.js';
import { inboundRawContent } from '../utils/inboundContent.js';
import { withKnownCardUsers } from '../utils/cardUsers.js';
import config from '../config/index.js';
import { validateExternalHostname, safeFetch } from '../utils/ssrfProtection.js';
import { discoveryLimiter } from '../middleware/rateLimit.js';
import { sameOrigin, urlHost } from '../utils/apOrigin.js';
import { isChatServerObject, isChatServerTypeName } from '../activitypub/chatServerType.js';
import { clearJoinInFlight, markJoinInFlight } from '../activitypub/joinsInFlight.js';
import { SignatureService } from '../activitypub/SignatureService.js';
import { loadGroupAccess } from '../activitypub/groupAccess.js';
import { resolveMessageInChannel, resolveThreadInChannel } from '../activitypub/channelWriteAuthz.js';
import { localProfileIdFromBearer } from '../middleware/auth.js';
import { INVITE_REFUSALS } from '../utils/inviteRefusals.js';
import { isGroupBlockedHere, isServerBlockedHere, joinRefusalHere, serverBlockedRefusal } from '../activitypub/instanceServerBlocks.js';
import {
  getFullAvatarUrl,
  getFullServerBannerUrl,
  getFullServerIconUrl,
  isDefaultServerIcon,
} from '../utils/urlUtils.js';
import { federationUserAgent } from '../utils/userAgent.js';
import { HARMONY_SYSTEM, noteContentText, parseHarmonySystem, systemActorUrls, systemMetadata, type HarmonySystem } from '../activitypub/systemNotes.js';
import { HARMONY_NS } from '../activitypub/harmonyContext.js';
import { HARMONY_AUTHOR, parseGroupAuthor, remoteAuthorMetadata, type GroupAuthor } from '../activitypub/groupAuthor.js';
import { applyPagePollState, preparePoll, storeInboundPoll } from '../activitypub/messagePolls.js';
import { federationSwitches } from './FederationSwitches.js';
import {
  HARMONY_INSTANCE_RULES,
  HARMONY_WELCOME,
  parseGroupWelcome,
  parseInstanceRules,
  ruleTitles,
} from '../activitypub/groupWelcome.js';
import {
  HARMONY_MEMBER_ROLES,
  HARMONY_PINNED_AT,
  HARMONY_PINS,
  HARMONY_EMOJIS,
  HARMONY_ROLES,
  MAX_PINS,
  parseCrossServerEmojis,
  parseGroupEmojis,
  parseGroupRoles,
  parseMemberRoles,
  parsePinnedAt,
  parsePinsAdvert,
  pinsAdvertKey,
  pinsCollectionId,
  summarizePins,
  type PinsAdvert,
} from '../activitypub/copyMirror.js';
import { hostFlagsOf } from '../activitypub/channelFlags.js';
import { HARMONY_DRIVE_LINKS } from '../activitypub/driveLinkFiles.js';
import { applyForumToCopy, FORUM_CHANNEL_TYPE, HARMONY_FORUM, parseForum } from '../activitypub/forumFederation.js';
import { CopyMirrorService } from './CopyMirrorService.js';
import { groupIsPublic } from '../activitypub/serverDirectory.js';
import { loadInvitePreview } from './invitePreview.js';

const router = Router();

const ownHost = config.INSTANCE_DOMAIN.toLowerCase();

/**
 * The row this instance holds for one of its members' messages, as a host's channel page names
 * it: by this instance's id (hosts from 1.9.0 serve the id a message arrived under), else the
 * member's row in that channel with no ap_id and a created_at within 2 s of `published` (an
 * earlier host names it by its own row, the timestamp cut to milliseconds or clamped to its
 * clock). The host's id is kept as metadata.host_ap_id, which reply references resolve
 * (resolveMessageInChannel). Null when there is none.
 */
async function ownMessageRow(
  supabase: any,
  channelId: string,
  authorId: string,
  note: any,
  messageUuid: string | undefined,
): Promise<string | null> {
  if (urlHost(note.id) === ownHost) {
    if (!messageUuid) return null;
    const { data } = await supabase.from('messages').select('id')
      .eq('id', messageUuid).eq('channel_id', channelId).maybeSingle();
    return data?.id ?? null;
  }
  if (typeof note.id !== 'string') return null;
  const { data: linked } = await supabase.from('messages').select('id')
    .eq('channel_id', channelId).eq('metadata->>host_ap_id', note.id).limit(1).maybeSingle();
  if (linked) return linked.id;

  const published = Date.parse(note.published);
  if (Number.isNaN(published)) return null;
  const { data: candidates } = await supabase.from('messages').select('id, created_at, metadata')
    .eq('channel_id', channelId)
    .eq('user_id', authorId)
    .is('metadata->>ap_id', null)
    .is('metadata->>host_ap_id', null)
    .gte('created_at', new Date(published - 2000).toISOString())
    .lte('created_at', new Date(published + 2000).toISOString())
    .limit(20);
  const best = ((candidates ?? []) as Array<{ id: string; created_at: string; metadata: any }>)
    .sort((a, b) => Math.abs(Date.parse(a.created_at) - published) - Math.abs(Date.parse(b.created_at) - published))[0];
  if (!best) return null;
  await supabase.from('messages')
    .update({ metadata: { ...(best.metadata ?? {}), host_ap_id: note.id } })
    .eq('id', best.id)
    .is('metadata->>host_ap_id', null);
  return best.id;
}

/** Pages of a remote members collection one sync reads; a Harmony host serves 500 members a page. */
const MEMBER_SYNC_MAX_PAGES = 40;

/** Channels of a Group one sync reads pins of. */
const MAX_SYNCED_CHANNELS = 500;

/** Least time between two reads of a copy's members. */
const MEMBER_RESYNC_MS = 10 * 60_000;

/** Actors without a profile one member sync fetches at once. */
const MEMBER_FETCH_CONCURRENCY = 4;

/** Ids per `in` filter: the query string stays under 8 KB with URLs of 80 characters. */
const IN_CHUNK = 80;

/** Memberships per upsert. */
const MEMBERSHIP_BATCH = 500;

/** Rows per read; PostgREST answers at most max-rows (1000 on Supabase) to one request. */
const READ_PAGE = 1000;

/** Copies whose member sync runs in this process, with no job queue to hold it. */
const memberSyncsInProcess = new Set<string>();

/** `fn` over `items`, at most `limit` at once. */
async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

// API ROUTES

/**
 * GET /servers/discover
 * Discover a remote server by URL or handle
 */
router.get(
  '/servers/discover',
  discoveryLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const { url, handle } = req.query;

    if (!url && !handle) {
      return res.status(400).json({ error: 'Either url or handle is required' });
    }

    let serverData: any = null;

    if (url) {
      // Direct URL discovery
      serverData = await ServerDiscoveryService.fetchServerByUrl(url as string);
    } else if (handle) {
      // WebFinger discovery (format: server@domain.com or harmony://server@domain.com/name)
      serverData = await ServerDiscoveryService.discoverByWebFinger(handle as string);
    }

    if (!serverData) {
      return res.status(404).json({ error: 'Server not found' });
    }

    if (typeof serverData.id === 'string' && await isGroupBlockedHere(getSupabaseClient(), serverData.id)) {
      return res.status(403).json(serverBlockedRefusal());
    }

    // A Group of this instance joins locally whatever its federation setting; its stub may name
    // nothing, so the name comes from the row.
    const ownInstance = urlHost(serverData.id) === config.INSTANCE_DOMAIN.toLowerCase();
    let ownName: string | null = null;
    if (ownInstance && !serverData.name) {
      const ownId = serverData.id.match(/\/servers\/([a-f0-9-]{36})$/i)?.[1];
      if (ownId) {
        const { data: row } = await getSupabaseClient().from('servers').select('name').eq('id', ownId).maybeSingle();
        ownName = row?.name ?? null;
      }
    }

    return res.json({
      success: true,
      server: {
        id: serverData.id,
        name: serverData.name || ownName,
        description: serverData.summary || '',
        icon: serverData.icon?.url ?? null,
        banner: serverData.image?.url || null,
        memberCount: serverData.memberCount ?? serverData['harmony:memberCount'] ?? 0,
        channels: (serverData['harmony:channels'] || []).map((c: any) => {
          let type = 'text';
          if (c.type === 'harmony:VoiceChannel' || c.type === 1 || c.channelType === 'voice') {
            type = 'voice';
          } else if (c.type === 'harmony:Category' || c.type === 2 || c.channelType === 'category') {
            type = 'category';
          } else if (c && typeof c === 'object' && c[HARMONY_FORUM] && typeof c[HARMONY_FORUM] === 'object') {
            type = 'forum';
          }
          return {
            id: c.id,
            localId: c.localId,
            name: c.name,
            type,
            category: c.category,
            categoryId: c.categoryId,
            order: c.order || c.position || 0,
          };
        }),
        inbox: serverData.inbox,
        // Whether anyone may join (groupIsPublic), not the Group's toot:discoverable.
        discoverable: groupIsPublic(serverData),
        // Null when the Group does not say (instances before 1.8.10) or is this instance's own.
        federationEnabled: !ownInstance && typeof serverData['harmony:federationEnabled'] === 'boolean'
          ? serverData['harmony:federationEnabled']
          : null,
        // Shown before joining, as an invite's are (groupWelcome.ts). Empty from Harmony before 1.9.9.
        rules: ruleTitles(parseGroupWelcome(serverData[HARMONY_WELCOME])),
        instanceRules: parseInstanceRules(serverData[HARMONY_INSTANCE_RULES]),
      },
    });
  })
);

/**
 * POST /invites/resolve
 * Proxy invite resolution to a remote instance (avoids CORS)
 * Called by frontend when user pastes a remote invite link
 */
router.post(
  '/invites/resolve',
  discoveryLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const { instance, code } = req.body;

    if (!instance || !code) {
      return res.status(400).json({ error: 'instance and code are required' });
    }

    try {
      validateExternalHostname(instance);
    } catch (err: any) {
      return res.status(400).json({ error: `Invalid instance: ${err.message}` });
    }

    logger.info(`Proxying invite resolution: ${code} from ${instance}`);

    try {
      // Fetch invite info from the remote instance
      // Use /api/federation/invites/:code since remote instance also proxies through nginx
      const remoteResponse = await safeFetch(`https://${instance}/api/federation/invites/${code}`, {
        method: 'GET',
        headers: {
          'Accept': 'application/json',
          'User-Agent': federationUserAgent(),
        },
      });

      if (!remoteResponse.ok) {
        if (remoteResponse.status === 404) {
          return res.status(404).json({ error: 'Invite not found or expired' });
        }
        if (remoteResponse.status === 410) {
          return res.status(410).json({ error: 'Invite has expired or reached max uses' });
        }
        if (remoteResponse.status === 403) {
          const refusal = await remoteResponse.json().catch(() => null) as { code?: unknown } | null;
          if (refusal?.code === 'federation_disabled') {
            return res.status(403).json({
              error: 'This server does not accept members from other instances',
              code: 'federation_disabled',
              federationEnabled: false,
            });
          }
        }
        return res.status(remoteResponse.status).json({ 
          error: `Remote instance returned ${remoteResponse.status}` 
        });
      }

      const data = await remoteResponse.json();

      // The invite blob is attacker-controlled JSON. Before rendering a
      // preview, confirm the advertised server is a genuine ActivityPub Group
      // actor on the same instance the invite came from: a hostile host can
      // then neither fake the card nor point at someone else's real Group.
      // safeFetch (inside fetchServerByUrl) re-guards SSRF.
      const actorId: unknown = data?.server?.id;
      let actorVerified = false;
      if (typeof actorId === 'string') {
        try {
          const actorHost = new URL(actorId).host.toLowerCase();
          if (actorHost === instance.toLowerCase()) {
            const actor = await ServerDiscoveryService.fetchServerByUrl(actorId);
            if (actor) {
              // If the actor declares an inbox it must live on the same host too
              const inbox = actor.inbox || data?.server?.inbox;
              const inboxHost = inbox
                ? new URL(inbox, `https://${instance}`).host.toLowerCase()
                : actorHost;
              actorVerified = inboxHost === actorHost;
            }
          }
        } catch {
          actorVerified = false;
        }
      }

      if (!actorVerified) {
        logger.warn(`Invite actor verification failed: code=${code} instance=${instance} id=${String(actorId)}`);
        return res.status(422).json({
          error: 'Could not verify this as a genuine federated server',
        });
      }

      if (await isGroupBlockedHere(getSupabaseClient(), actorId as string)) {
        return res.status(403).json(serverBlockedRefusal());
      }

      // Convert relative URLs to absolute URLs using the remote instance
      const makeAbsolute = (url: string | null | undefined): string | null => {
        if (!url) return null;
        if (url.startsWith('http://') || url.startsWith('https://')) return url;
        // Handle relative URLs - prefix with remote instance
        return `https://${instance}${url.startsWith('/') ? '' : '/'}${url}`;
      };

      // Fix server icon - omit default so remote UIs use their own fallback
      if (data.server?.icon) {
        data.server.icon = isDefaultServerIcon(data.server.icon)
          ? null
          : makeAbsolute(data.server.icon);
      }

      // Fix creator avatar if present
      if (data.createdBy?.avatar) {
        data.createdBy.avatar = makeAbsolute(data.createdBy.avatar);
      }

      // Fix server owner avatar if present
      if (data.server?.owner?.avatar_url) {
        data.server.owner.avatar_url = makeAbsolute(data.server.owner.avatar_url);
      }

      return res.json(data);
    } catch (error: any) {
      logger.error(`Failed to resolve remote invite: ${error.message}`);
      return res.status(502).json({ error: 'Failed to connect to remote instance' });
    }
  })
);

/**
 * GET /invites/:code
 * Resolve an invite code and return server info
 * This endpoint is called by remote instances to validate invite links
 * Route is at /invites/:code so it works when nginx proxies /api/federation -> backend
 */
router.get(
  '/invites/:code',
  discoveryLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const { code } = req.params;
    const supabase = getSupabaseClient();

    const { data: invite, error: inviteError } = await supabase
      .from('invites')
      .select(`
        *,
        server:servers!invites_server_id_fkey(
          id, name, description, icon, banner, public, rules, federation_enabled,
          owner:profiles!servers_owner_fkey(username, display_name, avatar_url)
        ),
        creator:profiles!invites_created_by_fkey(username, display_name, avatar_url)
      `)
      .eq('code', code)
      .single();

    if (inviteError || !invite) {
      return res.status(404).json({ error: 'Invite not found' });
    }

    if (invite.expires_at && new Date(invite.expires_at) < new Date()) {
      return res.status(410).json({ error: 'Invite has expired' });
    }

    if (invite.max_uses > 0 && (invite.uses ?? 0) >= invite.max_uses) {
      return res.status(410).json({ error: 'Invite has reached maximum uses' });
    }

    // used marks a revoked invite, or one spent at its limit (checked above).
    if (invite.used) {
      return res.status(410).json({ error: 'Invite has been revoked' });
    }

    const server = invite.server;
    const hostDomain = config.INSTANCE_DOMAIN;

    // This endpoint answers other instances (local previews read get_invite_preview, which shows
    // the same card to anyone holding the code). A server closed to other instances refuses here,
    // so their join dialog says so instead of offering a Join that is always rejected.
    if (server?.federation_enabled !== true) {
      return res.status(403).json({
        error: 'This server does not accept members from other instances',
        code: 'federation_disabled',
        federationEnabled: false,
      });
    }

    const { count: memberCount } = await supabase
      .from('user_servers')
      .select('*', { count: 'exact', head: true })
      .eq('server_id', server.id)
      .eq('status', 'accepted');
    // get_invite_preview's count: members whose published presence is not offline.
    const preview = await loadInvitePreview(invite.code);

    const { data: categories } = await supabase
      .from('channel_categories')
      .select('id, name, order')
      .eq('server_id', server.id)
      .order('order', { ascending: true });

    const { data: channels } = await supabase
      .from('channels')
      .select('id, name, type, category, order, description')
      .eq('server_id', server.id)
      .not('is_remote', 'is', true)
      .order('order', { ascending: true });

    const serverApId = `https://${hostDomain}/servers/${server.id}`;

    // The invite holder joins as @everyone: the preview lists what @everyone
    // can view, and a category only when it holds such a channel or none.
    const access = await loadGroupAccess(server.id, null);
    const everyoneIds = access?.everyoneChannelIds ?? new Set<string>();
    const listed = (channels || []).filter(c => everyoneIds.has(c.id));
    const listedCategoryIds = new Set(listed.map(c => c.category).filter(Boolean));
    const occupiedCategoryIds = new Set((channels || []).map(c => c.category).filter(Boolean));

    const categoryList = (categories || [])
      .filter(cat => listedCategoryIds.has(cat.id) || !occupiedCategoryIds.has(cat.id))
      .map(cat => ({
        id: `${serverApId}/channels/${cat.id}`,
        localId: cat.id,
        name: cat.name,
        type: 'category',
        category: null,
        categoryId: null,
        order: cat.order || 0,
        description: null,
      }));

    const channelList = listed.map(c => ({
      id: `${serverApId}/channels/${c.id}`,
      localId: c.id,
      name: c.name,
      type: c.type === 1 ? 'voice' : 'text',
      category: c.category ? `${serverApId}/channels/${c.category}` : null,
      categoryId: c.category,
      order: c.order || 0,
      description: c.description,
    }));

    // Merge categories and channels
    const allChannels = [...categoryList, ...channelList];

    // rules travel with the invite so remote clients can show them pre-join
    const serverRules = Array.isArray(server.rules)
      ? server.rules.filter((r: unknown): r is string => typeof r === 'string' && r.trim().length > 0)
      : [];

    let instanceRules: string[] = [];
    const { data: instanceRulesRow } = await supabase
      .from('instance_config')
      .select('config_value')
      .eq('config_key', 'instance_rules')
      .maybeSingle();
    if (Array.isArray(instanceRulesRow?.config_value)) {
      instanceRules = instanceRulesRow.config_value.filter(
        (r: unknown): r is string => typeof r === 'string' && r.trim().length > 0
      );
    }

    return res.json({
      code: invite.code,
      expiresAt: invite.expires_at,
      maxUses: invite.max_uses,
      uses: invite.uses || 0,
      instanceRules,
      createdBy: invite.creator ? {
        username: invite.creator.username,
        displayName: invite.creator.display_name,
        avatar: getFullAvatarUrl(invite.creator.avatar_url),
      } : null,
      server: {
        id: serverApId,
        serverId: server.id,
        name: server.name,
        description: server.description || '',
        icon: getFullServerIconUrl(server.icon),
        banner: getFullServerBannerUrl(server.banner),
        memberCount: memberCount || 0,
        onlineCount: preview.status === 'valid' ? preview.preview.onlineCount : null,
        rules: serverRules,
        channels: allChannels,
        inbox: `${serverApId}/inbox`,
        // Members from other instances: a server with federation off refuses their Join.
        federationEnabled: server.federation_enabled === true,
      },
    });
  })
);

/**
 * POST /servers/join
 * Join a remote server
 */
router.post(
  '/servers/join',
  discoveryLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const { serverUrl, userId, inviteCode } = req.body;

    if (!serverUrl || !userId) {
      return res.status(400).json({ error: 'serverUrl and userId are required' });
    }

    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Authorization required' });
    }
    const supabaseAuth = getSupabaseClientWithAuth(authHeader.substring(7));
    const { data: { user: authUser }, error: authError } = await supabaseAuth.auth.getUser();
    if (authError || !authUser) {
      return res.status(401).json({ error: 'Invalid token' });
    }

    const supabase = getSupabaseClient();

    const { data: user, error: userError } = await supabase
      .from('profiles')
      .select('id, username, federated_id, inbox_url')
      .eq('id', userId)
      .eq('auth_user_id', authUser.id)
      .eq('is_local', true)
      .single();

    if (userError || !user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Outbound federation off: a Join to a Group elsewhere would never leave, and the membership
    // would stay pending. A server on this instance still joins locally.
    const federationOff = () => res.status(403).json({ error: 'Federation is off on this instance', code: 'INSTANCE_FEDERATION_OFF' });
    const outbound = (await federationSwitches()).outbound;
    if (!outbound && urlHost(serverUrl) !== config.INSTANCE_DOMAIN.toLowerCase()) return federationOff();

    const remoteServer = await ServerDiscoveryService.fetchServerByUrl(serverUrl);
    if (!remoteServer) {
      return res.status(404).json({ error: 'Remote server not found' });
    }

    // A Group with federation off answers every Join with a Reject, and its stub names nothing to
    // build a reference from. Nothing is created or sent. A Group on this instance joins locally.
    if (remoteServer['harmony:federationEnabled'] === false
      && urlHost(remoteServer.id) !== config.INSTANCE_DOMAIN.toLowerCase()) {
      return res.status(403).json({
        error: 'This server does not accept members from other instances',
        code: 'join_rejected',
        reason: 'This server does not accept members from other instances',
      });
    }

    // Check if we already have a local reference (by ap_id or by UUID extracted from URL)
    let { data: localServer } = await supabase
      .from('servers')
      .select('*')
      .eq('ap_id', remoteServer.id)
      .single();

    if (!localServer) {
      // Also check by UUID for same-instance servers that don't have ap_id set.
      // Only ids on this instance name a local row; a remote Group reusing a
      // local server's UUID would otherwise be joined, and its member list
      // synced, into that local server.
      const isOwnInstance = urlHost(remoteServer.id) === config.INSTANCE_DOMAIN.toLowerCase();
      const uuidMatch = isOwnInstance ? remoteServer.id.match(/\/servers\/([a-f0-9-]{36})$/i) : null;
      if (uuidMatch) {
        const { data: serverById } = await supabase
          .from('servers')
          .select('*')
          .eq('id', uuidMatch[1])
          .single();
        if (serverById) {
          localServer = serverById;
        }
      }
    }

    if (!localServer) {
      localServer = await ServerDiscoveryService.createLocalServerReference(remoteServer);
    }

    // A server hosted elsewhere that this instance blocked, or keeps this account out of.
    if (localServer?.is_local_server === false) {
      if (!outbound) return federationOff();
      const refusal = await joinRefusalHere(supabase, localServer.id, userId);
      if (refusal) return res.status(403).json(refusal);
    }

    const { data: existingMembership } = await supabase
      .from('user_servers')
      .select('id, status')
      .eq('server_id', localServer.id)
      .eq('user_id', userId)
      .single();

    // A server on this instance admits directly: a Join to our own Group has
    // no remote to answer it, and the row would stay pending.
    if (localServer.is_local_server !== false) {
      if (existingMembership && existingMembership.status !== 'pending') {
        return res.status(409).json({ error: 'Already a member', status: existingMembership.status });
      }

      if (!localServer.public) {
        if (typeof inviteCode !== 'string' || !inviteCode) {
          return res.status(403).json({ error: 'Private server requires invite code' });
        }
        const { data: refusal, error: inviteError } = await supabase.rpc('consume_invite', {
          p_server_id: localServer.id,
          p_code: inviteCode,
        });
        if (inviteError || refusal) {
          const reason = inviteError ? 'Invalid invite code' : INVITE_REFUSALS[refusal as string] ?? 'Invalid invite code';
          return res.status(403).json({ error: reason });
        }
      }

      const { error: localJoinError } = existingMembership
        ? await supabase.from('user_servers').update({ status: 'accepted' }).eq('id', existingMembership.id)
        : await supabase.from('user_servers').insert({
            server_id: localServer.id,
            user_id: userId,
            status: 'accepted',
            member_instance: config.INSTANCE_DOMAIN,
          });
      if (localJoinError) {
        logger.error('Failed to create local membership:', localJoinError);
        return res.status(500).json({ error: 'Failed to create membership' });
      }

      const { data: localDefaultChannel } = await supabase
        .from('channels')
        .select('id')
        .eq('server_id', localServer.id)
        .eq('type', 0)
        .order('order', { ascending: true })
        .limit(1)
        .maybeSingle();

      logger.info(`Local join: server=${localServer.id}, user=${userId}`);
      return res.json({
        success: true,
        message: 'Joined server',
        serverId: localServer.id,
        defaultChannelId: localDefaultChannel?.id || null,
        status: 'accepted',
      });
    }

    if (existingMembership) {
      return res.status(409).json({ 
        error: 'Already a member or pending',
        status: existingMembership.status 
      });
    }

    // Public servers: accept immediately so the user can interact right away.
    // Private servers: stay pending until we get an Accept from the remote.
    const isPublicServer = localServer.public !== false && groupIsPublic(remoteServer);
    const initialStatus = isPublicServer ? 'accepted' : 'pending';

    const joinActivity = ServerDiscoveryService.createJoinActivity(
      user.federated_id || `https://${config.INSTANCE_DOMAIN}/users/${user.username}`,
      remoteServer.id,
      inviteCode as string | undefined
    );

    // join_activity_id: a Reject removes this membership only when it names this Join.
    const { error: membershipError } = await supabase
      .from('user_servers')
      .insert({
        server_id: localServer.id,
        user_id: userId,
        status: initialStatus,
        member_instance: config.INSTANCE_DOMAIN,
        join_activity_id: joinActivity.id,
      });

    if (membershipError) {
      logger.error('Failed to create membership:', membershipError);
      return res.status(500).json({ error: 'Failed to create membership' });
    }

    markJoinInFlight(joinActivity.id);
    try {
      await ServerDiscoveryService.sendJoinRequest(
        remoteServer.inbox,
        joinActivity,
        userId
      );

      // A Harmony Group refuses a Join before it answers the delivery, so its Reject is stored
      // and has removed the membership by now (ActivityProcessor, Reject of a Join).
      const rejection = await ServerDiscoveryService.findJoinRejection(remoteServer.id, joinActivity.id);
      if (rejection) {
        await supabase
          .from('user_servers')
          .delete()
          .eq('server_id', localServer.id)
          .eq('user_id', userId);
        logger.info(`Join refused: server=${localServer.id}, reason=${rejection.reason ?? 'none given'}`);
        return res.status(403).json({
          error: rejection.reason || 'The server refused the join',
          code: 'join_rejected',
          reason: rejection.reason,
        });
      }
      // The membership can also go during the Join by the Group's Remove (a kick, a ban,
      // federation turned off); the host may still have admitted this Join.
      const { data: stillMember, error: memberReadError } = await supabase
        .from('user_servers')
        .select('id')
        .eq('server_id', localServer.id)
        .eq('user_id', userId)
        .maybeSingle();
      if (!memberReadError && !stillMember) {
        logger.warn(`Join unconfirmed: server=${localServer.id}, membership removed during the Join`);
        return res.status(409).json({
          error: 'The membership changed while joining; try again',
          code: 'join_unconfirmed',
        });
      }

      // A private Group lists channels only to members, and the reference
      // was built from what a non-member sees. Delivery is attempted inline,
      // so a host that admits on receipt already counts this user a member.
      if (!localServer.is_local_server) {
        await ServerDiscoveryService.syncRemoteServer(localServer.id, { asUserId: userId });
      }

      const { data: defaultChannel } = await supabase
        .from('channels')
        .select('id')
        .eq('server_id', localServer.id)
        .eq('type', 0)
        .order('order', { ascending: true })
        .limit(1)
        .maybeSingle();

      logger.info(`Join complete: server=${localServer.id}, status=${initialStatus}, defaultChannel=${defaultChannel?.id || 'none'}`);

      // A local server's members are its own rows; only remote references
      // mirror a remote member list. For a pending member it is read on Accept(Join).
      if (remoteServer.members && !localServer.is_local_server && initialStatus === 'accepted') {
        void ServerDiscoveryService.queueMemberSync(localServer.id, userId)
          .catch(err => logger.warn(`Member sync of ${localServer.id} not queued:`, err));
      }

      return res.json({
        success: true,
        message: isPublicServer ? 'Joined server' : 'Join request sent',
        serverId: localServer.id,
        defaultChannelId: defaultChannel?.id || null,
        status: initialStatus,
      });
    } catch (error) {
      // Rollback membership
      await supabase
        .from('user_servers')
        .delete()
        .eq('server_id', localServer.id)
        .eq('user_id', userId);

      logger.error('Failed to send join request:', error);
      return res.status(500).json({ error: 'Failed to send join request' });
    } finally {
      clearJoinInFlight(joinActivity.id);
    }
  })
);

/**
 * POST /servers/leave
 * Leave a remote server
 */
router.post(
  '/servers/leave',
  discoveryLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const { serverId, userId } = req.body;

    if (!serverId || !userId) {
      return res.status(400).json({ error: 'serverId and userId are required' });
    }

    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Authorization required' });
    }
    const supabaseAuth = getSupabaseClientWithAuth(authHeader.substring(7));
    const { data: { user: authUser }, error: authError } = await supabaseAuth.auth.getUser();
    if (authError || !authUser) {
      return res.status(401).json({ error: 'Invalid token' });
    }

    const supabase = getSupabaseClient();

    const { data: user } = await supabase
      .from('profiles')
      .select('id, username, federated_id')
      .eq('id', userId)
      .eq('auth_user_id', authUser.id)
      .eq('is_local', true)
      .single();

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const { data: server } = await supabase
      .from('servers')
      .select('*')
      .eq('id', serverId)
      .single();

    if (!server) {
      return res.status(404).json({ error: 'Server not found' });
    }

    await supabase
      .from('user_servers')
      .delete()
      .eq('server_id', serverId)
      .eq('user_id', userId);

    try {
      await ServerDiscoveryService.sendMemberLeave(server, user);
    } catch (error) {
      logger.warn('Failed to send leave activity (membership removed locally):', error);
    }

    return res.json({
      success: true,
      message: 'Left server successfully',
    });
  })
);

/**
 * GET /servers/:serverId/sync
 * Sync server metadata from remote, signed as the requester when a bearer
 * token names a local member of the server, else as any local member. A
 * member asking also has the members and their roles read in the background,
 * at most once in MEMBER_RESYNC_MS per server (queueMemberSync).
 */
router.get(
  '/servers/:serverId/sync',
  discoveryLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const { serverId } = req.params;

    if (await isServerBlockedHere(getSupabaseClient(), serverId)) {
      return res.status(403).json(serverBlockedRefusal());
    }

    const requesterId = await localProfileIdFromBearer(req.headers.authorization);
    const asUserId = requesterId && await ServerDiscoveryService.isAcceptedMember(serverId, requesterId)
      ? requesterId
      : undefined;

    await ServerDiscoveryService.syncRemoteServer(serverId, { asUserId });
    if (asUserId) {
      void ServerDiscoveryService.queueMemberSync(serverId, asUserId)
        .catch(err => logger.warn(`Member sync of ${serverId} not queued:`, err));
    }

    return res.json({ success: true, message: 'Server synced' });
  })
);

/**
 * GET /servers/:serverId/status
 * Whether a remote server still takes members from this instance: its Group, fetched signed as
 * the requesting member, reports harmony:federationEnabled. A Group that cannot be fetched is not
 * reported closed. Nothing is written.
 */
router.get(
  '/servers/:serverId/status',
  discoveryLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const { serverId } = req.params;

    const requesterId = await localProfileIdFromBearer(req.headers.authorization);
    if (!requesterId) {
      return res.status(401).json({ error: 'Authorization required' });
    }

    const { data: server } = await getSupabaseClient()
      .from('servers')
      .select('id, ap_id, is_local_server')
      .eq('id', serverId)
      .maybeSingle();
    if (!server || server.is_local_server !== false || !server.ap_id
      || !(await ServerDiscoveryService.isAcceptedMember(serverId, requesterId))) {
      return res.status(404).json({ error: 'Server not found' });
    }

    const group = await ServerDiscoveryService.fetchServerByUrl(server.ap_id, { signAs: requesterId });
    const federationClosed = !!group && group.id === server.ap_id && group['harmony:federationEnabled'] === false;
    return res.json({ federationClosed });
  })
);

/**
 * Items of a channel collection page of a server hosted elsewhere, cached as rows of its copy: the
 * Group's notices and the messages it speaks for, and members' messages; a message of this
 * instance's own member is linked to its row, never inserted (ownMessageRow). Returns the
 * client's message objects in page order, null for an item dropped, and how many rows changed.
 */
export async function cacheChannelItems(
  supabase: ReturnType<typeof getSupabaseClient>,
  channelId: string,
  server: { ap_id: string },
  items: any[],
): Promise<{ messages: any[]; changed: number }> {
  // A Note attributed to the Group is a system notice (systemNotes.ts); the Group is not
  // a member to resolve. A malformed one is dropped.
  const groupUrl = String(server.ap_id).replace(/\/$/, '').toLowerCase();
  const fromGroup = (note: any) =>
    typeof note?.attributedTo === 'string' && note.attributedTo.replace(/\/$/, '').toLowerCase() === groupUrl;
  const systemNoticeOf = (note: any): HarmonySystem | null =>
    fromGroup(note) ? parseHarmonySystem(note[HARMONY_SYSTEM]) : null;

  // Deduplicate author URLs to avoid fetching the same user multiple times
  const uniqueAuthorUrls = new Set<string>();
  for (const item of items) {
    const activity = item.type === 'Create' ? item : { object: item };
    const note = activity.object;
    if (!note) continue;

    if (fromGroup(note)) {
      const sys = systemNoticeOf(note);
      for (const url of sys ? systemActorUrls(sys) : []) uniqueAuthorUrls.add(url);
      continue;
    }

    const authorUrl = note.attributedTo || activity.actor;
    if (authorUrl && authorUrl !== 'undefined' && !authorUrl.endsWith('/undefined')) {
      uniqueAuthorUrls.add(authorUrl);
    }
  }

  // Fetch all unique authors in parallel.
  // ensureRemoteUser returns the profile directly.
  const { ActivityProcessor } = await import('../activitypub/ActivityProcessor.js');
  const authorMap = new Map<string, any>();
  
  const fetchResults = await Promise.all(Array.from(uniqueAuthorUrls).map(async (url) => {
    try {
      const profile = await ActivityProcessor['ensureRemoteUser'](url);
      if (profile) {
        logger.debug(`Got profile for ${url}: id=${profile.id}, username=${profile.username}`);
        return { url, profile };
      } else {
        logger.warn(`ensureRemoteUser returned null for ${url}`);
        return null;
      }
    } catch (err) {
      logger.warn(`Could not fetch author ${url}: ${err}`);
      return null;
    }
  }));
  
  for (const result of fetchResults) {
    if (result && result.profile) {
      const { url, profile } = result;
      authorMap.set(url, profile);
      authorMap.set(url.toLowerCase(), profile);
      if (profile.federated_id && profile.federated_id !== url) {
        authorMap.set(profile.federated_id, profile);
        authorMap.set(profile.federated_id.toLowerCase(), profile);
      }
      logger.debug(`Mapped author: ${url} -> ${profile.username}`);
    }
  }
  
  logger.info(`Author map has ${authorMap.size} entries for ${uniqueAuthorUrls.size} unique URLs`);

  // Rows this read inserted or completed.
  let changed = 0;

  // Row here of the message a pin notice names. A message of the host keeps its id here, and
  // may be a later item of this page.
  const noticeMessageId = async (objectId: string): Promise<string | null> =>
    await resolveMessageInChannel(supabase, objectId, channelId)
      ?? (actorHostname(objectId) === actorHostname(groupUrl)
        ? objectId.match(/\/messages\/([a-f0-9-]{36})$/i)?.[1] ?? null
        : null);

  // A system notice is cached as an authorless system row naming local profiles.
  const systemNoticeItem = async (note: any, sys: HarmonySystem) => {
    const messageUuid = note.id?.match(/\/messages\/([a-f0-9-]{36})$/i)?.[1];
    const metadata = systemMetadata(
      sys,
      (url) => (authorMap.get(url) || authorMap.get(url.toLowerCase()))?.id ?? null,
      sys.message ? await noticeMessageId(sys.message) : null,
    );
    const createdAt = note.published || new Date().toISOString();
    if (messageUuid) {
      try {
        const { data: inserted } = await supabase
          .from('messages')
          .upsert({
            id: messageUuid,
            channel_id: channelId,
            content: [{ type: 'text', text: noteContentText(note.content) || sys.type }],
            is_system: true,
            created_at: createdAt,
            updated_at: createdAt,
            metadata: { ...metadata, ap_id: note.id, is_remote: true, federated: true },
            federation_status: 'skipped',
          }, { onConflict: 'id', ignoreDuplicates: true })
          .select('id')
          .maybeSingle();
        if (inserted) changed++;
      } catch (cacheError: any) {
        logger.debug(`Could not cache system notice: ${cacheError.message}`);
      }
    }
    return {
      id: messageUuid || note.id,
      content: note.content,
      created_at: note.published,
      updated_at: note.updated,
      is_system: true,
      metadata: { ...metadata, ap_id: note.id, is_bridge: false },
      author: null,
      reactions: [],
    };
  };

  // A bot, webhook or bridged message, by the Group with its author in harmony:author
  // (groupAuthor.ts): cached with no profile and no bot, its author in metadata. One in a
  // thread unknown here is left out: cached with no thread, it is a message of the channel.
  // Live delivery opens a stub thread for it (threadStubs.ts).
  const groupAuthoredItem = async (note: any, groupAuthor: GroupAuthor) => {
    const threadRef = typeof note['harmony:threadId'] === 'string' ? note['harmony:threadId'] : null;
    const thread = threadRef ? await resolveThreadInChannel(supabase, threadRef, channelId) : null;
    if (thread && thread.status !== 'found') return null;
    const messageUuid = note.id?.match(/\/messages\/([a-f0-9-]{36})$/i)?.[1];
    // A bot's cards are kept, reduced, their accounts as profiles known here (utils/cardParts.ts).
    const content = Array.isArray(note['harmony:rawContent'])
      ? await withKnownCardUsers(inboundRawContent(note['harmony:rawContent'], actorHostname(groupUrl), groupAuthor.kind === 'bot'))
      : [{ type: 'text', text: noteContentText(note.content) }];
    const createdAt = note.published || new Date().toISOString();
    const metadata = { ap_id: note.id, is_remote: true, federated: true, ...remoteAuthorMetadata(groupAuthor) };
    if (messageUuid) {
      try {
        const { data: inserted } = await supabase
          .from('messages')
          .upsert({
            id: messageUuid,
            channel_id: channelId,
            content,
            created_at: createdAt,
            updated_at: note.updated || createdAt,
            metadata,
            thread_id: thread?.status === 'found' ? thread.id : null,
            encrypted: note['harmony:encrypted'] === true,
            federation_status: 'skipped',
          }, { onConflict: 'id', ignoreDuplicates: true })
          .select('id')
          .maybeSingle();
        if (inserted) changed++;
      } catch (cacheError: any) {
        logger.debug(`Could not cache bot message: ${cacheError.message}`);
      }
    }
    return {
      id: messageUuid || note.id,
      content,
      created_at: note.published,
      updated_at: note.updated,
      metadata,
      author: null,
      encrypted: note['harmony:encrypted'] === true,
      reactions: [],
    };
  };

  // Transform messages using the cached author data
  const messages = await Promise.all(items.map(async (item: any) => {
    const activity = item.type === 'Create' ? item : { object: item };
    const note = activity.object;
    
    if (!note) return null;

    if (fromGroup(note)) {
      const sys = systemNoticeOf(note);
      if (sys) return systemNoticeItem(note, sys);
      const groupAuthor = parseGroupAuthor(note[HARMONY_AUTHOR]);
      return groupAuthor ? groupAuthoredItem(note, groupAuthor) : null;
    }

    const authorUrl = note.attributedTo || activity.actor;
    
    let author = authorMap.get(authorUrl) || 
                 authorMap.get(authorUrl?.toLowerCase()) || 
                 null;

    // For bridge messages (Discord, Matrix, etc.) or messages without a valid author,
    // try to extract info from the note itself
    if (!author) {
      // Check if the note has author name in the content or signature
      // Common bridge patterns:
      // - <strong>Username</strong>: message
      // - **Username**: message
      // - [Username]: message
      const bridgeMatch = note.content?.match(/<strong>([^<]+)<\/strong>:/) ||
                          note.content?.match(/\*\*([^*]+)\*\*:/) ||
                          note.content?.match(/^\[([^\]]+)\]:?/);
      const bridgeName = bridgeMatch?.[1] || note.name || 'External User';
      
      author = {
        id: null,
        username: bridgeName.toLowerCase().replace(/[^a-z0-9_-]/g, '_').substring(0, 30),
        display_name: bridgeName,
        avatar_url: null,
        federated_id: authorUrl || `bridge:${note.id}`,
        is_bridge: true,
      };
      
      // Only log as debug if we have an authorUrl (expected case for bridges)
      if (!authorUrl || authorUrl.includes('/undefined')) {
        logger.debug(`Bridge message ${note.id}: ${bridgeName}`);
      } else {
        logger.warn(`Author not found for ${authorUrl}, using bridge fallback: ${bridgeName}`);
      }
    }

    // Ciphertext from the host: shown as encrypted here, never as text.
    const isEncrypted = note['harmony:encrypted'] === true;

    let messageUuid: string | undefined;
    const uuidMatch = note.id?.match(/\/messages\/([a-f0-9-]{36})$/i);
    if (uuidMatch) {
      messageUuid = uuidMatch[1];
    }

    // A message of a member of this instance is held here already; caching the host's copy
    // showed it twice. Linked, never inserted (ownMessageRow).
    const ownMessage = !!author?.id && !author.is_bridge
      && (urlHost(note.id) === ownHost || urlHost(authorUrl) === ownHost);
    const ownRowId = ownMessage ? await ownMessageRow(supabase, channelId, author.id, note, messageUuid) : null;
    if (ownRowId) await applyPagePollState(supabase, note, channelId);

    // Cache message locally for reactions and offline access (only if we have a valid author ID)
    let cachedMsgId: string | null = ownRowId;
    let cachedContent: any[] | null = null;

    if (author?.id && !author.is_bridge && !ownMessage) {
      const messageTimestamp = note.published || new Date().toISOString();

      // Use harmony:rawContent when available (preserves emoji structure, mentions, etc.)
      if (note['harmony:rawContent'] && Array.isArray(note['harmony:rawContent'])) {
        cachedContent = inboundRawContent(note['harmony:rawContent'], actorHostname(authorUrl));
      } else if (note.content) {
        cachedContent = [{ type: 'text', text: note.content.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ' ').replace(/[ \t]+/g, ' ').trim() }];
      } else {
        cachedContent = [];
      }
      // A poll whose tally the host holds: a copy here (messagePolls.ts).
      const pollIn = preparePoll(note, cachedContent);
      if (pollIn) cachedContent = pollIn.content;

      const messageData: any = {
        channel_id: channelId,
        user_id: author.id,
        content: cachedContent,
        created_at: messageTimestamp,
        updated_at: note.updated || messageTimestamp,
        metadata: { ap_id: note.id, is_remote: true, federated: true },
        encrypted: isEncrypted,
        // This gets set by the trigger anyway when 'federated' key is present
        federation_status: 'skipped',
      };

      if (messageUuid) {
        messageData.id = messageUuid;
      }

      // Upsert to avoid duplicates - use onConflict with id if we have UUID
      try {
        const { data: cachedMsg } = await supabase
          .from('messages')
          .upsert(messageData, {
            onConflict: 'id',
            ignoreDuplicates: true,
          })
          .select('id')
          .maybeSingle();
        
        // ignoreDuplicates: a row comes back only when this upsert inserted it.
        cachedMsgId = cachedMsg?.id;
        if (cachedMsgId) changed++;
        if (pollIn && cachedMsgId) {
          await storeInboundPoll(supabase, cachedMsgId, pollIn.pollId, pollIn.poll, { remote: true, apId: note.id });
        } else if (pollIn && messageUuid) {
          // Cached before: the stored content names its poll, which takes the page's counts.
          const { data: storedRow } = await supabase
            .from('messages').select('content').eq('id', messageUuid).eq('channel_id', channelId).eq('user_id', author.id).maybeSingle();
          if (Array.isArray(storedRow?.content)) cachedContent = storedRow.content;
          await applyPagePollState(supabase, note, channelId);
        }
        // A row cached before 1.8.12 holds the ciphertext unflagged, and no files: the
        // host's page carried text only. A Note's id names any uuid: only the row's own
        // author amends it.
        if (isEncrypted && messageUuid) {
          const { data: flagged } = await supabase
            .from('messages')
            .update({ encrypted: true })
            .eq('id', messageUuid)
            .eq('channel_id', channelId)
            .eq('user_id', author.id)
            .eq('encrypted', false)
            .select('id');
          changed += flagged?.length ?? 0;
        }
        if (messageUuid && cachedContent.some((part: any) => part?.type === 'file')) {
          const { data: filled } = await supabase
            .from('messages')
            .update({ content: cachedContent })
            .eq('id', messageUuid)
            .eq('channel_id', channelId)
            .eq('user_id', author.id)
            .not('content', 'cs', JSON.stringify([{ type: 'file' }]))
            .select('id');
          changed += filled?.length ?? 0;
        }
      } catch (cacheError: any) {
        logger.debug(`Could not cache message: ${cacheError.message}`);
      }
    }

    // Extract custom emojis from tags (preserve URLs)
    const customEmojis = (note.tag || [])
      .filter((t: any) => t.type === 'Emoji')
      .map((t: any) => ({
        name: t.name?.replace(/:/g, '') || t.id?.split('/').pop(),
        url: t.icon?.url,
      }));

    let reactions: any[] = [];
    if (cachedMsgId) {
      const { data: rxns } = await supabase.rpc('get_message_reactions', { 
        message_id: cachedMsgId 
      });
      reactions = rxns || [];
    }

    return {
      id: cachedMsgId || (ownMessage ? note.id : messageUuid || note.id),
      // The cached parts carry files, mentions and emoji; the HTML carries text only.
      content: cachedContent && cachedContent.length > 0 ? cachedContent : note.content,
      created_at: note.published,
      updated_at: note.updated,
      metadata: { 
        ap_id: note.id,
        is_bridge: author?.is_bridge || false,
        customEmojis: customEmojis.length > 0 ? customEmojis : undefined,
      },
      author,
      encrypted: isEncrypted,
      reactions, // Include reactions with emoji URLs
    };
  }));

  return { messages, changed };
}

/**
 * GET /channels/:channelId/messages
 * Messages of a remote channel, fetched from its host with a GET signed as
 * the requesting local user. The host decides what that user may read.
 */
router.get(
  '/channels/:channelId/messages',
  discoveryLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const { channelId } = req.params;
    const { before, limit = 50 } = req.query;
    
    logger.info(`GET /channels/${channelId}/messages (limit: ${limit}, before: ${before || 'none'})`);

    const requesterId = await localProfileIdFromBearer(req.headers.authorization);
    if (!requesterId) {
      return res.status(401).json({ error: 'Authorization required' });
    }
    
    const supabase = getSupabaseClient();

    const { data: channel, error: channelError } = await supabase
      .from('channels')
      .select(`
        id, name, ap_id, is_remote,
        server:servers!channels_server_id_fkey(
          id, ap_id, is_local_server, federation_domain
        )
      `)
      .eq('id', channelId)
      .maybeSingle();

    if (channelError || !channel) {
      return res.status(404).json({ error: 'Channel not found' });
    }

    // Local channels are read by clients through Supabase under RLS; this
    // route reads with the service role.
    if (!channel.is_remote) {
      return res.status(404).json({ error: 'Channel not found' });
    }

    // The GET carries the requester's signature, so it goes only to a channel
    // under the server's own Group.
    const server = (channel as any).server;
    if (!server?.ap_id || typeof channel.ap_id !== 'string' || !channel.ap_id.startsWith(`${server.ap_id}/channels/`)) {
      return res.status(404).json({ error: 'Channel not found' });
    }

    const { data: membership } = await supabase
      .from('user_servers')
      .select('status')
      .eq('server_id', server.id)
      .eq('user_id', requesterId)
      .maybeSingle();

    // Pending counts: the host holds the authoritative membership, and a
    // local row stays pending until its Accept arrives.
    if (!membership || (membership.status !== 'accepted' && membership.status !== 'pending')) {
      return res.status(404).json({ error: 'Channel not found' });
    }

    // Cached rows are served only to an accepted member, and only when the
    // host could not be reached; a refusal from the host is final.
    const serveCache = async (reason: string) => {
      if (membership.status !== 'accepted') {
        return res.status(502).json({ error: reason });
      }
      const { data: canView } = await supabase.rpc('can_view_channel', {
        p_user_id: requesterId,
        p_channel_id: channelId,
      });
      if (canView !== true) {
        return res.status(404).json({ error: 'Channel not found' });
      }
      const { data: cachedMessages } = await supabase
        .from('messages')
        .select(`
          id, content, created_at, updated_at, metadata, is_system,
          author:profiles!messages_user_id_fkey(id, username, display_name, avatar_url, federated_id)
        `)
        .eq('channel_id', channelId)
        .not('is_deleted', 'is', true)
        .order('created_at', { ascending: false })
        .limit(Math.min(Number(limit) || 50, 100));

      return res.json({
        messages: cachedMessages || [],
        source: 'cache',
        error: reason,
      });
    };

    try {
      // GroupService serves the collection page at /messages?page=N.
      const fetchUrl = `${channel.ap_id}/messages?page=1`;

      logger.info(`Fetching messages from remote channel: ${fetchUrl}`);

      // fetchUrl is constructed from remote AP response data;
      // signedApFetch goes through safeFetch.
      const response = await SignatureService.signedApFetch(fetchUrl, {
        headers: {
          'Accept': 'application/activity+json, application/json',
          'User-Agent': federationUserAgent(),
        },
        timeoutMs: 10000,
        signAs: requesterId,
      });

      if (!response.ok) {
        logger.warn(`Failed to fetch remote messages: ${response.status}`);
        if (response.status === 401 || response.status === 403 || response.status === 404 || response.status === 410) {
          return res.status(404).json({ error: 'Channel not found' });
        }
        return serveCache('Could not fetch from remote, showing cached messages');
      }

      const data = await response.json();
      
      const items = data.orderedItems || data.items || [];
      const { messages, changed } = await cacheChannelItems(supabase, channelId, server, items);

      return res.json({
        messages: messages.filter(Boolean),
        source: 'remote',
        changed,
      });
    } catch (error: any) {
      logger.error('Error fetching remote messages:', error);
      return serveCache(error.message);
    }
  })
);

// SERVICE CLASS

export class ServerDiscoveryService {
  /**
   * Discover a server by WebFinger handle, the standard Fediverse way.
   * Formats supported:
   * - server@domain.com         (preferred - an acct: handle, like Lemmy's !community@instance)
   * - @server@domain.com        (leading @ tolerated)
   * - harmony://server@domain.com/slug   (legacy form, mapped to acct:slug@domain)
   * - https://domain.com/servers/uuid    (direct URL - short-circuits WebFinger)
   *
   * Resolution: GET https://{domain}/.well-known/webfinger?resource=acct:{slug}@{domain}
   * then follow the rel="self" application/activity+json link to the Group actor.
   */
  static async discoverByWebFinger(resource: string): Promise<any | null> {
    try {
      if (resource.startsWith('https://')) {
        return await this.fetchServerByUrl(resource);
      }

      let domain: string;
      let slug: string;

      const harmonyMatch = resource.match(/^harmony:\/\/server@([^/]+)\/(.+)$/);
      if (harmonyMatch) {
        // Legacy scheme: take the path segment as the handle slug.
        domain = harmonyMatch[1];
        slug = harmonyMatch[2];
      } else {
        // acct form: server@domain.com (tolerate a leading @ and acct: prefix)
        const normalized = resource.replace(/^@/, '').replace(/^acct:/i, '');
        const simpleMatch = normalized.match(/^([^@]+)@(.+)$/);
        if (!simpleMatch) {
          logger.warn('Invalid server handle format:', resource);
          return null;
        }
        slug = simpleMatch[1];
        domain = simpleMatch[2];
      }

      const webfingerResource = `acct:${slug}@${domain}`;
      const webfingerUrl = `https://${domain}/.well-known/webfinger?resource=${encodeURIComponent(webfingerResource)}`;

      const response = await safeFetch(webfingerUrl, {
        headers: {
          'Accept': 'application/jrd+json, application/json',
        },
      });

      if (!response.ok) {
        logger.warn(`WebFinger lookup failed for ${webfingerResource}: ${response.status}`);
        return null;
      }

      const data = await response.json();

      // A handle may resolve to BOTH a user (Person) and a server (Group) when
      // they share a localpart (Lemmy-style). Pick the Group link, identified by
      // its ActivityStreams `type` property. Fall back to a plain self link only
      // when no link is type-tagged (single-actor response from older peers).
      const AS_TYPE = 'https://www.w3.org/ns/activitystreams#type';
      const selfLinks = (data.links || []).filter(
        (link: any) => link.rel === 'self' && link.type === 'application/activity+json',
      );

      const groupLink =
        selfLinks.find((link: any) => isChatServerTypeName(link.properties?.[AS_TYPE])) ||
        // Only accept an untyped link if it's unambiguous (no Person sibling).
        (selfLinks.length === 1 && !selfLinks[0].properties?.[AS_TYPE]
          ? selfLinks[0]
          : undefined);

      if (!groupLink?.href) {
        logger.warn(`No Group actor in WebFinger response for ${webfingerResource}`);
        return null;
      }

      // Fetch the actor and confirm it's a Group (fetchServerByUrl rejects non-Groups).
      return await this.fetchServerByUrl(groupLink.href);
    } catch (error) {
      logger.error('Error discovering server via WebFinger:', error);
      return null;
    }
  }

  /**
   * Fetch a Group by its ActivityPub URL. With `signAs`, the GET is signed as
   * that local user, which a private server requires before it lists
   * channels; without it the instance actor signs and sees the public view.
   */
  static async fetchServerByUrl(url: string, opts: { signAs?: string } = {}): Promise<any | null> {
    try {
      logger.info(`Fetching remote server: ${url}`);

      const fetchDocument = async (target: string): Promise<any | null> => {
        const response = await SignatureService.signedApFetch(target, {
          headers: { 'Accept': 'application/activity+json, application/ld+json' },
          timeoutMs: 10000,
          ...(opts.signAs ? { signAs: opts.signAs } : {}),
        });
        if (!response.ok) {
          logger.warn(`Failed to fetch server: ${response.status}`);
          return null;
        }
        return response.json();
      };

      let server = await fetchDocument(url);
      if (!server) return null;

      if (!isChatServerObject(server)) {
        logger.warn(`URL does not point to a chat server: ${server.type}`);
        return null;
      }

      // The reference is stored under the Group's own id, its UUID reused as
      // the local primary key, and Joins go to its inbox. A document naming
      // an id or inbox on another host is not authoritative for either.
      if (!sameOrigin(server.id, url) || !sameOrigin(server.inbox, server.id)) {
        logger.warn(`Group at ${url} names id ${server.id} / inbox ${server.inbox} on another host`);
        return null;
      }

      // Any document on a host can name a Group of that host. Only the document at the id speaks
      // for it.
      if (server.id !== url) {
        const canonicalId = server.id;
        server = await fetchDocument(canonicalId);
        if (!isChatServerObject(server) || server.id !== canonicalId || !sameOrigin(server.inbox, server.id)) {
          logger.warn(`Document at ${url} names Group ${canonicalId}, which does not confirm it`);
          return null;
        }
      }

      // Single inbound-boundary shim: older/non-compliant peers may still
      // advertise the built-in default icon sentinel. Treat it as "no icon"
      // here, once, so every discovery consumer (discover / join / sync) sees a
      // clean object and never persists or surfaces a bogus default asset URL.
      if (isDefaultServerIcon(server.icon?.url)) {
        server.icon = undefined;
      }

      logger.info(`Found remote server: ${server.name}`);
      return server;
    } catch (error) {
      logger.error('Error fetching server by URL:', error);
      return null;
    }
  }

  /**
   * Profile of the Group's owner (its attributedTo), stored as a remote profile. Null when the
   * Group names none, or names an actor on another host or on this instance; undefined when the
   * actor cannot be fetched now, so a sync keeps the owner it has. A copy's owner is the host's:
   * no local profile ever owns one.
   */
  static async resolveGroupOwner(remoteServer: any): Promise<string | null | undefined> {
    const owner = typeof remoteServer?.attributedTo === 'string'
      ? remoteServer.attributedTo
      : remoteServer?.attributedTo?.id;
    if (typeof owner !== 'string' || !sameOrigin(owner, remoteServer?.id)) return null;
    if (urlHost(owner) === config.INSTANCE_DOMAIN.toLowerCase()) return null;
    try {
      const { ActivityProcessor } = await import('../activitypub/ActivityProcessor.js');
      const profile = await ActivityProcessor['ensureRemoteUser'](owner);
      return profile?.id ?? null;
    } catch (error) {
      logger.warn(`Owner ${owner} of Group ${remoteServer.id} could not be stored:`, error);
      return undefined;
    }
  }

  /** suspended_at / suspended_reason of a copy from the Group's harmony:suspended (null: none). */
  static groupSuspension(remoteServer: any): { suspended_at: string | null; suspended_reason: string | null } | null {
    if (!remoteServer || !('harmony:suspended' in remoteServer)) return null;
    const s = remoteServer['harmony:suspended'];
    if (!s || typeof s !== 'object') return { suspended_at: null, suspended_reason: null };
    const at = typeof s.at === 'string' && !Number.isNaN(Date.parse(s.at)) ? s.at : new Date().toISOString();
    const reason = typeof s.reason === 'string' ? s.reason.slice(0, 1000) : null;
    return { suspended_at: at, suspended_reason: reason };
  }

  /**
   * Create local reference to remote server
   * @param remoteServer - The remote server ActivityPub Group object
   */
  static async createLocalServerReference(remoteServer: any): Promise<any> {
    const supabase = getSupabaseClient();

    try {
      const serverUrl = new URL(remoteServer.id);
      const hostDomain = serverUrl.hostname;

      const channels = remoteServer['harmony:channels'] || [];

      const { data: existing } = await supabase
        .from('servers')
        .select('*')
        .eq('ap_id', remoteServer.id)
        .single();

      if (existing) {
        logger.info(`Server reference already exists: ${remoteServer.name}`);
        return existing;
      }

      // Extract server UUID from AP ID if possible
      // Format: https://instance.com/servers/{uuid}
      let serverUuid: string | undefined;
      const serverIdMatch = remoteServer.id.match(/\/servers\/([a-f0-9-]{36})$/i);
      if (serverIdMatch) {
        serverUuid = serverIdMatch[1];

        // Check if a server with this UUID already exists locally (e.g. same-instance join)
        const { data: existingById } = await supabase
          .from('servers')
          .select('*')
          .eq('id', serverUuid)
          .single();

        if (existingById) {
          // The row is this Group only for a same-instance id or a matching
          // ap_id. Otherwise the UUID is taken; the reference gets a fresh one.
          if (hostDomain.toLowerCase() === config.INSTANCE_DOMAIN.toLowerCase() || existingById.ap_id === remoteServer.id) {
            logger.info(`Server already exists locally by UUID: ${serverUuid} (${existingById.name})`);
            return existingById;
          }
          logger.warn(`Remote Group ${remoteServer.id} reuses UUID of local row ${serverUuid}; assigning a new id`);
          serverUuid = undefined;
        }
      }

      // Create server reference (use remote UUID if available to maintain consistency)
      const serverInsertData: any = {
        // servers.name is NOT NULL; a Group may serve no name.
        name: remoteServer.name || remoteServer.preferredUsername || hostDomain,
        description: remoteServer.summary || '',
        icon: remoteServer.icon?.url ?? null,
        banner: remoteServer.image?.url || null,
        owner: (await ServerDiscoveryService.resolveGroupOwner(remoteServer)) ?? null,
        ...(ServerDiscoveryService.groupSuspension(remoteServer) ?? {}),
        federation_enabled: true,
        federation_domain: hostDomain,
        ap_id: remoteServer.id,
        federation_inbox_url: remoteServer.inbox,
        is_local_server: false,
        host_domain: hostDomain,
        public: groupIsPublic(remoteServer),
        federation_metadata: {
          outbox: remoteServer.outbox,
          members: remoteServer.members,
          followers: remoteServer.followers,
          attributedTo: remoteServer.attributedTo,
          accepts_reports: remoteServer['harmony:acceptsReports'] === true,
          message_polls: remoteServer['harmony:polls'] === true,
          drive_links: remoteServer[HARMONY_DRIVE_LINKS] === true,
          fetched_at: new Date().toISOString(),
        },
      };

      // Use remote server UUID if extracted (for consistency)
      if (serverUuid) {
        serverInsertData.id = serverUuid;
      }

      const { data: serverRef, error: serverError } = await supabase
        .from('servers')
        .insert(serverInsertData)
        .select()
        .single();

      if (serverError) {
        logger.error('Failed to create server reference:', serverError);
        throw serverError;
      }

      logger.info(`Created local reference for remote server: ${remoteServer.name} (id: ${serverRef.id})`);

      await ServerDiscoveryService.syncRemoteStructure(serverRef.id, remoteServer.id, channels);

      return serverRef;
    } catch (error) {
      logger.error('Error creating local server reference:', error);
      throw error;
    }
  }

  /**
   * Create a Join activity
   */
  static createJoinActivity(actorId: string, serverId: string, inviteCode?: string): any {
    const activity: any = {
      '@context': [
        'https://www.w3.org/ns/activitystreams',
        {
          harmony: HARMONY_NS,
        },
      ],
      id: `${actorId}/activities/${crypto.randomUUID()}`,
      type: 'Join',
      actor: actorId,
      object: serverId,
      published: new Date().toISOString(),
    };

    // Include invite code if provided (for private servers)
    if (inviteCode) {
      activity['harmony:inviteCode'] = inviteCode;
    }

    return activity;
  }

  /**
   * Create a Leave activity. `idSuffix` names it after the row it answers (instance-leave-<id>,
   * which a closed instance still delivers: FederationSwitches.isClosingActivity).
   */
  static createLeaveActivity(actorId: string, serverId: string, idSuffix?: string): any {
    return {
      '@context': [
        'https://www.w3.org/ns/activitystreams',
        {
          harmony: HARMONY_NS,
        },
      ],
      id: `${actorId}/activities/${idSuffix ?? crypto.randomUUID()}`,
      type: 'Leave',
      actor: actorId,
      object: serverId,
      published: new Date().toISOString(),
    };
  }

  /**
   * Send Join request to remote server
   */
  static async sendJoinRequest(
    inboxUrl: string,
    activity: any,
    senderId: string
  ): Promise<void> {
    const { DeliveryQueue } = await import('../activitypub/DeliveryQueue.js');
    await DeliveryQueue.sendToInbox(inboxUrl, activity, senderId);
    logger.info(`Sent Join request to ${inboxUrl}`);
  }

  /**
   * The Reject a Group sent for the Join `joinId`, with its summary trimmed to 300 characters;
   * null when none is stored.
   */
  static async findJoinRejection(groupId: string, joinId: string): Promise<{ reason: string | null } | null> {
    const supabase = getSupabaseClient();
    const { data } = await supabase
      .from('ap_activities')
      .select('activity_data')
      .eq('ap_type', 'Reject')
      .eq('actor_ap_id', groupId)
      .order('created_at', { ascending: false })
      .limit(10);
    const match = (data ?? []).find((row: { activity_data?: any }) => {
      const object = row.activity_data?.object;
      return (typeof object === 'string' ? object : object?.id) === joinId;
    });
    if (!match) return null;
    const summary = match.activity_data?.summary;
    return { reason: typeof summary === 'string' && summary.trim() ? summary.trim().slice(0, 300) : null };
  }

  /**
   * The member's Leave of a remote server, signed as the member, to the Group's inbox. False when
   * the server is local or has no inbox.
   */
  static async sendMemberLeave(
    server: { ap_id: string | null; federation_inbox_url: string | null; is_local_server: boolean | null },
    member: { id: string; username: string; federated_id: string | null },
    instanceLeaveId?: string,
  ): Promise<boolean> {
    if (server.is_local_server !== false || !server.federation_inbox_url || !server.ap_id) return false;
    const leaveActivity = ServerDiscoveryService.createLeaveActivity(
      member.federated_id || `https://${config.INSTANCE_DOMAIN}/users/${member.username}`,
      server.ap_id,
      instanceLeaveId ? `instance-leave-${instanceLeaveId}` : undefined,
    );
    await ServerDiscoveryService.sendLeaveRequest(server.federation_inbox_url, leaveActivity, member.id);
    return true;
  }

  /**
   * Send Leave request to remote server
   */
  static async sendLeaveRequest(
    inboxUrl: string,
    activity: any,
    senderId: string
  ): Promise<void> {
    const { DeliveryQueue } = await import('../activitypub/DeliveryQueue.js');
    await DeliveryQueue.sendToInbox(inboxUrl, activity, senderId);
    logger.info(`Sent Leave request to ${inboxUrl}`);
  }

  /** The profile holds an accepted membership of the server. */
  static async isAcceptedMember(serverId: string, profileId: string): Promise<boolean> {
    const supabase = getSupabaseClient();
    const { data } = await supabase
      .from('user_servers')
      .select('status')
      .eq('server_id', serverId)
      .eq('user_id', profileId)
      .maybeSingle();
    return data?.status === 'accepted';
  }

  /**
   * Local user whose key signs background reads of a remote server: the
   * earliest accepted local member. Null when the server has none.
   */
  static async pickSigningMember(serverId: string): Promise<string | null> {
    const supabase = getSupabaseClient();
    const { data: memberships } = await supabase
      .from('user_servers')
      .select('user_id')
      .eq('server_id', serverId)
      .eq('status', 'accepted')
      .order('created_at', { ascending: true })
      .limit(50);

    const ids: string[] = (memberships || []).map((m: any) => m.user_id);
    if (ids.length === 0) return null;

    const { data: locals } = await supabase
      .from('profiles')
      .select('id')
      .in('id', ids)
      .eq('is_local', true);
    const localIds = new Set((locals || []).map((p: any) => p.id));
    return ids.find(id => localIds.has(id)) ?? null;
  }

  private static syncsInFlight = new Map<string, Promise<void>>();

  /** syncRemoteServer signed as a local member, joined by calls for the same server while it runs. */
  static syncRemoteServerShared(serverId: string): Promise<void> {
    const running = this.syncsInFlight.get(serverId);
    if (running) return running;
    const sync = this.syncRemoteServer(serverId).finally(() => this.syncsInFlight.delete(serverId));
    this.syncsInFlight.set(serverId, sync);
    return sync;
  }

  /**
   * Sync a remote server's metadata and channels. The Group is fetched signed
   * as `asUserId`, else as a local accepted member; with neither there is no
   * member to show the result to and the sync is skipped.
   */
  static async syncRemoteServer(serverId: string, opts: { asUserId?: string } = {}): Promise<void> {
    const supabase = getSupabaseClient();

    try {
      const { data: server } = await supabase
        .from('servers')
        .select('*')
        .eq('id', serverId)
        .eq('is_local_server', false)
        .single();

      if (!server || !server.ap_id) {
        logger.warn('Server not found or not remote');
        return;
      }

      const signer = opts.asUserId ?? await this.pickSigningMember(serverId);
      if (!signer) {
        logger.info(`No local member of server ${serverId} to sign its sync; skipped`);
        return;
      }

      const remoteServer = await this.fetchServerByUrl(server.ap_id, { signAs: signer });

      if (!remoteServer) {
        logger.warn('Failed to fetch remote server');
        return;
      }

      if (remoteServer.id !== server.ap_id) {
        logger.warn(`Group at ${server.ap_id} names id ${remoteServer.id}; reference left unchanged`);
        return;
      }

      // The stub served to a non-member carries no channel list and no
      // artwork; applying it would blank the reference.
      if (!Array.isArray(remoteServer['harmony:channels'])) {
        logger.info(`Group ${server.ap_id} lists no channels to ${signer}; reference left unchanged`);
        return;
      }

      const owner = await this.resolveGroupOwner(remoteServer);
      // Read again after the fetches: a member sync can stamp members_synced_at during them.
      const { data: current } = await supabase
        .from('servers')
        .select('federation_metadata')
        .eq('id', serverId)
        .maybeSingle();
      await supabase
        .from('servers')
        .update({
          name: remoteServer.name,
          description: remoteServer.summary,
          icon: remoteServer.icon?.url ?? null,
          banner: remoteServer.image?.url || null,
          public: groupIsPublic(remoteServer),
          ...(owner === undefined ? {} : { owner }),
          ...(parseCrossServerEmojis(remoteServer) === null ? {} : { allow_cross_server_emojis: parseCrossServerEmojis(remoteServer) }),
          ...(this.groupSuspension(remoteServer) ?? {}),
          federation_metadata: {
            ...(current?.federation_metadata ?? server.federation_metadata),
            outbox: remoteServer.outbox,
            members: remoteServer.members,
            followers: remoteServer.followers,
            attributedTo: remoteServer.attributedTo,
            accepts_reports: remoteServer['harmony:acceptsReports'] === true,
            message_polls: remoteServer['harmony:polls'] === true,
            drive_links: remoteServer[HARMONY_DRIVE_LINKS] === true,
            synced_at: new Date().toISOString(),
          },
        })
        .eq('id', serverId);

      await this.syncRemoteStructure(serverId, server.ap_id, remoteServer['harmony:channels']);

      const roles = parseGroupRoles(remoteServer[HARMONY_ROLES], server.ap_id);
      if (roles) await CopyMirrorService.applyGroupRoles(serverId, server.ap_id, roles);
      const emojis = parseGroupEmojis(remoteServer[HARMONY_EMOJIS], server.ap_id);
      if (emojis) await CopyMirrorService.applyGroupEmojis(serverId, server.ap_id, emojis);
      const welcome = parseGroupWelcome(remoteServer[HARMONY_WELCOME]);
      if (welcome) await CopyMirrorService.applyGroupWelcome(serverId, welcome);
      await this.syncAdvertisedPins(serverId, server.ap_id, remoteServer['harmony:channels'], signer);

      logger.info(`Synced remote server: ${remoteServer.name}`);
    } catch (error) {
      logger.error('Error syncing remote server:', error);
    }
  }

  /**
   * Apply a Group's `harmony:channels` to its reference. Rows keep the remote
   * UUID as their id: pushed messages name their channel by it. Only ids
   * under this Group are accepted, and an id already held by a row of another
   * server is skipped, never re-parented. Channels absent from the list stay.
   */
  static async syncRemoteStructure(serverId: string, serverApId: string, entries: any[]): Promise<void> {
    const supabase = getSupabaseClient();
    const prefix = `${serverApId}/channels/`;
    const uuidOf = (apId: unknown): string | null => {
      if (typeof apId !== 'string' || !apId.startsWith(prefix)) return null;
      const m = apId.slice(prefix.length).match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      return m ? m[0].toLowerCase() : null;
    };
    const isCategory = (c: any) =>
      c.type === 'harmony:Category' || c.type === 'category' || c.type === 2 || c.channelType === 'category';
    const isVoice = (c: any) =>
      c.type === 'harmony:VoiceChannel' || c.type === 'voice' || c.type === 1 || c.channelType === 'voice';

    const valid = (entries || []).filter((c: any) => c && uuidOf(c.id));
    const categories = valid.filter(isCategory);
    const channels = valid.filter((c: any) => !isCategory(c));

    // channel_categories has no ap_id column; the remote UUID is the row id.
    const ownCategoryIds = new Set<string>();
    const categoryIds = categories.map((c: any) => uuidOf(c.id)!);
    if (categoryIds.length > 0) {
      const { data: existing } = await supabase
        .from('channel_categories')
        .select('id, server_id')
        .in('id', categoryIds);
      const serverOf = new Map((existing || []).map((r: any) => [r.id, r.server_id]));

      for (const cat of categories) {
        const id = uuidOf(cat.id)!;
        const fields = { name: cat.name, order: cat.order ?? cat.position ?? 0, host_flags: hostFlagsOf(cat) };
        const owner = serverOf.get(id);
        if (owner === undefined) {
          const { error } = await supabase.from('channel_categories').insert({ id, server_id: serverId, ...fields });
          if (error) logger.warn(`Could not create category ${cat.id}: ${error.message}`);
          else ownCategoryIds.add(id);
        } else if (owner === serverId) {
          await supabase.from('channel_categories').update(fields).eq('id', id);
          ownCategoryIds.add(id);
        } else {
          logger.warn(`Category ${cat.id} reuses the id of another server's category; skipped`);
        }
      }
    }

    if (channels.length === 0) return;

    const [{ data: byApId }, { data: byId }] = await Promise.all([
      supabase.from('channels').select('id, server_id, ap_id').in('ap_id', channels.map((c: any) => c.id)),
      supabase.from('channels').select('id, server_id').in('id', channels.map((c: any) => uuidOf(c.id)!)),
    ]);
    const rowByApId = new Map((byApId || []).map((r: any) => [r.ap_id, r]));
    const rowById = new Map((byId || []).map((r: any) => [r.id, r]));

    for (const c of channels) {
      const id = uuidOf(c.id)!;
      const categoryId = [c.categoryId, uuidOf(c.category)]
        .map(v => (typeof v === 'string' ? v.toLowerCase() : null))
        .find((v): v is string => v !== null && ownCategoryIds.has(v));
      const forum = parseForum(c, serverApId);
      const fields: Record<string, unknown> = {
        name: c.name,
        type: forum ? FORUM_CHANNEL_TYPE : isVoice(c) ? 1 : 0,
        order: c.order ?? c.position ?? 0,
        category: categoryId ?? null,
        ap_id: c.id,
        is_remote: true,
        host_flags: hostFlagsOf(c),
      };
      if (typeof c.description === 'string') fields.description = c.description;

      const existing = rowByApId.get(c.id) ?? rowById.get(id);
      if (existing) {
        if (existing.server_id !== serverId) {
          logger.warn(`Channel ${c.id} collides with a channel of another server; skipped`);
          continue;
        }
        await supabase.from('channels').update(fields).eq('id', existing.id);
        if (forum) await applyForumToCopy(supabase, existing.id, serverId, forum);
      } else {
        const { error } = await supabase.from('channels').insert({ id, server_id: serverId, ...fields });
        if (error) logger.warn(`Could not create channel ${c.id}: ${error.message}`);
        else if (forum) await applyForumToCopy(supabase, id, serverId, forum);
      }
    }
  }

  /**
   * The copy's members collection and Group, when its members were not read in the last
   * MEMBER_RESYNC_MS (federation_metadata.members_synced_at); else null.
   */
  private static async memberSyncTarget(serverId: string): Promise<{ members: string; apId: string } | null> {
    const { data: server } = await getSupabaseClient()
      .from('servers')
      .select('ap_id, is_local_server, federation_metadata')
      .eq('id', serverId)
      .maybeSingle();
    const meta = server?.federation_metadata ?? {};
    if (!server?.ap_id || server.is_local_server !== false || typeof meta.members !== 'string') return null;
    const last = Date.parse(meta.members_synced_at ?? '');
    if (Number.isFinite(last) && Date.now() - last < MEMBER_RESYNC_MS) return null;
    return { members: meta.members, apId: server.ap_id };
  }

  /**
   * Members of a copy and their roles read again, signed as `signAs`, unless read in the last
   * MEMBER_RESYNC_MS. Queued as copy-member-sync, one job per server at a time; with no queue,
   * run in the background in this process, one run per server at a time. Never waits for the read.
   */
  static async queueMemberSync(serverId: string, signAs: string): Promise<void> {
    if (!(await this.memberSyncTarget(serverId))) return;
    let jobId: string | undefined;
    try {
      const { bullmqManager } = await import('../queue/BullMQManager.js');
      jobId = await bullmqManager.addJob(
        'copy-member-sync',
        { type: 'update', server_id: serverId, sign_as: signAs },
        { dedupeId: `copy-member-sync:${serverId}`, attempts: 1 },
      );
    } catch (error) {
      logger.warn(`Member sync of ${serverId} not queued: ${(error as Error).message}`);
    }
    if (jobId || memberSyncsInProcess.has(serverId)) return;
    memberSyncsInProcess.add(serverId);
    void this.runMemberSync(serverId, signAs)
      .catch(error => logger.error(`Member sync of ${serverId} failed:`, error))
      .finally(() => memberSyncsInProcess.delete(serverId));
  }

  /**
   * One member sync of a copy (queueMemberSync). members_synced_at is stamped when a run that read
   * the collection ends; a run that read nothing leaves it as it was.
   */
  static async runMemberSync(serverId: string, signAs: string): Promise<void> {
    const target = await this.memberSyncTarget(serverId);
    if (!target) return;
    const read = await this.syncRemoteServerMembers(serverId, target.members, { signAs, serverApId: target.apId });
    if (!read) return;
    const supabase = getSupabaseClient();
    const { data: server } = await supabase.from('servers').select('federation_metadata').eq('id', serverId).maybeSingle();
    if (!server) return;
    await supabase
      .from('servers')
      .update({ federation_metadata: { ...(server.federation_metadata ?? {}), members_synced_at: new Date().toISOString() } })
      .eq('id', serverId);
  }

  /**
   * Pins of each channel whose entry in a Group's harmony:channels advertises them (copyMirror.ts).
   * An advert equal to the last one applied to the channel is skipped. Otherwise the channel's
   * collection is read where the copy's pins differ from the advert in count or newest pin time;
   * a count of 0 is read too, never applied blind. The advert is remembered once the copy matches
   * it or the collection is applied, so Notes the copy cannot hold do not cause a read every sync.
   * A channel without an advert (Harmony before 1.9.1, a reader under a history cutoff) keeps its
   * pins as they are.
   */
  static async syncAdvertisedPins(serverId: string, serverApId: string, entries: unknown, signAs: string): Promise<void> {
    if (!Array.isArray(entries)) return;
    const adverts = new Map<string, PinsAdvert>();
    for (const entry of entries.slice(0, MAX_SYNCED_CHANNELS)) {
      if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id.startsWith(`${serverApId}/channels/`)) continue;
      const advert = parsePinsAdvert(entry[HARMONY_PINS], entry.id);
      if (advert) adverts.set(entry.id, advert);
    }
    if (adverts.size === 0) return;

    const supabase = getSupabaseClient();
    const seen = await CopyMirrorService.pinAdvertsSeen(serverId);
    const apIds = [...adverts.keys()];
    for (let i = 0; i < apIds.length; i += IN_CHUNK) {
      const { data: channels } = await supabase
        .from('channels')
        .select('id, ap_id')
        .eq('server_id', serverId)
        .in('ap_id', apIds.slice(i, i + IN_CHUNK));
      for (const channel of channels || []) {
        const advert = adverts.get(channel.ap_id);
        if (!advert) continue;
        const key = pinsAdvertKey(advert);
        if (seen.get(channel.id) === key) continue;
        if (await this.copyPinsMatch(channel.id, advert) || await this.syncChannelPins(serverId, channel.id, { signAs })) {
          await CopyMirrorService.notePinAdvert(serverId, channel.id, key);
        }
      }
    }
  }

  /** The copy's channel holds as many pins as the advert, the newest at its time. */
  private static async copyPinsMatch(channelId: string, advert: PinsAdvert): Promise<boolean> {
    const { data: pinned, error } = await getSupabaseClient()
      .from('messages')
      .select('pinned_at')
      .eq('channel_id', channelId)
      .eq('is_pinned', true);
    if (error) return false;
    const held = summarizePins((pinned || []).map((m: any) => m.pinned_at));
    return held.total === advert.totalItems && held.newest === advert.updated;
  }

  /**
   * A copy's channel pinned as its Group's pins collection says, read signed as `signAs`, else as
   * a local member: pinned Notes the copy lacks are cached (cacheChannelItems), and pinned rows the
   * collection does not name are unpinned. False when the collection could not be read, the pins
   * then left as they are, or not every pin was written.
   */
  static async syncChannelPins(serverId: string, channelId: string, opts: { signAs?: string } = {}): Promise<boolean> {
    const supabase = getSupabaseClient();
    const [{ data: server }, { data: channel }] = await Promise.all([
      supabase.from('servers').select('id, ap_id, is_local_server').eq('id', serverId).maybeSingle(),
      supabase.from('channels').select('id, ap_id').eq('id', channelId).eq('server_id', serverId).maybeSingle(),
    ]);
    if (!server?.ap_id || server.is_local_server !== false || typeof channel?.ap_id !== 'string'
      || !channel.ap_id.startsWith(`${server.ap_id}/channels/`)) {
      return false;
    }
    const signer = opts.signAs ?? await this.pickSigningMember(serverId);
    if (!signer) return false;

    const url = pinsCollectionId(channel.ap_id);
    let body: any;
    try {
      const response = await SignatureService.signedApFetch(url, {
        headers: { 'Accept': 'application/activity+json, application/json', 'User-Agent': federationUserAgent() },
        timeoutMs: 10000,
        signAs: signer,
      });
      if (!response.ok) {
        logger.info(`Pins of ${channel.ap_id} not read: ${response.status}`);
        return false;
      }
      body = await response.json();
    } catch (error) {
      logger.warn(`Pins of ${channel.ap_id} not read: ${(error as Error).message}`);
      return false;
    }
    if (body?.id !== url || !Array.isArray(body.orderedItems)) return false;

    const notes = body.orderedItems
      .slice(0, MAX_PINS)
      .filter((n: any) => n && typeof n === 'object' && typeof n.id === 'string');
    await cacheChannelItems(supabase, channel.id, server, notes);
    // A pin the host sends no time of keeps the copy's time, else has none.
    const pinned = new Map<string, string | null>();
    for (const note of notes) {
      const rowId = await resolveMessageInChannel(supabase, note.id, channel.id);
      if (rowId) pinned.set(rowId, parsePinnedAt(note[HARMONY_PINNED_AT]));
    }
    return (await CopyMirrorService.applyChannelPins(channel.id, pinned)) !== null;
  }

  /**
   * Members of a copy read from its Group's members collection, every page up to
   * MEMBER_SYNC_MAX_PAGES; a page's `next` must sit on the collection's origin. With `signAs`, the
   * collection must sit on the server's host and each GET is signed as that local user.
   *
   * An actor holding a profile here is taken as stored, stale or not; only actors without one are
   * fetched. Members the copy lacks are added in batches. Roles (harmony:memberRoles) are applied
   * once the profiles exist; members no entry names lose theirs only when every page was read and
   * each carried the property. True when the collection was read and the members stored.
   */
  static async syncRemoteServerMembers(
    serverId: string,
    membersUrl: string,
    opts: { signAs?: string; serverApId?: string } = {},
  ): Promise<boolean> {
    const supabase = getSupabaseClient();

    try {
      logger.info(`Syncing remote server members from: ${membersUrl}`);

      if (opts.signAs && (!opts.serverApId || !sameOrigin(membersUrl, opts.serverApId))) {
        logger.warn(`Members collection ${membersUrl} is not on the server's host; not signing a fetch to it`);
        return false;
      }

      // membersUrl is from remote AP response.
      const headers = {
        'Accept': 'application/activity+json, application/json',
        'User-Agent': federationUserAgent(),
      };
      const members: unknown[] = [];
      const memberRoles: unknown[] = [];
      let pagesRead = 0;
      let pagesWithRoles = 0;
      let reachedEnd = false;
      let pageUrl: string | null = membersUrl + '?page=1';
      for (let pages = 0; pageUrl && pages < MEMBER_SYNC_MAX_PAGES; pages++) {
        const response = await SignatureService.signedApFetch(pageUrl, {
          headers,
          timeoutMs: 10000,
          ...(opts.signAs ? { signAs: opts.signAs } : {}),
        });
        if (!response.ok) {
          logger.warn(`Failed to fetch members collection page ${pageUrl}: ${response.status}`);
          break;
        }
        const membersPage = await response.json();
        pagesRead++;
        if (Array.isArray(membersPage?.orderedItems)) members.push(...membersPage.orderedItems);
        if (Array.isArray(membersPage?.[HARMONY_MEMBER_ROLES])) {
          memberRoles.push(...membersPage[HARMONY_MEMBER_ROLES]);
          pagesWithRoles++;
        }
        const next = typeof membersPage?.next === 'string' ? membersPage.next : null;
        pageUrl = next && sameOrigin(next, membersUrl) ? next : null;
        reachedEnd = pageUrl === null;
      }
      if (pagesRead === 0) return false;

      const actors = new Set<string>();
      for (const member of members as any[]) {
        const url = typeof member === 'string' ? member : (member?.id || member?.actor);
        if (typeof url !== 'string') continue;
        try {
          const { protocol, host } = new URL(url);
          // Members of this instance are local accounts, already members here.
          if ((protocol === 'https:' || protocol === 'http:') && host !== config.INSTANCE_DOMAIN) actors.add(url);
        } catch {
          continue;
        }
      }
      logger.info(`Found ${actors.size} remote members of ${membersUrl}`);

      const profileOf = await this.storedActorProfiles([...actors]);
      if (!profileOf) return false;
      const unknown = [...actors].filter(url => !profileOf.has(url));
      if (unknown.length > 0) {
        const { ActivityProcessor } = await import('../activitypub/ActivityProcessor.js');
        await eachLimited(unknown, MEMBER_FETCH_CONCURRENCY, async (url) => {
          try {
            const profile = await ActivityProcessor['ensureRemoteUser'](url);
            if (profile?.id) profileOf.set(url, profile.id);
          } catch (error) {
            logger.debug(`Member ${url} not resolved:`, error);
          }
        });
      }
      if (!(await this.addCopyMembers(serverId, profileOf))) return false;

      const groupUrl = opts.serverApId
        ?? (await supabase.from('servers').select('ap_id').eq('id', serverId).maybeSingle()).data?.ap_id;
      const entries = pagesWithRoles > 0 && typeof groupUrl === 'string' ? parseMemberRoles(memberRoles, groupUrl) : null;
      if (entries && typeof groupUrl === 'string') {
        await CopyMirrorService.applyMemberRoles(serverId, groupUrl, entries, {
          complete: reachedEnd && pagesWithRoles === pagesRead,
        });
      }

      logger.info(`Synced remote server members for server: ${serverId}`);
      return true;
    } catch (error) {
      logger.error('Error syncing remote server members:', error);
      return false;
    }
  }

  /** Profile ids of the actors holding a profile here, by actor id; null when they cannot be read. */
  private static async storedActorProfiles(actors: string[]): Promise<Map<string, string> | null> {
    const supabase = getSupabaseClient();
    const found = new Map<string, string>();
    for (let i = 0; i < actors.length; i += IN_CHUNK) {
      const { data, error } = await supabase
        .from('profiles')
        .select('id, federated_id')
        .in('federated_id', actors.slice(i, i + IN_CHUNK));
      if (error) {
        logger.warn(`Profiles of members not read: ${error.message}`);
        return null;
      }
      for (const p of data || []) found.set(p.federated_id, p.id);
    }
    return found;
  }

  /**
   * Accepted memberships of the copy for the profiles (actor id -> profile id) it does not hold
   * yet, in batches. False when the copy's members cannot be read.
   */
  private static async addCopyMembers(serverId: string, profileOf: Map<string, string>): Promise<boolean> {
    const supabase = getSupabaseClient();
    const held = new Set<string>();
    for (let from = 0; ; from += READ_PAGE) {
      const { data, error } = await supabase
        .from('user_servers')
        .select('user_id')
        .eq('server_id', serverId)
        .order('user_id')
        .range(from, from + READ_PAGE - 1);
      if (error) {
        logger.warn(`Members of copy ${serverId} not read: ${error.message}`);
        return false;
      }
      for (const m of data || []) held.add(m.user_id);
      if ((data || []).length < READ_PAGE) break;
    }

    const rows = new Map<string, { server_id: string; user_id: string; status: 'accepted'; member_instance: string }>();
    for (const [url, userId] of profileOf) {
      if (held.has(userId) || rows.has(userId)) continue;
      rows.set(userId, { server_id: serverId, user_id: userId, status: 'accepted', member_instance: new URL(url).host });
    }
    const pending = [...rows.values()];
    const upsertOpts = { onConflict: 'server_id,user_id', ignoreDuplicates: true };
    for (let i = 0; i < pending.length; i += MEMBERSHIP_BATCH) {
      const batch = pending.slice(i, i + MEMBERSHIP_BATCH);
      const { error } = await supabase.from('user_servers').upsert(batch, upsertOpts);
      if (!error) continue;
      // A row a guard trigger refuses (a ban, an account kept out here) fails its whole batch.
      for (const row of batch) {
        const { error: rowError } = await supabase.from('user_servers').upsert(row, upsertOpts);
        if (rowError) logger.debug(`Member ${row.user_id} of copy ${serverId} not stored: ${rowError.message}`);
      }
    }
    if (pending.length > 0) logger.info(`Added ${pending.length} remote member(s) to copy ${serverId}`);
    return true;
  }

  /**
   * Get or create local server reference by AP ID
   */
  static async getOrCreateServerReference(apId: string): Promise<any | null> {
    const supabase = getSupabaseClient();

    const { data: existing } = await supabase
      .from('servers')
      .select('*')
      .eq('ap_id', apId)
      .single();

    if (existing) {
      return existing;
    }

    const remoteServer = await this.fetchServerByUrl(apId);
    if (!remoteServer) {
      return null;
    }

    return await this.createLocalServerReference(remoteServer);
  }
}

export default router;
