/**
 * Notices of sessions hosted here, sent from activity_session_outbox
 * (db_schema/migrations/20261130100001_federated_activities.sql).
 *
 * The notice is the session's system row as a Note, id https://<host>/messages/<message uuid>,
 * with `harmony:system` {type: activity_started | activity_ended, actor: the starter} and
 * `harmony:activitySession` (federation.ts). The first send is a Create, every later one an Update
 * of the same Note.
 *
 *   channel   attributedTo the server's Group, to the instances of members who can view the
 *             channel, signed as the Group; as federateSystemNotice sends a system notice
 *   direct,   attributedTo the starter, directMessage, to the remote participants on Harmony or on
 *   group     software not yet known, signed as the starter; a group conversation also carries
 *             harmony:conversationType and harmony:conversationId, as a direct message does
 *
 * Harmony before this release drops the channel notice (its harmony:system type is unknown there)
 * and shows the direct one as a message of the starter reading "started <app>", edited to
 * "played <app>" by the end.
 */

import config from '../config/index.js'
import { getSupabaseClient } from '../config/supabase.js'
import { DeliveryQueue, type DeliverySigner } from '../activitypub/DeliveryQueue.js'
import { HARMONY_CONTEXT } from '../activitypub/harmonyContext.js'
import { HARMONY_SYSTEM } from '../activitypub/systemNotes.js'
import { federationSwitches } from '../services/FederationSwitches.js'
import { getChannelRecipientGroups } from '../utils/federationUtils.js'
import { escapeHtml } from '../utils/html.js'
import { logger } from '../utils/logger.js'
import {
  HARMONY_ACTIVITY_SESSION,
  activitySessionObject,
  actorOf,
  hostOrigin,
  noticeText,
  sessionNotice,
  type ActivitySessionObject,
  type NoticeProfile,
  type SessionNotice,
} from './federation.js'

const AS = 'https://www.w3.org/ns/activitystreams'
const CLAIM_BATCH = 50

export interface Delivery {
  activity: Record<string, any>
  inbox: string
  signer: DeliverySigner
}

export interface NoticeDeps {
  claim(limit: number): Promise<Array<{ session_id: string; announced: boolean }>>
  notice(sessionId: string): Promise<SessionNotice | null>
  sent(sessionId: string, ended: boolean): Promise<void>
  channelGroups(channelId: string): Promise<Array<{ instance: string; member_ap_ids: string[]; shared_inbox?: string }>>
  /** Software of a host, null when not yet known. */
  software(host: string): Promise<string | null>
  conversationTag(conversationId: string, createdAt: string): Promise<string>
  deliver(delivery: Delivery): Promise<void>
  enabled(): Promise<boolean>
  now(): number
}

function harmonySystem(session: ActivitySessionObject): Record<string, unknown> {
  return {
    type: session.status === 'ended' ? 'activity_ended' : 'activity_started',
    ...(session.startedBy ? { actor: session.startedBy } : {}),
  }
}

function wrap(kind: 'Create' | 'Update', actor: string, note: Record<string, any>, messageId: string, now: number): Record<string, any> {
  const id = kind === 'Create'
    ? `${actor}/activities/${messageId}`
    : `${actor}/activities/${messageId}/updates/${now}`
  return {
    '@context': [AS, HARMONY_CONTEXT],
    id,
    type: kind,
    actor,
    published: kind === 'Create' ? note.published : new Date(now).toISOString(),
    to: note.to ?? [],
    cc: [],
    object: kind === 'Update' ? { ...note, updated: new Date(now).toISOString() } : note,
  }
}

