import { randomUUID } from 'crypto';
import { getSupabaseClient } from '../config/supabase.js';
import { logger } from '../utils/logger.js';
import { mergeQuestionPoll, questionPollMetadata } from '../utils/polls.js';
import { isPollVoteNote, preparePoll, receivePollState, receivePollVote, storeInboundPoll } from './messagePolls.js';
import { actorHostname } from '../utils/mentionParts.js';
import { inboundRawContent, urlFormEmojis } from '../utils/inboundContent.js';
import { withKnownCardUsers } from '../utils/cardUsers.js';
import { withInboundSticker } from '../utils/stickers.js';
import { actorToProfile, asNoteObject, isPostObjectType, objectLanguage, noteToContent, extractFollowData, extractLikeData, extractAnnounceData, extractDeleteData, extractMediaAttachments, normalizeActor, parseAlsoKnownAs, parseMovedTo, noteQuoteUrl, ownNoteUrl, noteContext, noteAudience } from './converters/fromActivityPub.js';
import { VoiceActivityHandler } from './VoiceActivityHandler.js';
import { copyOfGroup } from './copyOfGroup.js';
import { hasChatServerMarker, isChatServerObject } from './chatServerType.js';
import { SignatureService } from './SignatureService.js';
import config from '../config/index.js';
import { harmonyVoiceMessageFromObject } from '../utils/voiceMessageFederation.js';
import { pgrstOrValue } from '../utils/postgrestFilter.js';
import { stripOwnEmojiDomain } from '../utils/emojiResolvers.js';
import { isFavouriteLike, isHeartReaction, storeFavourite } from '../utils/heartReaction.js';
import { noteDocumentSoftware } from './instanceSoftware.js';
import { confirmActorAcct, withCanonicalAcct } from './webfingerClient.js';
import { fetchActorById, fetchAuthoritativeDocument, readApDocument, sameOrigin, sameUrl, urlHost, type FetchedDocument } from '../utils/apOrigin.js';
import { isJoinInFlight } from './joinsInFlight.js';
import { membershipOutlivesRemove, removalReason, removedByStaff } from './memberRemoval.js';
import { isServerBlockedHere } from './instanceServerBlocks.js';
import { boostedTopLevelPost, unwrapGroupAnnounce } from './groupAnnounce.js';
import { actorHostReadsPost, storedPostVisibility } from './postAccess.js';
import { inboundEmojiOrigin, inboundEmojiRowId, inboundEmojiRowIds, ownEmojiId } from '../utils/emojiOrigin.js';
import { cacheInboundEmojiTags } from '../utils/remoteEmojiCache.js';
import { noteEngagementColumns, refreshRemoteProfileCounts } from './remoteCounts.js';
import { BlockedInstancesCache } from '../services/BlockedInstancesCache.js';
import { flagComment, flagObjectUris, parseLocalObjectUri, resolveOutcome, serverFlagReportId } from './flag.js';
import { evaluateInboundCreate } from '../services/FederationSpamGuard.js';
import { answersQuoteRequest, localPostIdFromUri, processQuoteAnswer, processQuoteRequest } from './quoteAuthorization.js';
import { activityReference, movedColumns, MOVE_COOLDOWN_MS } from './accountMigration.js';
import { HARMONY_SYSTEM, noteContentText, parseHarmonySystem, systemActorUrls, systemMetadata } from './systemNotes.js';
import { HARMONY_AUTHOR, parseGroupAuthor, remoteAuthorMetadata } from './groupAuthor.js';
import {
  HARMONY_EMOJIS,
  HARMONY_ROLES,
  isPinsTarget,
  MEMBER_ROLES_TYPE,
  parseCrossServerEmojis,
  parseGroupEmojis,
  parseGroupRoles,
  parseChannelPosition,
  parseMemberRolesObject,
  pinsTargetChannel,
} from './copyMirror.js';
import { HARMONY_WELCOME, parseGroupWelcome } from './groupWelcome.js';
import { hostFlagsOf } from './channelFlags.js';
import { applyForumToCopy, copyChannelType, FORUM_CHANNEL_TYPE, parseForum } from './forumFederation.js';
import { audienceOf, authorActorUrl, recipientsOf, visibilityOf } from './audience.js';
import { hasActivitySession, logNoticeOutcome, receiveActivityNotice } from '../activities/noticeInbound.js';
import { profileIdsOfActors, storeRemoteSession } from '../activities/remoteSessions.js';
import { CopyMirrorService } from '../services/CopyMirrorService.js';
import {
  authorizeChannelWrite,
  federatedUploadUrls,
  storedFileUrls,
  resolveThreadInChannel,
  resolveMessageInChannel,
  notAfterNow,
  actorInConversation,
  logDenied,
  THREAD_STUB_STATUS,
} from './channelWriteAuthz.js';
import {
  messageInServer,
  relayedActivity,
  relayedMemberStanding,
  relayRefusal,
  relayTarget,
  type RelayServer,
} from './groupRelay.js';

/**
 * Extract message UUID from a URL like https://domain/messages/{uuid}
 */
export function extractMessageId(url: string): string | null {
  if (!url || typeof url !== 'string') return null;
  const match = url.match(/\/messages\/([a-f0-9-]{36})/);
  return match ? match[1] : null;
}

/**
 * Visibility of an incoming post object (audience.ts). `activity` supplies the `to` and `cc` the
 * object does not state; `followersUrl` is the author's stored followers collection.
 */
export function determineVisibility(
  object: any,
  context: { activity?: any; followersUrl?: string | null } = {},
): string {
  return visibilityOf(audienceOf(object, context.activity), {
    actorUrl: authorActorUrl(object, context.activity),
    followersUrl: context.followersUrl,
  });
}

/**
 * Resolve an actor URL to a profile ID.
 * Tries federated_id first; falls back to extracting the username from the
 * instance domain's URL pattern (covers local users whose federated_id was
 * never set).
 */
async function resolveProfileByActorUrl(
  actorUrl: string,
): Promise<{ id: string; followers_url?: string | null } | null> {
  const supabase = getSupabaseClient();

  // 1) Direct federated_id lookup
  const { data: byFedId } = await supabase
    .from('profiles')
    .select('id, followers_url')
    .eq('federated_id', actorUrl)
    .maybeSingle();
  if (byFedId) return byFedId;
  return resolveLocalProfileByActorUrl(actorUrl);
}

/** A local user named by `https://<INSTANCE_DOMAIN>/users/<username>`, matched by username. */
async function resolveLocalProfileByActorUrl(actorUrl: string): Promise<{ id: string } | null> {
  const supabase = getSupabaseClient();
  const localPattern = new RegExp(
    `^https?://${config.INSTANCE_DOMAIN.replace(/\./g, '\\.')}/users/([^/]+)$`,
    'i'
  );
  const match = actorUrl.match(localPattern);
  // The path segment is sender-supplied: only a valid username reaches ILIKE
  // (`%`, `*` and `_` are wildcards there). The backfill writes the stored
  // username, and only when federated_id is unset, so `/users/ALICE` cannot
  // rewrite a local user's actor URLs.
  if (match && /^[A-Za-z0-9_]+$/.test(match[1])) {
    const { data: byUsername } = await supabase
      .from('profiles')
      .select('id, username, federated_id')
      .ilike('username', match[1].replace(/_/g, '\\_'))
      .eq('is_local', true)
      .maybeSingle();
    if (byUsername && byUsername.federated_id) {
      return { id: byUsername.id };
    }
    if (byUsername) {
      const username = byUsername.username;
      await supabase
        .from('profiles')
        .update({
          federated_id: `https://${config.INSTANCE_DOMAIN}/users/${username}`,
          inbox_url: `https://${config.INSTANCE_DOMAIN}/users/${username}/inbox`,
          outbox_url: `https://${config.INSTANCE_DOMAIN}/users/${username}/outbox`,
          followers_url: `https://${config.INSTANCE_DOMAIN}/users/${username}/followers`,
          following_url: `https://${config.INSTANCE_DOMAIN}/users/${username}/following`,
          shared_inbox_url: `https://${config.INSTANCE_DOMAIN}/inbox`,
        })
        .eq('id', byUsername.id);
      logger.info(`Backfilled federated_id for local user ${username}`);
      return byUsername;
    }
  }

  return null;
}

/**
 * Addresses a direct message or group invite may name; one naming more is refused whole, never
 * cut short. The 10 people of a group made here do not bind a group made elsewhere
 * (20261116100001_group_conversation_limit.sql).
 */
const MAX_DIRECT_RECIPIENTS = 250;

/** federated_id values per `in` filter: PostgREST reads the list from the request URL. */
const PROFILE_LOOKUP_CHUNK = 25;

interface Recipient {
  id: string;
  local: boolean;
}

/**
 * Stored profiles of `actorUrls`, in their order; an address of no stored profile is left out,
 * as is one that is no http(s) IRI or holds a `"` (postgrest-js quotes `,()` in an `in` list but
 * does not escape `"`). One query per PROFILE_LOOKUP_CHUNK addresses; only an own-host miss
 * takes the per-address username fallback.
 */
async function resolveRecipients(actorUrls: string[]): Promise<Recipient[]> {
  const supabase = getSupabaseClient();
  const urls = actorUrls.filter((url) => urlHost(url) !== null && !url.includes('"'));
  const byUrl = new Map<string, Recipient>();
  for (let i = 0; i < urls.length; i += PROFILE_LOOKUP_CHUNK) {
    const { data, error } = await supabase
      .from('profiles')
      .select('id, federated_id, is_local')
      .in('federated_id', urls.slice(i, i + PROFILE_LOOKUP_CHUNK));
    if (error) logger.warn(`Recipient lookup failed: ${error.message}`);
    for (const row of data ?? []) byUrl.set(row.federated_id, { id: row.id, local: row.is_local === true });
  }
  const ownHost = config.INSTANCE_DOMAIN.toLowerCase();
  const out: Recipient[] = [];
  for (const url of urls) {
    let found = byUrl.get(url);
    if (!found && urlHost(url) === ownHost) {
      const local = await resolveLocalProfileByActorUrl(url).catch(() => null);
      if (local) found = { id: local.id, local: true };
    }
    if (found && !out.some((r) => r.id === found!.id)) out.push(found);
  }
  return out;
}

const AP_FETCH_RETRY_DELAY_MS = 750;

// Connection-level failures worth one retry: a dropped SYN or reset to a distant host (the
// 2026-10-11 mastodon.nzoss.nz miss) clears on the next attempt. safeFetch's own deadline
// abort and HTTP statuses are not retried.
const TRANSIENT_NETWORK_CODES = new Set([
  'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
]);

/** The code of a transient network failure under undici's "fetch failed", else null. */
export function transientNetworkCause(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const cause = (error as Error & { cause?: unknown }).cause as
    | (Error & { code?: string; errors?: Array<{ code?: string }> })
    | undefined;
  const codes = [cause?.code, ...(cause?.errors ?? []).map((e) => e?.code)].filter(
    (code): code is string => typeof code === 'string',
  );
  const code = codes.find((c) => TRANSIENT_NETWORK_CODES.has(c));
  return code ?? null;
}

/** Visibilities a boost or quote may copy (posts BEFORE INSERT, 20261005650001). */
function isBoostableVisibility(visibility: unknown): boolean {
  return visibility === 'public' || visibility === 'unlisted';
}

/** Profile federation_metadata as an object; older rows hold it as a JSON-encoded string. */
function profileMetadata(value: unknown): Record<string, any> {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...(parsed as Record<string, any>) } : {};
}

/** A quoted post as read for the quote's reblog snapshot. */
const QUOTED_POST_COLUMNS =
  'id, content, created_at, visibility, is_deleted, author_id, media_attachments, is_sensitive, content_warning';

export class ActivityProcessor {
  /**
   * Maximum reply-chain depth for federated post resolution. Bounds total
   * outbound fetches per `/resolve-post` call (and per inbox Create) so a
   * malicious or pathological remote can't chain the importer into a deep
   * cascade of remote requests. Shared between `resolveReplyChain` (chain
   * walker) and `fetchAndCreateRemotePost` (per-post fetcher) so the mutual
   * recursion lands at exactly N fetches total, not 2N or N+1.
   */
  private static readonly MAX_REPLY_CHAIN_DEPTH = 10;

  /** True for a suspended account, and for a remote account its own Delete removed. */
  private static async isActorSuspended(actorUrl: string): Promise<boolean> {
    return (await this.actorStanding(actorUrl)).suspended;
  }

  /** Whether the stored actor is suspended or deleted, and its declared followers IRI. */
  private static async actorStanding(actorUrl: string): Promise<{ suspended: boolean; followersUrl: string | null }> {
    const supabase = getSupabaseClient();
    const { data } = await supabase
      .from('profiles')
      .select('is_suspended, is_local, deleted_at, followers_url')
      .eq('federated_id', actorUrl)
      .maybeSingle();

    return {
      suspended: data?.is_suspended === true || (data?.is_local === false && !!data?.deleted_at),
      followersUrl: data?.followers_url ?? null,
    };
  }

  /**
   * GET an ActivityPub document with the URL it was served from, signed as
   * the instance actor. Blocked hosts are never contacted, so a boost, reply
   * or quote cannot import their content.
   * The response must carry an ActivityPub media type. `onStatus` receives the
   * HTTP status of an answer.
   */
  static async fetchApDocument(url: string, onStatus?: (status: number) => void): Promise<FetchedDocument | null> {
    let host: string;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return null;
    }
    if (BlockedInstancesCache.isBlocked(host)) {
      logger.info(`Not fetching ${url}: instance is blocked`);
      return null;
    }

