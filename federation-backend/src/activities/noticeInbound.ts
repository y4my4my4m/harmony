/**
 * A host's session notice arriving here (notices.ts sends them): a Create or Update of a Note
 * carrying `harmony:activitySession`.
 *
 *   channel   context https://<host>/servers/<id>/channels/<id>; only the Group hosting the channel
 *             speaks for it, as for any system notice
 *   direct    directMessage; from a participant of a conversation here with a local recipient,
 *   group     who allows DMs from it; a notice never opens a conversation
 *
 * The Note, the session and its relay all live on the sender's host. A session id is bound to the
 * host and conversation or channel of its first notice; receive_remote_activity_notice refuses an
 * Update from elsewhere.
 */

import config from '../config/index.js'
import { logger } from '../utils/logger.js'
import { HARMONY_ACTIVITY_SESSION, parseActivitySession } from './federation.js'
import type { RemoteSessionInput, StoreOutcome } from './remoteSessions.js'

const MESSAGE_ID = /\/messages\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const CHANNEL_ID = /\/servers\/[^/]+\/channels\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

export interface InboundDeps {
  enabled(): Promise<boolean>
  /** Why the Group may not speak in the channel; null when it may. */
  groupRefusal(actorUrl: string, channelId: string): Promise<string | null>
  /** This instance's profile of an actor: a local account by its actor URL here, a remote one fetched when unknown. */
  remoteProfile(actorUrl: string): Promise<{ id: string } | null>
  /** Local profiles among the addressed actor ids. */
  localRecipients(actorUrls: string[]): Promise<string[]>
  /** Recipients who take DMs from the sender. */
  allowing(senderId: string, recipientIds: string[]): Promise<string[]>
  conversation(senderId: string, locals: string[], remoteConversation: string | null, group: boolean): Promise<string | null>
  store(input: RemoteSessionInput): Promise<StoreOutcome>
}

export function hasActivitySession(object: unknown): boolean {
  return !!object && typeof object === 'object' && (object as Record<string, unknown>)[HARMONY_ACTIVITY_SESSION] !== undefined
}

function list(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/** Stores a notice; the outcome, or a reason it was dropped. */
export async function receiveActivityNotice(activity: any, object: any, deps: InboundDeps): Promise<StoreOutcome | string> {
  if (!(await deps.enabled())) return 'activities from other instances are off'
  const actorUrl = typeof activity?.actor === 'string' ? activity.actor : activity?.actor?.id
  let host: string
  try {
    host = new URL(actorUrl).host.toLowerCase()
  } catch {
    return 'no actor'
  }
  if (host === config.INSTANCE_DOMAIN.toLowerCase()) return 'own notice'
  let noteHost: string | null = null
  try {
    noteHost = new URL(object?.id).host.toLowerCase()
  } catch {
    noteHost = null
  }
  const messageId = typeof object?.id === 'string' ? object.id.match(MESSAGE_ID)?.[1]?.toLowerCase() : null
  if (noteHost !== host || !messageId) return `note ${object?.id} is not a message on ${host}`
  const session = parseActivitySession(object[HARMONY_ACTIVITY_SESSION], host)
  if (!session) return 'malformed harmony:activitySession'

  const base = { host, session, noticeId: object.id as string, messageId, createdAt: typeof object.published === 'string' ? object.published : undefined }

  if (typeof object['harmony:serverId'] === 'string') {
    const channelId = typeof object.context === 'string' ? object.context.match(CHANNEL_ID)?.[1]?.toLowerCase() : null
    if (!channelId) return 'channel notice without a channel'
    if (session.context !== 'channel' && session.context !== 'voice') return `a ${session.context} session in a channel`
    const refusal = await deps.groupRefusal(actorUrl, channelId)
    if (refusal) return refusal
    const starter = session.startedBy ? await deps.remoteProfile(session.startedBy) : null
    return deps.store({ ...base, target: { channel_id: channelId }, starterId: starter?.id ?? null })
  }

  if (object.directMessage !== true) return 'neither a channel nor a direct notice'
  if (session.context !== 'direct' && session.context !== 'group') return `a ${session.context} session in a conversation`
  if (session.startedBy !== actorUrl) return 'a direct notice comes from its starter'
  const sender = await deps.remoteProfile(actorUrl)
  if (!sender) return `unknown sender ${actorUrl}`
  const addressed = [...new Set([...list(object.to), ...list(object.cc), ...list(activity.to), ...list(activity.cc)])].slice(0, 250)
  const locals = await deps.localRecipients(addressed)
  if (locals.length === 0) return 'no local recipient'
  const allowed = await deps.allowing(sender.id, locals)
  if (allowed.length === 0) return 'every recipient refuses DMs from the sender'
  const group = object['harmony:conversationType'] === 'group' || session.context === 'group'
  const remoteConversation = typeof object['harmony:conversationId'] === 'string' ? object['harmony:conversationId'] : null
  const conversationId = await deps.conversation(sender.id, allowed, remoteConversation, group)
  if (!conversationId) return 'no conversation here'
  return deps.store({ ...base, target: { conversation_id: conversationId }, starterId: sender.id })
}

export function logNoticeOutcome(object: any, actorUrl: string, outcome: StoreOutcome | string): void {
  if (outcome === 'stored' || outcome === 'ended') logger.info(`Activity notice ${object?.id} from ${actorUrl}: ${outcome}`)
  else logger.warn(`Activity notice ${object?.id} from ${actorUrl} dropped: ${outcome}`)
}
