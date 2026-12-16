import { getSupabaseClient } from '../config/supabase.js';
import { logger } from '../utils/logger.js';
import config from '../config/index.js';
import { SignatureService } from './SignatureService.js';
import { sameOrigin, sameUrl } from '../utils/apOrigin.js';
import {
  authorizeChannelWrite,
  postMessagesRefused,
  resolveMessageInChannel,
  THREAD_STUB_STATUS,
  type ChannelWriteKind,
} from './channelWriteAuthz.js';
import { HARMONY_NS } from './harmonyContext.js';
import { copyOfGroup } from './copyOfGroup.js';
import { isServerBlockedHere } from './instanceServerBlocks.js';
import {
  HARMONY_AUTHOR,
  parseGroupAuthor,
  remoteAuthorMetadata,
  wireGroupAuthor,
  type GroupAuthor,
} from './groupAuthor.js';
import {
  creatorPostTags,
  forumTagRules,
  HARMONY_AUTO_ARCHIVED,
  parseAppliedTags,
  parsePinned,
  threadForumProperties,
} from './forumFederation.js';
import { dropUnsettledPost, parentFor } from './threadStubs.js';
import { groupIdOf, hostServerId } from './groupId.js';

/**
 * On a thread Delete's ChatThread (1.9.10): `true`, its messages go with it; `false`, they stay in
 * the channel (a thread that went with its parent message). Absent from Harmony before 1.9.10,
 * whose messages stay.
 */
export const HARMONY_WITH_MESSAGES = 'harmony:withMessages';

/** A server's Group actor: https://<host>/servers/<uuid>. */
const GROUP_ACTOR = /\/servers\/([a-f0-9-]{36})$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ExistingThread = {
  id: string;
  channel_id: string;
  parent_message_id: string | null;
  ap_id: string | null;
  federation_status: string | null;
  applied_tags?: string[] | null;
  pinned?: boolean | null;
  locked?: boolean | null;
  creator: { federated_id: string | null } | null;
};

const THREAD_COLUMNS =
  'id, channel_id, parent_message_id, ap_id, federation_status, applied_tags, pinned, locked, creator:profiles!threads_created_by_fkey(federated_id)';

/**
 * Thread ActivityPub Types
 * Extends ActivityPub for Discord-style threads in federated channels
 */
export interface ThreadActivity {
  '@context': string | (string | Record<string, string>)[];
  id: string;
  type: 'Create' | 'Update' | 'Delete' | 'Add' | 'Remove';
  actor: string;
  object: ThreadObject | ThreadMembershipActivity;
  published: string;
  to?: string[];
  cc?: string[];
}

export interface ThreadObject {
  type: 'ChatThread';
  id: string;
  name: string;
  context: string; // Channel AP ID
  inReplyTo: string; // Parent message AP ID
  attributedTo: string; // Creator AP ID
  published: string;
  updated?: string;
  archived?: boolean;
  locked?: boolean;
  autoArchiveDuration?: number;
  messageCount?: number;
  memberCount?: number;
  lastMessageAt?: string;
}

export interface ThreadMembershipActivity {
  type: 'Relationship';
  subject: string; // User AP ID
  object: string; // Thread AP ID
  relationship: 'memberOf';
}

/**
 * Convert database thread to ActivityPub Thread object
 */
export function threadToActivityPub(
  thread: any,
  channelApId: string,
  parentMessageApId: string,
  creatorApId: string,
  channelName?: string,
  channelId?: string
): ThreadObject {
  const baseUrl = `https://${config.INSTANCE_DOMAIN}`;
  const threadApId = thread.ap_id || `${baseUrl}/threads/${thread.id}`;

  const obj: any = {
    type: 'ChatThread',
    id: threadApId,
    name: thread.name,
    context: channelApId,
    inReplyTo: parentMessageApId,
    attributedTo: creatorApId,
    published: thread.created_at,
    updated: thread.updated_at,
    archived: thread.archived,
    locked: thread.locked,
    autoArchiveDuration: thread.auto_archive_duration,
    messageCount: thread.message_count,
    memberCount: thread.member_count,
    lastMessageAt: thread.last_message_at,
    ...(thread.archived === true ? { [HARMONY_AUTO_ARCHIVED]: thread.auto_archived === true } : {}),
    ...threadForumProperties(thread),
  };

  if (channelName) obj['harmony:channelName'] = channelName;
  if (channelId) obj['harmony:channelId'] = channelId;

  return obj as ThreadObject;
}

/** lastMessageAt of a ChatThread, never later than now; undefined when it names no time. */
export function sentLastMessageAt(object: unknown): string | undefined {
  const value = (object as Record<string, unknown> | null | undefined)?.lastMessageAt;
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(time) ? undefined : new Date(Math.min(time, Date.now())).toISOString();
}

/**
 * Convert ActivityPub Thread object to database format
 */
export function activityPubToThread(
  apThread: ThreadObject,
  channelId: string,
  parentMessageId: string,
  createdById: string | null
): any {
  return {
    channel_id: channelId,
    parent_message_id: parentMessageId,
    name: apThread.name,
    created_by: createdById,
    archived: apThread.archived || false,
    locked: apThread.locked || false,
    auto_archive_duration: apThread.autoArchiveDuration || 1440,
    message_count: apThread.messageCount || 0,
    member_count: apThread.memberCount || 0,
    last_message_at: sentLastMessageAt(apThread),
    ap_id: apThread.id,
    federation_status: 'synced',
  };
}

/** Notice metadata naming the opener of a thread no profile opened (groupAuthor.ts). */
function noticeOpener(author: GroupAuthor | null): Record<string, unknown> {
  if (!author) return {};
  const { remote_author: _remote, ...bridged } = remoteAuthorMetadata(author);
  return { actor_name: author.name, ...bridged };
}

