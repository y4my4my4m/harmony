import { supabase } from '@/supabase'
import { instanceOrigin } from './catalog'
import type { SessionContext } from '../../../activities/sdk/protocol'

/**
 * Play-together sessions (db_schema/migrations/20261117500001_play_together.sql), and sessions
 * another instance hosts (20261130100001_federated_activities.sql): those carry `host`, and are
 * joined with a ticket this instance asks the host for (federation-backend
 * src/activities/federationRoutes.ts).
 */

export interface SessionMember {
  id: string
  username: string | null
  display_name: string | null
  avatar_url: string | null
}

export interface ActivitySession {
  id: string
  app_id: string
  app_name: string
  min_players: number
  max_players: number
  context: SessionContext
  conversation_id: string | null
  channel_id: string | null
  server_id: string | null
  started_by: string | null
  host_id: string | null
  message_id: string | null
  status: 'active' | 'ended'
  started_at: string
  ended_at: string | null
  members: SessionMember[]
  played_count: number
  /** Why the caller cannot join now: CANNOT_SEND or MEMBER_TIMED_OUT; NOT_IN_CALL from an instance before 1.9.9. */
  refusal?: string | null
  /** Domain of the instance hosting the session; absent for one hosted here. */
  host?: string | null
  /** Players connected now, when more than `members` names. */
  member_count?: number
  remote?: {
    app_builtin: boolean
    app_version: string | null
    app_entry_sha: string | null
    relay_versions: number[]
  }
}

/** The app as the hosting instance runs it. version: a package's, or a built-in's when the host's catalog names it. */
export interface HostApp {
  id: string
  name: string
  builtin: boolean
  version: string | null
  entrySha256: string | null
  minPlayers: number
  maxPlayers: number
}

export interface RemoteTicket {
  ticket: string
  expiresAt: number
  host: string
  relay: { url: string; versions: number[] }
  app: HostApp
  /** On a start: the session as this instance now holds it. */
  session?: ActivitySession | null
  existing?: boolean
}

/** Where a session runs: a conversation or a channel. */
export type ActivityTarget =
  | { kind: 'conversation'; id: string }
  | { kind: 'channel'; id: string; serverId: string; voice: boolean }

export function targetKey(target: ActivityTarget): string {
  return `${target.kind === 'conversation' ? 'c' : 'ch'}:${target.id}`
}

export function sessionTargetKey(session: Pick<ActivitySession, 'conversation_id' | 'channel_id'>): string {
  return session.conversation_id ? `c:${session.conversation_id}` : `ch:${session.channel_id}`
}

export class ActivityError extends Error {
  constructor(public readonly code: string, message?: string) {
    super(message ?? code)
    this.name = 'ActivityError'
  }
}

const CODES = [
  'ACTIVITY_APP_UNAVAILABLE', 'ACTIVITY_CONTEXT_UNSUPPORTED', 'ACTIVITY_RATE_LIMITED', 'ACTIVITY_CONTEXT',
  'NOT_LOCAL_ACCOUNT', 'NOT_FOUND', 'SERVER_NOT_LOCAL', 'CHANNEL_TYPE', 'NOT_IN_CALL', 'CANNOT_SEND',
]

/** Answers of the federation backend's remote routes that are not retried. */
const FINAL_REMOTE_CODES = new Set([
  'NOT_FOUND', 'ENDED', 'CANNOT_SEND', 'MEMBER_TIMED_OUT', 'NOT_IN_CALL', 'CHANNEL_TYPE', 'ACTIVITY_APP_UNAVAILABLE',
  'ACTIVITY_CONTEXT_UNSUPPORTED', 'ACTIVITY_RATE_LIMITED', 'FEDERATION_OFF', 'UNSUPPORTED_VERSION', 'HOST_UNSUPPORTED',
  'NOT_REMOTE', 'BAD_REQUEST', 'UNAUTHORIZED', 'FULL',
])

export function isFinalRemoteCode(code: string): boolean {
  return FINAL_REMOTE_CODES.has(code)
}

function raise(error: { message: string } | null): void {
  if (!error) return
  const code = CODES.find((c) => error.message === c || error.message.startsWith(`${c}:`)) ?? 'UNKNOWN'
  throw new ActivityError(code, error.message)
}

function targetArgs(target: ActivityTarget): { p_conversation: string | null; p_channel: string | null } {
  return target.kind === 'conversation'
    ? { p_conversation: target.id, p_channel: null }
    : { p_conversation: null, p_channel: target.id }
}

export async function startSession(appId: string, target: ActivityTarget): Promise<{ session: ActivitySession; existing: boolean }> {
  const { data, error } = await supabase.rpc('start_activity_session', { p_app: appId, ...targetArgs(target) })
  raise(error)
  return data as { session: ActivitySession; existing: boolean }
}

export async function getSessions(target: ActivityTarget): Promise<ActivitySession[]> {
  const { data, error } = await supabase.rpc('get_activity_sessions', targetArgs(target))
  raise(error)
  return (data as ActivitySession[] | null) ?? []
}

export async function getSession(id: string): Promise<ActivitySession | null> {
  const { data, error } = await supabase.rpc('get_activity_session', { p_session: id })
  raise(error)
  return (data as ActivitySession | null) ?? null
}

async function remoteRequest(path: string, body: Record<string, unknown>): Promise<RemoteTicket> {
  const { data } = await supabase.auth.getSession()
  const token = data.session?.access_token
  if (!token) throw new ActivityError('UNAUTHORIZED')
  let response: Response
  try {
    response = await fetch(`${instanceOrigin() || window.location.origin}/api/federation/activities/remote${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })
  } catch {
    throw new ActivityError('HOST_UNREACHABLE')
  }
  const answer = (await response.json().catch(() => ({}))) as { error?: string } & Partial<RemoteTicket>
  if (!response.ok) throw new ActivityError(answer.error ?? (response.status >= 500 ? 'HOST_UNREACHABLE' : 'UNKNOWN'))
  return answer as RemoteTicket
}

/** A ticket to the relay of the instance hosting `sessionId`, asked for by this instance. */
export function remoteTicket(sessionId: string): Promise<RemoteTicket> {
  return remoteRequest('/ticket', { session: sessionId })
}

/** Starts `appId` in a channel copy here, on the instance hosting its server. */
export function remoteStart(channelId: string, appId: string): Promise<RemoteTicket> {
  return remoteRequest('/start', { channel: channelId, app: appId })
}