/** The deliveries of one notice; empty when nobody elsewhere is told. */
export async function noticeDeliveries(notice: SessionNotice, announced: boolean, deps: NoticeDeps): Promise<Delivery[]> {
  if (!notice.message) return []
  const session = activitySessionObject(notice)
  const text = noticeText(session)
  const kind = announced ? 'Update' : 'Create'
  const now = deps.now()
  const base = {
    type: 'Note',
    id: `${hostOrigin()}/messages/${notice.message.id}`,
    content: `<p>${escapeHtml(text)}</p>`,
    contentMap: { en: `<p>${escapeHtml(text)}</p>` },
    published: new Date(notice.message.created_at).toISOString(),
    [HARMONY_SYSTEM]: harmonySystem(session),
    [HARMONY_ACTIVITY_SESSION]: session,
  }

  if (notice.channel_id && notice.server_id) {
    if (!notice.channel?.federates) return []
    const serverUrl = `${hostOrigin()}/servers/${notice.server_id}`
    const note = {
      ...base,
      attributedTo: serverUrl,
      context: `${serverUrl}/channels/${notice.channel_id}`,
      'harmony:channelName': notice.channel.name,
      'harmony:serverId': notice.server_id,
      'harmony:serverName': notice.channel.server_name,
    }
    const groups = await deps.channelGroups(notice.channel_id)
    return groups.map((group) => {
      const activity = wrap(kind, serverUrl, { ...note, to: [`${serverUrl}/members`] }, notice.message!.id, now)
      return {
        activity: { ...activity, to: group.member_ap_ids },
        inbox: group.shared_inbox || `https://${group.instance}/inbox`,
        signer: { serverId: notice.server_id! },
      }
    })
  }

  if (!notice.conversation_id || !notice.conversation || !notice.starter?.is_local || !notice.starter.id) return []
  const sender = actorOf(notice.starter)
  if (!sender) return []
  const remote: NoticeProfile[] = []
  for (const p of notice.conversation.participants) {
    if (p.is_local || !p.domain) continue
    const software = await deps.software(p.domain.toLowerCase())
    if (software && software !== 'harmony') continue
    remote.push(p)
  }
  if (remote.length === 0) return []
  const recipients = remote.map(actorOf).filter((a): a is string => !!a)
  const locals = notice.conversation.type === 'group'
    ? notice.conversation.participants.filter((p) => p.is_local && p.id !== notice.starter!.id).map(actorOf).filter((a): a is string => !!a)
    : []
  const note: Record<string, any> = {
    ...base,
    attributedTo: sender,
    to: [...recipients, ...locals],
    cc: [],
    directMessage: true,
    conversation: await deps.conversationTag(notice.conversation_id, notice.message.created_at),
    tag: remote.map((p) => ({ type: 'Mention', href: actorOf(p), name: `@${p.username}@${p.domain}` })),
  }
  if (notice.conversation.type === 'group') {
    note['harmony:conversationType'] = 'group'
    note['harmony:conversationId'] = notice.conversation_id
  }
  const activity = { ...wrap(kind, sender, note, notice.message.id, now), id: kind === 'Create' ? `${sender}#activity-${notice.message.id}` : `${sender}#activity-${notice.message.id}-${now}`, to: recipients }
  const inboxes = new Set<string>()
  for (const p of remote) inboxes.add(p.inbox_url || p.shared_inbox_url || `https://${p.domain}/inbox`)
  return [...inboxes].map((inbox) => ({ activity, inbox, signer: notice.starter!.id! }))
}

/** Sends every due notice; returns how many sessions it handled. */
export async function sendDueActivityNotices(deps: NoticeDeps = supabaseNoticeDeps()): Promise<number> {
  const rows = await deps.claim(CLAIM_BATCH)
  const enabled = rows.length > 0 && (await deps.enabled())
  for (const row of rows) {
    try {
      const notice = await deps.notice(row.session_id)
      if (!notice) {
        await deps.sent(row.session_id, true)
        continue
      }
      const ended = notice.status === 'ended'
      if (enabled) {
        for (const delivery of await noticeDeliveries(notice, row.announced, deps)) await deps.deliver(delivery)
      }
      await deps.sent(row.session_id, ended)
    } catch (error) {
      logger.warn(`Activity notice for ${row.session_id} not sent: ${(error as Error).message}`)
    }
  }
  return rows.length
}

export function supabaseNoticeDeps(): NoticeDeps {
  const supabase = getSupabaseClient()
  return {
    async claim(limit) {
      const { data, error } = await supabase.rpc('activity_outbox_claim', { p_limit: limit })
      if (error) throw new Error(`activity_outbox_claim: ${error.message}`)
      return (data ?? []) as Array<{ session_id: string; announced: boolean }>
    },
    notice: sessionNotice,
    async sent(sessionId, ended) {
      const { error } = await supabase.rpc('activity_outbox_sent', { p_session: sessionId, p_ended: ended })
      if (error) throw new Error(`activity_outbox_sent: ${error.message}`)
    },
    channelGroups: getChannelRecipientGroups,
    async software(host) {
      const { instanceSoftware } = await import('../activitypub/instanceSoftware.js')
      return instanceSoftware(host)
    },
    async conversationTag(conversationId, createdAt) {
      const { data } = await supabase
        .from('messages')
        .select('metadata')
        .eq('conversation_id', conversationId)
        .not('metadata->conversation', 'is', null)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle()
      const tag = (data as { metadata?: { conversation?: unknown } } | null)?.metadata?.conversation
      return typeof tag === 'string' && tag
        ? tag
        : `tag:${config.INSTANCE_DOMAIN},${new Date(createdAt).getFullYear()}:conversation-${conversationId}`
    },
    async deliver({ activity, inbox, signer }) {
      await DeliveryQueue.enqueue(activity, inbox, signer)
    },
    async enabled() {
      return config.ALLOW_FEDERATED_ACTIVITIES && (await federationSwitches()).outbound
    },
    now: () => Date.now(),
  }
}