/**
 * Inbound ChatThread activities from the shared inbox and server inboxes.
 *
 * `activity.actor` is the verified signer. `opts.serverId` confines a server inbox to its own
 * channels. The thread's channel, parent message and any existing row are resolved within one
 * channel, and the write passes authorizeChannelWrite.
 *
 * Who writes:
 *   Create   the thread's creator: attributedTo is the signer and the thread id is on the
 *            signer's host. The same Create claims a stub (threadStubs.ts) when it names the
 *            stub's channel under its server's Group (context, or harmony:channelId beside
 *            harmony:serverId), never by channel name or parent message; no other row
 *            changes owner.
 *   Update   on a server hosted here, the thread's creator or a member holding MANAGE_THREADS
 *            in the channel; on a copy, the thread's creator, an account on the server's host.
 *   Delete   the thread's creator.
 *   Add, Remove (thread membership) name the signer as subject.
 * The Group of a copy held here signs Create, Update and Delete for its server's threads: the
 * Create of a thread another copy opened (attributedTo that member, who must be a member of the
 * copy) or that no profile opened (attributedTo the Group, harmony:author naming a bot, a
 * webhook or a bridged person; created_by stays null), and the host's state of any thread as an
 * Update, a moderator's change included. A blocked copy takes none.
 *
 * What a write stores. A copy takes the state as sent: its host decided. A server hosted here
 * gives a remote actor what guard_thread_client_write and the forum RPCs give a client:
 *   - locked changes only with MANAGE_THREADS, and a locked thread takes no change without it;
 *   - a forum post's pin and moderated tags change only with MANAGE_THREADS, and a new post
 *     needs a forum's required tag (forumFederation.ts);
 *   - counts are this instance's own;
 *   - a new thread's name passes the server's AutoMod as its creator's, and a blocked one refuses
 *     the thread (automod_thread_name_guard), not to be sent again.
 * last_message_at follows the messages held here; a thread holding none takes lastMessageAt,
 * never later than now.
 * harmony:autoArchived of a closed thread is stored as sent (threads.auto_archived): the cause of
 * a close places a forum post in the list or under Closed, and gives its sender nothing else.
 *
 * A post of a forum hosted here opens with its first message, as create_forum_post: the Create
 * of a post not yet held is checked and answered `pending`, and applies when the message names
 * the post (threadStubs.ts heldThreadCreate). The message passes AutoMod as any other; a
 * refused one opens no post.
 *
 * An unsettled post (threadStubs.ts settleStub) has no creator. A ChatThread from the instance of
 * its id settles it; one refused for its tags removes it with its messages (dropUnsettledPost),
 * unless `keepRefusedPost`: the caller removes it. Settled, the post keeps only the messages its
 * creator and the other authors could send there (postMessagesRefused): the others are deleted,
 * which their Delete tells the instances they reached; `openingMessage`, not relayed yet, is left
 * to the caller (`openingMessageRefused`).
 *
 * `temporary` marks a failure that refuses nothing: a lookup or write that failed.
 *
 * A thread's parent is a message that may parent it (threadStubs.ts parentFor). A claimed stub
 * keeps its parent in place of any other; a new thread naming another opens only standalone.
 *
 * A Delete of a thread on a copy takes its messages when its ChatThread carries
 * harmony:withMessages true; with false, or without it (Harmony before 1.9.10), the messages stay
 * in the channel, as on the host, and the thread stays while they cannot be moved there.
 */
