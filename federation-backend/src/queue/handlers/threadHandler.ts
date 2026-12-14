/**
 * Thread Federation Job Handler
 *
 * Processes federate-thread jobs (thread creation, updates and deletes)
 * Federates threads to remote instances
 *
 * Who signs a Create or Update (trigger_queue_thread_federation, 20261203100001):
 *
 *   on the host   the thread's creator while that is a local account in standing: an accepted,
 *                 unbanned member or the owner. The server's Group for every other thread: one a
 *                 member of another instance opened (the relay of its Create to the other copies,
 *                 data.relay, and any later change), one no profile opened (a bot, a webhook, a
 *                 bridge: attributedTo the Group, harmony:author naming the opener, as on that
 *                 Group's messages), and one whose creator left or is banned, whose signature a
 *                 copy refuses. Harmony before 1.9.10 takes a thread from its creator only.
 *   on a copy     the member who made the change (data.actor) when that is not the thread's
 *                 creator: the host applies it by that member's MANAGE_THREADS and tells every
 *                 copy. Else the creator of a thread opened here. Any other thread stays here.
 */

import { getSupabaseClient } from '../../config/supabase.js';
import { DeliveryQueue } from '../../activitypub/DeliveryQueue.js';
import { logger } from '../../utils/logger.js';
import config from '../../config/index.js';
import type { FederationJobData } from '../BullMQManager.js';
import { createThreadActivity, createThreadDeleteActivity } from '../../activitypub/ThreadActivityHandler.js';
import { groupAuthorOf, type GroupAuthor } from '../../activitypub/groupAuthor.js';
import { groupIdOf } from '../../activitypub/groupId.js';
import { getChannelRecipientGroups } from '../../utils/federationUtils.js';
import { urlHost } from '../../utils/apOrigin.js';
import { HARMONY_CONTEXT } from '../../activitypub/harmonyContext.js';
import { messageObjectId } from '../../activitypub/channelMessageActivity.js';
import { instanceSoftware } from '../../activitypub/instanceSoftware.js';

type Supabase = ReturnType<typeof getSupabaseClient>;

function urlHostname(value: string): string | null {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** First Harmony version whose copies take a thread's messages with its Delete (harmony:withMessages). */
const WITH_MESSAGES_SINCE = [1, 9, 10];

/** `version` is WITH_MESSAGES_SINCE or later. */
function takesWithMessages(version: unknown): boolean {
  const parts = typeof version === 'string' ? /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim()) : null;
  if (!parts) return false;
  for (let i = 0; i < WITH_MESSAGES_SINCE.length; i++) {
    const n = Number(parts[i + 1]);
    if (n !== WITH_MESSAGES_SINCE[i]) return n > WITH_MESSAGES_SINCE[i];
  }
  return true;
}

/**
 * Instances among `hosts` whose NodeInfo names Harmony WITH_MESSAGES_SINCE or later
 * (federated_instances, recorded by instanceSoftware's NodeInfo read). An unknown one is older.
 */
async function hostsTakingWithMessages(supabase: Supabase, hosts: string[]): Promise<Set<string>> {
  const keys = [...new Set(hosts.map((h) => h.toLowerCase()))];
  await Promise.all(keys.map((h) => instanceSoftware(h).catch(() => null)));
  const { data, error } = await supabase.from('federated_instances').select('domain, software, version').in('domain', keys);
  if (error) {
    logger.warn(`Versions of ${keys.join(', ')} not read: ${error.message}`);
    return new Set();
  }
  return new Set((data ?? [])
    .filter((row: any) => String(row.software ?? '').toLowerCase() === 'harmony' && takesWithMessages(row.version))
    .map((row: any) => String(row.domain).toLowerCase()));
}

/** Note ids of the messages thread `threadId` took with it (federation_deleted_thread_messages, 20261214200002). */
async function deletedMessagesOf(supabase: Supabase, threadId: string): Promise<string[]> {
  const { data, error } = await supabase
    .from('federation_deleted_thread_messages')
    .select('messages')
    .eq('thread_id', threadId)
    .maybeSingle();
  if (error) {
    logger.warn(`Messages of deleted thread ${threadId} not read: ${error.message}`);
    return [];
  }
  const messages = (Array.isArray(data?.messages) ? data.messages : []) as Array<{ id?: unknown; ap_id?: unknown }>;
  return messages.filter((m) => typeof m?.id === 'string').map((m) => messageObjectId(m.id as string, m.ap_id));
}