    for (let attempt = 1; ; attempt++) {
      try {
        const response = await SignatureService.signedApFetch(url, {
          headers: {
            'Accept': 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
          },
        });
        onStatus?.(response.status);
        const fetched = await readApDocument(response, url);
        if (!fetched) logger.warn(`AP fetch for ${url} returned ${response.status} ${response.headers.get('content-type') ?? ''}`);
        else noteDocumentSoftware(fetched.finalUrl, fetched.doc);
        return fetched;
      } catch (error) {
        const cause = transientNetworkCause(error);
        if (cause && attempt === 1) {
          logger.info(`AP fetch of ${url} failed (${cause}); retrying once`);
          await new Promise((resolve) => setTimeout(resolve, AP_FETCH_RETRY_DELAY_MS));
          continue;
        }
        logger.warn(`AP fetch error for ${url}: ${cause ?? (error instanceof Error ? error.message : String(error))}`);
        return null;
      }
    }
  }

  /**
   * @param options.skipSpamGuard - set when an admin released a held activity
   *   (job 'release-held-activity'); the mention/DM spam heuristics are not run.
   */
  static async processIncomingActivity(activity: any, options: { skipSpamGuard?: boolean } = {}): Promise<void> {
    const actorUrl = normalizeActor(activity.actor);
    if (actorUrl && await this.isActorSuspended(actorUrl)) {
      logger.info(`Ignoring activity from suspended or deleted user: ${actorUrl}`);
      return;
    }

    switch (activity.type) {
      case 'Follow':
        await this.processFollow(activity);
        break;
      case 'Accept':
        await this.processAccept(activity);
        break;
      case 'Reject':
        await this.processReject(activity);
        break;
      case 'Create':
        await this.processCreate(activity, options);
        break;
      case 'Update':
        await this.processUpdate(activity);
        break;
      case 'Delete':
        await this.processDelete(activity);
        break;
      case 'Like':
      case 'EmojiReaction':
      case 'EmojiReact': // Some instances use EmojiReact instead of EmojiReaction
        await this.processLike(activity);
        break;
      case 'Announce':
        if (relayedActivity(activity)) {
          if (!(await this.processSharedInboxRelay(activity))) await this.processGroupAnnounce(activity);
          break;
        }
        await this.processAnnounce(activity);
        break;
      case 'Undo':
        await this.processUndo(activity);
        break;
      case 'Add':
        await this.processAdd(activity);
        break;
      case 'Remove':
        await this.processRemove(activity);
        break;
      case 'Flag':
        await this.processFlag(activity);
        break;
      case 'Resolve':
        await this.processReportResolve(activity);
        break;
      case 'Block':
        await this.processBlock(activity);
        break;
      case 'Move':
        await this.processMove(activity);
        break;
      case 'QuoteRequest':
        await this.ensureRemoteUser(normalizeActor(activity.actor));
        await processQuoteRequest(activity, {
          resolveProfile: resolveProfileByActorUrl,
          sendToInbox: async (inbox, answer, senderId) => {
            const { DeliveryQueue } = await import('./DeliveryQueue.js');
            return DeliveryQueue.sendToInbox(inbox, answer, senderId);
          },
        });
        break;
      default:
        if (VoiceActivityHandler.isVoiceActivity(activity)) {
          await VoiceActivityHandler.processVoiceActivity(activity);
        } else {
          logger.info(`Unhandled activity type: ${activity.type}`);
        }
    }
  }

  private static async processFollow(activity: any): Promise<void> {
    const { followerUrl, followingUrl } = extractFollowData(activity);
    const supabase = getSupabaseClient();

    await this.ensureRemoteUser(followerUrl);

    // resolveProfileByActorUrl covers local users without federated_id.
    const follower = await resolveProfileByActorUrl(followerUrl);
    const following = await resolveProfileByActorUrl(followingUrl);

    if (!follower || !following) {
      logger.error(`Failed to find users for follow relationship: follower=${!!follower}, following=${!!following} (${followerUrl} → ${followingUrl})`);
      return;
    }

    // Follow-approval preference of the target. With manual approval the
    // request is stored as `pending` and no Accept is emitted; the Accept is
    // sent when the local user approves.
    const { data: followingUser } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', following.id)
      .single();

    // A follower the target blocks is rejected and nothing is stored, as in
    // Mastodon ActivityPub::Activity::Follow.
    const { data: block } = await supabase
      .from('user_blocks')
      .select('id')
      .eq('blocker_id', following.id)
      .eq('blocked_user_id', follower.id)
      .maybeSingle();
    if (block) {
      logger.info(`Follow from blocked account rejected: ${followerUrl} → ${followingUrl}`);
      if (followingUser?.is_local) {
        await this.sendFollowAnswer('Reject', followingUser, follower.id, activity);
      }
      return;
    }

    // A duplicate Follow from an already-accepted follower must not downgrade
    // the relationship to pending (Mastodon re-sends Follow after migrations);
    // re-accept and resend the Accept instead.
    const { data: existingFollow } = await supabase
      .from('follows')
      .select('status, accepted_at')
      .eq('follower_id', follower.id)
      .eq('following_id', following.id)
      .maybeSingle();
    const alreadyAccepted = existingFollow?.status === 'accepted';

    const requiresApproval = !alreadyAccepted && followingUser?.manually_approves_followers === true;
    const status = requiresApproval ? 'pending' : 'accepted';

    const { error: followError } = await supabase.from('follows').upsert({
      follower_id: follower.id,
      following_id: following.id,
      status,
      ap_id: activity.id,
      is_local: false,
      accepted_at: requiresApproval
        ? null
        : (alreadyAccepted && existingFollow?.accepted_at) || new Date().toISOString(),
    }, {
      onConflict: 'follower_id,following_id'
    }).select();

    if (followError) {
      logger.error('Failed to create follow relationship:', followError);
      return;
    }

    if (requiresApproval) {
      logger.info(`Follow request pending approval: ${followerUrl} → ${followingUrl}`);
      return;
    }

    logger.info(`Follow created and auto-accepted: ${followerUrl} → ${followingUrl}`);

    if (followingUser && followingUser.is_local) {
      await this.sendFollowAnswer('Accept', followingUser, follower.id, activity);
    }
  }

  /** Delivers an Accept or Reject of `followActivity` from a local followee to the follower's inbox. */
  private static async sendFollowAnswer(
    type: 'Accept' | 'Reject',
    followee: any,
    followerId: string,
    followActivity: any,
  ): Promise<void> {
    const supabase = getSupabaseClient();
    const { createAcceptActivity, createRejectActivity } = await import('./converters/toActivityPub.js');
    const { DeliveryQueue } = await import('./DeliveryQueue.js');

    const { data: followerUser } = await supabase
      .from('profiles')
      .select('inbox_url')
      .eq('id', followerId)
      .single();
    if (!followerUser?.inbox_url) return;

    const answer = type === 'Accept'
      ? createAcceptActivity(followee, followActivity)
      : createRejectActivity(followee, followActivity);
    await DeliveryQueue.sendToInbox(followerUser.inbox_url, answer, followee.id);
    logger.info(`Sent ${type} activity to ${followerUser.inbox_url}`);
  }

  /**
   * The follows row an Accept/Reject refers to. The responder must be the
   * followee. Lookup is by Follow id, then by the (follower, followee) pair:
   * the id on an outbound Follow is not the id the client stores on the row.
   * An outbound Follow id is https://<domain>/activities/follow/<follows.id>
   * (followHandler), which resolves an answer naming only the id.
   */
  private static async findFollowForResponse(
    followObject: any,
    responderUrl: string,
  ): Promise<{ id: string } | null> {
    const supabase = getSupabaseClient();
    const followee = await resolveProfileByActorUrl(responderUrl);
    if (!followee) return null;

    const followId = typeof followObject === 'string' ? followObject : followObject?.id;
    if (typeof followId === 'string' && followId) {
      const { data: byId } = await supabase
        .from('follows')
        .select('id')
        .eq('ap_id', followId)
        .eq('following_id', followee.id)
        .maybeSingle();
      if (byId) return byId;

      const ownId = followId.match(
        new RegExp(`^https://${config.INSTANCE_DOMAIN.replace(/\./g, '\\.')}/activities/follow/([0-9a-f-]{36})$`, 'i'),
      );
      if (ownId) {
        const { data: byRowId } = await supabase
          .from('follows')
          .select('id')
          .eq('id', ownId[1].toLowerCase())
          .eq('following_id', followee.id)
          .maybeSingle();
        if (byRowId) return byRowId;
      }
    }

    if (typeof followObject !== 'object' || !followObject?.actor) return null;
    const targetUrl = followObject.object ? normalizeActor(followObject.object) : responderUrl;
    if (!targetUrl || !SignatureService.verifyActorMatch(targetUrl, responderUrl)) return null;

    const follower = await resolveProfileByActorUrl(normalizeActor(followObject.actor));
    if (!follower) return null;

    const { data: byPair } = await supabase
      .from('follows')
      .select('id')
      .eq('follower_id', follower.id)
      .eq('following_id', followee.id)
      .maybeSingle();
    return byPair ?? null;
  }

  /** Accept or Reject of a QuoteRequest sent for a local quote; an approval re-sends the Note. */
  private static async processQuoteAnswerActivity(activity: any, accepted: boolean): Promise<void> {
    const changed = await processQuoteAnswer(activity, accepted);
    if (!changed || !accepted) return;
    const { bullmqManager } = await import('../queue/BullMQManager.js');
    await bullmqManager.addJob('federate-post', { type: 'update', post_id: changed.postId, author_id: changed.authorId });
  }

  private static async processAccept(activity: any): Promise<void> {
    const supabase = getSupabaseClient();

    if (!activity.object) return;

    if (answersQuoteRequest(activity)) {
      await this.processQuoteAnswerActivity(activity, true);
      return;
    }

    if (typeof activity.object === 'string' || activity.object.type === 'Follow') {
      const responderUrl = normalizeActor(activity.actor);
      const follow = await this.findFollowForResponse(activity.object, responderUrl);
      if (!follow) {
        logger.warn(`Accept(Follow) from ${responderUrl} matches no follow it is the target of`);
        return;
      }

      await supabase
        .from('follows')
        .update({ status: 'accepted', accepted_at: new Date().toISOString() })
        .eq('id', follow.id);

      logger.info(`Follow accepted by ${responderUrl}: ${follow.id}`);
    } else if (activity.object.type === 'Join') {
      const serverApId = typeof activity.actor === 'string' ? activity.actor : activity.actor?.id;
      const userActorUrl = typeof activity.object.actor === 'string'
        ? activity.object.actor
        : activity.object.actor?.id;

      if (!serverApId || !userActorUrl) {
        logger.warn('Accept(Join): missing server or user actor URL');
        return;
      }

      const { data: server } = await supabase
        .from('servers')
        .select('id')
        .eq('ap_id', serverApId)
        .maybeSingle();

      if (!server) {
        logger.warn(`Accept(Join): no local server reference for ${serverApId}`);
        return;
      }

      const userProfile = await resolveProfileByActorUrl(userActorUrl);
      if (!userProfile) {
        logger.warn(`Accept(Join): could not resolve user ${userActorUrl}`);
        return;
      }

      // The named user's key signs the Group's reads below.
      const { data: membership } = await supabase
        .from('user_servers')
        .select('status')
        .eq('server_id', server.id)
        .eq('user_id', userProfile.id)
        .maybeSingle();
      if (membership?.status !== 'pending' && membership?.status !== 'accepted') {
        logDenied('Accept(Join)', serverApId, `${userActorUrl} has not asked to join ${server.id}`);
        return;
      }

      const { error } = await supabase
        .from('user_servers')
        .update({ status: 'accepted' })
        .eq('server_id', server.id)
        .eq('user_id', userProfile.id);

      if (error) {
        logger.error('Accept(Join): failed to update membership:', error);
        return;
      }
      logger.info(`Join accepted for user ${userProfile.id} in server ${server.id}`);

      // A private Group lists channels and members only to members; the
      // reference was built from the stub a non-member is served.
      void (async () => {
        const { ServerDiscoveryService } = await import('../services/ServerDiscoveryService.js');
        await ServerDiscoveryService.syncRemoteServer(server.id, { asUserId: userProfile.id });
        await ServerDiscoveryService.queueMemberSync(server.id, userProfile.id);
      })().catch(err => logger.warn(`Accept(Join): sync of server ${server.id} failed:`, err));
    }
  }

  private static async processReject(activity: any): Promise<void> {
    const supabase = getSupabaseClient();

    if (!activity.object) return;

    if (answersQuoteRequest(activity)) {
      await this.processQuoteAnswerActivity(activity, false);
      return;
    }

    if (typeof activity.object === 'string' || activity.object.type === 'Follow') {
      const responderUrl = normalizeActor(activity.actor);
      const follow = await this.findFollowForResponse(activity.object, responderUrl);
      if (!follow) {
        logger.warn(`Reject(Follow) from ${responderUrl} matches no follow it is the target of`);
        return;
      }

      // The delete trigger queues no Undo for a rejected row.
      await supabase
        .from('follows')
        .update({ status: 'rejected', accepted_at: null })
        .eq('id', follow.id);
      await supabase
        .from('follows')
        .delete()
        .eq('id', follow.id);

      logger.info(`Follow rejected by ${responderUrl}: ${follow.id}`);
    } else if (activity.object.type === 'Join') {
      const serverApId = typeof activity.actor === 'string' ? activity.actor : activity.actor?.id;
      const userActorUrl = typeof activity.object.actor === 'string'
        ? activity.object.actor
        : activity.object.actor?.id;

      if (!serverApId || !userActorUrl) {
        logger.warn('Reject(Join): missing server or user actor URL');
        return;
      }

      const { data: server } = await supabase
        .from('servers')
        .select('id, name')
        .eq('ap_id', serverApId)
        .maybeSingle();

      if (!server) {
        logger.warn(`Reject(Join): no local server reference for ${serverApId}`);
        return;
      }

      const userProfile = await resolveProfileByActorUrl(userActorUrl);
      if (!userProfile) {
        logger.warn(`Reject(Join): could not resolve user ${userActorUrl}`);
        return;
      }

      // Only the membership the rejected Join made: a stale or replayed Reject leaves a later
      // Join's membership alone. A membership from before join_activity_id was stored has no
      // Join to match and goes only while still pending.
      const joinId = typeof activity.object.id === 'string' ? activity.object.id : null;
      const { data: membership } = await supabase
        .from('user_servers')
        .select('id, status, join_activity_id')
        .eq('server_id', server.id)
        .eq('user_id', userProfile.id)
        .maybeSingle();
      const named = !!membership && (membership.join_activity_id
        ? !!joinId && membership.join_activity_id === joinId
        : membership.status === 'pending');
      if (!membership || !named) {
        logger.warn(`Reject(Join) from ${serverApId}: ${joinId ?? 'no id'} is not the Join of a membership of ${userProfile.id}`);
        return;
      }

      const { data: removed, error } = await supabase
        .from('user_servers')
        .delete()
        .eq('id', membership.id)
        .select('id');

      if (error) {
        logger.error('Reject(Join): failed to remove membership:', error);
        return;
      }
      logger.info(`Join rejected for user ${userProfile.id} in server ${server.id}`);

      // A Reject after the join answered removes a server the user already sees; the
      // notification says so, with the reason. One inside the join request is reported by it.
      const isLocalUser = urlHost(userActorUrl) === config.INSTANCE_DOMAIN.toLowerCase();
      if (removed?.length && isLocalUser && !(joinId && isJoinInFlight(joinId))) {
        const summary = typeof activity.summary === 'string' ? activity.summary.trim().slice(0, 300) : '';
        const { error: notifyError } = await supabase.from('notifications').insert({
          user_id: userProfile.id,
          type: 'server_join_rejected',
          data: {
            server: { id: server.id, name: server.name ?? null, ap_id: serverApId },
            reason: summary || null,
          },
        });
        if (notifyError) logger.error('Reject(Join): failed to notify the user:', notifyError);
      }
    }
  }

  /**
   * Create activity: post, DM, channel message, or poll. `audience` is the Group that relayed
   * the activity (FEP-1b12), recorded ahead of the object's own audience.
   */
  private static async processCreate(activity: any, options: { skipSpamGuard?: boolean; audience?: string } = {}): Promise<void> {
    const object = asNoteObject(activity.object);
    const supabase = getSupabaseClient();

    // A session notice of an activity another instance hosts (activities/noticeInbound.ts).
    if (object?.type === 'Note' && hasActivitySession(object)) {
      await this.processActivityNotice(activity, object);
      return;
    }

    logger.info(`processCreate: object.type=${object?.type}, id=${object?.id?.substring?.(0, 80)}`);

    // A vote on a direct message poll held here (messagePolls.ts). A vote naming no message
    // poll here is processed as any Note.
    if (isPollVoteNote(object)
        && await receivePollVote(supabase, activity, object, { resolveActor: (url) => this.ensureRemoteUser(url) })) {
      return;
    }

    // Question is a poll: a direct one lands in the conversation with its poll, any other is
    // stored as a post carrying poll metadata.
    if (object.type === 'Question') {
      if (!sameOrigin(object.id, normalizeActor(activity.actor))) {
        logger.warn(`Create rejected: poll ${object.id} is not on the host of actor ${normalizeActor(activity.actor)}`);
        return;
      }
      if (object['harmony:serverId'] === undefined) {
        await this.ensureRemoteUser(normalizeActor(activity.actor));
        const author = await resolveProfileByActorUrl(normalizeActor(activity.actor));
        if (this.determineVisibility(object, { activity, followersUrl: author?.followers_url }) === 'direct') {
          if (!author) {
            logger.error('Failed to find author for direct poll');
            return;
          }
          await this.handleDirectMessage(object, author.id, noteToContent(object), activity, options);
          return;
        }
      }
      logger.info(`Processing poll: ${object.id}`);
      await this.processCreatePoll(activity, object, options.audience);
      return;
    }

    if (object.type === 'ChatThread') {
      logger.info(`Routing Create ChatThread to handler: ${object.id}`);
      const { handleThreadActivity } = await import('./ThreadActivityHandler.js');
      const result = await handleThreadActivity({ ...activity, object }, {
        ensureRemoteUser: (url) => this.ensureRemoteUser(url),
      });
      if (!result.success) {
        logger.warn(`Thread Create failed: ${result.error}`);
      }
      return;
    }

    if (isPostObjectType(object.type)) {
      // Drop posts originating from this instance echoed back by a peer.
      const ownDomain = config.INSTANCE_DOMAIN;
      if (object.id && typeof object.id === 'string') {
        try {
          const objectHost = new URL(object.id).hostname;
          if (objectHost === ownDomain) {
            logger.info(`Ignoring own post echoed back: ${object.id}`);
            return;
          }
        } catch { /* not a valid URL, continue */ }
      }

      // The actor's host is authoritative only for objects on that host. A
      // foreign id would squat another server's post: its real Create is
      // later dropped as a duplicate.
      if (!sameOrigin(object.id, normalizeActor(activity.actor))) {
        logger.warn(`Create rejected: object ${object.id} is not on the host of actor ${normalizeActor(activity.actor)}`);
        return;
      }

      const harmonyServerId = object['harmony:serverId'];
      const harmonyChannelName = object['harmony:channelName'];
      
      if (harmonyServerId) {
        logger.info(`Detected channel message for server ${harmonyServerId}, channel: ${harmonyChannelName}`);
        await this.processChannelMessage(activity, object);
        return;
      }

      await this.ensureRemoteUser(normalizeActor(activity.actor));

      const author = await resolveProfileByActorUrl(normalizeActor(activity.actor));

      if (!author) {
        logger.error('Failed to find author for post');
        return;
      }

      const rawContent = noteToContent(object);
      
      const quoteUrl = noteQuoteUrl(object);
      
      logger.info('Processing ActivityPub Note: ' + JSON.stringify({
        id: object.id,
        inReplyTo: object.inReplyTo,
        quoteUrl: quoteUrl,
        contentPreview: object.content?.substring(0, 100)
      }));
      
      const content = rawContent;

      const visibility = this.determineVisibility(object, { activity, followersUrl: author.followers_url });

      // Group invite notification, sent when a remote user is added to a group.
      if (object.metadata?.type === 'group_invite') {
        await this.handleGroupInvite(object, author.id, activity, options);
        return;
      }

      // Direct messages go to `messages`; everything else to `posts`.
      if (visibility === 'direct' || visibility === 'private') {
        await this.handleDirectMessage(object, author.id, content, activity, options);
      } else {
        if (!options.skipSpamGuard) {
          const mentionedLocalIds = await this.localMentionTargets(content, author.id);
          if (mentionedLocalIds.length > 0) {
            const verdict = await evaluateInboundCreate({
              activity,
              object,
              authorId: author.id,
              authorUri: normalizeActor(activity.actor),
              kind: 'federation_mention',
              targetIds: mentionedLocalIds,
            });
            if (verdict.action === 'hold' || verdict.action === 'reject') {
              logger.info(`Post ${object.id} ${verdict.action === 'hold' ? 'held' : 'rejected'} as suspected spam`);
              return;
            }
          }
        }

        // Reply threading: fetch missing parents and locate the conversation root.
        let parentPostId: string | null = null;
        let conversationRootId: string | null = null;

        let replyRefused = false;
        if (object.inReplyTo) {
          const visited = new Set([object.id, ownNoteUrl(object)].filter((u): u is string => typeof u === 'string'));
          const replyResult = await this.resolveReplyChain(object.inReplyTo, 0, visited);
          if (replyResult.cycle) {
            replyRefused = true;
          } else if (await this.actorReachesPost(replyResult.parentPostId, normalizeActor(activity.actor))) {
            parentPostId = replyResult.parentPostId;
            conversationRootId = replyResult.conversationRootId;
          } else {
            replyRefused = true;
          }
        }

        let quotedPostData: any = null;
        let quoteWithheld = false;
        if (quoteUrl) {
          logger.info(`Processing quote post, quoted URL: ${quoteUrl}`);
          quotedPostData = await this.resolveQuotedPost(quoteUrl);
          // A quote embeds the quoted content; public and unlisted posts only.
          if (quotedPostData && (quotedPostData.is_deleted === true || !isBoostableVisibility(quotedPostData.visibility))) {
            logger.info(`Dropping quote of ${quotedPostData.id}: ${quotedPostData.is_deleted ? 'deleted' : quotedPostData.visibility}`);
            quotedPostData = null;
            quoteWithheld = true;
          }
        }

        const metadata: any = {};
        if (object.inReplyTo && !replyRefused) {
          metadata.in_reply_to_ap_url = object.inReplyTo;
        }
        const context = noteContext(object);
        if (context) metadata.ap_context = context;
        const audience = options.audience ?? noteAudience(object) ?? noteAudience(activity);
        if (audience) metadata.ap_audience = audience;
        // A quote whose post could not be read keeps its target, shown as a link; one whose
        // post is deleted or not public is a plain post.
        if (quoteUrl && !quoteWithheld) {
          metadata.is_quote = true;
          metadata.quote_ap_url = quoteUrl;
        }
        if (quotedPostData) {
          metadata.reblog_of = quotedPostData.id;
        }

        // `in_reply_to` is a UUID column holding the parent post id.
        const language = objectLanguage(object);
        const postData: any = {
          ap_id: object.id,
          ...(object.type !== 'Note' ? { ap_type: object.type } : {}),
          ...(language ? { language } : {}),
          url: ownNoteUrl(object),
          author_id: author.id,
          content,
          visibility,
          is_local: false,
          in_reply_to: parentPostId,
          conversation_root_id: conversationRootId,
          created_at: object.published || new Date().toISOString(),
          metadata,
          content_warning: object.summary || null,
          is_sensitive: object.sensitive === true,
          media_attachments: extractMediaAttachments(object.attachment),
          ...noteEngagementColumns(object),
        };

        if (quotedPostData) {
          Object.assign(postData, await this.quoteSnapshot(quotedPostData));
        }

        // Deduplicate: a post may arrive multiple times (direct + follower delivery)
        const { data: existingPost } = await supabase
          .from('posts')
          .select('id')
          .eq('ap_id', object.id)
          .maybeSingle();

        if (existingPost) {
          logger.info(`Post already exists for ${object.id}, skipping duplicate`);
          return;
        }

        const { data: insertedPost, error } = await supabase.from('posts').insert(postData).select('id, author_id, content, metadata, conversation_root_id').maybeSingle();

        if (error) {
          if ((error as { code?: string }).code === '23505') {
            logger.info(`Post ${object.id} lost insert race (already exists), skipping duplicate`);
            return;
          }
          logger.error('Failed to create post from activity:', error);
        } else {
          const postType = quotedPostData ? 'quote post' : 'post';
          logger.info(`Created ${postType} from ${object.id}${parentPostId ? ` (reply to ${parentPostId})` : ''}${quotedPostData ? ` (quoting ${quotedPostData.id})` : ''}`);

          if (insertedPost) {
            // Re-link orphan replies that arrived before this parent and were
            // stamped with metadata.in_reply_to_ap_url = object.id. The url on the id's
            // host is passed too so orphans stamped with the alternate URL form match.
            await this.relinkPendingChildren(
              object.id,
              insertedPost.id,
              (insertedPost as any).conversation_root_id ?? null,
              ownNoteUrl(object),
            );

            void cacheInboundEmojiTags(supabase, object.tag, normalizeActor(activity.actor));

            const { enrichPostLinkPreviews } = await import('../listeners/DatabaseListener.js');
            const insertedPostAny = insertedPost as any;
            enrichPostLinkPreviews(insertedPostAny)
              .then(async (wrote: boolean) => {
                if (!wrote) return;
                await supabase.rpc('broadcast_user_event', {
                  p_user_id: insertedPostAny.author_id,
                  p_payload: { type: 'post:embeds_ready', post_id: insertedPostAny.id },
                });
              })
              .catch((err: any) =>
                logger.warn('Link preview enrichment failed for federated post:', err)
              );
          }
        }
      }
    }
  }

  /**
   * Resolve a quoted post, fetching from the origin instance if not stored locally.
   */
  /** `reblog` and `reblog_author` columns of a post quoting `quoted`. */
  private static async quoteSnapshot(quoted: any): Promise<{ reblog: Record<string, unknown>; reblog_author?: unknown }> {
    const { data: author } = await getSupabaseClient()
      .from('profiles')
      .select('id, username, display_name, avatar_url, domain, is_local')
      .eq('id', quoted.author_id)
      .single();
    return {
      reblog: {
        id: quoted.id,
        content: quoted.content,
        created_at: quoted.created_at,
        visibility: quoted.visibility,
        media_attachments: quoted.media_attachments || [],
        is_sensitive: quoted.is_sensitive === true,
        content_warning: quoted.content_warning || null,
      },
      ...(author ? { reblog_author: author } : {}),
    };
  }

  /**
   * Read of the quoted post of a stored remote quote. A delivered Note reads it on arrival, and
   * that read can fail. storeRemotePost (boosts, searches, reply crawls) and the outbox backfill
   * (metadata.quote_url) never read it. Applies the rules of processCreate.
   *
   * 'none': not a remote quote awaiting its post. 'unavailable': still unreadable.
   * 'withheld': the quoted post is deleted or not public; the post stops being a quote.
   */
  public static async resolveStoredQuote(postId: string): Promise<
    | { status: 'none' | 'unavailable' | 'withheld' }
    | { status: 'resolved'; reblog: unknown; reblog_author?: unknown; metadata: unknown }
  > {
    const supabase = getSupabaseClient();
    const { data: post } = await supabase
      .from('posts')
      .select('id, is_local, is_deleted, reblog, metadata')
      .eq('id', postId)
      .maybeSingle();
    const quoteUrl = post?.metadata?.quote_ap_url ?? post?.metadata?.quote_url;
    if (!post || post.is_local || post.is_deleted || post.reblog || typeof quoteUrl !== 'string') {
      return { status: 'none' };
    }

    const quoted = await this.resolveQuotedPost(quoteUrl);
    if (!quoted) return { status: 'unavailable' };

    if (quoted.is_deleted === true || !isBoostableVisibility(quoted.visibility)) {
      const { is_quote: _quote, quote_ap_url: _url, quote_url: _backfillUrl, ...metadata } = post.metadata;
      await supabase.from('posts').update({ metadata }).eq('id', postId);
      return { status: 'withheld' };
    }

    const snapshot = await this.quoteSnapshot(quoted);
    const metadata = { ...post.metadata, reblog_of: quoted.id };
    const { error } = await supabase.from('posts').update({ ...snapshot, metadata }).eq('id', postId);
    if (error) {
      logger.warn(`Storing the quoted post of ${postId} failed: ${error.message}`);
      return { status: 'unavailable' };
    }
    return { status: 'resolved', ...snapshot, metadata };
  }

  private static async resolveQuotedPost(quoteUrl: string): Promise<any | null> {
    const supabase = getSupabaseClient();

    const { data: existingPost } = await supabase
      .from('posts')
      .select(QUOTED_POST_COLUMNS)
      .eq('ap_id', quoteUrl)
      .maybeSingle();

    if (existingPost) {
      logger.info(`Found quoted post locally: ${existingPost.id}`);
      return existingPost;
    }

    // Try extracting UUID from URL (for local posts)
    if (quoteUrl.includes('/posts/')) {
      const uuidMatch = quoteUrl.match(/\/posts\/([a-f0-9-]{36})/);
      if (uuidMatch) {
        const { data: postById } = await supabase
          .from('posts')
          .select(QUOTED_POST_COLUMNS)
          .eq('id', uuidMatch[1])
          .maybeSingle();
        
        if (postById) {
          logger.info(`Found quoted post by UUID: ${postById.id}`);
          return postById;
        }
      }
    }

    logger.info(`Fetching quoted post from remote: ${quoteUrl}`);
    const fetchedPost = await this.fetchAndCreateRemotePost(quoteUrl);
    if (!fetchedPost) return null;

    logger.info(`Created quoted post from remote: ${fetchedPost.id}`);
    const { data: stored } = await supabase
      .from('posts')
      .select(QUOTED_POST_COLUMNS)
      .eq('id', fetchedPost.id)
      .maybeSingle();
    return stored ?? null;
  }

  /**
   * Walk a reply chain: fetch missing parent posts and locate the conversation root.
   */
  /**
   * False for a followers-only or direct post of this instance the actor's host may not read
   * (federation_post_access, as a signed GET of it is decided). A remote post's host decides
   * for itself.
   */
  private static async actorReachesPost(postId: string | null, actorUrl: string): Promise<boolean> {
    if (!postId) return true;
    const { data: post } = await getSupabaseClient()
      .from('posts')
      .select('id, visibility, is_local')
      .eq('id', postId)
      .maybeSingle();
    if (!post || post.is_local !== true) return true;
    const reaches = await actorHostReadsPost(post, actorUrl);
    if (!reaches) logDenied('post interaction', actorUrl, `${post.visibility} post ${post.id} is not readable from its host`);
    return reaches;
  }

  /**
   * `visited` holds the AP ids, urls and post ids of the chain walked so far. A post has one
   * parent, so a ref already in it closes a cycle: the walk stops and reports `cycle`.
   */
  private static async resolveReplyChain(inReplyToRef: string, depth = 0, visited = new Set<string>()): Promise<{
    parentPostId: string | null;
    conversationRootId: string | null;
    cycle?: boolean;
  }> {
    const supabase = getSupabaseClient();

    // Use `>=` (not `>`) so the bound matches the intuitive "max N fetches".
    // Combined with the matching guard in `fetchAndCreateRemotePost`, mutual
    // recursion stops at exactly MAX_REPLY_CHAIN_DEPTH outbound fetches.
    if (depth >= this.MAX_REPLY_CHAIN_DEPTH) {
      logger.warn(`Reply chain too deep (>=${this.MAX_REPLY_CHAIN_DEPTH}), stopping resolution`);
      return { parentPostId: null, conversationRootId: null };
    }
    if (visited.has(inReplyToRef)) {
      logger.warn(`Reply chain cycle at ${inReplyToRef}, stopping resolution`);
      return { parentPostId: null, conversationRootId: null, cycle: true };
    }

    let parentPost = null;
    const isUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(inReplyToRef);

    if (isUuid) {
      // Direct UUID lookup (from DB in_reply_to column during recursion)
      const { data: postById } = await supabase
        .from('posts')
        .select('id, in_reply_to, conversation_root_id')
        .eq('id', inReplyToRef)
        .maybeSingle();
      parentPost = postById;
    } else {
      // URL-based lookup: try ap_id first
      const { data: postByApId } = await supabase
        .from('posts')
        .select('id, in_reply_to, conversation_root_id')
        .eq('ap_id', inReplyToRef)
        .maybeSingle();

      parentPost = postByApId;

      // This instance's own post URL. The same path on another host names another post.
      const ownPostId = parentPost ? null : localPostIdFromUri(inReplyToRef);
      if (ownPostId) {
        const { data: postById } = await supabase
          .from('posts')
          .select('id, in_reply_to, conversation_root_id')
          .eq('id', ownPostId)
          .maybeSingle();
        parentPost = postById;
      }

      // Fetch from remote if not found locally. Forward depth so the inner
      // chain walk done by fetchAndCreateRemotePost shares the same depth
      // budget (otherwise mutual recursion could exceed MAX_DEPTH).
      if (!parentPost) {
        logger.info(`Parent post not found locally, fetching: ${inReplyToRef}`);
        parentPost = await this.fetchAndCreateRemotePost(inReplyToRef, depth + 1, visited);
      }
    }

    if (!parentPost) {
      logger.warn(`Could not resolve parent post: ${inReplyToRef}`);
      return { parentPostId: null, conversationRootId: null };
    }
    visited.add(inReplyToRef);
    visited.add(parentPost.id);

    if (parentPost.conversation_root_id) {
      return {
        parentPostId: parentPost.id,
        conversationRootId: parentPost.conversation_root_id
      };
    }

    if (!parentPost.in_reply_to) {
      return {
        parentPostId: parentPost.id,
        conversationRootId: parentPost.id
      };
    }

    // Parent is also a reply - in_reply_to is always a UUID (DB column), recurse
    const parentResult = await this.resolveReplyChain(parentPost.in_reply_to, depth + 1, visited);
    
    if (parentResult.conversationRootId && !parentPost.conversation_root_id) {
      await supabase
        .from('posts')
        .update({ conversation_root_id: parentResult.conversationRootId })
        .eq('id', parentPost.id);
    }

    return {
      parentPostId: parentPost.id,
      conversationRootId: parentResult.conversationRootId || parentPost.id
    };
  }

  /**
   * Re-link orphan replies whose `metadata.in_reply_to_ap_url` matches the
   * given parent ap_id but whose `in_reply_to` foreign key is still NULL.
   *
   * A child reply can arrive (via inbox or /resolve-post) before its parent.
   * `metadata.in_reply_to_ap_url` is stamped so the link is not lost, but the
   * child stays orphaned in the thread RPC until the parent exists. Called on
   * every post import and lookup, so the thread heals once the parent lands.
   */
  private static async relinkPendingChildren(
    parentApId: string,
    parentLocalId: string,
    parentConversationRootId: string | null,
    parentApUrl?: string | null,
  ): Promise<void> {
    if (!parentLocalId) return;
    const supabase = getSupabaseClient();

    // Match orphans against every known URL form for this post: Mastodon
    // canonical id (`/users/x/statuses/N`), pretty url (`/@x/N`), GoToSocial
    // (`/users/x/statuses/N` ↔ `/@x/statuses/N`), Pleroma `/objects/UUID`.
    // Each surfaces in different `inReplyTo` payloads, so an orphan may hold
    // any of them. PostgREST `.or()` ORs several jsonb-arrow comparisons in
    // one query.
    const candidateUrls = Array.from(
      new Set(
        [parentApId, parentApUrl ?? undefined].filter(
          (v): v is string => typeof v === 'string' && v.length > 0,
        ),
      ),
    );
    if (candidateUrls.length === 0) return;

    const orFilter = candidateUrls
      .map((u) => `metadata->>in_reply_to_ap_url.eq.${pgrstOrValue(u)}`)
      .join(',');

    const { data: orphans, error: queryError } = await supabase
      .from('posts')
      .select('id')
      .is('in_reply_to', null)
      .or(orFilter)
      .eq('is_deleted', false);

    if (queryError) {
      logger.warn(`Orphan reply lookup failed for ${parentApId}:`, queryError);
      return;
    }
    if (!orphans || orphans.length === 0) return;

    // Conversation root: the parent's root if known, else the parent itself
    // (matches `resolveReplyChain`'s convention).
    const conversationRootId = parentConversationRootId || parentLocalId;
    const orphanIds = orphans.map((o: { id: string }) => o.id);

    const { error: updateError } = await supabase
      .from('posts')
      .update({
        in_reply_to: parentLocalId,
        conversation_root_id: conversationRootId,
      })
      .in('id', orphanIds);

    if (updateError) {
      logger.warn(`Failed to re-link ${orphans.length} orphan(s) → ${parentLocalId}:`, updateError);
      return;
    }
    logger.info(`Re-linked ${orphans.length} orphan reply(s) → parent ${parentLocalId} (${parentApId})`);
  }

  /**
   * Fetch a remote post and create it locally.
   *
   * If the post is a reply, the parent chain is walked recursively (sharing
   * the depth budget with `resolveReplyChain`) so the imported post lands
   * with `in_reply_to` and `conversation_root_id` populated, and any missing
   * ancestors are imported alongside it. Without the walk, /resolve-post on a
   * federated reply leaves a floating post and the local thread RPC has
   * nothing to traverse.
   *
   * Whether freshly imported or already cached, orphaned local replies whose
   * `metadata.in_reply_to_ap_url` points at this post's ap_id are re-linked.
   */
  public static async fetchAndCreateRemotePost(postUrl: string, depth = 0, visited = new Set<string>()): Promise<{
    id: string;
    in_reply_to: string | null;
    conversation_root_id: string | null;
  } | null> {
    // Hard cap on outbound fetches per chain. Without this guard, mutual
    // recursion through `resolveReplyChain` could overshoot the depth budget
    // by one (resolveReplyChain checks then calls fetchAndCreateRemotePost
    // which calls resolveReplyChain again at depth+1, allowing one extra
    // fetch beyond the intended max).
    if (depth >= this.MAX_REPLY_CHAIN_DEPTH) {
      logger.warn(`Reply chain fetch too deep (>=${this.MAX_REPLY_CHAIN_DEPTH}), aborting fetch for ${postUrl}`);
      return null;
    }

    const supabase = getSupabaseClient();

    try {
      // Check if a post with this URL already exists (by ap_id or url)
      // before doing any network requests
      const { data: existing } = await supabase
        .from('posts')
        .select('id, ap_id, url, in_reply_to, conversation_root_id')
        .or(`ap_id.eq.${pgrstOrValue(postUrl)},url.eq.${pgrstOrValue(postUrl)}`)
        .eq('is_deleted', false)
        .limit(1)
        .maybeSingle();

      if (existing) {
        logger.info(`Post already exists for ${postUrl} → ${existing.id}, skipping fetch`);
        // Re-link orphan replies that arrived before this post was stored.
        // Both the canonical ap_id and the alternate url are passed so an
        // orphan stamped with either form matches.
        await this.relinkPendingChildren(
          existing.ap_id || postUrl,
          existing.id,
          existing.conversation_root_id,
          existing.url || postUrl,
        );
        return {
          id: existing.id,
          in_reply_to: existing.in_reply_to,
          conversation_root_id: existing.conversation_root_id,
        };
      }

      if (visited.has(postUrl)) {
        logger.warn(`Reply chain cycle at ${postUrl}, not fetching`);
        return null;
      }
      visited.add(postUrl);

      // postUrl comes from inbox-supplied AP objects (attacker-
      // influenced); fetchApDocument goes through safeFetch.
      const remoteObject = await fetchAuthoritativeDocument(postUrl, (u) => this.fetchApDocument(u));
      if (!remoteObject) {
        logger.warn(`Failed to fetch remote post ${postUrl}`);
        return null;
      }

      return await this.storeRemotePost(remoteObject, depth, postUrl, visited);
    } catch (error) {
      logger.warn(`Error fetching remote post ${postUrl}:`, error);
      return null;
    }
  }

  /**
   * Store a Note, Article, Page, Video or Question held as authoritative for its own id:
   * fetched from that id, or embedded in a document served by its host. `checkedUrl` is a
   * URL already looked up as absent. Refused when its host is blocked, or its author is on
   * another host or suspended.
   */
  public static async storeRemotePost(
    fetchedObject: any,
    depth = 0,
    checkedUrl?: string,
    visited = new Set<string>(),
  ): Promise<{
    id: string;
    in_reply_to: string | null;
    conversation_root_id: string | null;
  } | null> {
    const supabase = getSupabaseClient();

    try {
      // Question is a poll and is kept.
      if (!isPostObjectType(fetchedObject?.type)) {
        logger.warn(`Remote object is not a post type: ${fetchedObject?.type}`);
        return null;
      }
      const remoteObject = asNoteObject(fetchedObject);
      const isQuestion = remoteObject.type === 'Question';

      const apId = remoteObject.id;
      const apHost = urlHost(apId);
      if (!apHost) return null;
      if (BlockedInstancesCache.isBlocked(apHost.replace(/:\d+$/, ''))) {
        logger.info(`Not storing ${apId}: instance is blocked`);
        return null;
      }

      // Deduplicate by the canonical AP id; it may differ from the fetched URL.
      const apUrl = ownNoteUrl(remoteObject) || apId;
      if (apId !== checkedUrl || apUrl !== checkedUrl) {
        const { data: existingByApId } = await supabase
          .from('posts')
          .select('id, in_reply_to, conversation_root_id')
          .or(`ap_id.eq.${pgrstOrValue(apId)},url.eq.${pgrstOrValue(apUrl)}`)
          .eq('is_deleted', false)
          .limit(1)
          .maybeSingle();

        if (existingByApId) {
          logger.info(`Post already exists for AP id ${apId} → ${existingByApId.id}, skipping create`);
          await this.relinkPendingChildren(
            apId,
            existingByApId.id,
            existingByApId.conversation_root_id,
            apUrl,
          );
          return existingByApId;
        }
      }

      // PeerTube attributes a Video to its account and its channel; the account is the author.
      const authorUrl = authorActorUrl(remoteObject, { actor: remoteObject.actor });
      if (!authorUrl || !sameOrigin(authorUrl, apId)) {
        logger.warn(`Remote post ${apId} attributed to ${authorUrl} on another host, skipping`);
        return null;
      }
      await this.ensureRemoteUser(authorUrl);

      const { data: author } = await supabase
        .from('profiles')
        .select('id, is_suspended, followers_url')
        .eq('federated_id', authorUrl)
        .single();

      if (!author) {
        logger.warn(`Could not find/create author for remote post`);
        return null;
      }
      if (author.is_suspended === true) {
        logger.info(`Not storing ${apId}: author ${authorUrl} is suspended`);
        return null;
      }

      const content = noteToContent(remoteObject);
      const visibility = this.determineVisibility(remoteObject, { followersUrl: author.followers_url });

      // Walk the reply chain so the imported post lands with `in_reply_to`
      // and `conversation_root_id` set, and missing ancestors are imported
      // alongside it. `depth` is shared with the caller so the mutually
      // recursive walk stops at MAX_DEPTH overall, not per frame.
      let resolvedInReplyTo: string | null = null;
      let conversationRootId: string | null = null;
      let replyRefused = false;
      if (remoteObject.inReplyTo) {
        visited.add(apId);
        visited.add(apUrl);
        const replyResult = await this.resolveReplyChain(remoteObject.inReplyTo, depth, visited);
        if (replyResult.cycle) {
          replyRefused = true;
        } else if (await this.actorReachesPost(replyResult.parentPostId, authorUrl)) {
          resolvedInReplyTo = replyResult.parentPostId;
          conversationRootId = replyResult.conversationRootId;
        } else {
          replyRefused = true;
        }
      }

      // The parent AP url is stamped in metadata even when resolution failed (parent server
      // unreachable); the client-side ancestor walker retries from this hint. A refused parent
      // is not stamped. Nor is a parent that closes a cycle: relinkPendingChildren would link
      // this post under its own descendant.
      const metadata: Record<string, any> = isQuestion ? { ...questionPollMetadata(remoteObject) } : {};
      if (remoteObject.inReplyTo && !replyRefused) {
        metadata.in_reply_to_ap_url = remoteObject.inReplyTo;
      }
      const context = noteContext(remoteObject);
      if (context) metadata.ap_context = context;
      const audience = noteAudience(remoteObject);
      if (audience) metadata.ap_audience = audience;
      const quoteUrl = noteQuoteUrl(remoteObject);
      if (quoteUrl) {
        metadata.is_quote = true;
        metadata.quote_ap_url = quoteUrl;
      }

      const language = objectLanguage(remoteObject);
      const insertPost = () => supabase
        .from('posts')
        .insert({
          ap_id: apId,
          ...(remoteObject.type !== 'Note' ? { ap_type: remoteObject.type } : {}),
          ...(language ? { language } : {}),
          url: apUrl,
          author_id: author.id,
          content,
          visibility,
          is_local: false,
          in_reply_to: resolvedInReplyTo,
          conversation_root_id: conversationRootId,
          metadata,
          created_at: remoteObject.published || new Date().toISOString(),
          content_warning: remoteObject.summary || null,
          is_sensitive: remoteObject.sensitive === true,
          media_attachments: extractMediaAttachments(remoteObject.attachment),
          ...noteEngagementColumns(remoteObject),
        })
        .select('id, in_reply_to, conversation_root_id')
        .single();

      let { data: newPost, error } = await insertPost();
      // 40P01: aborted to break a lock cycle with a concurrent insert; retried once.
      if (error?.code === '40P01') {
        logger.info(`Deadlock storing ${apId}, retrying`);
        ({ data: newPost, error } = await insertPost());
      }

      if (error) {
        // 23505: unique violation from a concurrent insert of the same ap_id.
        if (error.code === '23505') {
          const { data: raced } = await supabase
            .from('posts')
            .select('id, in_reply_to, conversation_root_id')
            .eq('ap_id', apId)
            .maybeSingle();
          if (raced) {
            logger.info(`Concurrent insert resolved for ${apId} → ${raced.id}`);
            await this.relinkPendingChildren(apId, raced.id, raced.conversation_root_id, apUrl);
            return raced;
          }
        }
        logger.error('Failed to create remote post:', error);
        return null;
      }

      logger.info(`Fetched and created remote post: ${apId}`);

      // Re-link orphan replies that were waiting for this post.
      if (newPost) {
        await this.relinkPendingChildren(apId, newPost.id, newPost.conversation_root_id, apUrl);
      }

      // Link previews are enriched out of band; failures do not block import.
      if (newPost) {
        const { enrichPostLinkPreviews } = await import('../listeners/DatabaseListener.js');
        enrichPostLinkPreviews({ id: newPost.id, content, metadata: {} }).catch(err =>
          logger.warn('Link preview enrichment failed for fetched post:', err)
        );
      }

      return newPost;
    } catch (error) {
      logger.warn(`Error storing remote post ${fetchedObject?.id}:`, error);
      return null;
    }
  }

  /**
   * Update activity: profile update or post edit.
   *
   * Every branch verifies `activity.actor` owns the object being modified
   * before writing. Without the guard a remote signer can Update another
   * actor's profile or edit any post by URL.
   */
  private static async processUpdate(activity: any): Promise<void> {
    const object = activity.object;
    const supabase = getSupabaseClient();
    const actorUrl = normalizeActor(activity.actor);

    if (object?.type === 'Note' && hasActivitySession(object)) {
      await this.processActivityNotice(activity, object);
      return;
    }

    // Bot accounts are `Service` (Mastodon) or `Application`. A chat server (chatServerType.ts)
    // is handled below, whether typed Group or Organization.
    if (['Person', 'Service', 'Application', 'Organization'].includes(object.type) && !hasChatServerMarker(object)) {
      // The object is the actor being updated; the signer must equal it.
      if (!SignatureService.verifyActorMatch(actorUrl, object.id || '')) {
        logger.warn(
          `🚫 Update Person rejected: actor ${actorUrl} cannot update ${object.id}`,
        );
        return;
      }

      noteDocumentSoftware(actorUrl, object);
      const profileData = actorToProfile(object);

      const updateData: any = {
        display_name: profileData.display_name,
        bio: profileData.bio,
        avatar_url: profileData.avatar,
        banner_url: profileData.banner,
        public_key: profileData.public_key,
        manually_approves_followers: profileData.manually_approves_followers === true,
        instance_role: profileData.instance_role,
      };

      if (profileData.custom_status) {
        updateData.custom_status = profileData.custom_status;
      }

      if (profileData.profile_fields) {
        updateData.profile_fields = profileData.profile_fields;
      }

      const { data: existing } = await supabase
        .from('profiles')
        .select('id, federation_metadata, moved_to_uri')
        .eq('federated_id', object.id)
        .maybeSingle();
      Object.assign(updateData, await movedColumns(supabase, profileData, existing));

      // The actor's emoji lists replace the stored ones, empty included: an actor naming no emoji
      // has none. An object: SQL readers (public pages) take keys with ->, which a JSON-encoded
      // string has none of. Keys of other writers stay.
      updateData.federation_metadata = {
        ...profileMetadata(existing?.federation_metadata),
        bio_emojis: profileData.bio_emojis ?? [],
        display_name_emojis: profileData.display_name_emojis ?? [],
      };

      await supabase
        .from('profiles')
        .update(updateData)
        .eq('federated_id', object.id);

      logger.info(`Updated profile: ${object.id}`);
    } else if (object.type === 'Note' && typeof object['harmony:serverId'] === 'string') {
      await this.processChannelMessageUpdate(activity, object);
    } else if (isPostObjectType(object.type) && object.type !== 'Question') {
      logger.info(`Processing post edit: ${object.id}`);

      // Existing post plus author actor URL (joined via profiles.federated_id),
      // needed to verify the editor owns the post.
      const { data: existingPost } = await supabase
        .from('posts')
        .select('id, author_id, profiles:author_id(federated_id)')
        .eq('ap_id', object.id)
        .maybeSingle();

      if (!existingPost) {
        logger.warn(`Post not found for edit: ${object.id}`);
        return;
      }

      const ownerActorUrl = (existingPost as any).profiles?.federated_id as string | null | undefined;
      if (!ownerActorUrl || !SignatureService.verifyActorMatch(actorUrl, ownerActorUrl)) {
        logger.warn(
          `🚫 Update Note rejected: actor ${actorUrl} does not own post ${object.id} (owner=${ownerActorUrl ?? 'unknown'})`,
        );
        return;
      }

      const edited = asNoteObject(object);
      const content = noteToContent(edited);
      const language = objectLanguage(edited);

      const { error: updateError } = await supabase
        .from('posts')
        .update({
          content,
          content_warning: edited.summary || null,
          is_sensitive: edited.sensitive === true,
          media_attachments: extractMediaAttachments(edited.attachment),
          ...(language ? { language } : {}),
          updated_at: new Date().toISOString(),
        })
        .eq('id', existingPost.id);

      if (updateError) {
        logger.error('Failed to update post:', updateError);
      } else {
        logger.info(`Updated post: ${object.id}`);
      }
    } else if (object.type === 'Question') {
      await this.processUpdateQuestion(actorUrl, object);
    } else if (object.type === 'ChatThread') {
      logger.info(`Routing Update ChatThread to handler: ${object.id}`);
      const { handleThreadActivity } = await import('./ThreadActivityHandler.js');
      const result = await handleThreadActivity({ ...activity, object });
      if (!result.success) {
        logger.warn(`Thread Update failed: ${result.error}`);
      }
    } else if (object['harmony:type'] === 'harmony:GroupConversation') {
      await this.handleGroupConversationUpdate(activity, object);
    } else if (['harmony:TextChannel', 'harmony:VoiceChannel', 'harmony:Category'].includes(object.type)) {
      await this.processHarmonyChannelUpdate(activity, object);
    } else if (isChatServerObject(object)) {
      logger.info(`Processing server update: ${object.id}`);
      
      const serverIdMatch = object.id?.match(/\/servers\/([a-f0-9-]{36})$/i);
      if (!serverIdMatch) {
        logger.warn(`Cannot extract server ID from ap_id: ${object.id}`);
        return;
      }
      
      const existingServer = await copyOfGroup(supabase, object.id, 'id, ap_id, federation_metadata');
      
      if (!existingServer) {
        logger.warn(`Remote server not found for Update: ${object.id}`);
        return;
      }

      // Group actor ownership: the signer is the server's own actor. Another
      // actor on the same host is not the server.
      const serverActorUrl = (existingServer as any).ap_id as string | null | undefined;
      if (!serverActorUrl || !SignatureService.verifyActorMatch(actorUrl, serverActorUrl)) {
        logger.warn(
          `🚫 Update Group rejected: actor ${actorUrl} does not own server ${object.id} (server actor=${serverActorUrl ?? 'unknown'})`,
        );
        return;
      }
      
      const updateData: any = {
        updated_at: new Date().toISOString(),
      };
      
      if (object.name) {
        updateData.name = object.name;
      }
      if (object.summary !== undefined) {
        updateData.description = object.summary;
      }
      if (object.icon?.url) {
        updateData.icon = object.icon.url;
      }
      const crossServerEmojis = parseCrossServerEmojis(object);
      if (crossServerEmojis !== null) {
        updateData.allow_cross_server_emojis = crossServerEmojis;
      }
      const { ServerDiscoveryService } = await import('../services/ServerDiscoveryService.js');
      Object.assign(updateData, ServerDiscoveryService.groupSuspension(object) ?? {});
      // Whether its channels' polls federate (activitypub/messagePolls.ts), as a sync records it.
      if (typeof object['harmony:polls'] === 'boolean') {
        const metadata = (existingServer as any).federation_metadata;
        updateData.federation_metadata = {
          ...(metadata && typeof metadata === 'object' ? metadata : {}),
          message_polls: object['harmony:polls'],
        };
      }
      
      const { error: updateError } = await supabase
        .from('servers')
        .update(updateData)
        .eq('id', existingServer.id);
      
      if (updateError) {
        logger.error(`Failed to update server ${existingServer.id}:`, updateError);
      } else {
        logger.info(`Updated remote server: ${object.name || existingServer.id}`);
      }

      const roles = parseGroupRoles(object[HARMONY_ROLES], serverActorUrl);
      if (roles) await CopyMirrorService.applyGroupRoles(existingServer.id, serverActorUrl, roles);
      const emojis = parseGroupEmojis(object[HARMONY_EMOJIS], serverActorUrl);
      if (emojis) await CopyMirrorService.applyGroupEmojis(existingServer.id, serverActorUrl, emojis);
      const welcome = parseGroupWelcome(object[HARMONY_WELCOME]);
      if (welcome) await CopyMirrorService.applyGroupWelcome(existingServer.id, welcome);
    } else if (object.type === MEMBER_ROLES_TYPE) {
      await this.processMemberRolesUpdate(actorUrl, object);
    }
  }

  /**
   * Update(harmony:MemberRoles) of a server hosted elsewhere, by its Group: all of one member's
   * roles on the copy (copyMirror.ts).
   */
  private static async processMemberRolesUpdate(actorUrl: string, object: any): Promise<void> {
    const server = await this.resolveRemoteServer(actorUrl);
    if (!server) {
      logger.warn(`Rejecting Update(${MEMBER_ROLES_TYPE}): ${actorUrl} is not a known remote server actor`);
      return;
    }
    const entry = parseMemberRolesObject(object, server.ap_id);
    if (!entry) {
      logger.warn(`Update(${MEMBER_ROLES_TYPE}) from ${actorUrl} names no member`);
      return;
    }
    // A role the host creates and assigns at once can arrive before the Update(Group) naming it:
    // the Group is read first, once.
    const unknown = await CopyMirrorService.unknownRoles(server.id, entry.roles);
    if (unknown && unknown.length > 0) {
      logger.info(`Update(${MEMBER_ROLES_TYPE}) from ${actorUrl} names ${unknown.length} role(s) the copy lacks; reading the Group`);
      const { ServerDiscoveryService } = await import('../services/ServerDiscoveryService.js');
      await ServerDiscoveryService.syncRemoteServerShared(server.id);
    }
    await CopyMirrorService.applyMemberRoles(server.id, server.ap_id, [entry], { complete: false });
  }

  /**
   * Add or Remove of a Note in a channel's pins (<channel>/pins), by the channel's Group. A Note the
   * copy lacks is read with the channel's pins collection (ServerDiscoveryService.syncChannelPins).
   */
  private static async processChannelPin(activity: any, target: string, noteId: string | undefined, pinned: boolean): Promise<void> {
    const actorUrl = normalizeActor(activity.actor);
    const server = await this.resolveRemoteServer(actorUrl);
    const channelApId = server ? pinsTargetChannel(target, server.ap_id) : null;
    if (!server || !channelApId || !noteId) {
      logger.warn(`Rejecting ${activity.type} to ${target}: ${actorUrl} is not the Group of that channel`);
      return;
    }
    const supabase = getSupabaseClient();
    const { data: channel } = await supabase
      .from('channels')
      .select('id')
      .eq('server_id', server.id)
      .eq('ap_id', channelApId)
      .maybeSingle();
    if (!channel) {
      logger.info(`${activity.type} to ${target}: no copy of that channel here`);
      return;
    }
    const messageId = await resolveMessageInChannel(supabase, noteId, channel.id);
    if (messageId) {
      await CopyMirrorService.setPinned(channel.id, messageId, pinned, pinned ? notAfterNow(activity.published) : null);
      return;
    }
    if (!pinned) return;
    const { ServerDiscoveryService } = await import('../services/ServerDiscoveryService.js');
    await ServerDiscoveryService.syncChannelPins(server.id, channel.id);
  }

  /**
   * Delete activity.
   *
   * Verifies `activity.actor` owns the object before soft-deleting. Without
   * the guard any signed remote actor can delete any post or message by URL.
   */
  private static async processDelete(activity: any): Promise<void> {
    const object = activity.object;
    if (object && typeof object === 'object' && object.type === 'ChatThread') {
      logger.info(`Routing Delete ChatThread to handler: ${object.id}`);
      const { handleThreadActivity } = await import('./ThreadActivityHandler.js');
      const result = await handleThreadActivity({ ...activity, object });
      if (!result.success) {
        logger.warn(`Thread Delete failed: ${result.error}`);
      }
      return;
    }

    const { objectUrl } = extractDeleteData(activity);
    const supabase = getSupabaseClient();
    const actorUrl = normalizeActor(activity.actor);

    if (sameUrl(objectUrl, actorUrl)) {
      await this.processActorDelete(actorUrl);
      return;
    }

    // Look up the post and check the deleting actor is the author. Post and
    // message are handled independently so a Delete targeting one does not
    // fail open on the other.
    const { data: existingPost } = await supabase
      .from('posts')
      .select('id, profiles:author_id(federated_id)')
      .eq('ap_id', objectUrl)
      .maybeSingle();

    let postDeleted = false;
    if (existingPost) {
      const ownerActorUrl = (existingPost as any).profiles?.federated_id as string | null | undefined;
      if (!ownerActorUrl || !SignatureService.verifyActorMatch(actorUrl, ownerActorUrl)) {
        logger.warn(
          `🚫 Delete post rejected: actor ${actorUrl} does not own ${objectUrl} (owner=${ownerActorUrl ?? 'unknown'})`,
        );
      } else {
        const { error: postError } = await supabase
          .from('posts')
          .update({ is_deleted: true, deleted_at: new Date().toISOString() })
          .eq('id', (existingPost as any).id);
        if (!postError) postDeleted = true;
      }
    }

    // Same pattern for messages: look up sender, verify, then delete.
    // `messages.user_id` references `profiles(id)` (see db_schema/init/04_tables_servers.sql:130).
    const { data: existingMessage } = await supabase
      .from('messages')
      .select('id, channel_id, profiles:user_id(federated_id)')
      .eq('metadata->>ap_id', objectUrl)
      .maybeSingle();

    let messageDeleted = false;
    if (!existingMessage && !existingPost) {
      messageDeleted = await this.processGroupMessageDelete(actorUrl, objectUrl);
    } else if (existingMessage) {
      const ownerActorUrl = (existingMessage as any).profiles?.federated_id as string | null | undefined;
      const byAuthor = !!ownerActorUrl && SignatureService.verifyActorMatch(actorUrl, ownerActorUrl);
      const byGroup = !byAuthor && await this.groupHostsChannel(actorUrl, (existingMessage as any).channel_id);
      if (!byAuthor && !byGroup) {
        logger.warn(
          `🚫 Delete message rejected: actor ${actorUrl} does not own ${objectUrl} (owner=${ownerActorUrl ?? 'unknown'})`,
        );
      } else {
        const { error: messageError } = await supabase
          .from('messages')
          .update({ is_deleted: true })
          .eq('id', (existingMessage as any).id);
        if (!messageError) messageDeleted = true;
      }
    }

    if (postDeleted || messageDeleted) {
      logger.info(`Deleted object: ${objectUrl}`);
    }
  }

  /**
   * Delete of an actor by itself: the remote account is marked deleted, follows in both
   * directions go and its posts are soft-deleted. Mirrors Mastodon
   * ActivityPub::Activity::Delete#delete_person, which removes the account's statuses and
   * follows. A follow of it from a local account is marked rejected before its removal, so
   * no Undo is sent to the gone actor. A local account is never touched.
   */
  private static async processActorDelete(actorUrl: string): Promise<void> {
    const supabase = getSupabaseClient();
    const { data: profile } = await supabase
      .from('profiles')
      .select('id, is_local, deleted_at')
      .eq('federated_id', actorUrl)
      .maybeSingle();
    if (!profile || profile.is_local !== false) {
      logger.info(`Delete of actor ${actorUrl}: no remote account stored`);
      return;
    }

    const now = new Date().toISOString();
    if (!profile.deleted_at) {
      await supabase.from('profiles').update({ deleted_at: now }).eq('id', profile.id);
    }
    await supabase
      .from('follows')
      .update({ status: 'rejected', accepted_at: null })
      .eq('following_id', profile.id);
    await supabase.from('follows').delete().eq('following_id', profile.id);
    await supabase.from('follows').delete().eq('follower_id', profile.id);
    const { error: postsError } = await supabase
      .from('posts')
      .update({ is_deleted: true, deleted_at: now })
      .eq('author_id', profile.id)
      .eq('is_deleted', false);
    if (postsError) logger.warn(`Delete of actor ${actorUrl}: posts not deleted: ${postsError.message}`);

    logger.info(`Deleted remote account ${actorUrl}`);
  }

  /**
   * True when `actorUrl` is the Group of the remote server whose local copy holds the
   * channel. The host's Group speaks for its channels: a moderator's delete, or one by a
   * member on a third instance, reaches here as the Group's Delete.
   */
  private static async groupHostsChannel(actorUrl: string, channelId: string | null | undefined): Promise<boolean> {
    return !!(await this.groupServerOfChannel(actorUrl, channelId));
  }

  /** The copy whose Group is `actorUrl`, when it hosts `channelId`. */
  private static async groupServerOfChannel(actorUrl: string, channelId: string | null | undefined): Promise<{ id: string } | null> {
    if (!channelId) return null;
    const server = await this.resolveRemoteServer(actorUrl);
    if (!server) return null;
    const { data: channel } = await getSupabaseClient()
      .from('channels')
      .select('id')
      .eq('id', channelId)
      .eq('server_id', server.id)
      .maybeSingle();
    return channel ? { id: server.id } : null;
  }

  /**
   * Why the Group `actorUrl` may not post a new message in `channelId` here: it does not host
   * the channel, or its copy is blocked or suspended on this instance. Null when it may.
   */
  private static async groupChannelPostRefusal(actorUrl: string, channelId: string): Promise<string | null> {
    const server = await this.groupServerOfChannel(actorUrl, channelId);
    if (!server) return `not the Group hosting channel ${channelId}`;
    const supabase = getSupabaseClient();
    if (await isServerBlockedHere(supabase, server.id)) return `server ${server.id} is blocked on this instance`;
    const { data } = await supabase.from('servers').select('suspended_at').eq('id', server.id).maybeSingle();
    if (data?.suspended_at) return `server ${server.id} is suspended on this instance`;
    return null;
  }

  /**
   * Group Delete of a message this instance federated itself: its id is
   * https://<this domain>/messages/<uuid> and no row stores it as metadata.ap_id.
   */
  private static async processGroupMessageDelete(actorUrl: string, objectUrl: string): Promise<boolean> {
    const prefix = `https://${config.INSTANCE_DOMAIN}/messages/`;
    const localId = objectUrl.startsWith(prefix) ? objectUrl.slice(prefix.length) : null;
    if (!localId || !/^[0-9a-f-]{36}$/.test(localId)) return false;

    const supabase = getSupabaseClient();
    const { data: message } = await supabase
      .from('messages')
      .select('id, channel_id')
      .eq('id', localId)
      .maybeSingle();
    if (!message || !(await this.groupHostsChannel(actorUrl, message.channel_id))) return false;

    const { error } = await supabase
      .from('messages')
      .update({ is_deleted: true })
      .eq('id', message.id);
    return !error;
  }

  /**
   * Like activity, including emoji reactions.
   */
  private static async processLike(activity: any): Promise<void> {
    const { actorUrl, objectUrl, emoji, emojiUrl, emojiName } = extractLikeData(activity);
    const supabase = getSupabaseClient();
    
    logger.info(`Extracted Like data: emoji="${emoji}", emojiUrl="${emojiUrl}", emojiName="${emojiName}"`);

    await this.ensureRemoteUser(actorUrl);

    const { data: user } = await supabase
      .from('profiles')
      .select('id')
      .eq('federated_id', actorUrl)
      .single();

    if (!user) {
      logger.error('Failed to find user for like');
      return;
    }

    let post = null;
    let message = null;
    
    // Message (DM) reaction lookup, method 1: local message URL with UUID.
    if (objectUrl.includes('/messages/')) {
      const uuidMatch = objectUrl.match(/\/messages\/([a-f0-9-]{36})/);
      if (uuidMatch) {
        const messageId = uuidMatch[1];
        const { data: messageById } = await supabase
          .from('messages')
          .select('id, conversation_id, channel_id')
          .eq('id', messageId)
          .maybeSingle();
        message = messageById;
        
        if (message) {
          logger.info(`Found message for reaction by local ID: ${messageId}`);
        }
      }
    }
    
    // Method 2: by ap_id in metadata, for remote DMs. Covers a remote user
    // reacting to a message they themselves sent to this instance.
    if (!message) {
      const { data: messageByApId } = await supabase
        .from('messages')
        .select('id, conversation_id, channel_id')
        .eq('metadata->>ap_id', objectUrl)
        .maybeSingle();
      
      if (messageByApId) {
        message = messageByApId;
        logger.info(`Found message for reaction by ap_id: ${objectUrl}`);
      }
    }
    
    // Not a message: resolve as a post instead.
    if (!message) {
      // Method 1: by ap_id.
      const { data: postByApId } = await supabase
        .from('posts')
        .select('id')
        .eq('ap_id', objectUrl)
        .maybeSingle();
      
      post = postByApId;
      
      // Method 2: this instance's own post URL. The same path on another host names another post.
      const ownPostId = post ? null : localPostIdFromUri(objectUrl);
      if (ownPostId) {
        const { data: postById } = await supabase
          .from('posts')
          .select('id')
          .eq('id', ownPostId)
          .maybeSingle();
        post = postById;
      }

      if (post && !(await this.actorReachesPost(post.id, actorUrl))) return;
    }

    if (message) {
      // A channel reaction carries the channel's write rules; a DM reaction
      // comes from a participant.
      if (message.channel_id) {
        const { data: channel } = await supabase
          .from('channels')
          .select('server_id')
          .eq('id', message.channel_id)
          .maybeSingle();
        const authz = channel
          ? await authorizeChannelWrite(supabase, {
              actorUrl, serverId: channel.server_id, channelId: message.channel_id, kind: 'reaction',
            })
          : { ok: false as const, reason: 'channel not found' };
        if (!authz.ok) {
          logDenied('reaction', actorUrl, authz.reason);
          return;
        }
      } else if (!message.conversation_id || !(await actorInConversation(supabase, message.conversation_id, user.id))) {
        logDenied('reaction', actorUrl, 'not a participant of the conversation');
        return;
      }

      await this.addMessageReaction(supabase, message.id, user.id, actorUrl, activity);
      return;
    }

    if (post) {
      // Mastodon Like, Misskey default like, heart EmojiReact: one favourite per actor.
      if (isFavouriteLike({ emoji, emojiUrl, emojiName })) {
        const outcome = await storeFavourite(supabase, post.id, user.id);
        if (outcome === 'failed') {
          logger.error(`Failed to insert favourite on post ${post.id} from ${actorUrl}`);
        } else {
          logger.info(`Favourite on post ${post.id} from ${actorUrl}: ${outcome}`);
        }
        return;
      }

      // Only image-backed custom emoji resolve to an emoji_id; unicode reactions
      // are grouped purely by custom_emoji_content (matches local behavior and
      // avoids creating url-less rows in the emojis table).
      const isCustomEmoji = !!(emojiUrl && emojiName);
      const emojiId = isCustomEmoji
        ? await this.resolveInboundEmojiId(supabase, emojiName, emojiUrl, user.id, actorUrl)
        : null;

      // Not a favourite, so either a unicode emoji or an Emoji tag is present.
      const reactionContent = emoji ?? `:${emojiName!.replace(/:/g, '')}:`;
      // A reaction emitted here returns qualified with our own domain, which the duplicate
      // check below compares literally against the `:name:` already stored.
      const normalizedEmoji = stripOwnEmojiDomain(reactionContent) ?? reactionContent;
      
      logger.info(`Inserting reaction: emoji_id=${emojiId}, custom_content=${normalizedEmoji}`);
      
      // Duplicate check matches user + post + specific emoji, so one user can
      // hold several distinct reactions on a post.
      const duplicateQuery = supabase
        .from('post_interactions')
        .select('id')
        .eq('post_id', post.id)
        .eq('user_id', user.id)
        .eq('interaction_type', 'emoji_reaction');

      if (emojiId) {
        duplicateQuery.eq('emoji_id', emojiId);
      } else {
        duplicateQuery.eq('custom_emoji_content', normalizedEmoji);
      }

      const { data: existing } = await duplicateQuery.maybeSingle();
      
      if (existing) {
        logger.info(`Reaction already exists for user ${user.id} on post ${post.id}`);
        return;
      }
      
      // The insert implies the actor's favourite (trg_reaction_implies_favourite).
      const { data: inserted, error: interactionError } = await supabase
        .from('post_interactions')
        .insert({
          post_id: post.id,
          user_id: user.id,
          interaction_type: 'emoji_reaction',
          emoji_id: emojiId,
          custom_emoji_content: normalizedEmoji,
          is_local: false,
        })
        .select('id');

      if (interactionError) {
        logger.error('Failed to insert reaction:', interactionError);
      } else if (!inserted?.length) {
        // check_emoji_reaction_limit drops a remote reaction past the per-person limit.
        logger.info(`Reaction on post ${post.id} from ${actorUrl} dropped: over the per-person limit`);
      } else {
        logger.info(`Added reaction to post ${post.id}: ${normalizedEmoji}${emojiUrl ? ` with URL: ${emojiUrl}` : ' (no URL)'}`);
      }
    } else {
      logger.warn(`Post or message not found for like: ${objectUrl}`);
    }
  }

  /**
   * Stores the reaction a Like or EmojiReact of `actorUrl` puts on a message, once per emoji.
   * The caller has authorized it.
   */
  private static async addMessageReaction(
    supabase: any,
    messageId: string,
    userId: string,
    actorUrl: string,
    activity: any,
  ): Promise<void> {
    const { emoji, emojiUrl, emojiName } = extractLikeData(activity);
    const isCustomEmoji = !!(emojiUrl && emojiName);
    const reactionData: any = {
      message_id: messageId,
      user_id: userId,
      metadata: { federated: true, from_domain: new URL(actorUrl).hostname, ap_id: activity.id },
    };

    if (isCustomEmoji) {
      // Image-backed custom emoji resolve to a row in `emojis`.
      const emojiId = await this.resolveInboundEmojiId(supabase, emojiName, emojiUrl, userId, actorUrl);
      if (!emojiId) {
        logger.error('Could not find or create emoji for message reaction');
        return;
      }
      reactionData.emoji_id = emojiId;
    } else {
      // Unicode emoji: stored as custom_emoji_content with a null emoji_id,
      // matching local reactions so grouping is consistent.
      let normalizedEmoji = emoji || '❤️';
      if (normalizedEmoji === '❤') normalizedEmoji = '❤️';
      reactionData.emoji_id = null;
      reactionData.custom_emoji_content = normalizedEmoji;
    }

    let dupQuery = supabase
      .from('reactions')
      .select('id')
      .eq('message_id', messageId)
      .eq('user_id', userId);

    if (reactionData.emoji_id) {
      dupQuery = dupQuery.eq('emoji_id', reactionData.emoji_id);
    } else {
      dupQuery = dupQuery.is('emoji_id', null)
        .eq('custom_emoji_content', reactionData.custom_emoji_content);
    }

    const { data: existing } = await dupQuery.maybeSingle();
    if (existing) {
      logger.info(`Reaction already exists for user ${userId} on message ${messageId}`);
      return;
    }

    const { data: inserted, error: reactionError } = await supabase
      .from('reactions')
      .insert(reactionData)
      .select('id');

    if (reactionError) {
      // 23505: unique violation from a concurrent insert.
      if (reactionError.code === '23505') {
        logger.info(`Reaction already exists (constraint): ${reactionError.message}`);
      } else {
        logger.error('Failed to insert message reaction:', reactionError);
      }
    } else if (!inserted?.length) {
      // check_message_emoji_reaction_limit drops a federated 21st emoji.
      logger.info(`Reaction on message ${messageId} dropped: the message holds 20 different emoji`);
    } else {
      logger.info(`Added reaction to message ${messageId}: ${emoji || ''}`);
    }
  }

  /**
   * Announce activity: reblog/boost.
   */
  private static async processAnnounce(activity: any): Promise<void> {
    const { actorUrl, objectUrl, published } = extractAnnounceData(activity);
    const supabase = getSupabaseClient();

    logger.info(`Processing Announce: ${actorUrl} reblogged ${objectUrl}`);

    // posts.ap_id takes this id. Another host's id would squat that host's post: its real
    // Create is later dropped as a duplicate.
    if (!sameOrigin(activity.id, actorUrl)) {
      logDenied('Announce', actorUrl, `${activity.id} is not on the actor's host`);
      return;
    }

    await this.ensureRemoteUser(actorUrl);

    const { data: user } = await supabase
      .from('profiles')
      .select('id')
      .eq('federated_id', actorUrl)
      .single();

    if (!user) {
      logger.error('Failed to find user for announce');
      return;
    }

    let originalPost: any = null;
    
    const originalPostColumns = 'id, content, visibility, is_deleted, author_id, created_at, ap_id, is_sensitive, content_warning, favorites_count, replies_count, reblogs_count, media_attachments, url, metadata';

    // Original post lookup, method 1: by ap_id.
    const { data: postByApId } = await supabase
      .from('posts')
      .select(originalPostColumns)
      .eq('ap_id', objectUrl)
      .maybeSingle();
    
    originalPost = postByApId;
    
    // Method 2: UUID extracted from the URL. Both /posts/{uuid} and
    // /activities/{uuid} forms are accepted.
    if (!originalPost) {
      const uuidMatch = objectUrl.match(/\/(?:posts|activities)\/([a-f0-9-]{36})/);
      if (uuidMatch) {
        const postId = uuidMatch[1];
        logger.info(`Trying to find post by UUID: ${postId}`);
        const { data: postById } = await supabase
          .from('posts')
          .select(originalPostColumns)
          .eq('id', postId)
          .maybeSingle();
        originalPost = postById;
        if (postById) {
          logger.info(`Found post by UUID: ${postId}`);
        }
      }
    }

    // Method 3: fetch the post from its origin and store it as every other remote post
    // (storeRemotePost). A post a boost may not copy is not stored.
    if (!originalPost) {
      logger.info(`Original post not found locally, attempting to fetch: ${objectUrl}`);
      try {
        // objectUrl is from inbox payload (attacker-influenced).
        const remotePost = await fetchAuthoritativeDocument(objectUrl, (u) => this.fetchApDocument(u));

        if (remotePost && isBoostableVisibility(this.determineVisibility(remotePost))) {
          const stored = await this.storeRemotePost(remotePost);
          if (stored) {
            const { data: storedPost } = await supabase
              .from('posts')
              .select(originalPostColumns)
              .eq('id', stored.id)
              .maybeSingle();
            originalPost = storedPost;
          }
        }
      } catch (fetchError) {
        logger.warn(`Failed to fetch remote post for reblog: ${objectUrl}`, fetchError);
      }
    }

    if (!originalPost) {
      logger.warn(`Original post not found for announce: ${objectUrl}`);
      return;
    }

    // Same rule as a local boost (posts BEFORE INSERT): public and unlisted
    // posts only. The reblog row is public and carries the original content.
    if (originalPost.is_deleted === true || !isBoostableVisibility(originalPost.visibility)) {
      logDenied('Announce', actorUrl, `post ${originalPost.id} is ${originalPost.is_deleted ? 'deleted' : originalPost.visibility}`);
      return;
    }

    // Deduplicate by the Announce activity id.
    const { data: existingReblog } = await supabase
      .from('posts')
      .select('id')
      .eq('ap_id', activity.id)
      .maybeSingle();
    
    if (existingReblog) {
      logger.info(`Reblog already exists: ${activity.id}`);
      return;
    }

    // One boost per account and post: a Lemmy community announces a new post twice, as
    // Announce{Create{Page}} and as Announce{Page}.
    const { data: existingBoost } = await supabase
      .from('post_interactions')
      .select('id')
      .eq('user_id', user.id)
      .eq('post_id', originalPost.id)
      .eq('interaction_type', 'reblog')
      .maybeSingle();

    if (existingBoost) {
      logger.info(`${actorUrl} already boosted ${originalPost.id}; ${activity.id} adds nothing`);
      return;
    }

    const { data: originalAuthor } = await supabase
      .from('profiles')
      .select('id, username, display_name, avatar_url, domain, is_local')
      .eq('id', originalPost.author_id)
      .single();

    const { error: insertError } = await supabase.from('posts').insert({
      ap_id: activity.id,
      author_id: user.id,
      content: [], // Reblogs carry no content of their own
      visibility: 'public',
      is_local: false,
      is_federated: true,
      ap_type: 'Announce',
      // posts_content_not_empty requires content or reblog to be non-null.
      reblog: {
        id: originalPost.id,
        content: originalPost.content,
        created_at: originalPost.created_at,
        visibility: originalPost.visibility,
        ap_id: originalPost.ap_id || objectUrl,
        url: originalPost.url || null,
        is_sensitive: originalPost.is_sensitive || false,
        content_warning: originalPost.content_warning || null,
        favorites_count: originalPost.favorites_count || 0,
        replies_count: originalPost.replies_count || 0,
        reblogs_count: originalPost.reblogs_count || 0,
        media_attachments: originalPost.media_attachments || [],
        // Poll keys of a boosted Question render from the snapshot.
        metadata: originalPost.metadata || {},
      },
      reblog_author: originalAuthor || null,
      metadata: {
        reblog_of: originalPost.id,
        original_ap_id: originalPost.ap_id || objectUrl,
        original_author_id: originalPost.author_id,
      },
      created_at: published || new Date().toISOString(),
    });

    if (insertError) {
      logger.error('Failed to create reblog post:', insertError);
    } else {
      const { error: interactionError } = await supabase.from('post_interactions').insert({
        user_id: user.id,
        post_id: originalPost.id,
        interaction_type: 'reblog',
        ap_id: activity.id,
        is_local: false,
      });
      if (interactionError) {
        logger.warn('Failed to create reblog interaction:', interactionError);
      }

      // reblogs_count follows from the post_interactions row above, through
      // update_post_reaction_counts. An increment_post_reblogs RPC was also
      // called here; it exists in no schema, so the call always fell into its
      // catch, and adding the function would have double-counted.

      logger.info(`Created reblog of ${originalPost.id} by ${user.id}`);
    }
  }

  /**
   * Undo of Follow, Like/EmojiReaction or Announce.
   *
   * The undone activity's actor must be the signer. InboxHandler binds
   * `activity.actor` to the signing key; the embedded or stored inner
   * activity carries its own `actor`, which is sender-chosen.
   */
  private static async processUndo(activity: any): Promise<void> {
    const object = activity.object;
    const supabase = getSupabaseClient();
    const signerUrl = normalizeActor(activity.actor);

    logger.info(`Processing Undo activity from ${signerUrl}`);
    logger.debug(`Undo object: ${JSON.stringify(object)?.substring(0, 500)}`);

    if (!object) {
      logger.warn('Undo activity has no object, skipping');
      return;
    }

    // A bare id refers to an activity stored by the inbox; type and actor
    // come from that row.
    if (typeof object === 'string') {
      logger.info(`Undo object is a string ID: ${object}`);
      const { data: originalActivity } = await supabase
        .from('ap_activities')
        .select('ap_type, activity_data, actor_ap_id')
        .eq('ap_id', object)
        .maybeSingle();

      if (!originalActivity) {
        logger.warn(`Could not find original activity: ${object}`);
        return;
      }

      const storedActor = originalActivity.activity_data?.actor;
      const originalActor = originalActivity.actor_ap_id
        || (storedActor ? normalizeActor(storedActor) : null);
      if (!originalActor || !SignatureService.verifyActorMatch(signerUrl, originalActor)) {
        logger.warn(`Undo rejected: ${signerUrl} is not the actor of ${object} (${originalActor ?? 'unknown'})`);
        return;
      }

      logger.info(`Found original activity type: ${originalActivity.ap_type}`);
      await this.processUndoByType(originalActivity.ap_type, originalActivity.activity_data, signerUrl);
      return;
    }

    const innerActor = object.actor ? normalizeActor(object.actor) : signerUrl;
    if (!innerActor || !SignatureService.verifyActorMatch(signerUrl, innerActor)) {
      logger.warn(`Undo rejected: ${signerUrl} cannot undo an activity by ${innerActor ?? 'unknown'}`);
      return;
    }

    await this.processUndoByType(object.type, object, signerUrl);
  }

  /**
   * Undo of Like/EmojiReaction. Handles both posts and messages/DMs.
   * `actorUrl` is the verified signer; the reaction removed is theirs.
   */
  private static async processUndoReaction(object: any, actorUrl: string): Promise<void> {
    const supabase = getSupabaseClient();
    const { objectUrl, emoji, emojiUrl, emojiName } = extractLikeData({ ...object, actor: actorUrl });
    const likeActorUrl = actorUrl;

    logger.info(`Undoing reaction from ${likeActorUrl} on ${objectUrl}`);

    const { data: user } = await supabase
      .from('profiles')
      .select('id')
      .eq('federated_id', likeActorUrl)
      .single();

    if (!user) {
      logger.warn(`User not found for Undo reaction: ${likeActorUrl}`);
      return;
    }

    if (objectUrl.includes('/messages/')) {
      const uuidMatch = objectUrl.match(/\/messages\/([a-f0-9-]{36})/);
      if (uuidMatch) await this.removeMessageReactions(uuidMatch[1], user.id, { ...object, actor: actorUrl });
      return;
    }

    // An actor holds one row per distinct emoji, so the Undo removes only the
    // rows carrying the emoji it names.
    const matchesUndo = await this.buildReactionUndoMatcher(supabase, emoji, emojiUrl, emojiName, actorUrl);

    let post = null;
    
    // Try by ap_id first
    const { data: postByApId } = await supabase
      .from('posts')
      .select('id')
      .eq('ap_id', objectUrl)
      .maybeSingle();
    
    post = postByApId;
    
    // Fallback: UUID extracted from the URL, for local posts.
    if (!post && objectUrl.includes('/posts/')) {
      const uuidMatch = objectUrl.match(/\/posts\/([a-f0-9-]{36})/);
      if (uuidMatch) {
        logger.info(`Trying to find local post by UUID: ${uuidMatch[1]}`);
        const { data: postById } = await supabase
          .from('posts')
          .select('id')
          .eq('id', uuidMatch[1])
          .maybeSingle();
        post = postById;
      }
    }

    if (!post) {
      logger.warn(`Post not found for Undo reaction: ${objectUrl}`);
      return;
    }

    const { data: rows, error: readError } = await supabase
      .from('post_interactions')
      .select('id, interaction_type, emoji_id, custom_emoji_content')
      .eq('user_id', user.id)
      .eq('post_id', post.id)
      .in('interaction_type', ['favorite', 'emoji_reaction']);

    if (readError) {
      logger.error(`Failed to read reactions for Undo:`, readError);
      return;
    }

    const matched = (rows ?? []).filter(matchesUndo);
    if (matched.length === 0) {
      logger.info(`No matching reaction to undo on ${objectUrl}`);
      return;
    }

    // Undoing the favourite of an actor who still holds reactions leaves it implied by
    // them: deleting it would delete the reactions too (trg_favourite_follows_reactions),
    // and Pleroma and Akkoma keep an EmojiReact past an Undo of the Like.
    const keepsReactions = (rows ?? []).some(
      (row: any) => row.interaction_type === 'emoji_reaction' && !matched.includes(row),
    );
    const favourite = matched.find((row: any) => row.interaction_type === 'favorite');
    if (favourite && keepsReactions) {
      const { error: impliedError } = await supabase
        .from('post_interactions')
        .update({ implied_by_reaction: true })
        .eq('id', favourite.id);
      if (impliedError) {
        logger.error(`Failed to leave the favourite implied:`, impliedError);
      }
    }

    const doomed = matched
      .filter((row: any) => !(keepsReactions && row === favourite))
      .map((row: any) => row.id);
    if (doomed.length === 0) {
      logger.info(`Undid the favourite on ${objectUrl}; the actor's reactions keep it implied`);
      return;
    }

    const { error } = await supabase
      .from('post_interactions')
      .delete()
      .in('id', doomed);

    if (error) {
      logger.error(`Failed to delete reaction:`, error);
    } else {
      logger.info(`Undid reaction on ${objectUrl} (deleted ${doomed.length} records)`);
    }
  }

  /**
   * Removes the reactions of `userId` on a message that an undone Like or EmojiReact names:
   * one row per distinct emoji, so only the rows carrying its emoji.
   */
  static async removeMessageReactions(messageId: string, userId: string, like: any): Promise<void> {
    const supabase = getSupabaseClient();
    const { emoji, emojiUrl, emojiName } = extractLikeData({ ...like, actor: like?.actor ?? '', object: like?.object ?? '' });
    const matchesUndo = await this.buildReactionUndoMatcher(supabase, emoji, emojiUrl, emojiName, like?.actor ?? null);

    const { data: rows, error: readError } = await supabase
      .from('reactions')
      .select('id, emoji_id, custom_emoji_content')
      .eq('user_id', userId)
      .eq('message_id', messageId);
    if (readError) {
      logger.error('Failed to read message reactions for Undo:', readError);
      return;
    }

    const doomed = (rows ?? []).filter(matchesUndo).map((row: any) => row.id);
    if (doomed.length === 0) {
      logger.info(`No matching reaction to undo on message ${messageId}`);
      return;
    }
    const { error } = await supabase.from('reactions').delete().in('id', doomed);
    if (error) {
      logger.error('Failed to delete message reaction:', error);
    } else {
      logger.info(`Undid reaction on message ${messageId} (deleted ${doomed.length} records)`);
    }
  }

  /**
   * Predicate selecting the rows an Undo of Like/EmojiReaction removes: the
   * actor's rows carrying the emoji the Undo names. A Like naming no emoji or a
   * unicode heart is the favourite (isFavouriteLike); on a message, which has no
   * favourite, it is the heart reaction.
   *
   * One custom emoji has two stored representations, (emoji_id, ':name:') from
   * a local reaction and (NULL, ':name:') from an inbound one; either column
   * matching is enough. Rows are filtered in process because the predicate is a
   * disjunction over two columns and the emoji string is remote input.
   */
  private static async buildReactionUndoMatcher(
    supabase: any,
    emoji: string | undefined,
    emojiUrl: string | undefined,
    emojiName: string | undefined,
    actorUrl: string | null,
  ): Promise<(row: any) => boolean> {
    const isCustomEmoji = !!(emojiUrl && emojiName);
    const undoesFavourite = isFavouriteLike({ emoji, emojiUrl, emojiName });

    // Lookup only: an Undo naming an unknown emoji matches nothing rather than
    // creating a row. Every row the image may have resolved to when the reaction arrived.
    const emojiIds = new Set<string>();
    if (isCustomEmoji) {
      const origin = inboundEmojiOrigin(emojiName!, actorUrl, config.INSTANCE_DOMAIN);
      let urlHost: string | null = null;
      try {
        urlHost = new URL(emojiUrl!).hostname;
      } catch {
        urlHost = null;
      }
      for (const id of await inboundEmojiRowIds(supabase, emojiUrl!, origin.domain ?? urlHost)) emojiIds.add(id);
      if (origin.own) {
        const own = await ownEmojiId(supabase, emojiUrl!);
        if (own) emojiIds.add(own);
      }
    }

    // Content strings processLike writes for this emoji.
    const contents = new Set<string>();
    if (emoji && !undoesFavourite) {
      contents.add(emoji);
      const unqualified = stripOwnEmojiDomain(emoji);
      if (unqualified) contents.add(unqualified);
    }
    if (isCustomEmoji) {
      contents.add(`:${emojiName!.replace(/:/g, '')}:`);
    }

    return (row: any) => {
      if (row.interaction_type === 'favorite') return undoesFavourite;
      if (undoesFavourite) return isHeartReaction(row.custom_emoji_content);
      if (typeof row.emoji_id === 'string' && emojiIds.has(row.emoji_id)) return true;
      return typeof row.custom_emoji_content === 'string' && contents.has(row.custom_emoji_content);
    };
  }

  /**
   * Undo dispatch. `actorUrl` is the verified signer and has already been
   * matched against the undone activity's actor.
   */
  private static async processUndoByType(activityType: string, activityData: any, actorUrl: string): Promise<void> {
    logger.info(`Processing Undo by type: ${activityType}`);

    switch (activityType) {
      case 'Like':
      case 'EmojiReaction':
      case 'EmojiReact':
        if (activityData) {
          await this.processUndoReaction(activityData, actorUrl);
        }
        break;
      case 'Follow':
        if (activityData) {
          await this.processUndoFollow(activityData, actorUrl);
        }
        break;
      case 'Announce':
        if (typeof activityData?.id === 'string') {
          await this.processUndoAnnounce(activityData.id, actorUrl);
        }
        break;
      case 'Block':
        if (activityData) {
          await this.processUndoBlock(activityData, actorUrl);
        }
        break;
      default:
        logger.warn(`Unhandled Undo object type: ${activityType}`);
    }
  }

  /** Undo Block: lifts the signer's block of the target, as Mastodon's UnblockService. */
  private static async processUndoBlock(blockActivity: any, actorUrl: string): Promise<void> {
    const supabase = getSupabaseClient();
    const blockedUrl = typeof blockActivity.object === 'string' ? blockActivity.object : blockActivity.object?.id;
    if (!blockedUrl) return;
    const blocker = await resolveProfileByActorUrl(actorUrl);
    const blocked = await resolveProfileByActorUrl(normalizeActor(blockedUrl));
    if (!blocker || !blocked) return;
    await supabase
      .from('user_blocks')
      .delete()
      .eq('blocker_id', blocker.id)
      .eq('blocked_user_id', blocked.id);
    logger.info(`Unblocked: ${actorUrl} → ${blockedUrl}`);
  }

  /** Undo Follow: removes the signer's follow of the target. */
  private static async processUndoFollow(followActivity: any, actorUrl: string): Promise<void> {
    const supabase = getSupabaseClient();
    const { followingUrl } = extractFollowData({ ...followActivity, actor: actorUrl });
    logger.info(`Undoing follow: ${actorUrl} → ${followingUrl}`);

    const { data: follower } = await supabase
      .from('profiles')
      .select('id')
      .eq('federated_id', actorUrl)
      .maybeSingle();

    // resolveProfileByActorUrl covers local users without federated_id.
    const following = followingUrl ? await resolveProfileByActorUrl(followingUrl) : null;

    if (!follower || !following) {
      logger.warn(`Undo follow: unknown profile (follower=${!!follower}, following=${!!following})`);
      return;
    }

    const { error } = await supabase
      .from('follows')
      .delete()
      .eq('follower_id', follower.id)
      .eq('following_id', following.id);

    if (error) {
      logger.error(`Failed to delete follow:`, error);
    } else {
      logger.info(`Undid follow: ${actorUrl} → ${followingUrl}`);
    }
  }

  /**
   * Undo Announce: removes the signer's reblog row. Only a row authored by
   * the signer and carrying reblog markers qualifies; a quote post or an
   * ordinary post sharing the id is left alone.
   */
  private static async processUndoAnnounce(announceId: string, actorUrl: string): Promise<void> {
    const supabase = getSupabaseClient();
    logger.info(`Undoing announce: ${announceId}`);

    const { data: user } = await supabase
      .from('profiles')
      .select('id')
      .eq('federated_id', actorUrl)
      .maybeSingle();

    if (!user) {
      logger.warn(`Undo announce: unknown actor ${actorUrl}`);
      return;
    }

    const { data: reblogPost } = await supabase
      .from('posts')
      .select('id, ap_type, metadata')
      .eq('ap_id', announceId)
      .eq('author_id', user.id)
      .maybeSingle();

    const originalPostId = reblogPost?.metadata?.reblog_of;
    const isReblog = !!reblogPost
      && (reblogPost.ap_type === 'Announce' || !!originalPostId)
      && !reblogPost.metadata?.is_quote;
    if (!isReblog) {
      logger.warn(`Reblog post not found for Undo: ${announceId} by ${actorUrl}`);
      return;
    }

    const { error: deleteError } = await supabase
      .from('posts')
      .delete()
      .eq('id', reblogPost.id);

    if (deleteError) {
      logger.error(`Failed to delete reblog post:`, deleteError);
      return;
    }

    if (originalPostId) {
      await supabase
        .from('post_interactions')
        .delete()
        .eq('user_id', user.id)
        .eq('post_id', originalPostId)
        .eq('interaction_type', 'reblog');
    }
    logger.info(`Undid announce: ${announceId}`);
  }

  /**
   * Create of a Question. The poll is stored as a post with poll data in metadata.
   */
  private static async processCreatePoll(activity: any, object: any, relayAudience?: string): Promise<void> {
    const supabase = getSupabaseClient();

    await this.ensureRemoteUser(normalizeActor(activity.actor));

    const { data: author } = await supabase
      .from('profiles')
      .select('id, followers_url')
      .eq('federated_id', normalizeActor(activity.actor))
      .single();

    if (!author) {
      logger.error('Failed to find author for poll');
      return;
    }

    const content = noteToContent(object);
    const visibility = this.determineVisibility(object, { activity, followersUrl: author.followers_url });
    const context = noteContext(object);
    const audience = relayAudience ?? noteAudience(object) ?? noteAudience(activity);

    // A repeated Create refreshes the poll keys; the post's other metadata stays.
    const { data: existingPoll } = await supabase
      .from('posts')
      .select('id, author_id, metadata')
      .eq('ap_id', object.id)
      .maybeSingle();

    if (existingPoll) {
      if (existingPoll.author_id !== author.id) {
        logger.warn(`Create rejected: poll ${object.id} belongs to another author`);
        return;
      }
      const { error } = await supabase.from('posts')
        .update({ metadata: mergeQuestionPoll(existingPoll.metadata, object) })
        .eq('id', existingPoll.id);
      if (error) {
        logger.error('Failed to update poll:', error);
      } else {
        logger.info(`Updated poll: ${object.id}`);
      }
    } else {
      const { error } = await supabase.from('posts').insert({
        ap_id: object.id,
        ap_type: 'Question',
        author_id: author.id,
        content,
        visibility,
        is_local: false,
        created_at: object.published || new Date().toISOString(),
        content_warning: object.summary || null,
        is_sensitive: object.sensitive === true,
        media_attachments: extractMediaAttachments(object.attachment),
        metadata: {
          ...questionPollMetadata(object),
          ...(context ? { ap_context: context } : {}),
          ...(audience ? { ap_audience: audience } : {}),
        },
        ...noteEngagementColumns(object),
      });

      if (error) {
        logger.error('Failed to create poll post:', error);
      } else {
        logger.info(`Created poll: ${object.id}`);
      }
    }
  }

  /**
   * Update of a Question. Mastodon sends one as votes arrive and when the poll closes:
   * the poll keys of posts.metadata are refreshed, every other key is kept. Only an Update
   * carrying `updated` is an edit and rewrites the content.
   */
  private static async processUpdateQuestion(actorUrl: string, object: any): Promise<void> {
    const supabase = getSupabaseClient();

    const { data: existingPost } = await supabase
      .from('posts')
      .select('id, metadata, profiles:author_id(federated_id)')
      .eq('ap_id', object.id)
      .maybeSingle();

    if (!existingPost) {
      // The holder's counts of a chat message poll copied here (messagePolls.ts).
      if (await receivePollState(supabase, actorUrl, object)) return;
      logger.warn(`Poll not found for update: ${object.id}`);
      return;
    }

    const ownerActorUrl = (existingPost as any).profiles?.federated_id as string | null | undefined;
    if (!ownerActorUrl || !SignatureService.verifyActorMatch(actorUrl, ownerActorUrl)) {
      logger.warn(
        `🚫 Update Question rejected: actor ${actorUrl} does not own post ${object.id} (owner=${ownerActorUrl ?? 'unknown'})`,
      );
      return;
    }

    const patch: Record<string, any> = {
      ap_type: 'Question',
      metadata: mergeQuestionPoll((existingPost as any).metadata, object),
    };
    if (object.updated) {
      patch.content = noteToContent(object);
      patch.content_warning = object.summary || null;
      patch.is_sensitive = object.sensitive === true;
      patch.media_attachments = extractMediaAttachments(object.attachment);
      patch.updated_at = new Date().toISOString();
    }

    const { error } = await supabase.from('posts').update(patch).eq('id', existingPost.id);
    if (error) {
      logger.error('Failed to update poll:', error);
    } else {
      logger.info(`Updated poll: ${object.id}`);
    }
  }

  /**
   * The local copy of the remote server whose Group actor is `serverUrl`. The
   * UUID in the URL selects the row; the row's ap_id must equal the URL, so an
   * actor on another host naming the same UUID resolves to nothing.
   */
  private static async resolveRemoteServer(serverUrl: string): Promise<any | null> {
    return copyOfGroup(getSupabaseClient(), serverUrl, 'id, federation_enabled, ap_id, federation_metadata');
  }

  /**
   * Harmony channel/category Add activities received on the shared inbox.
   */
  private static async processHarmonyChannelAdd(activity: any, object: any): Promise<void> {
    const supabase = getSupabaseClient();
    const actorUrl = typeof activity.actor === 'string' ? activity.actor : activity.actor?.id;

    const server = await this.resolveRemoteServer(actorUrl);
    if (!server) {
      logger.warn(`Remote server not found for Add activity actor: ${actorUrl}`);
      return;
    }
    if (!server.federation_enabled) {
      logger.info(`Federation not enabled for server ${server.id}, ignoring Add`);
      return;
    }

    const serverId = server.id;
    const entityUuidMatch = object.id?.match(/\/channels\/([a-f0-9-]{36})$/i);
    const entityUuid = entityUuidMatch ? entityUuidMatch[1] : undefined;

    if (object.type === 'harmony:Category') {
      const { data: existing } = await supabase
        .from('channel_categories')
        .select('id')
        .eq('server_id', serverId)
        .eq('name', object.name)
        .maybeSingle();

      if (existing) {
        logger.info(`Category already exists: ${object.name}`);
        return;
      }

      const catData: any = {
        server_id: serverId,
        name: object.name,
        order: parseChannelPosition(object) ?? 0,
        host_flags: hostFlagsOf(object),
      };
      if (entityUuid) catData.id = entityUuid;

      const { error } = await supabase.from('channel_categories').insert(catData);
      if (error) {
        logger.error(`Failed to create category ${object.name}:`, error);
      } else {
        logger.info(`Created remote category: ${object.name}`);
      }
    } else {
      const channelType = copyChannelType(object, actorUrl);
      const forum = parseForum(object, actorUrl);

      const { data: existing } = await supabase
        .from('channels')
        .select('id, server_id')
        .eq('ap_id', object.id)
        .maybeSingle();

      if (existing) {
        if (forum && existing.server_id === serverId) {
          await supabase.from('channels').update({ type: channelType }).eq('id', existing.id);
          await applyForumToCopy(supabase, existing.id, serverId, forum);
        }
        logger.info(`Channel already exists: ${object.name}`);
        return;
      }

      let categoryId = null;
      if (object.category) {
        const catMatch = object.category.match(/\/channels\/([a-f0-9-]{36})$/i);
        if (catMatch) {
          const { data: cat } = await supabase
            .from('channel_categories')
            .select('id')
            .eq('id', catMatch[1])
            .eq('server_id', serverId)
            .maybeSingle();
          categoryId = cat?.id || null;
        }
      }

      const insertData: any = {
        server_id: serverId,
        name: object.name,
        description: object.description,
        type: channelType,
        order: parseChannelPosition(object) ?? 0,
        ap_id: object.id,
        is_remote: true,
        category: categoryId,
        host_flags: hostFlagsOf(object),
      };
      if (entityUuid) insertData.id = entityUuid;

      const { data: created, error } = await supabase.from('channels').insert(insertData).select('id').single();
      if (error) {
        logger.error(`Failed to create channel ${object.name}:`, error);
      } else {
        if (forum) await applyForumToCopy(supabase, created.id, serverId, forum);
        logger.info(`Created remote channel: ${object.name} (${object.type})`);
      }
    }
  }

  /**
   * Harmony channel/category Update activities received on the shared inbox.
   * Creates the entity when absent, covering a missed Add.
   */
  private static async processHarmonyChannelUpdate(activity: any, object: any): Promise<void> {
    const supabase = getSupabaseClient();
    const actorUrl = typeof activity.actor === 'string' ? activity.actor : activity.actor?.id;
    const entityUuidMatch = object.id?.match(/\/channels\/([a-f0-9-]{36})$/i);
    const entityUuid = entityUuidMatch ? entityUuidMatch[1] : undefined;

    // Only the Group actor of a remote server updates that server's copy.
    const server = await this.resolveRemoteServer(actorUrl);
    if (!server) {
      logger.warn(`Rejecting channel Update: ${actorUrl} is not a known remote server actor`);
      return;
    }

    if (object.type === 'harmony:Category') {
      if (!entityUuid) {
        logger.warn(`Cannot extract UUID from category ap_id: ${object.id}`);
        return;
      }

      const { data: existing } = await supabase
        .from('channel_categories')
        .select('id')
        .eq('id', entityUuid)
        .eq('server_id', server.id)
        .maybeSingle();

      if (existing) {
        await supabase
          .from('channel_categories')
          .update({
            name: object.name,
            order: parseChannelPosition(object),
            host_flags: hostFlagsOf(object),
          })
          .eq('id', entityUuid);
        logger.info(`Updated remote category: ${object.name}`);
      } else {
        const { error } = await supabase.from('channel_categories').insert({
          id: entityUuid,
          server_id: server.id,
          name: object.name,
          order: parseChannelPosition(object) ?? 0,
          host_flags: hostFlagsOf(object),
        });
        if (error) {
          logger.error(`Failed to auto-create category ${object.name}:`, error);
        } else {
          logger.info(`Auto-created remote category on Update: ${object.name}`);
        }
      }
    } else {
      const { data: channel } = await supabase
        .from('channels')
        .select('id, server_id')
        .eq('ap_id', object.id)
        .eq('server_id', server.id)
        .maybeSingle();

      let categoryId = null;
      if (object.category) {
        const catMatch = object.category.match(/\/channels\/([a-f0-9-]{36})$/i);
        if (catMatch) {
          const { data: cat } = await supabase
            .from('channel_categories')
            .select('id')
            .eq('id', catMatch[1])
            .eq('server_id', server.id)
            .maybeSingle();
          categoryId = cat?.id || null;
        }
      }

      const forum = parseForum(object, actorUrl);
      if (channel) {
        await supabase
          .from('channels')
          .update({
            name: object.name,
            description: object.description,
            order: parseChannelPosition(object),
            category: categoryId,
            host_flags: hostFlagsOf(object),
            ...(forum ? { type: FORUM_CHANNEL_TYPE } : {}),
          })
          .eq('id', channel.id);
        if (forum) await applyForumToCopy(supabase, channel.id, server.id, forum);
        logger.info(`Updated remote channel: ${object.name}`);
      } else {
        const channelType = copyChannelType(object, actorUrl);
        const insertData: any = {
          server_id: server.id,
          name: object.name,
          description: object.description,
          type: channelType,
          order: parseChannelPosition(object) ?? 0,
          ap_id: object.id,
          is_remote: true,
          category: categoryId,
          host_flags: hostFlagsOf(object),
        };
        if (entityUuid) insertData.id = entityUuid;

        const { data: created, error } = await supabase.from('channels').insert(insertData).select('id').single();
        if (error) {
          logger.error(`Failed to auto-create channel ${object.name}:`, error);
        } else {
          if (forum) await applyForumToCopy(supabase, created.id, server.id, forum);
          logger.info(`Auto-created remote channel on Update: ${object.name}`);
        }
      }
    }
  }

  /**
   * Harmony channel/category Remove activities received on the shared inbox.
   */
  private static async processHarmonyChannelRemove(activity: any, objectUrl: string): Promise<void> {
    const supabase = getSupabaseClient();
    const uuidMatch = objectUrl.match(/\/channels\/([a-f0-9-]{36})$/i);
    const actorUrl = typeof activity.actor === 'string' ? activity.actor : activity.actor?.id;

    const server = await this.resolveRemoteServer(actorUrl);
    if (!server) {
      logger.warn(`Remote server not found for Remove activity actor: ${actorUrl}`);
      return;
    }

    const { data: deletedChannel } = await supabase
      .from('channels')
      .delete()
      .eq('ap_id', objectUrl)
      .eq('server_id', server.id)
      .select('id')
      .maybeSingle();

    if (deletedChannel) {
      logger.info(`Removed remote channel: ${objectUrl}`);
      return;
    }

    // Not a channel; the same URL may name a category, keyed by UUID.
    if (uuidMatch) {
      const { data: deletedCat } = await supabase
        .from('channel_categories')
        .delete()
        .eq('id', uuidMatch[1])
        .eq('server_id', server.id)
        .select('id')
        .maybeSingle();

      if (deletedCat) {
        logger.info(`Removed remote category: ${uuidMatch[1]}`);
        return;
      }
    }

    logger.warn(`Channel/category not found for Remove: ${objectUrl}`);
  }

  /**
   * Add activity: pins a post to the featured collection, or adds a Harmony
   * channel/category.
   */
  private static async processAdd(activity: any): Promise<void> {
    const supabase = getSupabaseClient();
    const targetUrl = typeof activity.target === 'string' ? activity.target : activity.target?.id;
    const objectUrl = typeof activity.object === 'string' ? activity.object : activity.object?.id;
    const object = typeof activity.object === 'object' ? activity.object : null;

    if (object && ['harmony:TextChannel', 'harmony:VoiceChannel', 'harmony:Category'].includes(object.type)) {
      await this.processHarmonyChannelAdd(activity, object);
      return;
    }

    if (isPinsTarget(targetUrl)) {
      await this.processChannelPin(activity, targetUrl, objectUrl, true);
      return;
    }

    if (!targetUrl?.includes('/featured') || !objectUrl) {
      logger.info(`Add activity not for featured collection, skipping`);
      return;
    }

    logger.info(`Processing Add to featured: ${objectUrl}`);

    const { data: post, error } = await supabase
      .from('posts')
      .select('id, author_id, profiles:author_id(federated_id)')
      .eq('ap_id', objectUrl)
      .maybeSingle();

    if (error || !post) {
      logger.warn(`Post not found for pinning: ${objectUrl}`);
      return;
    }

    const authorUrl = (post as any).profiles?.federated_id as string | null | undefined;
    if (!authorUrl || !SignatureService.verifyActorMatch(normalizeActor(activity.actor), authorUrl)) {
      logger.warn(`Rejecting featured Add: ${normalizeActor(activity.actor)} does not own ${objectUrl}`);
      return;
    }

    await supabase
      .from('posts')
      .update({ is_pinned: true })
      .eq('id', post.id);

    logger.info(`Pinned post: ${objectUrl}`);
  }

  /**
   * Remove of a local user from the members of a remote server's Group, signed by that Group
   * (activitypub/memberRemoval.ts): the server turned federation off, kicked or banned them.
   * The membership goes, unless it was made after the Remove was published, and the user is
   * told why: 'server_federation_closed', else 'server_member_removed' with the action.
   */
  private static async processGroupMemberRemove(activity: any, groupUrl: string, memberUrl: string | undefined): Promise<void> {
    const supabase = getSupabaseClient();
    if (!memberUrl || urlHost(memberUrl) !== config.INSTANCE_DOMAIN.toLowerCase()) {
      logger.warn(`Remove(member) from ${groupUrl}: ${memberUrl ?? 'no object'} is not a local user`);
      return;
    }

    const { data: server } = await supabase
      .from('servers')
      .select('id, name, is_local_server')
      .eq('ap_id', groupUrl)
      .maybeSingle();
    if (!server || server.is_local_server !== false) {
      logger.warn(`Remove(member): no remote server reference for ${groupUrl}`);
      return;
    }

    const member = await resolveProfileByActorUrl(memberUrl);
    if (!member) {
      logger.warn(`Remove(member) from ${groupUrl}: could not resolve ${memberUrl}`);
      return;
    }

    const { data: membership } = await supabase
      .from('user_servers')
      .select('id, created_at')
      .eq('server_id', server.id)
      .eq('user_id', member.id)
      .maybeSingle();
    if (!membership) return;
    if (membershipOutlivesRemove(membership.created_at, activity.published)) {
      logger.info(`Remove(member) from ${groupUrl} predates the membership of ${member.id}; kept`);
      return;
    }

    const { data: removed, error } = await supabase
      .from('user_servers')
      .delete()
      .eq('id', membership.id)
      .select('id');
    if (error) {
      logger.error('Remove(member): failed to remove membership:', error);
      return;
    }
    if (!removed?.length) return;

    const reason = removalReason(activity);
    const serverRef = { id: server.id, name: server.name ?? null, ap_id: groupUrl };
    const summary = typeof activity.summary === 'string' ? activity.summary.trim().slice(0, 300) : '';
    // staff: the host whose instance staff removed the member.
    const staff = removedByStaff(activity) ? urlHost(groupUrl) : null;
    const { error: notifyError } = await supabase.from('notifications').insert(reason === 'federation_closed'
      ? { user_id: member.id, type: 'server_federation_closed', data: { server: serverRef } }
      : {
          user_id: member.id,
          type: 'server_member_removed',
          data: { server: serverRef, action: reason, reason: summary || null, ...(staff ? { staff } : {}) },
        });
    if (notifyError) logger.error('Remove(member): failed to notify the user:', notifyError);
    logger.info(`Removed ${member.id} from server ${server.id} by its Group (${reason ?? 'no reason'})`);
  }

  /**
   * Remove activity: unpins a post, removes a Harmony channel/category, drops
   * a group conversation participant, or removes a local member from a remote
   * server.
   */
  private static async processRemove(activity: any): Promise<void> {
    const supabase = getSupabaseClient();
    const target = activity.target;
    const targetUrl = typeof target === 'string' ? target : target?.id;
    const objectUrl = typeof activity.object === 'string' ? activity.object : activity.object?.id;

    const targetType = typeof target === 'object' ? target?.['harmony:type'] : null;
    if (targetType === 'harmony:GroupConversation') {
      await this.handleGroupConversationParticipantRemove(activity, target);
      return;
    }

    const groupUrl = normalizeActor(activity.actor);
    if (groupUrl && targetUrl && sameUrl(targetUrl, `${groupUrl}/members`)) {
      await this.processGroupMemberRemove(activity, groupUrl, objectUrl);
      return;
    }

    if (isPinsTarget(targetUrl)) {
      await this.processChannelPin(activity, targetUrl, objectUrl, false);
      return;
    }

    if (objectUrl?.includes('/channels/') && targetUrl?.includes('/servers/')) {
      await this.processHarmonyChannelRemove(activity, objectUrl);
      return;
    }

    if (!targetUrl?.includes('/featured') || !objectUrl) {
      logger.info(`Remove activity not for featured collection, skipping`);
      return;
    }

    logger.info(`Processing Remove from featured: ${objectUrl}`);

    const { data: post } = await supabase
      .from('posts')
      .select('id, profiles:author_id(federated_id)')
      .eq('ap_id', objectUrl)
      .maybeSingle();
    const authorUrl = (post as any)?.profiles?.federated_id as string | null | undefined;
    if (!post || !authorUrl || !SignatureService.verifyActorMatch(normalizeActor(activity.actor), authorUrl)) {
      logger.warn(`Rejecting featured Remove: ${normalizeActor(activity.actor)} does not own ${objectUrl}`);
      return;
    }

    const { error } = await supabase
      .from('posts')
      .update({ is_pinned: false })
      .eq('id', (post as any).id);

    if (!error) {
      logger.info(`Unpinned post: ${objectUrl}`);
    }
  }

  /**
   * Flag: a report from another instance about local accounts or posts.
   *
   * Mirrors Mastodon ActivityPub::Activity::Flag: one report per local account
   * named, each carrying the named local posts that account wrote; posts by
   * anyone else and every non-local object are ignored. The report belongs to
   * the sending domain, not to a profile (create_federated_report). Redelivery
   * of the same Flag id is a no-op, and a domain is held to 30 reports an hour.
   */
  static async processFlag(activity: any): Promise<void> {
    const supabase = getSupabaseClient();
    const actorUrl = normalizeActor(activity.actor);
    let sourceDomain: string;
    try {
      sourceDomain = new URL(actorUrl).hostname.toLowerCase();
    } catch {
      logger.warn('Flag with an unparseable actor ignored');
      return;
    }
    if (typeof activity.id !== 'string' || !activity.id) {
      logger.warn(`Flag from ${actorUrl} without an id ignored`);
      return;
    }

    const uris = flagObjectUris(activity.object);
    const accountIds = new Set<string>();
    const postAuthors = new Map<string, string>();

    for (const uri of uris) {
      const ref = parseLocalObjectUri(uri, config.INSTANCE_DOMAIN);
      if (ref?.kind === 'account') {
        const { data } = await supabase
          .from('profiles')
          .select('id')
          .ilike('username', ref.username.replace(/_/g, '\\_'))
          .eq('is_local', true)
          .maybeSingle();
        if (data) accountIds.add(data.id);
        continue;
      }
      if (ref?.kind === 'post') {
        const { data } = await supabase
          .from('posts')
          .select('id, author_id')
          .eq('id', ref.id)
          .eq('is_local', true)
          .maybeSingle();
        if (data) postAuthors.set(data.id, data.author_id);
        continue;
      }
      // A message is reported to its server's Group inbox (processServerFlag).
      if (ref?.kind === 'message') continue;
      if (!sameOrigin(uri, `https://${config.INSTANCE_DOMAIN}/`)) continue;

      // Local URIs in another form: stored actor or post ids.
      const { data: account } = await supabase
        .from('profiles')
        .select('id')
        .eq('federated_id', uri)
        .eq('is_local', true)
        .maybeSingle();
      if (account) {
        accountIds.add(account.id);
        continue;
      }
      const { data: post } = await supabase
        .from('posts')
        .select('id, author_id')
        .eq('ap_id', uri)
        .eq('is_local', true)
        .maybeSingle();
      if (post) postAuthors.set(post.id, post.author_id);
    }

    if (accountIds.size === 0) {
      for (const author of postAuthors.values()) accountIds.add(author);
    }
    if (accountIds.size === 0) {
      logger.info(`Flag ${activity.id} from ${sourceDomain} names nothing local; ignored`);
      return;
    }

    const comment = flagComment(activity.content);
    for (const accountId of accountIds) {
      const postIds = [...postAuthors.entries()]
        .filter(([, author]) => author === accountId)
        .map(([postId]) => postId);
      const { data, error } = await supabase.rpc('create_federated_report', {
        p_ap_id: activity.id,
        p_actor: actorUrl,
        p_source_domain: sourceDomain,
        p_reported_user_id: accountId,
        p_post_ids: postIds,
        p_comment: comment,
        p_object_uris: uris,
      });
      if (error) {
        throw new Error(`Flag ${activity.id}: report not stored: ${error.message}`);
      }
      logger.info(`Flag ${activity.id} from ${sourceDomain} on ${accountId}: ${data?.status ?? 'unknown'}`);
    }
  }

  /**
   * Resolve: a server's Group settled the report this instance sent to its inbox
   * (flag.ts buildResolveActivity). The object is the server Flag, by id or embedded;
   * apply_server_report_resolution checks the actor is the Group of the reported
   * message's server.
   */
  static async processReportResolve(activity: any): Promise<void> {
    const actorUrl = normalizeActor(activity.actor);
    const flagId = typeof activity.object === 'string' ? activity.object : activity.object?.id;
    const reportId = serverFlagReportId(flagId, `https://${config.INSTANCE_DOMAIN}`);
    const outcome = resolveOutcome(activity);
    if (!actorUrl || !reportId || !outcome) {
      logger.info(`Resolve ${activity.id} from ${actorUrl} names no report of this instance; ignored`);
      return;
    }
    const { data, error } = await getSupabaseClient().rpc('apply_server_report_resolution', {
      p_report_id: reportId,
      p_group: actorUrl,
      p_outcome: outcome,
    });
    if (error) {
      throw new Error(`Resolve ${activity.id}: report ${reportId} not updated: ${error.message}`);
    }
    logger.info(`Resolve ${activity.id} from ${actorUrl} on report ${reportId} (${outcome}): ${data?.status ?? 'unknown'}`);
  }

  /**
   * Block activity: a federated block.
   */
  private static async processBlock(activity: any): Promise<void> {
    const supabase = getSupabaseClient();
    const actorUrl = normalizeActor(activity.actor);
    const blockedUrl = typeof activity.object === 'string' ? activity.object : activity.object?.id;

    if (!blockedUrl) {
      logger.warn(`Block activity missing object`);
      return;
    }

    logger.info(`Processing Block: ${actorUrl} → ${blockedUrl}`);

    // Only the blocker is fetched; the blocked profile must already be known.
    await this.ensureRemoteUser(actorUrl);

    const { data: blocker } = await supabase
      .from('profiles')
      .select('id')
      .eq('federated_id', actorUrl)
      .single();

    // A local target may carry no federated_id.
    const blocked = await resolveProfileByActorUrl(normalizeActor(blockedUrl));

    if (!blocker || !blocked) {
      logger.warn(`Could not find users for Block activity`);
      return;
    }

    await supabase.from('user_blocks').upsert({
      blocker_id: blocker.id,
      blocked_user_id: blocked.id,
      block_type: 'full',
      is_federated: true,
      ap_id: activity.id,
    }, {
      onConflict: 'blocker_id,blocked_user_id',
    });

    // Follow relationships are dropped in both directions.
    await supabase
      .from('follows')
      .delete()
      .or(`and(follower_id.eq.${blocker.id},following_id.eq.${blocked.id}),and(follower_id.eq.${blocked.id},following_id.eq.${blocker.id})`);

    logger.info(`Blocked: ${actorUrl} → ${blockedUrl}`);
  }

  /**
   * Move: an account moved and its followers here follow the target instead. Mirrors
   * Mastodon ActivityPub::Activity::Move. The HTTP signer is the actor (InboxHandler
   * refuses a Move otherwise) and must equal the object. The origin is a stored remote
   * account; the target is fetched now, must list the origin in alsoKnownAs and carry no
   * movedTo of its own, and must not be suspended or on a blocked instance. A Move to a
   * different target inside 30 days of the last one is ignored. The followers move in the
   * 'account-moved' job record_remote_account_move queues.
   */
  static async processMove(activity: any): Promise<void> {
    const supabase = getSupabaseClient();
    const originUrl = normalizeActor(activity.actor);
    const objectUrl = activityReference(activity.object);
    const targetUrl = activityReference(activity.target);

    if (!originUrl || objectUrl !== originUrl) {
      logger.warn(`Move from ${originUrl} names another account (${objectUrl}); ignored`);
      return;
    }
    let targetHost: string;
    try {
      const url = new URL(targetUrl ?? '');
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('scheme');
      targetHost = url.hostname.toLowerCase();
    } catch {
      logger.warn(`Move from ${originUrl} without a usable target; ignored`);
      return;
    }
    if (targetUrl === originUrl) {
      logger.warn(`Move from ${originUrl} to itself; ignored`);
      return;
    }
    if (BlockedInstancesCache.isBlocked(targetHost)) {
      logger.info(`Move from ${originUrl} to blocked instance ${targetHost}; ignored`);
      return;
    }

    const { data: origin } = await supabase
      .from('profiles')
      .select('id, is_local, moved_to_uri, moved_at')
      .eq('federated_id', originUrl)
      .maybeSingle();
    if (!origin || origin.is_local !== false) {
      logger.info(`Move from unknown or local account ${originUrl}; ignored`);
      return;
    }
    if (origin.moved_to_uri && origin.moved_to_uri !== targetUrl && origin.moved_at
        && Date.now() - Date.parse(origin.moved_at) < MOVE_COOLDOWN_MS) {
      logger.info(`Move from ${originUrl} to ${targetUrl}: moved to ${origin.moved_to_uri} recently; ignored`);
      return;
    }

    let target: { id: string; is_suspended?: boolean | null; moved_to_uri?: string | null } | null = null;
    let aliases: string[] = [];
    let targetMovedTo: string | null = null;
    if (sameOrigin(targetUrl, `https://${config.INSTANCE_DOMAIN}/`)) {
      const local = await resolveProfileByActorUrl(targetUrl as string);
      const { data } = local
        ? await supabase
          .from('profiles')
          .select('id, is_local, is_suspended, deleted_at, also_known_as, moved_to_uri')
          .eq('id', local.id)
          .maybeSingle()
        : { data: null };
      if (data && data.is_local !== false && !data.deleted_at) {
        target = data;
        aliases = Array.isArray(data.also_known_as) ? data.also_known_as : [];
        targetMovedTo = data.moved_to_uri ?? null;
      }
    } else {
      const fresh = await this.refreshRemoteActor(targetUrl as string);
      if (fresh) {
        target = fresh.profile;
        aliases = parseAlsoKnownAs(fresh.actor.alsoKnownAs);
        targetMovedTo = parseMovedTo(fresh.actor.movedTo);
      }
    }

    if (!target) {
      logger.warn(`Move from ${originUrl}: target ${targetUrl} could not be resolved`);
      return;
    }
    if (!aliases.includes(originUrl)) {
      logger.warn(`Move from ${originUrl}: ${targetUrl} does not list it in alsoKnownAs`);
      return;
    }
    if (targetMovedTo) {
      logger.warn(`Move from ${originUrl}: ${targetUrl} has itself moved to ${targetMovedTo}`);
      return;
    }
    if (target.is_suspended) {
      logger.info(`Move from ${originUrl}: target ${targetUrl} is suspended`);
      return;
    }

    const { data: recorded, error } = await supabase.rpc('record_remote_account_move', {
      p_origin_id: origin.id,
      p_target_id: target.id,
    });
    if (error) {
      throw new Error(`Move ${activity.id}: not recorded: ${error.message}`);
    }
    if (recorded?.error) {
      logger.info(`Move from ${originUrl} to ${targetUrl} refused: ${recorded.error}`);
      return;
    }
    logger.info(`Move from ${originUrl} to ${targetUrl}: migration ${recorded?.migration_id}${recorded?.created ? '' : ' (repeat)'}`);
  }

  /**
   * Resolve an inbound emoji into an emoji_id, creating the row when absent.
   * Returns null for anything without both a name and a URL.
   */
  private static async resolveInboundEmojiId(
    supabase: any,
    emojiName: string | undefined,
    emojiUrl: string | undefined,
    userId: string,
    actorUrl: string,
  ): Promise<string | null> {
    // Only image-backed custom emoji get an `emojis` row. Unicode reactions are
    // stored via `custom_emoji_content` by the caller; creating a row for them
    // pollutes the instance emoji picker with url-less entries.
    if (!emojiUrl || !emojiName) return null;

    const origin = inboundEmojiOrigin(emojiName, actorUrl, config.INSTANCE_DOMAIN);
    if (origin.own) {
      const local = await ownEmojiId(supabase, emojiUrl);
      if (local) return local;
    }
    const cleanName = origin.name;
    const emojiDomain = origin.domain ?? new URL(emojiUrl).hostname;

    // A row of this cache says what `name` is on `origin_domain`: only that instance's actors
    // write it. A relayed `name@other` names an origin the sender cannot speak for. A
    // qualified name may omit the port its actor URL carries.
    const hostname = (host: string | null) => host?.toLowerCase().replace(/:\d+$/, '') ?? null;
    if (hostname(emojiDomain) === hostname(urlHost(actorUrl))) {
      try {
        await supabase.rpc('upsert_remote_emoji', {
          p_shortcode: cleanName,
          p_origin_domain: emojiDomain,
          p_full_code: `:${cleanName}@${emojiDomain}:`,
          p_url: emojiUrl,
        });
      } catch (cacheError) {
        logger.debug(`Could not cache emoji: ${cacheError}`);
      }
    }

    const existingId = await inboundEmojiRowId(supabase, emojiUrl, emojiDomain);
    if (existingId) return existingId;

    const { data: created } = await supabase
      .from('emojis')
      .insert({
        name: cleanName,
        url: emojiUrl,
        server_id: null,
        uploader: userId,
        domain: emojiDomain,
      })
      .select('id')
      .single();

    return created?.id ?? null;
  }

  /**
   * Ensure a remote user row exists, fetching the actor when missing or stale.
   * `forceRefresh` re-fetches even when the profile is present and fresh.
   */
  // Dedup concurrent fetches per actor: a burst of activities from a new or
  // stale sender otherwise triggers N identical remote actor fetches.
  private static inflightActorFetches = new Map<string, Promise<any | null>>();

  private static async ensureRemoteUser(actorUrl: string, forceRefresh: boolean = false): Promise<any | null> {
    if (!forceRefresh) {
      const inflight = this.inflightActorFetches.get(actorUrl);
      if (inflight) return inflight;
    }
    const fetchPromise = this.ensureRemoteUserUncached(actorUrl, forceRefresh).finally(() => {
      if (this.inflightActorFetches.get(actorUrl) === fetchPromise) {
        this.inflightActorFetches.delete(actorUrl);
      }
    });
    this.inflightActorFetches.set(actorUrl, fetchPromise);
    return fetchPromise;
  }

  private static readonly STORED_ACTOR_COLUMNS =
    'id, updated_at, federated_id, username, domain, display_name, avatar_url, color, federation_metadata, moved_to_uri';

  private static async ensureRemoteUserUncached(actorUrl: string, forceRefresh: boolean): Promise<any | null> {
    const supabase = getSupabaseClient();

    const { data: existing } = await supabase
      .from('profiles')
      .select(this.STORED_ACTOR_COLUMNS)
      .eq('federated_id', actorUrl)
      .maybeSingle();

    if (existing && !forceRefresh) {
      const updatedAt = new Date(existing.updated_at);
      const hoursSinceUpdate = (Date.now() - updatedAt.getTime()) / (1000 * 60 * 60);
      
      // Profiles are considered fresh for 24h.
      if (hoursSinceUpdate < 24) {
        return existing;
      }
      logger.info(`Profile for ${actorUrl} is stale (${Math.round(hoursSinceUpdate)}h old), refreshing...`);
    } else if (existing && forceRefresh) {
      logger.info(`Force refreshing profile for ${actorUrl}`);
    }

    // actorUrl is attacker-influenced (from inbox or Follow
    // activity); safeFetch handles SSRF, redirect re-validation, and timeout.
    try {
      // The stored profile is keyed by the document's own id. The document
      // must be served from exactly actorUrl: another URL on the same host
      // could carry a forged id and key, and callers treat the returned
      // profile as actorUrl's.
      const actor = await fetchActorById(actorUrl, (u) => this.fetchApDocument(u));
      if (!actor) {
        logger.error(`Failed to fetch actor ${actorUrl}`);
        return existing || null;
      }
      return (await this.storeRemoteActor(actorUrl, actor, existing)) ?? existing ?? null;
    } catch (error) {
      logger.error(`Error fetching remote actor ${actorUrl}:`, error);
      return existing || null;
    }
  }

  /**
   * The actor document as served now, and the profile stored from it. Null when the
   * document cannot be fetched or is refused; the stored row is then unchanged.
   */
  static async refreshRemoteActor(actorUrl: string): Promise<{ profile: any; actor: any } | null> {
    const supabase = getSupabaseClient();
    const { data: existing } = await supabase
      .from('profiles')
      .select(this.STORED_ACTOR_COLUMNS)
      .eq('federated_id', actorUrl)
      .maybeSingle();
    try {
      const actor = await fetchActorById(actorUrl, (u) => this.fetchApDocument(u));
      if (!actor) {
        logger.warn(`Failed to fetch actor ${actorUrl}`);
        return null;
      }
      const profile = await this.storeRemoteActor(actorUrl, actor, existing);
      return profile ? { profile, actor } : null;
    } catch (error) {
      logger.warn(`Error fetching remote actor ${actorUrl}:`, error);
      return null;
    }
  }

  /** Upserts the profile of a fetched actor document; null when refused or not stored. */
  private static async storeRemoteActor(actorUrl: string, actor: any, existing: any): Promise<any | null> {
    const supabase = getSupabaseClient();
    // The account a split-domain actor is known by. A WebFinger failure
    // keeps the stored account rather than reverting it to the actor's host.
    const acct = await confirmActorAcct(actor, 3_000);
    const profileData = withCanonicalAcct(
      actorToProfile(actor),
      acct ?? (existing?.username && existing?.domain ? { username: existing.username, domain: String(existing.domain).toLowerCase() } : null),
    );

    // SECURITY: a remote actor claiming the instance domain is a spoofing
    // attempt; refuse the upsert.
    const { config } = await import('../config/index.js');
    if (profileData.domain.toLowerCase() === config.INSTANCE_DOMAIN.toLowerCase()) {
      logger.warn(`SECURITY: Remote actor ${actorUrl} claims local domain ${profileData.domain}! Refusing to upsert.`);
      return null;
    }

    // SECURITY: second guard against overwriting a local user with the same
    // username/domain. The federated_id conflict normally prevents this.
    const { data: existingLocalUser } = await supabase
      .from('profiles')
      .select('id, is_local')
      .eq('username', profileData.username)
      .eq('domain', profileData.domain)
      .eq('is_local', true)
      .maybeSingle();
    
    if (existingLocalUser) {
      logger.warn(`SECURITY: Refusing to overwrite local user ${profileData.username}@${profileData.domain} via ensureRemoteUser`);
      return null;
    }

    // Maps actor field names onto database columns. Serves both initial
    // creation and stale-profile refresh.
    const profileRecord: any = {
      username: profileData.username,
      domain: profileData.domain,
      display_name: profileData.display_name,
      bio: profileData.bio,
      avatar_url: profileData.avatar,   // Map avatar -> avatar_url
      banner_url: profileData.banner,   // Map banner -> banner_url
      public_key: profileData.public_key,
      federated_id: profileData.federated_id,
      inbox_url: profileData.inbox_url,
      outbox_url: profileData.outbox_url,
      followers_url: profileData.followers_url,
      following_url: profileData.following_url,
      is_local: false,
      manually_approves_followers: profileData.manually_approves_followers === true,
      instance_role: profileData.instance_role,
      updated_at: new Date().toISOString(),
      last_synced_at: new Date().toISOString(),
      ...(await movedColumns(supabase, profileData, existing)),
    };

    // Harmony extension: profile color.
    if (profileData.color) {
      profileRecord.color = profileData.color;
    }

    // Persist ActivityPub profile fields (PropertyValue attachments)
    if (profileData.profile_fields) {
      profileRecord.profile_fields = profileData.profile_fields;
    }

    // Shared inbox URL, used to batch delivery.
    if (actor.endpoints?.sharedInbox) {
      profileRecord.shared_inbox_url = actor.endpoints.sharedInbox;
    }

    // Custom emoji lists, so the frontend can render shortcodes, and the actor's creation date,
    // which the spam heuristics read as account age. The lists replace the stored ones, empty
    // included, as ActorService's lookup writes them.
    const apPublished = typeof actor.published === 'string' && Number.isFinite(Date.parse(actor.published))
      ? new Date(actor.published).toISOString()
      : null;
    const meta = profileMetadata((existing as any)?.federation_metadata);
    meta.display_name_emojis = profileData.display_name_emojis ?? [];
    meta.bio_emojis = profileData.bio_emojis ?? [];
    if (apPublished) {
      meta.ap_published = apPublished;
    }
    profileRecord.federation_metadata = meta;

    const { error: upsertError } = await supabase
      .from('profiles')
      .upsert(profileRecord, {
        onConflict: 'federated_id',
      });

    if (upsertError) {
      logger.error(`Failed to upsert profile for ${actorUrl}:`, upsertError);
      return null;
    }

    // Re-query after upsert; upsert().select() does not reliably return rows.
    const { data: savedProfile, error: queryError } = await supabase
      .from('profiles')
      .select('id, username, display_name, avatar_url, federated_id, color, is_suspended, also_known_as, moved_to_id, moved_to_uri, is_local, outbox_url, followers_url, following_url, remote_counts_fetched_at')
      .eq('federated_id', profileData.federated_id)
      .maybeSingle();

    if (queryError) {
      logger.error(`Failed to query profile after upsert for ${actorUrl}:`, queryError);
      return null;
    }

    if (!savedProfile) {
      logger.error(`Profile not found after upsert for ${actorUrl} (federated_id: ${profileData.federated_id})`);
      return null;
    }

    const action = existing ? 'Refreshed' : 'Created';
    logger.info(`${action} remote user: ${actorUrl}${profileData.banner ? ' (with banner)' : ''}`);

    // Collection totals are read in the background; figures younger than
    // PROFILE_COUNTS_TTL_MS are kept.
    refreshRemoteProfileCounts(supabase, savedProfile).catch((err) =>
      logger.debug(`Collection totals of ${actorUrl} not read: ${err}`));

    return savedProfile;
  }

  /** A host's notice of an activity session (activities/noticeInbound.ts). */
  private static async processActivityNotice(activity: any, object: any): Promise<void> {
    const actorUrl = normalizeActor(activity.actor);
    const outcome = await receiveActivityNotice({ ...activity, actor: actorUrl }, object, {
      enabled: async () => config.ALLOW_FEDERATED_ACTIVITIES,
      groupRefusal: (url, channelId) => this.groupChannelPostRefusal(url, channelId),
      remoteProfile: async (url) => {
        if (urlHost(url) === config.INSTANCE_DOMAIN.toLowerCase()) {
          const [id] = await profileIdsOfActors([url]);
          return id ? { id } : null;
        }
        const profile = await this.ensureRemoteUser(url);
        return profile?.id ? { id: profile.id } : null;
      },
      localRecipients: async (urls) => (await resolveRecipients(urls)).filter((r) => r.local).map((r) => r.id),
      allowing: (senderId, ids) => this.dmRecipientsAllowing(senderId, ids),
      conversation: async (senderId, locals, remoteConversation, group) => {
        const { data, error } = await getSupabaseClient().rpc('activity_notice_conversation', {
          p_author: senderId, p_locals: locals, p_remote_conversation: remoteConversation, p_group: group,
        });
        if (error) logger.warn(`activity_notice_conversation: ${error.message}`);
        return (data as string | null) ?? null;
      },
      store: storeRemoteSession,
    });
    logNoticeOutcome(object, actorUrl, outcome);
  }

  /**
   * System notice of a remote server's channel, sent by the Group hosting the channel
   * (systemNotes.ts). Stored as an authorless system row naming local profiles.
   */
  private static async processSystemNotice(actorUrl: string, object: any, channelId: string): Promise<void> {
    const sys = parseHarmonySystem(object[HARMONY_SYSTEM]);
    if (!sys) {
      logger.warn(`Malformed system notice ${object.id} from ${actorUrl}`);
      return;
    }
    const refusal = await this.groupChannelPostRefusal(actorUrl, channelId);
    if (refusal) {
      logDenied('system notice', actorUrl, refusal);
      return;
    }
    const messageId = typeof object.id === 'string' ? object.id.match(/\/messages\/([a-f0-9-]{36})$/i)?.[1] : null;
    if (!messageId) {
      logger.warn(`System notice without a message id: ${object.id}`);
      return;
    }

    const supabase = getSupabaseClient();
    const { data: existing } = await supabase
      .from('messages')
      .select('id')
      .eq('id', messageId)
      .maybeSingle();
    if (existing) return;

    const profileIds = new Map<string, string>();
    for (const url of systemActorUrls(sys)) {
      const profile = await this.ensureRemoteUser(url);
      if (profile?.id) profileIds.set(url, profile.id);
    }

    const { error } = await supabase.from('messages').insert({
      id: messageId,
      channel_id: channelId,
      content: [{ type: 'text', text: noteContentText(object.content) || sys.type }],
      is_system: true,
      created_at: notAfterNow(object.published),
      federation_status: 'completed',
      metadata: {
        ...systemMetadata(sys, (url) => profileIds.get(url)),
        federated: true,
        ap_id: object.id,
        from_domain: new URL(actorUrl).hostname,
      },
    });
    if (error && error.code !== '23505') {
      logger.error(`Failed to store system notice ${object.id}:`, error);
    }
  }

  /**
   * A channel message of a bot, a webhook or a bridged person, sent by the Group hosting the
   * channel with its author in harmony:author. Stored with no profile and no bot here: the
   * author is metadata.remote_author (groupAuthor.ts remoteAuthorMetadata).
   */
  private static async processGroupAuthoredMessage(actorUrl: string, object: any, channelId: string): Promise<void> {
    const author = parseGroupAuthor(object[HARMONY_AUTHOR]);
    if (!author) {
      logger.warn(`Malformed harmony:author on ${object.id} from ${actorUrl}`);
      return;
    }
    const refusal = await this.groupChannelPostRefusal(actorUrl, channelId);
    if (refusal) {
      logDenied('bot message', actorUrl, refusal);
      return;
    }
    const messageId = typeof object.id === 'string' ? object.id.match(/\/messages\/([a-f0-9-]{36})$/i)?.[1] : null;
    if (!messageId) {
      logger.warn(`Bot message without a message id: ${object.id}`);
      return;
    }

    const supabase = getSupabaseClient();
    const { data: existing } = await supabase.from('messages').select('id').eq('id', messageId).maybeSingle();
    if (existing) return;

    const threadRef = typeof object['harmony:threadId'] === 'string' ? object['harmony:threadId'] : null;
    const thread = threadRef ? await resolveThreadInChannel(supabase, threadRef, channelId) : null;
    if (thread?.status === 'foreign') {
      logDenied('bot message', actorUrl, `thread ${threadRef} is not in channel ${channelId}`);
      return;
    }
    // A stub thread names a member as its creator; without the thread the message would land in
    // the channel itself.
    if (thread?.status === 'absent') {
      logger.warn(`Bot message ${object.id} names thread ${threadRef}, unknown here; dropped`);
      return;
    }
    const replyTo = typeof object.inReplyTo === 'string'
      ? await resolveMessageInChannel(supabase, object.inReplyTo, channelId)
      : null;

    const { error } = await supabase.from('messages').insert({
      id: messageId,
      channel_id: channelId,
      content: await this.channelMessageContent(object, actorUrl, author.kind === 'bot'),
      created_at: notAfterNow(object.published),
      updated_at: object.updated ? notAfterNow(object.updated) : null,
      reply_to: replyTo,
      thread_id: thread?.id ?? null,
      is_deleted: false,
      federation_status: 'completed',
      encrypted: object['harmony:encrypted'] === true,
      metadata: {
        federated: true,
        ap_id: object.id,
        from_domain: new URL(actorUrl).hostname,
        ...remoteAuthorMetadata(author),
      },
    });
    if (error && error.code !== '23505') {
      logger.error(`Failed to store bot message ${object.id}:`, error);
    }
  }

  /**
   * Harmony server channel message, distinct from a regular post.
   */
  private static async processChannelMessage(activity: any, object: any, relay?: { groupUrl: string }): Promise<void> {
    const supabase = getSupabaseClient();
    const actorUrl = normalizeActor(activity.actor);
    
    // A relaying Group's copy decides, else the copy of the Group in `audience`: its id here can
    // differ from the id on the Group's host, which harmony:serverId carries.
    const groupCopy = await copyOfGroup(supabase, relay?.groupUrl ?? noteAudience(object));
    const serverId = groupCopy?.id ?? object['harmony:serverId'];
    const channelName = object['harmony:channelName'];
    
    // Extract channel ID from context URL (format: https://domain/servers/{serverId}/channels/{channelId})
    let channelId: string | null = null;
    if (object.context && typeof object.context === 'string') {
      const channelMatch = object.context.match(/\/channels\/([a-f0-9-]{36})/);
      if (channelMatch) {
        channelId = channelMatch[1];
      }
    }

    if (!channelId) {
      logger.error(`Could not extract channel ID from context: ${object.context}`);
      return;
    }

    if (typeof serverId !== 'string') {
      logger.warn(`Channel message without a server id: ${object.id}`);
      return;
    }

    // A system notice speaks for the server: only its Group sends one, never relayed.
    if (object[HARMONY_SYSTEM] !== undefined) {
      if (relay) {
        logDenied('system notice', actorUrl, 'a relayed Note carries a system notice');
        return;
      }
      await this.processSystemNotice(actorUrl, object, channelId);
      return;
    }

    // A bot, webhook or bridged message speaks as its server's Group, its author in
    // harmony:author (groupAuthor.ts): only the Group sends one, never relayed.
    if (object[HARMONY_AUTHOR] !== undefined) {
      if (relay) {
        logDenied('bot message', actorUrl, 'a relayed Note carries a Group author');
        return;
      }
      await this.processGroupAuthoredMessage(actorUrl, object, channelId);
      return;
    }

    const author = await this.ensureRemoteUser(actorUrl);
    if (!author) {
      logger.error(`Could not ensure remote user for channel message: ${actorUrl}`);
      return;
    }

    // The thread is resolved before authorization: a thread message needs
    // SEND_MESSAGES_IN_THREADS rather than SEND_MESSAGES.
    let resolvedThreadId: string | null = null;
    const threadApIdValue = typeof object['harmony:threadId'] === 'string' ? object['harmony:threadId'] : null;
    if (threadApIdValue) {
      const thread = await resolveThreadInChannel(supabase, threadApIdValue, channelId);
      if (thread.status === 'foreign') {
        logDenied('channel message', actorUrl, `thread ${threadApIdValue} is not in channel ${channelId}`);
        return;
      }
      if (thread.status === 'found') {
        resolvedThreadId = thread.id;
      } else {
        logger.warn(`Thread not found for AP ID ${threadApIdValue}, will create stub thread after message insert.`);
      }
    }

    const relayedBy = relay ? { relayedBy: relay.groupUrl } : {};
    const authz = await authorizeChannelWrite(supabase, {
      actorUrl,
      serverId,
      channelId,
      kind: threadApIdValue ? 'thread_message' : 'message',
      newUploads: federatedUploadUrls(object).length,
      threadId: resolvedThreadId,
      ...relayedBy,
    });
    if (!authz.ok) {
      logDenied('channel message', actorUrl, authz.reason);
      return;
    }
    // A stub thread stands in for an unknown one; creating it is creating a thread.
    if (threadApIdValue && !resolvedThreadId) {
      const stubAuthz = await authorizeChannelWrite(supabase, { actorUrl, serverId, channelId, kind: 'thread_create', ...relayedBy });
      if (!stubAuthz.ok) {
        logDenied('channel message opening a thread', actorUrl, stubAuthz.reason);
        return;
      }
    }

    let messageId: string | null = null;
    const messageMatch = object.id?.match(/\/messages\/([a-f0-9-]{36})/);
    if (messageMatch) {
      messageId = messageMatch[1];
    } else {
      messageId = randomUUID();
    }

    const content = await this.channelMessageContent(object, actorUrl);
    // A poll whose tally the server's host holds: a copy here (messagePolls.ts).
    const pollIn = Array.isArray(content) ? preparePoll(object, content) : null;

    const { data: existingMessage } = await supabase
      .from('messages')
      .select('id')
      .eq('id', messageId)
      .maybeSingle();

    if (existingMessage) {
      logger.debug(`Channel message ${messageId} already exists, skipping`);
      return;
    }

    // inReplyTo holds a remote AP id or UUID that may not exist locally; only a
    // message in the same channel is a valid parent.
    const resolvedReplyTo = typeof object.inReplyTo === 'string'
      ? await resolveMessageInChannel(supabase, object.inReplyTo, channelId)
      : null;

    const messageMetadata: Record<string, any> = {
      federated: true,
      ap_id: object.id,
      from_domain: new URL(actorUrl).hostname,
    };
    if (threadApIdValue && !resolvedThreadId) {
      messageMetadata.pending_thread_ap_id = threadApIdValue;
    }
    const voiceFromAp = harmonyVoiceMessageFromObject(object);
    if (voiceFromAp) {
      Object.assign(messageMetadata, voiceFromAp);
    }

    const { data: insertedRows, error: insertError } = await supabase
      .from('messages')
      .insert({
        id: messageId,
        channel_id: channelId,
        user_id: author.id,
        content: pollIn?.content ?? content,
        created_at: notAfterNow(object.published),
        updated_at: object.updated ? notAfterNow(object.updated) : null,
        reply_to: resolvedReplyTo,
        thread_id: resolvedThreadId,
        is_deleted: false,
        federation_status: 'completed',
        encrypted: object['harmony:encrypted'] === true,
        metadata: messageMetadata,
      })
      // Array response: the server's AutoMod drops a blocked row (zero rows), and
      // PostgREST rolls a zero-row .single() request back with the AutoMod event in it.
      .select('id, content, metadata');

    if (insertError) {
      logger.error(`Failed to create channel message:`, insertError);
      return;
    }
    const insertedMsg = insertedRows?.[0];
    if (!insertedMsg) {
      logger.info(`Channel message ${object.id} from ${author.username} dropped by the server's AutoMod`);
      return;
    }

    logger.info(`Created channel message ${messageId} in #${channelName} from ${author.username}`);
    if (pollIn) {
      await storeInboundPoll(supabase, insertedMsg.id, pollIn.pollId, pollIn.poll, {
        remote: authz.server.is_local_server === false,
        apId: object.id,
      });
    }

    // Message names a thread that does not exist yet; create a stub.
    if (threadApIdValue && !resolvedThreadId && insertedMsg) {
      try {
        const threadUuidMatch = threadApIdValue.match(/\/threads\/([a-f0-9-]{36})/);
        const stubThreadId = threadUuidMatch ? threadUuidMatch[1] : randomUUID();

        // Parent message named by the origin, if any, in the same channel.
        let parentMessageId = insertedMsg.id; // fallback: this message
        const parentMessageApId = object['harmony:parentMessageId'];
        if (typeof parentMessageApId === 'string') {
          parentMessageId = (await resolveMessageInChannel(supabase, parentMessageApId, channelId)) ?? parentMessageId;
        }

        let threadName = 'Thread';
        if (Array.isArray(content)) {
          const textPart = content.find((p: any) => p?.type === 'text' && p?.text);
          if (textPart) {
            threadName = String(textPart.text).substring(0, 100);
          }
        } else if (typeof content === 'string') {
          threadName = content.substring(0, 100);
        }

        const { error: stubError } = await supabase
          .from('threads')
          .insert({
            id: stubThreadId,
            channel_id: channelId,
            parent_message_id: parentMessageId,
            name: threadName,
            created_by: author.id,
            ap_id: threadApIdValue,
            federation_status: THREAD_STUB_STATUS,
            message_count: 1,
            member_count: 1,
          });

        if (stubError) {
          // 23505: the thread was created concurrently; adopt that row when it is in this channel.
          if (stubError.code === '23505'
              && (await resolveThreadInChannel(supabase, threadApIdValue, channelId)).status === 'found') {
            resolvedThreadId = stubThreadId;
            logger.info(`Stub thread ${stubThreadId} already exists (race condition), assigning message`);
          } else {
            logger.warn(`Failed to create stub thread: ${stubError.message}`);
          }
        } else {
          resolvedThreadId = stubThreadId;
          logger.info(`Created stub thread ${stubThreadId} for AP ID ${threadApIdValue}`);
        }

        if (resolvedThreadId) {
          await supabase
            .from('messages')
            .update({ thread_id: resolvedThreadId })
            .eq('id', insertedMsg.id);

          // Adopt other orphaned messages carrying the same pending_thread_ap_id.
          const { data: orphans } = await supabase
            .from('messages')
            .select('id')
            .eq('channel_id', channelId)
            .is('thread_id', null)
            .eq('metadata->>pending_thread_ap_id', threadApIdValue)
            .neq('id', insertedMsg.id);

          if (orphans && orphans.length > 0) {
            await supabase
              .from('messages')
              .update({ thread_id: resolvedThreadId })
              .in('id', orphans.map((m: any) => m.id));
            logger.info(`Assigned ${orphans.length} additional orphaned messages to stub thread ${resolvedThreadId}`);
          }
        }
      } catch (err) {
        logger.warn('Failed to create stub thread from message:', err);
      }
    }

    if (insertedMsg) {
      const { enrichMessageLinkPreviews } = await import('../listeners/DatabaseListener.js');
      enrichMessageLinkPreviews(insertedMsg).catch(err =>
        logger.warn('Link preview enrichment failed for federated channel message:', err)
      );
    }
  }

  /** A Group's FEP-1b12 relay of a member's activity, from a Group that is no Harmony server (groupAnnounce.ts). */
  private static async processGroupAnnounce(announce: any): Promise<void> {
    const groupUrl = normalizeActor(announce.actor);
    const group = await this.ensureRemoteUser(groupUrl);
    if (!group?.id) {
      logDenied('Group Announce', groupUrl, 'the Group could not be resolved');
      return;
    }
    const { data: followers } = await getSupabaseClient()
      .from('follows')
      .select('id, follower:profiles!follows_follower_id_fkey!inner(is_local)')
      .eq('following_id', group.id)
      .eq('status', 'accepted')
      .eq('follower.is_local', true)
      .limit(1);
    if (!followers?.length) {
      logDenied('Group Announce', groupUrl, 'no local account follows the Group');
      return;
    }

    const outcome = await unwrapGroupAnnounce(announce, groupUrl, {
      fetchDoc: (url, onStatus) => this.fetchApDocument(url, onStatus),
      storedPostVisibility,
      isBlockedHost: (host) => BlockedInstancesCache.isBlocked(host),
    });
    if ('ignored' in outcome) {
      logger.info(`Group Announce from ${groupUrl}: ${outcome.ignored}`);
      return;
    }
    if ('refused' in outcome) {
      logDenied('Group Announce', groupUrl, outcome.refused);
      return;
    }

    const activity = outcome.activity;
    const actorUrl = normalizeActor(activity.actor);
    const standing = await this.actorStanding(actorUrl);
    if (standing.suspended) {
      logDenied('Group Announce', groupUrl, `${actorUrl} is suspended`);
      return;
    }
    // Channel messages travel in Harmony relays, direct posts to their recipients only.
    const object = activity.type === 'Delete' ? null : asNoteObject(activity.object);
    const visibility = object
      ? this.determineVisibility(object, { activity, followersUrl: standing.followersUrl })
      : null;
    if (object && isPostObjectType(object.type)
        && (object['harmony:serverId'] || visibility === 'direct' || visibility === 'private')) {
      logDenied('Group Announce', groupUrl, `${object.id} is a channel message or a direct post`);
      return;
    }
    logger.info(`Group ${groupUrl} relays ${activity.type} of ${actorUrl}`);
    if (activity.type === 'Create') await this.processCreate(activity, { audience: groupUrl });
    else if (activity.type === 'Update') await this.processUpdate(activity);
    else await this.processDelete(activity);

    const boosted = boostedTopLevelPost(activity);
    if (boosted) {
      await this.processAnnounce({ id: announce.id, type: 'Announce', actor: groupUrl, object: boosted, published: announce.published });
    }
  }

  /**
   * An Announce relaying a channel activity, on the shared inbox. True when its actor is the
   * Group of a remote server copied here; InboxHandler has matched the signature's key to it.
   */
  private static async processSharedInboxRelay(announce: any): Promise<boolean> {
    const server = await this.resolveRemoteServer(normalizeActor(announce.actor));
    if (!server) return false;
    await this.processGroupRelay({ ...server, is_local_server: false }, announce);
    return true;
  }

  /**
   * A Group relay (groupRelay.ts) by the Group of `server`, a remote server copied here. The
   * caller has matched the HTTP signature's key to that Group.
   */
  static async processGroupRelay(server: RelayServer, announce: any): Promise<void> {
    const group = server.ap_id ?? `server ${server.id}`;
    const refusal = relayRefusal(server, announce, config.INSTANCE_DOMAIN);
    if (refusal) {
      logDenied('Group relay', group, refusal);
      return;
    }
    if (await isServerBlockedHere(getSupabaseClient(), server.id)) {
      logDenied('Group relay', group, 'the server is blocked on this instance');
      return;
    }

    const inner = announce.object;
    const actorUrl = normalizeActor(inner.actor);
    const hosts = [group, actorUrl].map((url) => new URL(url).hostname.toLowerCase());
    if (hosts.some((host) => BlockedInstancesCache.isBlocked(host))) {
      logDenied('Group relay', group, `${actorUrl} or the Group is on a blocked instance`);
      return;
    }

    const supabase = getSupabaseClient();
    const profile = await this.ensureRemoteUser(actorUrl);
    if (!profile) {
      logDenied('Group relay', group, `${actorUrl} could not be resolved`);
      return;
    }
    if (await this.isActorSuspended(actorUrl)) {
      logDenied('Group relay', group, `${actorUrl} is suspended`);
      return;
    }
    const standing = await relayedMemberStanding(supabase, server, profile.id, actorUrl);
    if (standing !== 'member') {
      logDenied('Group relay', group, `${actorUrl}: ${standing}`);
      return;
    }

    const relay = { groupUrl: group };
    if (inner.type === 'Create') {
      await this.processChannelMessage(inner, inner.object, relay);
      return;
    }
    if (inner.type === 'Update') {
      await this.processChannelMessageUpdate(inner, inner.object, relay);
      return;
    }

    const targetUrl = relayTarget(inner) as string;
    const target = await messageInServer(supabase, server.id, targetUrl, config.INSTANCE_DOMAIN);
    if (!target) {
      logDenied('Group relay', group, `${targetUrl} is no message of the server`);
      return;
    }

    if (inner.type === 'Delete') {
      // The host checked the row it holds under this id, which need not be this one. A
      // moderator's delete of another member's message arrives as the Group's own Delete.
      if (target.user_id !== profile.id) {
        logDenied('Group relay', group, `${actorUrl} does not own ${targetUrl}`);
        return;
      }
      const { error } = await supabase.from('messages').update({ is_deleted: true }).eq('id', target.id);
      if (error) logger.error(`Failed to delete message ${target.id} relayed by ${group}:`, error);
      else logger.info(`Deleted message ${target.id}, relayed by ${group}`);
      return;
    }
    if (inner.type === 'Undo') {
      await this.removeMessageReactions(target.id, profile.id, inner.object);
      return;
    }

    const authz = await authorizeChannelWrite(supabase, {
      actorUrl, serverId: server.id, channelId: target.channel_id, kind: 'reaction', relayedBy: group,
    });
    if (!authz.ok) {
      logDenied('relayed reaction', actorUrl, authz.reason);
      return;
    }
    await this.addMessageReaction(supabase, target.id, profile.id, actorUrl, inner);
  }

  /**
   * Edit of a message in a channel of a remote server copied here, by its author: sent by the
   * author's instance when it hosts the server, or relayed by the server's Group. A local
   * server takes edits on its own inbox (ServerInboxHandler).
   */
  private static async processChannelMessageUpdate(activity: any, object: any, relay?: { groupUrl: string }): Promise<void> {
    const supabase = getSupabaseClient();
    const actorUrl = normalizeActor(activity.actor);
    const groupCopy = await copyOfGroup(supabase, relay?.groupUrl ?? noteAudience(object));
    const serverId = groupCopy?.id ?? object['harmony:serverId'];
    if (typeof object.id !== 'string' || typeof serverId !== 'string') return;

    const message = await messageInServer(supabase, serverId, object.id, config.INSTANCE_DOMAIN);
    if (!message) {
      logger.warn(`Channel message not found for edit: ${object.id}`);
      return;
    }

    const { data: stored } = await supabase
      .from('messages')
      .select('content, metadata, profiles:user_id(federated_id)')
      .eq('id', message.id)
      .maybeSingle();
    // A bot, webhook or bridged message is the Group's to edit, not relayed (groupAuthor.ts).
    const remoteAuthor = (stored as any)?.metadata?.remote_author;
    if (remoteAuthor) {
      if (relay || !(await this.groupHostsChannel(actorUrl, message.channel_id))) {
        logDenied('bot message edit', actorUrl, `not the Group hosting ${object.id}`);
        return;
      }
      const author = parseGroupAuthor(object[HARMONY_AUTHOR]);
      const metadata = stored?.metadata && typeof stored.metadata === 'object' ? stored.metadata : {};
      const kind = author ? author.kind : remoteAuthor?.kind;
      const { error } = await supabase.from('messages').update({
        content: await this.channelMessageContent(object, actorUrl, kind === 'bot'),
        updated_at: notAfterNow(object.updated),
        ...(author ? { metadata: { ...metadata, ...remoteAuthorMetadata(author) } } : {}),
      }).eq('id', message.id);
      if (error) logger.error(`Failed to apply the edit of ${object.id}:`, error);
      return;
    }

    const ownerUrl = (stored as any)?.profiles?.federated_id as string | null | undefined;
    if (!ownerUrl || !SignatureService.verifyActorMatch(actorUrl, ownerUrl)) {
      logDenied('channel message edit', actorUrl, `not the author of ${object.id}`);
      return;
    }

    // As enforce_message_attach_files: an edit needs ATTACH_FILES only for uploads the row lacks.
    const held = storedFileUrls(stored?.content);
    const authz = await authorizeChannelWrite(supabase, {
      actorUrl,
      serverId,
      channelId: message.channel_id,
      kind: 'edit',
      newUploads: federatedUploadUrls(object).filter((url) => !held.has(url)).length,
      ...(relay ? { relayedBy: relay.groupUrl } : {}),
    });
    if (!authz.ok) {
      logDenied('channel message edit', actorUrl, authz.reason);
      return;
    }
    if (authz.server.is_local_server !== false) {
      logDenied('channel message edit', actorUrl, 'a local server takes edits on its own inbox');
      return;
    }

    const update: Record<string, unknown> = {
      content: await this.channelMessageContent(object, actorUrl),
      updated_at: notAfterNow(object.updated),
    };
    const voicePatch = harmonyVoiceMessageFromObject(object);
    if (voicePatch) {
      const metadata = stored?.metadata && typeof stored.metadata === 'object' ? stored.metadata : {};
      update.metadata = { ...metadata, ...voicePatch };
    }

    const { error } = await supabase.from('messages').update(update).eq('id', message.id);
    if (error) logger.error(`Failed to apply the edit of ${object.id}:`, error);
    else logger.info(`Applied the edit of channel message ${object.id}`);
  }

  /**
   * Content of a channel message Note as stored here: mention locality re-derived, file
   * paths and polls dropped, mention ids mapped to local profiles, emoji in the URL form.
   * Card parts are kept only with `botCards`, for the Group's Note of a bot (utils/cardParts.ts),
   * their accounts mapped to profiles known here.
   */
  private static async channelMessageContent(object: any, actorUrl: string, botCards = false): Promise<any> {
    let content: any;
    if (object['harmony:rawContent'] && Array.isArray(object['harmony:rawContent'])) {
      content = inboundRawContent(object['harmony:rawContent'], actorHostname(actorUrl), botCards);
    } else if (typeof object.content === 'string') {
      content = noteToContent(object);
    } else if (Array.isArray(object.content)) {
      content = inboundRawContent(object.content, actorHostname(actorUrl), botCards);
    } else {
      content = [{ type: 'text', text: String(object.content || '') }];
    }

    // Mention userIds arrive as origin-instance UUIDs; map to local profile UUIDs.
    if (Array.isArray(content)) {
      const { resolveMentionUserIds } = await import('../utils/mentionResolver.js');
      content = await resolveMentionUserIds(content);
      if (botCards) content = await withKnownCardUsers(content);
    }
    
    return urlFormEmojis(content, new URL(actorUrl).hostname);
  }

  /**
   * Direct message. Stored in `messages`, not `posts`.
   */
  /** Local profile ids named by the mention parts of converted content. */
  private static async localMentionTargets(content: any[], authorId: string): Promise<string[]> {
    const usernames = [...new Set(
      (Array.isArray(content) ? content : [])
        .filter((p: any) => p?.type === 'mention' && p.isLocal && typeof p.username === 'string')
        .map((p: any) => p.username.toLowerCase()),
    )].slice(0, 100);
    if (usernames.length === 0) return [];
    const { data } = await getSupabaseClient()
      .from('profiles')
      .select('id, username')
      .eq('is_local', true)
      .in('username', usernames);
    return (data ?? []).map((p: any) => p.id).filter((id: string) => id !== authorId);
  }

  /** Recipients whose profiles.dm_policy admits the sender and who hold no block with it. A failed check delivers as before; a blocked direct conversation still refuses the row. */
  private static async dmRecipientsAllowing(senderId: string, recipientIds: string[]): Promise<string[]> {
    const { data, error } = await getSupabaseClient()
      .rpc('dm_recipients_allowing', { p_sender: senderId, p_recipients: recipientIds });
    if (error || !Array.isArray(data)) {
      logger.warn(`dm_recipients_allowing failed: ${error?.message ?? 'no result'}`);
      return recipientIds;
    }
    return data;
  }

  /** Checked before the conversation exists: a held or rejected DM or invite leaves nothing behind. */
  private static async dmStoppedAsSpam(
    object: any,
    authorId: string,
    recipientIds: string[],
    activity: any,
    options: { skipSpamGuard?: boolean },
  ): Promise<boolean> {
    if (options.skipSpamGuard) return false;
    const { data: localRecipients } = await getSupabaseClient()
      .from('profiles')
      .select('id')
      .in('id', recipientIds)
      .eq('is_local', true);
    const verdict = await evaluateInboundCreate({
      activity: activity ?? { id: object.id, type: 'Create', actor: object.attributedTo, object },
      object,
      authorId,
      authorUri: normalizeActor(activity?.actor ?? object.attributedTo),
      kind: 'federation_dm',
      targetIds: (localRecipients ?? []).map((r: any) => r.id).filter((id: string) => id !== authorId),
    });
    if (verdict.action === 'hold' || verdict.action === 'reject') {
      logger.info(`DM ${object.id} ${verdict.action === 'hold' ? 'held' : 'rejected'} as suspected spam`);
      return true;
    }
    return false;
  }

  private static async handleDirectMessage(
    object: any,
    authorId: string,
    content: any[],
    activity: any = null,
    options: { skipSpamGuard?: boolean } = {},
  ): Promise<void> {
    const supabase = getSupabaseClient();
    
    const addressed = recipientsOf(audienceOf(object, activity));
    if (addressed.length > MAX_DIRECT_RECIPIENTS) {
      logDenied('DM', normalizeActor(activity?.actor ?? object.attributedTo), `${object.id} names ${addressed.length} recipients`);
      return;
    }
    const recipients = await resolveRecipients(addressed);
    // A conversation here needs a participant here.
    if (!recipients.some((r) => r.local)) {
      logger.warn(`Direct message ${object.id} has no local recipients`);
      return;
    }
    const recipientIds = recipients.map((r) => r.id);

    if (await this.dmStoppedAsSpam(object, authorId, recipientIds, activity, options)) return;

    // Group vs 1:1 is decided by sender metadata or recipient count.
    const isGroup = object['harmony:conversationType'] === 'group' || recipientIds.length > 1;

    const allowedIds = await this.dmRecipientsAllowing(authorId, recipientIds);
    if (allowedIds.length === 0) {
      logDenied('DM', normalizeActor(activity?.actor ?? object.attributedTo), `refused by the setting or a block of every recipient of ${object.id}`);
      return;
    }

    let conversationId: string | null = null;

    if (isGroup) {
      const remoteConvId = object['harmony:conversationId'] || object.context || null;
      const { data: convId, error: convError } = await supabase
        .rpc('get_or_create_federated_group_conversation', {
          p_actor_id: authorId,
          p_local_recipient_ids: allowedIds,
          p_remote_conversation_id: remoteConvId
        });
      if (convError || !convId) {
        logger.error(`Failed to get/create group conversation:`, convError);
        return;
      }
      // A conversation found by remote id is not joined by posting into it.
      if (!(await actorInConversation(supabase, convId, authorId))) {
        logDenied('group DM', normalizeActor(activity?.actor ?? object.attributedTo), `not a participant of ${convId}`);
        return;
      }
      conversationId = convId;
      logger.info(`Using group conversation ${conversationId} for DM (${recipientIds.length} local recipient(s))`);
    } else {
      const { data: convId, error: convError } = await supabase
        .rpc('get_or_create_dm_conversation', {
          p_user1_id: authorId,
          p_user2_id: allowedIds[0]
        });
      if (convError || !convId) {
        logger.error(`Failed to get/create DM conversation:`, convError);
        return;
      }
      conversationId = convId;
      logger.info(`Using conversation ${conversationId} for DM`);
    };

    // Deduplicate by ap_id within the conversation.
    const { data: existing } = await supabase
      .from('messages')
      .select('id')
      .eq('conversation_id', conversationId)
      .contains('metadata', { ap_id: object.id })
      .limit(1);

    if (existing && existing.length > 0) {
      logger.info(`DM already exists for ${object.id}, skipping duplicate`);
      return;
    }

    const metadata: Record<string, any> = {
      ap_id: object.id,
      from_domain: new URL(normalizeActor(activity?.actor ?? object.attributedTo ?? object.actor)).hostname,
      original_url: object.url || object.id,
      published: object.published,
      federated: true,
    };
    if (object.conversation) metadata.conversation = object.conversation;
    if (object.inReplyTo) metadata.in_reply_to_ap = object.inReplyTo;

    const dmTimestamp = object.published || new Date().toISOString();
    const dmContent = withInboundSticker(content, object['harmony:sticker'], metadata.from_domain);
    // A poll its author's instance holds: a Question, or harmony:poll on a Note (messagePolls.ts).
    const pollIn = preparePoll(object, dmContent);
    const { data: insertedDM, error: messageError } = await supabase
      .from('messages')
      .insert({
        user_id: authorId,
        conversation_id: conversationId,
        content: pollIn?.content ?? dmContent,
        metadata,
        encrypted: object['harmony:encrypted'] === true,
        created_at: dmTimestamp,
        updated_at: object.updated || dmTimestamp,
      })
      .select('id, content, metadata')
      .single();

    if (messageError) {
      logger.error(`Failed to create DM from activity:`, messageError)
    } else {
      logger.info(`Created DM in conversation ${conversationId} from ${object.id}`)
      if (insertedDM && pollIn) {
        await storeInboundPoll(supabase, insertedDM.id, pollIn.pollId, pollIn.poll, { remote: true, apId: object.id });
      }
      if (insertedDM) {
        const { enrichMessageLinkPreviews } = await import('../listeners/DatabaseListener.js');
        enrichMessageLinkPreviews(insertedDM).catch(err =>
          logger.warn('Link preview enrichment failed for federated DM:', err)
        );
      }
    }
  }

  /**
   * Group invite: finds or creates the conversation, adds the local recipients missing from it and
   * notifies those added.
   */
  private static async handleGroupInvite(
    object: any,
    authorId: string,
    activity: any,
    options: { skipSpamGuard?: boolean },
  ): Promise<void> {
    const supabase = getSupabaseClient();

    const { to } = audienceOf(object, activity);
    if (to.length > MAX_DIRECT_RECIPIENTS) {
      logDenied('group invite', normalizeActor(object.attributedTo), `${object.id} names ${to.length} recipients`);
      return;
    }
    const recipients = await resolveRecipients(to);
    const recipientIds = recipients.filter((r) => r.local).map((r) => r.id);

    if (recipientIds.length === 0) {
      logger.warn(`Group invite ${object.id} has no local recipients`);
      return;
    }

    if (await this.dmStoppedAsSpam(object, authorId, recipientIds, activity, options)) return;

    const allowedIds = await this.dmRecipientsAllowing(authorId, recipientIds);
    if (allowedIds.length === 0) {
      logDenied('group invite', normalizeActor(object.attributedTo), `refused by the setting or a block of every recipient of ${object.id}`);
      return;
    }

    const remoteConversationId = object.metadata?.conversation_id || null;

    const { data: invite, error: inviteError } = await supabase.rpc('apply_federated_group_invite', {
      p_actor_id: authorId,
      p_recipient_ids: allowedIds,
      p_remote_conversation_id: remoteConversationId,
    });

    if (inviteError) {
      logger.error('Failed to apply group invite:', inviteError);
      return;
    }
    // A conversation found by remote id takes no invite from outside it.
    if (!invite) {
      logDenied('group invite', normalizeActor(object.attributedTo), `not a participant of ${remoteConversationId}`);
      return;
    }
    const { conversation_id: conversationId, added } = invite as { conversation_id: string; added: string[] };
    if (added.length === 0) {
      logger.info(`Group invite ${object.id}: every recipient is in conversation ${conversationId}`);
      return;
    }

    const { data: inviter } = await supabase
      .from('profiles')
      .select('id, username, display_name, avatar_url')
      .eq('id', authorId)
      .single();

    const conversationName = object.metadata?.conversation_name || 'a group conversation';

    for (const userId of added) {
      const { error: notifError } = await supabase.rpc('send_notification_to_user', {
        p_notification_type: 'dm',
        p_to_user_id: userId,
        p_notification_data: {
          sender: inviter ? {
            user_id: inviter.id,
            username: inviter.username,
            display_name: inviter.display_name || inviter.username,
            avatar_url: inviter.avatar_url
          } : { user_id: authorId, username: 'unknown', display_name: 'Unknown', avatar_url: null },
          conversation: { id: conversationId, name: conversationName },
          conversation_id: conversationId,
          preview: `You were added to ${conversationName}`,
          is_invite: true
        },
        p_server_id: null,
        p_channel_id: null,
        p_conversation_id: conversationId,
        p_from_user_id: authorId,
        p_priority: 'normal'
      });
      if (notifError) logger.warn('Failed to create invite notification:', notifError);
    }
    logger.info(`Group invite processed: conversation ${conversationId}, ${added.length} recipient(s)`);
  }

  /**
   * Resolve a remote conversation ID to the local conversation row.
   * Direct UUID match first, then the metadata mapping.
   */
  private static async resolveGroupConversation(
    remoteConversationId: string
  ): Promise<{ id: string; type: string; metadata: any } | null> {
    const supabase = getSupabaseClient();

    // 1. Direct ID match; holds when the conversation is same-instance.
    const { data: direct } = await supabase
      .from('conversations')
      .select('id, type, metadata')
      .eq('id', remoteConversationId)
      .eq('type', 'group')
      .maybeSingle();

    if (direct) return direct;

    // 2. Fall back to metadata.remote_conversation_id.
    const { data: mapped } = await supabase
      .from('conversations')
      .select('id, type, metadata')
      .eq('type', 'group')
      .filter('metadata->>remote_conversation_id', 'eq', remoteConversationId)
      .maybeSingle();

    return mapped || null;
  }

  private static async handleGroupConversationUpdate(activity: any, object: any): Promise<void> {
    const supabase = getSupabaseClient();
    const remoteConversationId = object['harmony:conversationId'];
    const updateType = activity['harmony:updateType'];

    if (!remoteConversationId) {
      logger.warn('Group conversation update missing conversationId');
      return;
    }

    logger.info(`Processing group conversation update: ${updateType} for ${remoteConversationId}`);

    const conversation = await this.resolveGroupConversation(remoteConversationId);

    if (!conversation) {
      logger.warn(`Group conversation not found for remote ID: ${remoteConversationId}`);
      return;
    }

    // update_group_name / update_group_icon: the updater is an active participant.
    const updater = await resolveProfileByActorUrl(normalizeActor(activity.actor));
    if (!updater || !(await actorInConversation(supabase, conversation.id, updater.id))) {
      logDenied('group conversation Update', normalizeActor(activity.actor), 'not a participant');
      return;
    }

    const localId = conversation.id;

    if (updateType === 'name') {
      const newName = object.name || null;
      await supabase
        .from('conversations')
        .update({ name: newName, updated_at: new Date().toISOString() })
        .eq('id', localId);
      logger.info(`Updated group conversation name: ${newName}`);
    } else if (updateType === 'icon') {
      const iconUrl = object.icon?.url || null;
      if (iconUrl) {
        const currentMetadata = (conversation.metadata as any) || {};
        await supabase
          .from('conversations')
          .update({
            metadata: { ...currentMetadata, icon_url: iconUrl },
            updated_at: new Date().toISOString(),
          })
          .eq('id', localId);
        logger.info(`Updated group conversation icon: ${iconUrl}`);
      }
    } else if (updateType === 'icon_removed') {
      const currentMetadata = (conversation.metadata as any) || {};
      delete currentMetadata.icon_url;

      await supabase
        .from('conversations')
        .update({ metadata: currentMetadata, updated_at: new Date().toISOString() })
        .eq('id', localId);
      logger.info(`Removed group conversation icon`);
    }
  }

  /**
   * Group conversation participant removal driven by a remote instance.
   */
  private static async handleGroupConversationParticipantRemove(activity: any, target: any): Promise<void> {
    const supabase = getSupabaseClient();
    const remoteConversationId = target['harmony:conversationId'];
    const removedUserUrl = typeof activity.object === 'string' ? activity.object : activity.object?.id;

    if (!remoteConversationId || !removedUserUrl) {
      logger.warn('Group participant remove missing conversationId or user URL');
      return;
    }

    logger.info(`Processing group participant removal: ${removedUserUrl} from ${remoteConversationId}`);

    const conversation = await this.resolveGroupConversation(remoteConversationId);
    if (!conversation) {
      logger.warn(`Group conversation not found for remote ID: ${remoteConversationId}`);
      return;
    }

    const { data: removedUser } = await supabase
      .from('profiles')
      .select('id')
      .eq('federated_id', removedUserUrl)
      .maybeSingle();

    if (!removedUser) {
      logger.warn(`User not found for removal: ${removedUserUrl}`);
      return;
    }

    // The sender is an active participant. Its instance speaks for its own
    // users, and the instance of the conversation's creator for everyone.
    // groupParticipantHandler signs with any local participant of the sending
    // instance, so the remover itself is not known here.
    const actorUrl = normalizeActor(activity.actor);
    const actor = await resolveProfileByActorUrl(actorUrl);
    if (!actor || !(await actorInConversation(supabase, conversation.id, actor.id))) {
      logDenied('group conversation Remove', actorUrl, 'not a participant');
      return;
    }
    if (!sameOrigin(removedUserUrl, actorUrl)) {
      const { data: conv } = await supabase
        .from('conversations')
        .select('created_by')
        .eq('id', conversation.id)
        .maybeSingle();
      const { data: creator } = conv?.created_by
        ? await supabase.from('profiles').select('federated_id').eq('id', conv.created_by).maybeSingle()
        : { data: null };
      const creatorUrl = creator?.federated_id as string | null | undefined;
      if (!creatorUrl || !sameOrigin(creatorUrl, actorUrl)) {
        logDenied('group conversation Remove', actorUrl, `${removedUserUrl} is not on the sender's instance`);
        return;
      }
    }

    const { error } = await supabase
      .from('conversation_participants')
      .update({ left_at: new Date().toISOString() })
      .eq('conversation_id', conversation.id)
      .eq('user_id', removedUser.id)
      .is('left_at', null);

    if (error) {
      logger.error('Failed to remove participant from group conversation:', error);
    } else {
      logger.info(`Removed ${removedUserUrl} from group conversation ${conversation.id}`);
    }
  }

  /**
   * Delegates to the module-level `determineVisibility`.
   */
  private static determineVisibility(
    object: any,
    context: { activity?: any; followersUrl?: string | null } = {},
  ): string {
    return determineVisibility(object, context);
  }
}