export async function handleThreadActivity(
  activity: ThreadActivity,
  opts: {
    serverId?: string;
    ensureRemoteUser?: (actorUrl: string) => Promise<{ id: string } | null>;
    keepRefusedPost?: boolean;
    openingMessage?: string;
  } = {},
): Promise<{ success: boolean; error?: string; pending?: boolean; temporary?: boolean; openingMessageRefused?: boolean }> {
  const supabase = getSupabaseClient();
  const signerUrl: string | undefined =
    typeof activity.actor === 'string' ? activity.actor : (activity.actor as any)?.id;
  if (!signerUrl) return { success: false, error: 'Missing actor' };
  const object = activity.object as any;

  // Create, Update or Delete by the Group of a copy held here.
  let relay: { group: string; serverId: string } | null = null;
  if (['Create', 'Update', 'Delete'].includes(activity.type) && GROUP_ACTOR.test(signerUrl)) {
    const copy = await copyOfGroup(supabase, signerUrl);
    if (!copy?.ap_id) return { success: false, error: 'Signer is not the Group of a copy here' };
    if (opts.serverId && opts.serverId !== copy.id) return { success: false, error: 'Group of another server' };
    if (await isServerBlockedHere(supabase, copy.id)) {
      return { success: false, error: 'server is blocked on this instance' };
    }
    relay = { group: copy.ap_id, serverId: copy.id };
    opts = { ...opts, serverId: copy.id };
  }
  const attributedTo: string | null = typeof object?.attributedTo === 'string' ? object.attributedTo : null;
  // A thread no profile opened is its Group's own.
  const groupOwn = !!relay && activity.type === 'Create' && !!attributedTo && sameUrl(attributedTo, relay.group);
  const relayedCreator = relay && activity.type === 'Create' && !groupOwn ? attributedTo : null;
  if (relay && activity.type === 'Create' && !attributedTo) {
    return { success: false, error: 'Relayed thread names no creator' };
  }
  // The author of the write: the signer, or the creator a Group relays.
  const actorUrl: string = relayedCreator ?? signerUrl;

  type Authorized = { ok: true; serverId: string; userId: string | null; hosted: boolean };
  type Refused = { ok: false; error: string; temporary?: true };
  // The thread's channel, confined to opts.serverId, authorized for `kind`. The Group speaks for
  // its own server with no member to authorize: userId is null.
  const authorizeThreadChannel = async (
    channelId: string,
    kind: ChannelWriteKind,
  ): Promise<Authorized | Refused> => {
    const { data: channel, error: channelError } = await supabase
      .from('channels')
      .select('id, server_id')
      .eq('id', channelId)
      .maybeSingle();
    if (channelError) return { ok: false, error: `channel lookup failed: ${channelError.message}`, temporary: true };
    if (!channel) return { ok: false, error: 'Channel not found' };
    if (opts.serverId && channel.server_id !== opts.serverId) {
      return { ok: false, error: 'Channel is not in this server' };
    }
    if (relay && !relayedCreator) {
      const { data: server } = await supabase
        .from('servers')
        .select('suspended_at')
        .eq('id', channel.server_id)
        .maybeSingle();
      if (server?.suspended_at && kind === 'thread_create') return { ok: false, error: 'server suspended' };
      return { ok: true, serverId: channel.server_id, userId: null, hosted: false };
    }
    const authz = await authorizeChannelWrite(supabase, {
      actorUrl, serverId: channel.server_id, channelId: channel.id, kind,
      ...(relay ? { relayedBy: relay.group } : {}),
    });
    if (!authz.ok) return { ok: false, error: authz.reason, ...(authz.temporary ? { temporary: true as const } : {}) };
    return { ok: true, serverId: channel.server_id, userId: authz.userId, hosted: authz.server.is_local_server !== false };
  };

  // The thread `threadApId` names: by ap_id, or, under this instance's own URL, the row it
  // federated itself (no ap_id).
  const loadThread = async (threadApId: unknown): Promise<ExistingThread | null> => {
    if (typeof threadApId !== 'string' || !threadApId) return null;
    const { data: byApId } = await supabase
      .from('threads')
      .select(THREAD_COLUMNS)
      .eq('ap_id', threadApId)
      .maybeSingle();
    if (byApId) return byApId as unknown as ExistingThread;
    const ownPrefix = `https://${config.INSTANCE_DOMAIN}/threads/`;
    const ownId = threadApId.startsWith(ownPrefix) ? threadApId.slice(ownPrefix.length) : null;
    if (!ownId || !UUID.test(ownId)) return null;
    const { data: own } = await supabase
      .from('threads')
      .select(THREAD_COLUMNS)
      .eq('id', ownId)
      .is('ap_id', null)
      .maybeSingle();
    return (own as unknown as ExistingThread | null) ?? null;
  };

  // A stub carries the id its first message gave the thread, and an instance before 1.9.10
  // names a thread under its own host. Its Group names the thread.
  const loadStubByUuid = async (threadApId: unknown): Promise<ExistingThread | null> => {
    const uuid = typeof threadApId === 'string' ? threadApId.match(/\/threads\/([a-f0-9-]{36})/i)?.[1] : null;
    if (!uuid || !UUID.test(uuid)) return null;
    const { data } = await supabase
      .from('threads')
      .select(THREAD_COLUMNS)
      .eq('id', uuid)
      .eq('federation_status', THREAD_STUB_STATUS)
      .maybeSingle();
    return (data as unknown as ExistingThread | null) ?? null;
  };

  const holdsManageThreads = async (userId: string | null, serverId: string, channelId: string): Promise<boolean> => {
    if (!userId) return false;
    const { data } = await supabase.rpc('has_permission', {
      p_user_id: userId, p_server_id: serverId, p_permission: 'MANAGE_THREADS', p_channel_id: channelId,
    });
    return data === true;
  };

  const refusedBy = (authz: Refused) => ({ success: false, error: authz.error, ...(authz.temporary ? { temporary: true } : {}) });

  // The ChatThread names channel `channelId` under its server's Group: by its context there, or,
  // with a context elsewhere or none, by harmony:channelId beside harmony:serverId naming the
  // server. A channel name or a parent message names no stub's channel. Null when a read failed.
  const namesChannelUnderGroup = async (channelId: string): Promise<boolean | null> => {
    const { data: channel, error: channelError } = await supabase
      .from('channels')
      .select('id, server_id, ap_id')
      .eq('id', channelId)
      .maybeSingle();
    if (channelError) return null;
    if (!channel) return false;
    const { data: server, error: serverError } = await supabase
      .from('servers')
      .select('id, ap_id, is_local_server')
      .eq('id', channel.server_id)
      .maybeSingle();
    if (serverError) return null;
    if (!server) return false;
    const underGroup = `${groupIdOf(server)}/channels/`;
    const ownUrl = typeof channel.ap_id === 'string' && channel.ap_id.startsWith(underGroup)
      ? channel.ap_id
      : `${underGroup}${channel.id}`;
    const context = typeof object?.context === 'string' ? object.context : null;
    if (context && (context.startsWith(underGroup) || sameUrl(context, channel.ap_id))) {
      return sameUrl(context, ownUrl) || sameUrl(context, channel.ap_id);
    }
    const sentChannel = object?.['harmony:channelId'];
    return object?.['harmony:serverId'] === hostServerId(server)
      && typeof sentChannel === 'string' && sameUrl(`${underGroup}${sentChannel}`, ownUrl);
  };

  // The state this Create or Update stores for a thread of `channelId`, by the rules above.
  // `asSent`: the host decided. `fresh`: the thread opens here (insert or stub claim).
  const threadState = async (
    channelId: string,
    asSent: boolean,
    moderator: boolean,
    existing: Pick<ExistingThread, 'applied_tags' | 'locked'> | null,
    fresh: boolean,
  ): Promise<{ ok: true; forum: boolean; fields: Record<string, unknown> } | { ok: false; error: string }> => {
    const rules = await forumTagRules(supabase, channelId);
    const requested = rules ? parseAppliedTags(object) : undefined;
    const pinned = rules ? parsePinned(object) : undefined;
    const locked = typeof object?.locked === 'boolean' ? object.locked as boolean : undefined;
    const fields: Record<string, unknown> = {};

    if (!asSent && !fresh && existing?.locked === true && !moderator) {
      return { ok: false, error: 'the thread is locked' };
    }
    if (typeof object?.name === 'string') fields.name = object.name;
    if (typeof object?.archived === 'boolean') {
      fields.archived = object.archived;
      // Absent from Harmony before 1.9.10: track_thread_idle_close then judges the close.
      if (typeof object[HARMONY_AUTO_ARCHIVED] === 'boolean') {
        fields.auto_archived = object.archived && object[HARMONY_AUTO_ARCHIVED];
      }
    } else if (fresh) {
      fields.archived = false;
    }
    if (Number.isInteger(object?.autoArchiveDuration) && object.autoArchiveDuration > 0) {
      fields.auto_archive_duration = object.autoArchiveDuration;
    } else if (fresh) {
      fields.auto_archive_duration = 1440;
    }

    if (asSent) {
      if (locked !== undefined) fields.locked = locked;
      else if (fresh) fields.locked = false;
      if (requested !== undefined) fields.applied_tags = requested;
      if (pinned !== undefined) fields.pinned = pinned;
      return { ok: true, forum: !!rules, fields };
    }

    if (moderator && locked !== undefined) fields.locked = locked;
    else if (fresh) fields.locked = false;
    if (rules) {
      if (requested !== undefined || fresh) {
        const current = fresh ? [] : (existing?.applied_tags ?? []);
        const { tags, refusal } = creatorPostTags(rules, requested ?? [], current, moderator);
        if (refusal && fresh) return { ok: false, error: refusal };
        // A refused change keeps the post's tags, as forum_post_tags_checked.
        if (!refusal) fields.applied_tags = tags;
      }
      if (moderator && pinned !== undefined) fields.pinned = pinned;
      else if (fresh) fields.pinned = false;
    }
    return { ok: true, forum: !!rules, fields };
  };

  // idx_threads_forum_pinned: one pinned post per forum.
  const unpinOthers = async (channelId: string, threadId: string): Promise<void> => {
    await supabase.from('threads').update({ pinned: false })
      .eq('channel_id', channelId).eq('pinned', true).neq('id', threadId);
  };

  const lastMessageAt = async (threadId: string): Promise<Record<string, unknown>> => {
    const value = await heldLastMessageAt(supabase, threadId) ?? sentLastMessageAt(object);
    return value ? { last_message_at: value } : {};
  };

  // message_count and member_count as a copy takes them from its host. A forum post's and a
  // hosted thread's are this instance's own.
  const sentCounts = (asSent: boolean, forum: boolean): Record<string, unknown> => {
    if (!asSent || forum) return {};
    return {
      ...(Number.isInteger(object?.messageCount) && object.messageCount >= 0 ? { message_count: object.messageCount } : {}),
      ...(Number.isInteger(object?.memberCount) && object.memberCount >= 0 ? { member_count: object.memberCount } : {}),
    };
  };

  try {
    logger.info(`Processing ${activity.type} thread activity: ${activity.id}`);

    switch (activity.type) {
      case 'Create': {
        const threadObject = object as ThreadObject;
        const harmonyServerId = (threadObject as any)['harmony:serverId'];

        logger.info(`Thread Create: name="${threadObject.name}", context=${threadObject.context}, inReplyTo=${threadObject.inReplyTo}, attributedTo=${threadObject.attributedTo}, harmony:serverId=${harmonyServerId}`);

        if (threadObject.attributedTo && !SignatureService.verifyActorMatch(actorUrl, threadObject.attributedTo)) {
          logger.warn(`Rejecting thread Create: attributedTo ${threadObject.attributedTo} is not the signer ${actorUrl}`);
          return { success: false, error: 'attributedTo is not the signer' };
        }
        if (!threadObject.id || !sameOrigin(threadObject.id, actorUrl)) {
          logger.warn(`Rejecting thread Create: ${threadObject.id} is not on the host of ${actorUrl}`);
          return { success: false, error: 'Thread id is not on the signer host' };
        }
        if (relay && relayedCreator) {
          if (sameOrigin(actorUrl, `https://${config.INSTANCE_DOMAIN}/`)) {
            return { success: true };
          }
          const profile = opts.ensureRemoteUser
            ? await opts.ensureRemoteUser(actorUrl)
            : (await supabase.from('profiles').select('id').eq('federated_id', actorUrl).maybeSingle()).data;
          if (!profile) return { success: false, error: 'Relayed creator could not be resolved' };
          const { relayedMemberStanding } = await import('./groupRelay.js');
          const standing = await relayedMemberStanding(
            supabase, { id: relay.serverId, ap_id: relay.group, is_local_server: false }, profile.id, actorUrl);
          if (standing !== 'member') return { success: false, error: `Relayed creator: ${standing}` };
        }
        const opener = groupOwn ? parseGroupAuthor((threadObject as any)[HARMONY_AUTHOR]) : null;

        // --- Resolve channel ---
        // Strategies: ap_id match, UUID from the context URL, harmony:channelId or
        // channel name within harmony:serverId, the parent message's channel.
        let channelId: string | null = null;
        const harmonyChannelName = (threadObject as any)['harmony:channelName'];
        const harmonyChannelId = (threadObject as any)['harmony:channelId'];
        const scopeServerId: string | undefined = opts.serverId ?? harmonyServerId;

        if (typeof threadObject.context === 'string') {
          let byApIdQuery = supabase.from('channels').select('id').eq('ap_id', threadObject.context);
          if (opts.serverId) byApIdQuery = byApIdQuery.eq('server_id', opts.serverId);
          const { data: channelByApId } = await byApIdQuery.maybeSingle();
          channelId = channelByApId?.id ?? null;

          const channelUuid = threadObject.context.match(/\/channels\/([a-f0-9-]{36})/i)?.[1];
          if (!channelId && channelUuid) {
            let byIdQuery = supabase.from('channels').select('id').eq('id', channelUuid);
            if (opts.serverId) byIdQuery = byIdQuery.eq('server_id', opts.serverId);
            const { data: channelById } = await byIdQuery.maybeSingle();
            channelId = channelById?.id ?? null;
          }
        }

        if (!channelId && scopeServerId && harmonyChannelId) {
          const { data: channelByHarmonyId } = await supabase
            .from('channels')
            .select('id')
            .eq('id', harmonyChannelId)
            .eq('server_id', scopeServerId)
            .maybeSingle();
          channelId = channelByHarmonyId?.id ?? null;
        }

        if (!channelId && scopeServerId && harmonyChannelName) {
          const { data: channelByName } = await supabase
            .from('channels')
            .select('id')
            .eq('name', harmonyChannelName)
            .eq('server_id', scopeServerId)
            .maybeSingle();
          channelId = channelByName?.id ?? null;
        }

        if (!channelId && typeof threadObject.inReplyTo === 'string') {
          const { data: parentByApId } = await supabase
            .from('messages')
            .select('channel_id')
            .eq('metadata->>ap_id', threadObject.inReplyTo)
            .not('channel_id', 'is', null)
            .maybeSingle();
          channelId = parentByApId?.channel_id ?? null;
          const msgUuid = threadObject.inReplyTo.match(/\/messages\/([a-f0-9-]{36})/i)?.[1];
          if (!channelId && msgUuid) {
            const { data: parentById } = await supabase
              .from('messages')
              .select('channel_id')
              .eq('id', msgUuid)
              .not('channel_id', 'is', null)
              .maybeSingle();
            channelId = parentById?.channel_id ?? null;
          }
        }

        if (!channelId) {
          logger.warn(`Channel not found for thread. context=${threadObject.context}, harmony:serverId=${harmonyServerId}, harmony:channelName=${harmonyChannelName}, inReplyTo=${threadObject.inReplyTo}`);
          return { success: false, error: 'Channel not found' };
        }

        // --- Resolve parent message, in the same channel ---
        // A standalone thread's parent is the sender's own notice; this instance posts its own.
        const standalone = (threadObject as any)['harmony:standalone'] === true;
        const parentMessageId = typeof threadObject.inReplyTo === 'string'
          ? await resolveMessageInChannel(supabase, threadObject.inReplyTo, channelId)
          : null;

        // --- Existing thread (idempotent). A row found by UUID must carry this ap_id:
        // a local thread or another instance's thread is not the signer's to rewrite.
        const threadApId = threadObject.id;
        let existingThread: ExistingThread | null = null;
        const { data: byApId, error: byApIdError } = await supabase
          .from('threads')
          .select(THREAD_COLUMNS)
          .eq('ap_id', threadApId)
          .maybeSingle();
        if (byApIdError) return { success: false, error: byApIdError.message, temporary: true };
        existingThread = byApId as unknown as ExistingThread | null;
        if (!existingThread) {
          const threadUuid = threadApId.match(/\/threads\/([a-f0-9-]{36})/i)?.[1];
          if (threadUuid) {
            const { data: byId, error: byIdError } = await supabase
              .from('threads')
              .select(THREAD_COLUMNS)
              .eq('id', threadUuid)
              .maybeSingle();
            if (byIdError) return { success: false, error: byIdError.message, temporary: true };
            // A stub's id is the one its first message gave the thread; its Group names the thread.
            const namedByMessage = !!relay && byId?.federation_status === THREAD_STUB_STATUS;
            if (byId && byId.ap_id !== threadApId && !namedByMessage) {
              logger.warn(`Rejecting thread Create: thread ${threadUuid} exists under ap_id ${byId.ap_id}`);
              return { success: false, error: 'Thread id belongs to another thread' };
            }
            existingThread = byId as unknown as ExistingThread | null;
          }
        }
        if (existingThread && existingThread.channel_id !== channelId) {
          logger.warn(`Rejecting thread Create: thread ${existingThread.id} is in channel ${existingThread.channel_id}, not ${channelId}`);
          return { success: false, error: 'Thread is in another channel' };
        }

        // An existing thread changes owner only while it is a stub; otherwise its creator, or
        // its Group, re-sends the Create.
        const writeExisting = async (
          existing: ExistingThread,
        ): Promise<{ success: boolean; error?: string; temporary?: boolean; openingMessageRefused?: boolean }> => {
          const isStub = existing.federation_status === THREAD_STUB_STATUS;
          if (isStub) {
            const named = await namesChannelUnderGroup(existing.channel_id);
            if (named === null) return { success: false, error: 'channel lookup failed', temporary: true };
            if (!named) {
              logger.warn(`Rejecting thread Create from ${actorUrl}: ${threadObject.id} does not name the channel of stub ${existing.id} under its server`);
              return { success: false, error: 'ChatThread names another channel than its stub' };
            }
          }
          const creatorUrl = existing.creator?.federated_id;
          if (!isStub && !relay && (!creatorUrl || !SignatureService.verifyActorMatch(actorUrl, creatorUrl))) {
            logger.warn(`Rejecting thread Create from ${actorUrl}: thread ${existing.id} belongs to ${creatorUrl ?? 'nobody'}`);
            return { success: false, error: 'Signer is not the thread creator' };
          }

          const authz = await authorizeThreadChannel(channelId, isStub ? 'thread_create' : 'edit');
          if (!authz.ok) {
            logger.warn(`Rejecting thread Create from ${actorUrl}: ${authz.error}`);
            return refusedBy(authz);
          }

          const asSent = !!relay || !authz.hosted;
          const moderator = asSent ? false : await holdsManageThreads(authz.userId, authz.serverId, channelId);
          const state = await threadState(channelId, asSent, moderator, existing, isStub);
          if (!state.ok) {
            logger.warn(`Rejecting thread Create from ${actorUrl}: ${state.error}`);
            // A stub's state is refused for a forum's tags alone. The signer is on the host of the
            // thread's id; an unsettled post names no creator.
            if (isStub && !asSent && !opts.keepRefusedPost
                && (!creatorUrl || SignatureService.verifyActorMatch(actorUrl, creatorUrl))) {
              await dropUnsettledPost(supabase, existing.id);
            }
            return { success: false, error: state.error };
          }
          const updateData: Record<string, any> = {
            ...state.fields,
            ...sentCounts(asSent, state.forum),
            ...(await lastMessageAt(existing.id)),
          };
          // A stub carries a placeholder parent and the first message's author.
          const claimedParent = isStub && parentMessageId && await parentFor(supabase, parentMessageId, existing.id)
            ? parentMessageId
            : null;
          if (isStub) {
            if (claimedParent) updateData.parent_message_id = claimedParent;
            updateData.created_by = authz.userId;
            updateData.ap_id = threadApId;
            updateData.federation_status = 'synced';
          }
          // Read before the claim: a failed read leaves the post unsettled.
          const refused = isStub && state.forum && !asSent
            ? await postMessagesRefused(supabase, { id: existing.id, serverId: authz.serverId, channelId, creatorId: authz.userId })
            : [];
          if (updateData.pinned === true) await unpinOthers(channelId, existing.id);

          let update = actorWrite(supabase.from('threads').update(updateData).eq('id', existing.id), asSent ? null : authz.userId);
          if (isStub) update = update.eq('federation_status', THREAD_STUB_STATUS);
          // The name as stored: automod_thread_name_guard keeps the old one in place of a blocked title.
          const { data: storedRows, error: updateError } = await update.select('name');

          if (updateError) {
            logger.error('Failed to update existing federated thread:', updateError);
            return { success: false, error: updateError.message, temporary: true };
          }
          logger.info(`${isStub ? 'Claimed stub' : 'Updated'} federated thread: ${threadObject.name} (id: ${existing.id})`);

          if (isStub) {
            const storedName = (storedRows as Array<{ name?: string }> | null)?.[0]?.name;
            await settleStubNotice(supabase, existing, claimedParent, {
              thread_name: storedName ?? threadObject.name,
              ...(authz.userId ? { actor_id: authz.userId } : noticeOpener(opener)),
            });
          }
          const relayed = refused.filter((id) => id !== opts.openingMessage);
          if (relayed.length > 0) {
            const { error: removeError } = await supabase.from('messages').update({ is_deleted: true }).in('id', relayed);
            if (removeError) logger.warn(`Messages ${relayed.join(', ')} of post ${existing.id} not removed: ${removeError.message}`);
            else logger.info(`Post ${existing.id} settled without ${relayed.length} message(s) their authors could not send there`);
          }
          await adoptOrphanMessages(supabase, channelId, threadApId, existing.id);
          if (state.forum) await recountPost(supabase, existing.id);
          return {
            success: true,
            ...(opts.openingMessage && refused.includes(opts.openingMessage) ? { openingMessageRefused: true } : {}),
          };
        };

        if (existingThread) {
          return writeExisting(existingThread);
        }

        // Preserve original UUID across instances
        const threadIdMatch = threadApId.match(/\/threads\/([a-f0-9-]{36})/i);
        const threadId = threadIdMatch?.[1] ?? crypto.randomUUID();

        // A thread held here keeps its parent; a new one needs it. The document a host serves
        // at a thread's id (threadRoutes.ts) names the host's notice and no harmony:standalone.
        const parentId = parentMessageId && await parentFor(supabase, parentMessageId, threadId) ? parentMessageId : null;
        if (!parentId && !standalone) {
          logger.warn(`Parent message not found in channel ${channelId}. inReplyTo=${threadObject.inReplyTo}`);
          return { success: false, error: 'Parent message not found' };
        }

        const authz = await authorizeThreadChannel(channelId, 'thread_create');
        if (!authz.ok) {
          logger.warn(`Rejecting thread Create from ${actorUrl}: ${authz.error}`);
          return refusedBy(authz);
        }
        const creatorId = authz.userId;
        const asSent = !!relay || !authz.hosted;
        const moderator = asSent ? false : await holdsManageThreads(creatorId, authz.serverId, channelId);
        const state = await threadState(channelId, asSent, moderator, null, true);
        if (!state.ok) {
          logger.warn(`Rejecting thread Create from ${actorUrl}: ${state.error}`);
          return { success: false, error: state.error };
        }
        if (state.forum && !asSent) {
          logger.info(`Post ${threadApId} of ${actorUrl} waits for its first message`);
          return { success: true, pending: true };
        }

        // --- Insert new thread ---
        let noticeId: string | null = null;
        if (!parentId) {
          const { data: notice, error: noticeError } = await supabase
            .from('messages')
            .insert({
              channel_id: channelId,
              content: [{ type: 'text', text: 'started a thread' }],
              is_system: true,
              metadata: {
                type: 'thread_created',
                ...(creatorId ? { actor_id: creatorId } : noticeOpener(opener)),
                thread_id: threadId,
                thread_name: threadObject.name,
                standalone: true,
              },
            })
            .select('id')
            .single();
          if (noticeError || !notice) {
            logger.error('Failed to post standalone thread notice:', noticeError);
            return { success: false, error: 'Failed to post thread notice', temporary: true };
          }
          noticeId = notice.id;
        }

        const threadData = activityPubToThread(threadObject, channelId, (parentId ?? noticeId)!, creatorId);
        threadData.id = threadId;
        Object.assign(threadData, state.fields);
        if (state.forum || !asSent) {
          // Each message of the thread arrives here; the sender's count would count them twice.
          threadData.message_count = 0;
          threadData.member_count = 0;
        }
        if (threadData.pinned === true) await unpinOthers(channelId, threadId);

        logger.info(`Inserting thread: id=${threadData.id || 'auto'}, channel_id=${threadData.channel_id}, parent_message_id=${threadData.parent_message_id}, created_by=${threadData.created_by}, ap_id=${threadData.ap_id}`);

        // A new thread's name is judged as its creator's (automod_thread_name_guard on INSERT); a
        // forum post's title goes with its starter.
        const { error } = await actorWrite(
          supabase.from('threads').insert(threadData),
          asSent || state.forum ? null : creatorId,
        );

        if (error && noticeId) {
          await supabase.from('messages').delete().eq('id', noticeId);
        }
        if (error) {
          // 23505: a concurrent insert of the same thread; only that thread is adopted.
          if (error.code === '23505' && threadData.id) {
            const { data: raced } = await supabase
              .from('threads')
              .select(THREAD_COLUMNS)
              .eq('id', threadData.id)
              .maybeSingle();
            const racedStub = !!relay && raced?.federation_status === THREAD_STUB_STATUS;
            if (!raced || (raced.ap_id !== threadApId && !racedStub) || raced.channel_id !== channelId) {
              return { success: false, error: 'Thread id belongs to another thread' };
            }
            logger.info(`Thread ${threadData.id} inserted concurrently`);
            return writeExisting(raced as unknown as ExistingThread);
          }
          if (error.code === 'P0001' && String(error.message ?? '').startsWith('AUTOMOD_BLOCKED:')) {
            logger.info(`Rejecting thread Create from ${actorUrl}: its name is blocked by the server's AutoMod`);
            return { success: false, error: error.message };
          }
          logger.error(`Failed to create federated thread: code=${error.code}, message=${error.message}, details=${error.details}`);
          return { success: false, error: error.message, temporary: true };
        }

        logger.info(`Created federated thread: "${threadObject.name}" (id: ${threadData.id}, ap_id: ${threadApId}, channel: ${channelId})`);

        if (threadData.id) {
          await adoptOrphanMessages(supabase, channelId, threadApId, threadData.id);
          if (state.forum) await recountPost(supabase, threadData.id);
        }
        return { success: true };
      }

      case 'Update': {
        const threadObject = object as ThreadObject;
        const thread = await loadThread(threadObject.id) ?? (relay ? await loadStubByUuid(threadObject.id) : null);
        if (!thread) {
          logger.warn(`Rejecting thread Update from ${actorUrl}: Thread not found`);
          return { success: false, error: 'Thread not found' };
        }

        // A stub takes its thread from the ChatThread as from a Create: by its Group, or by the
        // creator the object names.
        if (thread.federation_status === THREAD_STUB_STATUS
            && (relay || (attributedTo && SignatureService.verifyActorMatch(signerUrl, attributedTo)))) {
          const claimed = await handleThreadActivity({ ...activity, type: 'Create' }, opts);
          if (claimed.success) return claimed;
        }

        const authz = await authorizeThreadChannel(thread.channel_id, 'edit');
        if (!authz.ok) {
          logger.warn(`Rejecting thread Update from ${actorUrl}: ${authz.error}`);
          return { success: false, error: authz.error };
        }
        const asSent = !!relay || !authz.hosted;
        const moderator = asSent ? false : await holdsManageThreads(authz.userId, authz.serverId, thread.channel_id);
        if (!relay) {
          const creatorUrl = thread.creator?.federated_id;
          const isCreator = !!creatorUrl && SignatureService.verifyActorMatch(actorUrl, creatorUrl);
          if (!isCreator && !moderator) {
            logger.warn(`Rejecting thread Update from ${actorUrl}: neither the thread's creator nor a holder of MANAGE_THREADS`);
            return { success: false, error: 'Signer is not the thread creator' };
          }
        }

        const state = await threadState(thread.channel_id, asSent, moderator, thread, false);
        if (!state.ok) {
          logger.warn(`Rejecting thread Update from ${actorUrl}: ${state.error}`);
          return { success: false, error: state.error };
        }
        if (state.fields.pinned === true) await unpinOthers(thread.channel_id, thread.id);
        const { error } = await actorWrite(supabase
          .from('threads')
          .update({
            ...state.fields,
            ...sentCounts(asSent, state.forum),
            ...(await lastMessageAt(thread.id)),
          })
          .eq('id', thread.id), asSent ? null : authz.userId);

        if (error) {
          logger.error('Failed to update federated thread:', error);
          return { success: false, error: error.message };
        }

        logger.info(`Updated federated thread: ${threadObject.name}`);
        return { success: true };
      }

      case 'Delete': {
        const threadObject = object as ThreadObject;
        const thread = await loadThread(threadObject.id) ?? (relay ? await loadStubByUuid(threadObject.id) : null);
        if (!thread) {
          logger.warn(`Rejecting thread Delete from ${actorUrl}: Thread not found`);
          return { success: false, error: 'Thread not found' };
        }
        if (!relay) {
          const creatorUrl = thread.creator?.federated_id;
          if (!creatorUrl || !SignatureService.verifyActorMatch(actorUrl, creatorUrl)) {
            logger.warn(`Rejecting thread Delete from ${actorUrl}: Signer is not the thread creator`);
            return { success: false, error: 'Signer is not the thread creator' };
          }
        }
        // A Group's Delete is confined to its copy by opts.serverId.
        const authz = await authorizeThreadChannel(thread.channel_id, 'edit');
        if (!authz.ok) {
          logger.warn(`Rejecting thread Delete from ${actorUrl}: ${authz.error}`);
          return { success: false, error: authz.error };
        }

        // As threads_delete_authorized and harmony_private.thread_holds_only (20261203100001): on a
        // server hosted here the creator deletes a thread only while it is unlocked and holds no
        // one else's message, a notice aside; a holder of MANAGE_THREADS any.
        if (!relay && authz.hosted && authz.userId
            && !(await holdsManageThreads(authz.userId, authz.serverId, thread.channel_id))) {
          if (thread.locked === true) {
            logger.warn(`Rejecting thread Delete from ${actorUrl}: the thread is locked`);
            return { success: false, error: 'the thread is locked' };
          }
          const { data: others, error: othersError } = await supabase
            .from('messages')
            .select('id')
            .eq('thread_id', thread.id)
            .not('is_system', 'is', true)
            .or(`user_id.is.null,user_id.neq.${authz.userId}`)
            .limit(1);
          if (othersError) return { success: false, error: othersError.message, temporary: true };
          if ((others ?? []).length > 0) {
            logger.warn(`Rejecting thread Delete from ${actorUrl}: the thread holds another member's message`);
            return { success: false, error: 'the thread holds another member\'s message' };
          }
        }

        if (!authz.hosted && object?.[HARMONY_WITH_MESSAGES] !== true) {
          const { error: detachError } = await supabase.from('messages').update({ thread_id: null }).eq('thread_id', thread.id);
          if (detachError) {
            logger.warn(`Thread ${thread.id} kept: its messages could not be moved to the channel: ${detachError.message}`);
            return { success: false, error: detachError.message, temporary: true };
          }
        }

        const { error } = await supabase
          .from('threads')
          .delete()
          .eq('id', thread.id);

        if (error) {
          logger.error('Failed to delete federated thread:', error);
          return { success: false, error: error.message };
        }

        logger.info(`Deleted federated thread: ${threadObject.id}`);
        return { success: true };
      }

      case 'Add':
      case 'Remove': {
        // Thread membership: the signer joins or leaves.
        const membership = activity.object as ThreadMembershipActivity;
        if (!membership?.subject || !SignatureService.verifyActorMatch(actorUrl, membership.subject)) {
          return { success: false, error: 'Signer is not the subject' };
        }

        const { data: thread } = await supabase
          .from('threads')
          .select('id, channel_id')
          .eq('ap_id', membership.object)
          .maybeSingle();

        if (!thread) {
          logger.warn('Thread not found for membership');
          return activity.type === 'Remove' ? { success: true } : { success: false, error: 'Thread not found' };
        }

        const authz = await authorizeThreadChannel(thread.channel_id, 'edit');
        if (!authz.ok || !authz.userId) {
          const reason = authz.ok ? 'no member to enrol' : authz.error;
          logger.warn(`Rejecting thread membership ${activity.type} from ${actorUrl}: ${reason}`);
          return { success: false, error: reason };
        }

        if (activity.type === 'Add') {
          const { error } = await supabase
            .from('thread_members')
            .upsert({
              thread_id: thread.id,
              user_id: authz.userId,
            }, {
              onConflict: 'thread_id,user_id',  // Column names, not constraint name
            });

          if (error) {
            logger.error('Failed to add thread member:', error);
            return { success: false, error: error.message };
          }
          logger.info(`Added member to thread ${thread.id}`);
          return { success: true };
        }

        const { error } = await supabase
          .from('thread_members')
          .delete()
          .eq('thread_id', thread.id)
          .eq('user_id', authz.userId);

        if (error) {
          logger.error('Failed to remove thread member:', error);
          return { success: false, error: error.message };
        }

        logger.info(`Removed member from thread ${thread.id}`);
        return { success: true };
      }

      default:
        logger.warn(`Unknown thread activity type: ${activity.type}`);
        return { success: false, error: 'Unknown activity type' };
    }
  } catch (error: any) {
    logger.error('Error handling thread activity:', error);
    return { success: false, error: error?.message ?? String(error), temporary: true };
  }
}