/** Removes the row of thread `threadId`, and any left over a day. */
async function forgetDeletedMessages(supabase: Supabase, threadId: string): Promise<void> {
  await supabase.from('federation_deleted_thread_messages').delete().eq('thread_id', threadId);
  await supabase.from('federation_deleted_thread_messages').delete()
    .lt('created_at', new Date(Date.now() - 86_400_000).toISOString());
}

/**
 * Delete of a thread of a server hosted here (trigger_queue_thread_delete_federation,
 * migration 20261214100002). The row is gone; the job carries its ids, and keeps_messages: true
 * for a thread whose messages stayed in the channel (harmony:withMessages false), false for one
 * whose messages went. A job queued before 1.9.10 names none: its messages stayed. The server's
 * Group signs, as for a message Delete, and delivers to the instances of members who view the
 * channel. An instance before 1.9.10 keeps a deleted thread's messages in the channel: it also
 * receives the Group's Delete of each message the thread took (deletedMessagesOf).
 */
export async function handleThreadDeleteJob(data: FederationJobData): Promise<void> {
  const supabase = getSupabaseClient();
  // A retried job sends the message Deletes again: the row stays until one run delivers.
  await deliverThreadDelete(supabase, data);
  await forgetDeletedMessages(supabase, data.thread_id);
}

async function deliverThreadDelete(supabase: Supabase, data: FederationJobData): Promise<void> {
  const { thread_id, ap_id, channel_id, server_id } = data;
  const hostDomain = config.INSTANCE_DOMAIN;
  const withMessages = data.keeps_messages === false;

  const { data: server } = await supabase
    .from('servers')
    .select('id, federation_enabled, is_local_server')
    .eq('id', server_id)
    .maybeSingle();
  if (!server?.is_local_server || !server.federation_enabled) {
    logger.info(`Thread ${thread_id} delete: server ${server_id} is not a federated server hosted here`);
    return;
  }

  const { data: channel } = await supabase
    .from('channels')
    .select('id, ap_id')
    .eq('id', channel_id)
    .eq('server_id', server.id)
    .maybeSingle();
  if (!channel) {
    logger.info(`Thread ${thread_id} delete: channel ${channel_id} is gone; its Delete covers the thread`);
    return;
  }

  const groups = await getChannelRecipientGroups(channel.id);
  if (groups.length === 0) return;

  const serverUrl = `https://${hostDomain}/servers/${server.id}`;
  const activity = createThreadDeleteActivity(
    ap_id || `https://${hostDomain}/threads/${thread_id}`,
    channel.ap_id || `${serverUrl}/channels/${channel.id}`,
    serverUrl,
    server.id,
    channel.id,
    withMessages,
  );
  const deletedMessages = withMessages ? await deletedMessagesOf(supabase, thread_id) : [];
  const current = deletedMessages.length > 0
    ? await hostsTakingWithMessages(supabase, groups.map((g) => g.instance))
    : new Set<string>();

  for (const group of groups) {
    const inbox = group.shared_inbox || `https://${group.instance}/inbox`;
    if (deletedMessages.length > 0 && !current.has(group.instance.toLowerCase())) {
      for (const object of deletedMessages) {
        await DeliveryQueue.enqueue({
          '@context': ['https://www.w3.org/ns/activitystreams', HARMONY_CONTEXT],
          id: `https://${hostDomain}/activities/${crypto.randomUUID()}`,
          type: 'Delete',
          actor: serverUrl,
          object,
          published: new Date().toISOString(),
          to: group.member_ap_ids,
        }, inbox, { serverId: server.id }, 5);
      }
    }
    await DeliveryQueue.enqueue({ ...activity, to: group.member_ap_ids }, inbox, { serverId: server.id }, 5);
  }
  logger.info(`Thread ${thread_id} delete federated to ${groups.length} instances`);
}

