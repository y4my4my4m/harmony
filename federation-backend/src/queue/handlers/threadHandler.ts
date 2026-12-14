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

type Supabase = ReturnType<typeof getSupabaseClient>;

function urlHostname(value: string): string | null {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Delete of a thread of a server hosted here (trigger_queue_thread_delete_federation,
 * migration 20261214100002). The row is gone; the job carries its ids, and keeps_messages for a
 * thread whose messages stayed in the channel (harmony:withMessages false). The server's Group
 * signs, as for a message Delete, and delivers to the instances of members who view the
 * channel.
 */
export async function handleThreadDeleteJob(data: FederationJobData): Promise<void> {
  const supabase = getSupabaseClient();
  const { thread_id, ap_id, channel_id, server_id } = data;
  const hostDomain = config.INSTANCE_DOMAIN;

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
    data.keeps_messages !== true,
  );

  for (const group of groups) {
    const inbox = group.shared_inbox || `https://${group.instance}/inbox`;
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