/**
 * A thread write of a server hosted here on behalf of `actorId`, a member of another instance:
 * x-harmony-actor names that profile, by which automod_thread_name_guard judges a new name or a
 * rename.
 */
function actorWrite<Q extends { setHeader(name: string, value: string): Q }>(query: Q, actorId: string | null): Q {
  return actorId ? query.setHeader('x-harmony-actor', actorId) : query;
}

/** created_at of the newest message of `threadId` held here; null when it holds none. */
async function heldLastMessageAt(supabase: ReturnType<typeof getSupabaseClient>, threadId: string): Promise<string | null> {
  const { data } = await supabase
    .from('messages')
    .select('created_at')
    .eq('thread_id', threadId)
    .not('is_deleted', 'is', true)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return typeof data?.created_at === 'string' ? data.created_at : null;
}

/**
 * The "started a thread" notice a stub posted as its parent (threadStubs.ts), once the thread's
 * ChatThread claims the stub: removed when the thread has a parent message here, else named as
 * the ChatThread says.
 */
async function settleStubNotice(
  supabase: ReturnType<typeof getSupabaseClient>,
  stub: ExistingThread,
  parentMessageId: string | null,
  named: Record<string, unknown>,
): Promise<void> {
  if (!stub.parent_message_id) return;
  const { data: notice } = await supabase
    .from('messages')
    .select('id, is_system, metadata')
    .eq('id', stub.parent_message_id)
    .maybeSingle();
  const metadata = notice?.metadata as Record<string, any> | null | undefined;
  // A notice read from the host's channel collection carries ap_id and is the host's.
  if (!notice || notice.is_system !== true || metadata?.type !== 'thread_created'
      || metadata.thread_id !== stub.id || metadata.ap_id) return;
  if (parentMessageId && parentMessageId !== notice.id) {
    await supabase.from('messages').delete().eq('id', notice.id);
    return;
  }
  // The stub's opener stays when the ChatThread names none.
  const { actor_id: _actor, actor_name: _name, discord_user: _discord, bridge_source: _source, ...unnamed } = metadata;
  const kept = named.actor_id || named.actor_name ? unnamed : metadata;
  await supabase.from('messages').update({ metadata: { ...kept, ...named } }).eq('id', notice.id);
}