/** An accepted, unbanned member of the server, or its owner. */
async function inStanding(supabase: Supabase, server: { id: string; owner?: string | null }, profileId: string): Promise<boolean> {
  const [{ data: ban }, { data: membership }] = await Promise.all([
    supabase.from('server_bans').select('id').eq('server_id', server.id).eq('user_id', profileId).maybeSingle(),
    supabase.from('user_servers').select('status').eq('server_id', server.id).eq('user_id', profileId).maybeSingle(),
  ]);
  if (ban) return false;
  return membership?.status === 'accepted' || server.owner === profileId;
}

/**
 * The bot, webhook or bridged person who opened a thread no profile opened: named by the
 * thread's "started a thread" notice, else by its first message.
 */
async function threadOpener(supabase: Supabase, threadId: string, parent: { metadata?: any }): Promise<GroupAuthor | null> {
  const notice = parent.metadata?.type === 'thread_created' ? parent.metadata : null;
  let source: { bot_id?: string | null; metadata?: any } | null = null;
  if (notice && (notice.actor_bot_id || notice.discord_user || notice.matrix_user)) {
    source = { bot_id: notice.actor_bot_id ?? null, metadata: notice };
  } else {
    const { data: first } = await supabase
      .from('messages')
      .select('bot_id, metadata')
      .eq('thread_id', threadId)
      .not('bot_id', 'is', null)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    source = first ?? null;
  }
  if (!source) return null;
  const { data: bot } = source.bot_id
    ? await supabase.from('bots').select('id, username, display_name, avatar_url').eq('id', source.bot_id).maybeSingle()
    : { data: null };
  return groupAuthorOf(source, bot);
}

