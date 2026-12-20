/**
 * The ActivityStreams form of a channel message: one builder for live delivery
 * (listeners/ChannelMessageHandler.ts) and for the pages other instances read
 * (GroupService.ts: a channel's message collection, the server outbox).
 *
 * `audience` is the instance the document is for: file parts and attachments carry
 * capability URLs naming it (utils/privateMedia.ts federateContentParts,
 * fileAttachmentsToAp); PUBLIC_AUDIENCE for a reader of public channels only.
 * Stored content keeps storage paths; absolute URLs exist only in what is sent.
 */

import config from '../config/index.js';
import { convertContentToHTML, extractActivityPubTags, extractAttachments } from '../utils/contentUtils.js';
import { harmonyVoiceMessageExtension } from '../utils/voiceMessageFederation.js';
import { federateContentParts, fileAttachmentsToAp } from '../utils/privateMedia.js';
import { withoutPollParts } from '../utils/polls.js';
import { harmonyPollExtension, type FederatedPoll } from './messagePolls.js';
import { HARMONY_NS } from './harmonyContext.js';
import { HARMONY_AUTHOR, wireGroupAuthor, type GroupAuthor } from './groupAuthor.js';
import { contentWithCardActors } from '../utils/cardUsers.js';
import { groupIdOf, hostServerId, type GroupRow } from './groupId.js';
import { contentWithDriveFiles } from './driveLinkFiles.js';
import { harmonyInteraction } from './interactionLine.js';

/**
 * The Note id of a stored message: the id another instance sent it under (metadata.ap_id), else
 * this instance's URL for it. A copy holds its members' messages under the ids it sent; a page
 * naming them by this instance's row ids read there as second messages.
 */
export function messageObjectId(id: string, apId?: unknown): string {
  return typeof apId === 'string' && /^https?:\/\//i.test(apId)
    ? apId
    : `https://${config.INSTANCE_DOMAIN}/messages/${id}`;
}

/**
 * Sets reply_to_ap_id and thread_parent_ap_id on rows: the ids their parent messages arrived
 * under, where another instance sent them. One read for all rows.
 */
export async function withParentObjectIds(supabase: any, rows: any[]): Promise<void> {
  const ids = [...new Set(rows.flatMap((m) => [m?.reply_to, m?.thread_parent_message_id])
    .filter((v): v is string => typeof v === 'string' && v.length > 0))];
  if (ids.length === 0) return;
  const { data } = await supabase.from('messages').select('id, ap_id:metadata->>ap_id').in('id', ids);
  const apIds = new Map<string, unknown>((data ?? []).map((r: any) => [r.id, r.ap_id]));
  for (const m of rows) {
    if (m?.reply_to) m.reply_to_ap_id = apIds.get(m.reply_to);
    if (m?.thread_parent_message_id) m.thread_parent_ap_id = apIds.get(m.thread_parent_message_id);
  }
}

/**
 * Content parts as they cross to another instance: emoji URLs absolute, attachments as the
 * audience's capability URLs, card accounts as actor URLs (utils/cardUsers.ts withCardActors).
 */
export function federatedContentParts(content: any, cardActors: unknown, audience: string): any {
  if (!Array.isArray(content)) return content;
  return federateContentParts(withoutPollParts(contentWithCardActors(content, cardActors as any)), audience).map((item: any) => {
    if (item.type === 'emoji' && item.emoji?.url) {
      let emojiUrl = item.emoji.url;
      if (!emojiUrl.startsWith('http://') && !emojiUrl.startsWith('https://')) {
        const baseUrl = config.PUBLIC_SUPABASE_URL || config.SUPABASE_URL;
        emojiUrl = emojiUrl.startsWith('/') ? `${baseUrl}${emojiUrl}` : `${baseUrl}/${emojiUrl}`;
      }
      return { ...item, emoji: { ...item.emoji, url: emojiUrl } };
    }
    return item;
  });
}

/**
 * `message.reply_to_ap_id` and `message.thread_parent_ap_id`, when the caller loaded them, name
 * the reply's and the thread's parent by messageObjectId; `message.thread_ap_id` names a thread
 * another instance opened by the id it carries everywhere (threads.ap_id). Accounts a card names go out only as
 * `message.card_actors` maps them (utils/cardUsers.ts withCardActors); unloaded, they are left out. `message.poll`, when the caller loaded
 * it (messagePolls.ts withMessagePolls), goes out as `harmony:poll`; the poll part stays out of
 * harmony:rawContent, whose text part spells the poll out for Harmony before 1.9.3.
 * `message.drive_link_files`, when the caller loaded them (driveLinkFiles.ts withDriveLinkFiles),
 * go out as file parts and attachments.
 */