/** message_count of post `threadId` from the messages held here. */
async function recountPost(supabase: ReturnType<typeof getSupabaseClient>, threadId: string): Promise<void> {
  const { count, error } = await supabase
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('thread_id', threadId);
  if (error || typeof count !== 'number') return;
  await supabase.from('threads').update({ message_count: count }).eq('id', threadId);
}

/** Messages that arrived before their thread carry pending_thread_ap_id; they join it here. */
async function adoptOrphanMessages(
  supabase: ReturnType<typeof getSupabaseClient>,
  channelId: string,
  threadApId: string,
  threadId: string,
): Promise<void> {
  try {
    const { data: orphans } = await supabase
      .from('messages')
      .select('id')
      .eq('channel_id', channelId)
      .is('thread_id', null)
      .eq('metadata->>pending_thread_ap_id', threadApId);
    if (orphans && orphans.length > 0) {
      const orphanIds = orphans.map((m: any) => m.id);
      await supabase
        .from('messages')
        .update({ thread_id: threadId })
        .in('id', orphanIds);
      logger.info(`Assigned ${orphanIds.length} orphaned messages to thread ${threadId}`);
    }
  } catch (err) {
    logger.warn('Failed to assign orphaned messages to thread:', err);
  }
}

/**
 * Create a thread activity for federation. `creatorApId` is the thread's creator; for a thread
 * no profile opened it is the server's Group, and `opener` names the bot, webhook or bridged
 * person in harmony:author, as on that Group's messages (groupAuthor.ts).
 */
