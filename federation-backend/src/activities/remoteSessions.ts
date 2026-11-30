/**
 * Sessions other instances host, as this instance holds them: remote_activity_sessions rows and
 * their system rows (receive_remote_activity_notice in
 * db_schema/migrations/20261130100001_federated_activities.sql).
 */

import config from '../config/index.js'
import { getSupabaseClient } from '../config/supabase.js'
import { logger } from '../utils/logger.js'
import type { ActivitySessionObject } from './federation.js'

const PROFILE_LOOKUP_CHUNK = 50

export type StoreOutcome = 'stored' | 'ended' | 'conflict' | 'error'

export interface RemoteSessionInput {
  /** host[:port] of the instance hosting the session. */
  host: string
  session: ActivitySessionObject & { sessionId: string }
  /** Id of the notice Note: https://<host>/messages/<message uuid>. */
  noticeId: string
  messageId: string
  createdAt?: string
  target: { conversation_id: string } | { channel_id: string }
  starterId: string | null
}

/**
 * This instance's profiles of `actors`, in order, unknown ones left out: a local account by its
 * actor URL here, a remote one by federated_id.
 */
export async function profileIdsOfActors(actors: string[]): Promise<string[]> {
  if (actors.length === 0) return []
  const supabase = getSupabaseClient()
  const ownPrefix = `https://${config.INSTANCE_DOMAIN}/users/`
  const byActor = new Map<string, string>()
  const local = actors.filter((a) => a.startsWith(ownPrefix)).map((a) => a.slice(ownPrefix.length)).filter((n) => /^[A-Za-z0-9_.-]{1,64}$/.test(n))
  if (local.length > 0) {
    const { data } = await supabase.from('profiles').select('id, username').eq('is_local', true).in('username', local)
    for (const p of data ?? []) byActor.set(`${ownPrefix}${p.username}`, p.id)
  }
  const remote = actors.filter((a) => !a.startsWith(ownPrefix))
  for (let i = 0; i < remote.length; i += PROFILE_LOOKUP_CHUNK) {
    const { data } = await supabase.from('profiles').select('id, federated_id').in('federated_id', remote.slice(i, i + PROFILE_LOOKUP_CHUNK))
    for (const p of data ?? []) if (p.federated_id) byActor.set(p.federated_id, p.id)
  }
  return [...new Set(actors.map((a) => byActor.get(a)).filter((id): id is string => !!id))]
}

export async function storeRemoteSession(input: RemoteSessionInput): Promise<StoreOutcome> {
  const { session } = input
  const [players, played] = await Promise.all([
    profileIdsOfActors(session.players),
    profileIdsOfActors(session.played ?? []),
  ])
  const notice = {
    session: session.sessionId,
    message: input.messageId,
    ap_id: input.noticeId,
    host: input.host.toLowerCase(),
    context: session.context,
    ...input.target,
    started_by: input.starterId,
    status: session.status,
    app: {
      id: session.app.id,
      name: session.app.name,
      builtin: session.app.builtin,
      version: session.app.version,
      entry_sha: session.app.entrySha256,
      min_players: session.app.minPlayers,
      max_players: session.app.maxPlayers,
    },
    players,
    player_count: session.playerCount,
    played,
    played_count: session.playedCount ?? played.length,
    started_at: session.startedAt,
    ended_at: session.endedAt ?? null,
    relay_url: session.relay.url,
    relay_versions: session.relay.versions,
    created_at: input.createdAt ?? session.startedAt,
  }
  const { data, error } = await getSupabaseClient().rpc('receive_remote_activity_notice', { p_notice: notice })
  if (error) {
    logger.error(`receive_remote_activity_notice ${session.id}: ${error.message}`)
    return 'error'
  }
  return (data as StoreOutcome) ?? 'error'
}

/** Ends the row of a session its host answered as ended or unknown. */
export async function endRemoteSession(sessionId: string): Promise<void> {
  const { error } = await getSupabaseClient().rpc('remote_activity_session_end', { p_session: sessionId, p_ended_at: new Date().toISOString() })
  if (error) logger.warn(`remote_activity_session_end ${sessionId}: ${error.message}`)
}