export function channelMessageActivity(
  message: any,
  server: GroupRow & { name?: string | null },
  channelId: string,
  channelName: string | null | undefined,
  activityType: 'Create' | 'Update',
  audience: string,
): any {
  const hostDomain = config.INSTANCE_DOMAIN;
  // Ids minted here: the activity's, and the actor of a bot, webhook or bridged message.
  const serverUrl = `https://${hostDomain}/servers/${server.id}`;
  // The server, its channel and its members are named under the Group's id, which a copy takes
  // from its host: the host and every member instance send the same strings.
  const groupUrl = groupIdOf(server);
  const channelUrl = `${groupUrl}/channels/${channelId}`;
  const messageUrl = messageObjectId(message.id, message.metadata?.ap_id);
  const activityId = `${serverUrl}/activities/${message.id}`;

  // A bot, webhook or bridged message (message.groupAuthor, groupAuthor.ts) is the Group's.
  const groupAuthor: GroupAuthor | undefined = message.groupAuthor ?? undefined;
  if (!message.author?.username && !groupAuthor) {
    throw new Error(`Cannot create activity: message ${message.id} has no valid author`);
  }
  const authorApId = groupAuthor
    ? serverUrl
    : message.author.federated_id || `https://${hostDomain}/users/${message.author.username}`;

  const contentHtml = convertContentToHTML(message.content);
  const tags = extractActivityPubTags(message.content);
  // The files of its Drive links (message.drive_link_files, driveLinkFiles.ts withDriveLinkFiles).
  const content = contentWithDriveFiles(message.content, message.drive_link_files, audience);
  const attachments = [
    ...extractAttachments(content),
    ...fileAttachmentsToAp(content, audience),
  ];

  const federatedContent = federatedContentParts(content, message.card_actors, audience);

  let inReplyTo: string | undefined;
  if (message.reply_to) {
    inReplyTo = messageObjectId(message.reply_to, message.reply_to_ap_id);
  }

  // Thread context - if this message belongs to a thread, include the thread AP ID
  let threadApId: string | undefined;
  let parentMessageApId: string | undefined;
  if (message.thread_id) {
    threadApId = typeof message.thread_ap_id === 'string' && /^https?:\/\//i.test(message.thread_ap_id)
      ? message.thread_ap_id
      : `https://${hostDomain}/threads/${message.thread_id}`;
    // Include thread's parent message so remote instances can create correct stub threads
    if (message.thread_parent_message_id) {
      parentMessageApId = messageObjectId(message.thread_parent_message_id, message.thread_parent_ap_id);
    }
  }

  const voiceHarmony = harmonyVoiceMessageExtension(message.metadata);
  const poll: FederatedPoll | undefined = message.poll ?? undefined;

  return {
    '@context': [
      'https://www.w3.org/ns/activitystreams',
      {
        harmony: HARMONY_NS,
        'rawContent': 'harmony:rawContent',
        'channelName': 'harmony:channelName',
        'channelType': 'harmony:channelType',
        'serverId': 'harmony:serverId',
        'serverName': 'harmony:serverName',
        'encrypted': 'harmony:encrypted',
        'threadId': 'harmony:threadId',
        'parentMessageId': 'harmony:parentMessageId',
        'voiceMessage': 'harmony:voiceMessage',
        'poll': 'harmony:poll',
        'interaction': 'harmony:interaction',
      },
    ],
    id: activityType === 'Update' ? `${activityId}/updates/${Date.now()}` : activityId,
    type: activityType,
    actor: authorApId,
    published: message.created_at,
    updated: activityType === 'Update' ? message.updated_at : undefined,

    object: {
      type: 'Note',
      id: messageUrl,
      attributedTo: authorApId,
      ...(groupAuthor ? { [HARMONY_AUTHOR]: wireGroupAuthor(groupAuthor) } : {}),
      content: contentHtml,
      'harmony:rawContent': federatedContent, // Send transformed content with absolute emoji URLs
      
      // FEP-1b12 audience: the Group. harmony:serverId is its id on the Group's host, read by
      // Harmony before 1.9.10.
      audience: groupUrl,
      context: channelUrl,
      'harmony:channelName': channelName,
      'harmony:channelType': 'text',
      'harmony:serverId': hostServerId(server),
      'harmony:serverName': server.name,

      // Timestamps
      published: message.created_at,
      updated: message.updated_at !== message.created_at ? message.updated_at : undefined,

      // Threading
      inReplyTo,
      'harmony:threadId': threadApId,
      'harmony:parentMessageId': parentMessageApId,

      // Tags and attachments
      tag: tags.length > 0 ? tags : undefined,
      attachment: attachments.length > 0 ? attachments : undefined,

      // E2EE indicator - remote instances can't decrypt but should show the lock glyph
      'harmony:encrypted': message.encrypted === true ? true : undefined,

      // Voice message UI (waveform player) - metadata is not inside harmony:rawContent
      ...(voiceHarmony ? { 'harmony:voiceMessage': voiceHarmony } : {}),

      ...(poll ? { 'harmony:poll': harmonyPollExtension(poll) } : {}),

      // The slash command a bot's answer follows (interactionLine.ts).
      ...(groupAuthor?.kind === 'bot' && harmonyInteraction(message) ? { 'harmony:interaction': harmonyInteraction(message) } : {}),
    },

    // Addressing - to server members
    to: [`${groupUrl}/members`],
    cc: [],
  };
}