export function createThreadActivity(
  type: 'Create' | 'Update' | 'Delete',
  thread: any,
  channelApId: string,
  parentMessageApId: string,
  creatorApId: string,
  actorApId: string,
  serverId?: string,
  channelName?: string,
  channelId?: string,
  standalone?: boolean,
  opener?: GroupAuthor | null,
): ThreadActivity {
  const baseUrl = `https://${config.INSTANCE_DOMAIN}`;
  const threadObject = threadToActivityPub(
    thread, channelApId, parentMessageApId, creatorApId,
    channelName, channelId
  );

  if (serverId) {
    (threadObject as any)['harmony:serverId'] = serverId;
  }
  if (standalone) {
    (threadObject as any)['harmony:standalone'] = true;
  }
  if (opener) {
    (threadObject as any)[HARMONY_AUTHOR] = wireGroupAuthor(opener);
  }

  return {
    '@context': [
      'https://www.w3.org/ns/activitystreams',
      {
        harmony: HARMONY_NS,
        ChatThread: 'harmony:ChatThread',
        autoArchiveDuration: 'harmony:autoArchiveDuration',
        messageCount: 'harmony:messageCount',
        memberCount: 'harmony:memberCount',
        lastMessageAt: 'harmony:lastMessageAt',
        serverId: 'harmony:serverId',
        channelName: 'harmony:channelName',
        channelId: 'harmony:channelId',
        standalone: 'harmony:standalone',
        appliedTags: 'harmony:appliedTags',
        pinned: 'harmony:pinned',
      },
    ],
    id: `${baseUrl}/activities/${crypto.randomUUID()}`,
    type,
    actor: actorApId,
    object: threadObject,
    published: new Date().toISOString(),
    to: [`${channelApId}/followers`],
    cc: ['https://www.w3.org/ns/activitystreams#Public'],
  };
}