export async function handleThreadJob(data: FederationJobData): Promise<void> {
  const supabase = getSupabaseClient();
  const { thread_id, server_id, type } = data;
  const hostDomain = config.INSTANCE_DOMAIN;

  logger.info(`Processing thread ${type} job for thread: ${thread_id}, server: ${server_id}`);

  if (type === 'delete') {
    await handleThreadDeleteJob(data);
    return;
  }

  try {
    const { data: thread, error: threadError } = await supabase
      .from('threads')
      .select(`
        *,
        channel:channels!threads_channel_id_fkey(
          id,
          name,
          ap_id,
          server_id,
          server:servers!channels_server_id_fkey(
            id,
            name,
            owner,
            ap_id,
            federation_enabled,
            is_local_server,
            federation_inbox_url
          )
        ),
        creator:profiles!threads_created_by_fkey(
          id,
          username,
          federated_id,
          is_local
        )
      `)
      .eq('id', thread_id)
      .single();

    if (threadError || !thread) {
      logger.error(`Thread not found: ${thread_id}`, threadError);
      return;
    }

    const { data: parentMessage, error: parentMsgError } = await supabase
      .from('messages')
      .select('id, metadata')
      .eq('id', thread.parent_message_id)
      .single();

    if (parentMsgError || !parentMessage) {
      logger.error(`Parent message not found for thread ${thread_id}: ${thread.parent_message_id}`, parentMsgError);
      return;
    }

    // A standalone thread's parent is its own 'started a thread' notice, which the
    // receiver posts itself rather than resolving.
    const standalone = parentMessage.metadata?.type === 'thread_created';
    const channel = (thread as any).channel;
    const server = channel?.server;
    const creator = (thread as any).creator as { id: string; username: string; federated_id: string | null; is_local: boolean | null } | null;

    if (!server) {
      logger.error(`Missing required thread data: server=${!!server}, channel=${!!channel}`);
      return;
    }

    const hosted = server.is_local_server === true;
    logger.info(`Thread "${thread.name}" data: creator.is_local=${creator?.is_local ?? 'none'}, server.is_local=${server.is_local_server}, federation_enabled=${server.federation_enabled}, channel=${channel.name} (${channel.id})`);

    const actorUrlOf = (profile: { username: string; federated_id: string | null }) =>
      profile.federated_id || `https://${hostDomain}/users/${profile.username}`;
    // Use consistent channel AP URL format: https://domain/servers/{serverId}/channels/{channelId}
    // This matches how handleChannelCreated federates channels (object.id = serverUrl/channels/channelId)
    const serverUrl = `https://${hostDomain}/servers/${server.id}`;
    const channelApId = channel.ap_id || `${serverUrl}/channels/${channel.id}`;
    const parentMessageApId = parentMessage.metadata?.ap_id ||
      `https://${hostDomain}/messages/${parentMessage.id}`;
    // A thread no profile opened is attributed to its server's Group.
    const creatorApId = creator ? actorUrlOf(creator) : groupIdOf(server);

    logger.info(`Thread AP IDs: channelApId=${channelApId}, parentMessageApId=${parentMessageApId}, creatorApId=${creatorApId}`);

    // CASE 1: Remote server - federate thread to that server's inbox
    if (!hosted) {
      let signer: { id: string; username: string; federated_id: string | null } | null = creator?.is_local ? creator : null;
      if (type === 'update' && typeof data.actor === 'string' && data.actor !== creator?.id) {
        const { data: actor } = await supabase
          .from('profiles')
          .select('id, username, federated_id, is_local')
          .eq('id', data.actor)
          .maybeSingle();
        if (actor?.is_local === true) signer = actor;
      }
      if (!signer || !server.federation_inbox_url) {
        logger.info(`Thread ${thread_id} of a server hosted elsewhere has no local signer; its ${type} stays here`);
        return;
      }

      logger.info(`Federating thread to remote server inbox: ${server.federation_inbox_url}`);

      const threadActivity = createThreadActivity(
        type === 'create' ? 'Create' : 'Update',
        thread,
        channelApId,
        parentMessageApId,
        creatorApId,
        actorUrlOf(signer),
        server.id,
        channel.name,
        channel.id,
        standalone
      );

      await DeliveryQueue.enqueue(
        threadActivity,
        server.federation_inbox_url,
        signer.id,
        5
      );

      if (creator?.is_local) {
        await supabase
          .from('threads')
          .update({ federation_status: 'completed' })
          .eq('id', thread_id);
      }

      logger.info(`Thread federated to ${server.federation_inbox_url}`);
      return;
    }

    // CASE 2: Local server with remote members - broadcast to all remote instances
    if (server.federation_enabled) {
      const remoteMemberGroups = await getChannelRecipientGroups(channel.id);

      if (remoteMemberGroups.length === 0) {
        logger.info('No remote members, skipping thread federation');
        // trigger_queue_thread_delete_federation reads 'skipped' on a thread no profile opened
        // as never federated; its messages reach members who join later.
        await supabase
          .from('threads')
          .update({ federation_status: creator ? 'skipped' : 'completed' })
          .eq('id', thread_id);
        return;
      }

      const creatorSigns = creator?.is_local === true
        && (type === 'create' || await inStanding(supabase, server, creator.id));
      const fromGroup = !creatorSigns;
      const opener = creator ? null : await threadOpener(supabase, thread.id, parentMessage);

      const threadActivity = createThreadActivity(
        type === 'create' ? 'Create' : 'Update',
        thread,
        channelApId,
        parentMessageApId,
        creatorApId,
        fromGroup ? serverUrl : creatorApId,
        server.id,
        channel.name,
        channel.id,
        standalone,
        opener
      );
      // The creator's own instance opened the thread; it hears of later changes only.
      const creatorHosts = new Set([urlHost(creatorApId), urlHostname(creatorApId)].filter(Boolean));
      const groups = fromGroup && type === 'create'
        ? remoteMemberGroups.filter((g) => !creatorHosts.has(g.instance.toLowerCase()))
        : remoteMemberGroups;

      for (const group of groups) {
        const inbox = group.shared_inbox || `https://${group.instance}/inbox`;
        const activityWithRecipients = {
          ...threadActivity,
          to: group.member_ap_ids,
          cc: threadActivity.cc,
        };
        await DeliveryQueue.enqueue(activityWithRecipients, inbox, fromGroup ? { serverId: server.id } : creator!.id, 5);
        logger.info(`Thread queued for ${group.instance} (${group.member_count} members)`);
      }

      await supabase
        .from('threads')
        .update({ federation_status: 'completed' })
        .eq('id', thread_id);

      logger.info(`Thread federated to ${groups.length} instances${fromGroup ? ' by the server\'s Group' : ''}`);
    } else {
      await supabase
        .from('threads')
        .update({ federation_status: 'skipped' })
        .eq('id', thread_id);
    }

  } catch (error) {
    logger.error(`Failed to federate thread ${thread_id}:`, error);
    await supabase
      .from('threads')
      .update({ federation_status: 'failed' })
      .eq('id', thread_id);
    throw error;
  }
}
