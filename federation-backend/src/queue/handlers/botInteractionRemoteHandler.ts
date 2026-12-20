/**
 * bot-interaction-remote {id}: the state of an interaction a member of another instance started
 * here (botCommands/federationRoutes.ts /invoke), sent to that instance's POST
 * /api/federation/bot-commands/interaction and signed by the server's Group. Queued by
 * z_bot_interactions_remote on each change of status, error, replies or response
 * (20261220100001). Each send carries the whole row and its revision; the member's instance keeps
 * the newest, so sends overtaken by a later one change nothing there.
 */

import { getSupabaseClient } from '../../config/supabase.js';
import config from '../../config/index.js';
import { DeliveryQueue } from '../../activitypub/DeliveryQueue.js';
import { federatedContentParts } from '../../activitypub/channelMessageActivity.js';
import { withCardActors } from '../../utils/cardUsers.js';
import { getFullAvatarUrl } from '../../utils/urlUtils.js';
import { logger } from '../../utils/logger.js';
import { BOT_COMMANDS_VERSION } from '../../botCommands/protocol.js';

/** Milliseconds from now to `at`, at least 0. */
function msUntil(at: string | null | undefined): number {
  const t = at ? Date.parse(at) : NaN;
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : 0;
}

export async function handleBotInteractionRemoteJob(data: { id?: string }): Promise<void> {
  if (!data?.id) return;
  const supabase = getSupabaseClient();
  const { data: row, error } = await supabase
    .from('bot_interactions')
    .select('id, bot_id, server_id, channel_id, thread_id, user_id, command_name, status, error, ephemeral, response_message_id, replies, revision, respond_by, expires_at')
    .eq('id', data.id)
    .maybeSingle();
  if (error) throw new Error(`bot interaction ${data.id}: ${error.message}`);
  if (!row) return;

  const [{ data: invoker }, { data: bot }] = await Promise.all([
    supabase.from('profiles').select('is_local, federated_id').eq('id', row.user_id).maybeSingle(),
    supabase.from('bots').select('id, username, display_name, avatar_url').eq('id', row.bot_id).maybeSingle(),
  ]);
  if (!invoker || invoker.is_local !== false || typeof invoker.federated_id !== 'string' || !bot) return;
  let endpoint: string;
  try {
    endpoint = `${new URL(invoker.federated_id).origin}/api/federation/bot-commands/interaction`;
  } catch {
    return;
  }

  const base = `https://${config.INSTANCE_DOMAIN}`;
  const audience = new URL(invoker.federated_id).hostname.toLowerCase();
  const replies = Array.isArray(row.replies) ? row.replies : [];
  await withCardActors(supabase, replies);
  const interaction = {
    id: row.id,
    server: `${base}/servers/${row.server_id}`,
    channel: `${base}/servers/${row.server_id}/channels/${row.channel_id}`,
    actor: invoker.federated_id,
    bot: { id: bot.id, username: bot.username, display_name: bot.display_name ?? null, avatar_url: getFullAvatarUrl(bot.avatar_url) },
    command: row.command_name,
    status: row.status,
    error: row.error ?? null,
    ephemeral: row.ephemeral === true,
    response: row.response_message_id ? `${base}/messages/${row.response_message_id}` : null,
    replies: replies.map((r: any) => ({
      id: r.id,
      content: federatedContentParts(r.content, r.card_actors, audience),
      created_at: r.created_at,
      ...(r.edited_at ? { edited_at: r.edited_at } : {}),
    })),
    respondInMs: msUntil(row.respond_by),
    expiresInMs: msUntil(row.expires_at),
    revision: Number(row.revision) || 0,
  };

  logger.info(`Sending interaction ${row.id} (${row.status}, revision ${interaction.revision}) to ${endpoint}`);
  await DeliveryQueue.enqueue({ v: BOT_COMMANDS_VERSION, actor: interaction.server, interaction }, endpoint, { serverId: row.server_id }, 2);
}