/**
 * Delete of a thread, by `actorApId`: a server's Group for a thread of a server hosted here.
 * The object is the ChatThread by id, with harmony:withMessages: whether the thread's messages
 * were deleted with it (delete_thread_messages). A receiver's processDelete routes on its type.
 */
export function createThreadDeleteActivity(
  threadApId: string,
  channelApId: string,
  actorApId: string,
  serverId: string,
  channelId: string,
  withMessages = true,
): ThreadActivity {
  const baseUrl = `https://${config.INSTANCE_DOMAIN}`;
  return {
    '@context': [
      'https://www.w3.org/ns/activitystreams',
      {
        harmony: HARMONY_NS,
        ChatThread: 'harmony:ChatThread',
        serverId: 'harmony:serverId',
        channelId: 'harmony:channelId',
        withMessages: HARMONY_WITH_MESSAGES,
      },
    ],
    id: `${baseUrl}/activities/${crypto.randomUUID()}`,
    type: 'Delete',
    actor: actorApId,
    object: {
      type: 'ChatThread',
      id: threadApId,
      context: channelApId,
      'harmony:serverId': serverId,
      'harmony:channelId': channelId,
      [HARMONY_WITH_MESSAGES]: withMessages,
    } as unknown as ThreadObject,
    published: new Date().toISOString(),
    to: [`${channelApId}/followers`],
  };
}

/**
 * Create a thread membership activity for federation
 */
export function createThreadMembershipActivity(
  type: 'Add' | 'Remove',
  userApId: string,
  threadApId: string,
  actorApId: string,
  channelApId: string
): ThreadActivity {
  const baseUrl = `https://${config.INSTANCE_DOMAIN}`;

  return {
    '@context': 'https://www.w3.org/ns/activitystreams',
    id: `${baseUrl}/activities/${crypto.randomUUID()}`,
    type,
    actor: actorApId,
    object: {
      type: 'Relationship',
      subject: userApId,
      object: threadApId,
      relationship: 'memberOf',
    },
    published: new Date().toISOString(),
    to: [userApId, `${channelApId}/followers`],
  };
}
