/**
 * Activity sessions across instances: the `harmony:activitySession` object hosts announce and
 * players' instances read.
 *
 * A session runs on the instance holding its conversation or channel (the host). Its notice, the
 * ticket answer and the start answer carry:
 *
 *   harmony:activitySession {
 *     type        harmony:ActivitySession
 *     id          https://<host>/activities/sessions/<uuid>; the uuid is the session's on every instance
 *     v           FEDERATION_VERSION
 *     app         {id, name, builtin, version, entrySha256, minPlayers, maxPlayers}; version and
 *                 entrySha256 (hex) are a package's, null on a built-in
 *     context     direct | group | channel | voice
 *     status      active | ended
 *     startedAt, endedAt?, durationSeconds?
 *     startedBy   actor id of the starter
 *     players     actor ids of the players connected now, at most 16; playerCount all of them
 *     played      actor ids of everyone who played, at most 16; playedCount all of them
 *     relay       {url: wss://<host>/api/federation/activities/socket, versions: relay protocol versions}
 *     web         origin of the host's web build, whose /activities/index.json names its built-ins'
 *                 versions; a reader takes it only on the host's domain, a subdomain or a parent
 *                 domain of it, and reads no versions otherwise
 *   }
 *
 * A player's instance runs its own copy of the app, never the host's: a built-in of the same id and
 * manifest version, or a package with the same id and entry SHA-256.
 */

import config from '../config/index.js'
import { getSupabaseClient } from '../config/supabase.js'
import { safeFetch } from '../utils/ssrfProtection.js'
import { assetOrigin } from './frame.js'
import { PROTOCOL_VERSION } from './protocol.js'

export const HARMONY_ACTIVITY_SESSION = 'harmony:activitySession'
export const FEDERATION_VERSION = 1
export const RELAY_VERSIONS = [PROTOCOL_VERSION]
export const MAX_NAMED_PLAYERS = 16

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const APP_ID = /^[a-z][a-z0-9-]{1,39}$/
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/
const SHA256 = /^[0-9a-f]{64}$/
const CONTEXTS = new Set(['direct', 'group', 'channel', 'voice'])
const MAX_URL = 2048

export interface FederatedApp {
  id: string
  name: string
  builtin: boolean
  version: string | null
  entrySha256: string | null
  minPlayers: number
  maxPlayers: number
}

export interface ActivitySessionObject {
  type: 'harmony:ActivitySession'
  id: string
  v: number
  app: FederatedApp
  context: 'direct' | 'group' | 'channel' | 'voice'
  status: 'active' | 'ended'
  startedAt: string
  endedAt?: string
  durationSeconds?: number
  startedBy: string | null
  players: string[]
  playerCount: number
  played?: string[]
  playedCount?: number
  relay: { url: string; versions: number[] }
  web: string | null
}

/** A profile as activity_session_notice names it. */
export interface NoticeProfile {
  id?: string
  username: string | null
  federated_id: string | null
  is_local: boolean
  domain?: string | null
  inbox_url?: string | null
  shared_inbox_url?: string | null
}

/** activity_session_notice's answer. */
export interface SessionNotice {
  id: string
  context: ActivitySessionObject['context']
  status: 'active' | 'ended'
  started_at: string
  ended_at: string | null
  conversation_id: string | null
  channel_id: string | null
  server_id: string | null
  app: { id: string; name: string; builtin: boolean; version: string | null; entry_sha: string | null; min_players: number; max_players: number }
  message: { id: string; created_at: string; conversation: string | null } | null
  starter: NoticeProfile | null
  players: NoticeProfile[]
  player_count: number
  played: NoticeProfile[]
  played_count: number
  conversation: { type: 'direct' | 'group'; participants: Array<NoticeProfile & { id: string }> } | null
  channel: { name: string; server_name: string; federates: boolean } | null
}

/** What a session's notice says now; null for an unknown session. */
export async function sessionNotice(sessionId: string): Promise<SessionNotice | null> {
  const { data, error } = await getSupabaseClient().rpc('activity_session_notice', { p_session: sessionId })
  if (error) throw new Error(`activity_session_notice: ${error.message}`)
  return (data as SessionNotice | null) ?? null
}

export function hostOrigin(): string {
  return `https://${config.INSTANCE_DOMAIN}`
}

export function relayUrl(): string {
  return `wss://${config.INSTANCE_DOMAIN}/api/federation/activities/socket`
}

export function sessionUrl(sessionId: string): string {
  return `${hostOrigin()}/activities/sessions/${sessionId}`
}

/** Actor id of a profile: a remote profile's own, a local one's on this host. */
export function actorOf(profile: Pick<NoticeProfile, 'username' | 'federated_id' | 'is_local'>): string | null {
  if (!profile.is_local) return profile.federated_id ?? null
  return profile.username ? `${hostOrigin()}/users/${profile.username}` : profile.federated_id ?? null
}

function actors(profiles: NoticeProfile[]): string[] {
  return profiles.map(actorOf).filter((a): a is string => !!a).slice(0, MAX_NAMED_PLAYERS)
}

export function federatedApp(app: SessionNotice['app']): FederatedApp {
  return {
    id: app.id,
    name: app.name,
    builtin: app.builtin,
    version: app.builtin ? null : app.version,
    entrySha256: app.builtin ? null : app.entry_sha,
    minPlayers: app.min_players,
    maxPlayers: app.max_players,
  }
}

/** The object a session's notice and answers carry. */
export function activitySessionObject(notice: SessionNotice): ActivitySessionObject {
  const object: ActivitySessionObject = {
    type: 'harmony:ActivitySession',
    id: sessionUrl(notice.id),
    v: FEDERATION_VERSION,
    app: federatedApp(notice.app),
    context: notice.context,
    status: notice.status,
    startedAt: new Date(notice.started_at).toISOString(),
    startedBy: notice.starter ? actorOf(notice.starter) : null,
    players: notice.status === 'active' ? actors(notice.players) : [],
    playerCount: notice.status === 'active' ? notice.player_count : 0,
    relay: { url: relayUrl(), versions: RELAY_VERSIONS },
    web: assetOrigin(),
  }
  if (notice.status === 'ended') {
    const ended = notice.ended_at ? new Date(notice.ended_at) : new Date()
    object.endedAt = ended.toISOString()
    object.durationSeconds = Math.max(0, Math.round((ended.getTime() - new Date(notice.started_at).getTime()) / 1000))
    object.played = actors(notice.played)
    object.playedCount = notice.played_count
  }
  return object
}

/** English text of a notice, the Note's content for readers without the extension. */
export function noticeText(session: Pick<ActivitySessionObject, 'status' | 'app'>): string {
  return `${session.status === 'ended' ? 'played' : 'started'} ${session.app.name}`
}

/** https, and http outside production, as ssrfProtection fetches. */
function webProtocol(protocol: string): boolean {
  return protocol === 'https:' || (protocol === 'http:' && config.NODE_ENV !== 'production')
}

function httpsUrl(value: unknown, host?: string): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL) return null
  try {
    const url = new URL(value)
    if (!webProtocol(url.protocol)) return null
    if (host && url.host.toLowerCase() !== host) return null
    return url.href
  } catch {
    return null
  }
}

function actorList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((v) => httpsUrl(v)).filter((v): v is string => !!v).slice(0, MAX_NAMED_PLAYERS)
}

function count(value: unknown, floor: number, max: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? Math.min(Math.max(value, floor), max) : floor
}

/**
 * `value` as an ISO time; null unless Date.parse reads it and its year is 1 to 9999. Outside them
 * toISOString writes year 0000 or a signed six-digit year, which timestamptz refuses.
 */
export function isoDate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const t = Date.parse(value)
  if (Number.isNaN(t)) return null
  const iso = new Date(t).toISOString()
  return /^\d{4}-/.test(iso) && !iso.startsWith('0000') ? iso : null
}

/**
 * The first `max` code points of `value`, trimmed. A lone surrogate becomes U+FFFD: jsonb refuses
 * it, and a cut by UTF-16 units leaves one where a pair straddles the limit.
 */
function firstCodePoints(value: string, max: number): string {
  return Array.from(value.trim().slice(0, max * 2).toWellFormed()).slice(0, max).join('').trim()
}

/**
 * The session object a host sent, checked against `host` (host[:port] of the sender): its id and
 * relay socket on that host, the web origin on it or a domain it shares. Null when malformed.
 */
export function parseActivitySession(value: unknown, host: string): (ActivitySessionObject & { sessionId: string }) | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, any>
  host = host.toLowerCase()
  if (v.type !== 'harmony:ActivitySession' || v.v !== FEDERATION_VERSION) return null
  const id = httpsUrl(v.id, host)
  const sessionId = id?.match(/\/activities\/sessions\/([0-9a-f-]{36})$/i)?.[1]?.toLowerCase()
  if (!id || !sessionId || !UUID.test(sessionId)) return null
  if (typeof v.context !== 'string' || !CONTEXTS.has(v.context)) return null
  if (v.status !== 'active' && v.status !== 'ended') return null
  const startedAt = isoDate(v.startedAt)
  if (!startedAt) return null

  const a = v.app
  if (!a || typeof a !== 'object') return null
  const builtin = a.builtin === true
  const name = typeof a.name === 'string' ? firstCodePoints(a.name, 60) : ''
  const minPlayers = count(a.minPlayers, 1, 64)
  const maxPlayers = count(a.maxPlayers, 1, 64)
  if (typeof a.id !== 'string' || !APP_ID.test(a.id) || !name || minPlayers > maxPlayers) return null
  const version = typeof a.version === 'string' && VERSION.test(a.version) ? a.version : null
  const entrySha256 = typeof a.entrySha256 === 'string' && SHA256.test(a.entrySha256) ? a.entrySha256 : null
  if (!builtin && !entrySha256) return null

  const relay = v.relay
  const relayUrlValue = typeof relay?.url === 'string' && relay.url.length <= MAX_URL ? relay.url : ''
  let relayOk = false
  try {
    const url = new URL(relayUrlValue)
    relayOk = (url.protocol === 'wss:' || (url.protocol === 'ws:' && config.NODE_ENV !== 'production'))
      && url.host.toLowerCase() === host
  } catch {
    relayOk = false
  }
  const versions = Array.isArray(relay?.versions)
    ? relay.versions.filter((n: unknown) => typeof n === 'number' && Number.isInteger(n) && n > 0 && n < 1000).slice(0, 8)
    : []
  if (!relayOk || versions.length === 0) return null

  const web = typeof v.web === 'string' ? sameSiteOrigin(v.web, host) : null

  const object: ActivitySessionObject & { sessionId: string } = {
    type: 'harmony:ActivitySession',
    id,
    sessionId,
    v: FEDERATION_VERSION,
    app: { id: a.id, name, builtin, version, entrySha256, minPlayers, maxPlayers },
    context: v.context as ActivitySessionObject['context'],
    status: v.status,
    startedAt,
    startedBy: httpsUrl(v.startedBy),
    players: actorList(v.players),
    playerCount: count(v.playerCount, 0, 1000),
    relay: { url: relayUrlValue, versions },
    web,
  }
  if (object.status === 'ended') {
    object.endedAt = isoDate(v.endedAt) ?? new Date().toISOString()
    object.played = actorList(v.played)
    object.playedCount = count(v.playedCount, object.played.length, 100000)
  }
  return object
}

/** `value`'s origin when its host is `host`, a subdomain of it or a parent domain of it. */
export function sameSiteOrigin(value: string, host: string): string | null {
  try {
    const url = new URL(value)
    if (!webProtocol(url.protocol)) return null
    const hostname = url.hostname.toLowerCase()
    const target = host.split(':')[0]
    const related = hostname === target || hostname.endsWith(`.${target}`)
      || (target.endsWith(`.${hostname}`) && hostname.includes('.'))
    return related ? url.origin : null
  } catch {
    return null
  }
}

const CATALOG_TTL_MS = 10 * 60_000
const CATALOG_MAX_BYTES = 512 * 1024
const catalogCache = new Map<string, { at: number; versions: Map<string, string> | null }>()

/**
 * Versions of the built-ins the web build at `origin` offers, by id, from its
 * /activities/index.json; null when it cannot be read. Cached for 10 minutes.
 */
export async function hostBuiltinVersions(origin: string, fetchImpl = safeFetch): Promise<Map<string, string> | null> {
  const cached = catalogCache.get(origin)
  if (cached && Date.now() - cached.at < CATALOG_TTL_MS) return cached.versions
  let versions: Map<string, string> | null = null
  try {
    const res = await fetchImpl(`${origin}/activities/index.json`, {
      headers: { Accept: 'application/json' },
      timeoutMs: 6000,
      maxRedirects: 0,
      maxBodyBytes: CATALOG_MAX_BYTES,
    })
    if (res.ok) {
      const body: any = await res.json()
      if (body?.v === 1 && Array.isArray(body.apps)) {
        versions = new Map()
        for (const app of body.apps) {
          if (typeof app?.id === 'string' && APP_ID.test(app.id) && typeof app.version === 'string' && VERSION.test(app.version)) {
            versions.set(app.id, app.version)
          }
        }
      }
    }
  } catch {
    versions = null
  }
  if (catalogCache.size > 500) catalogCache.delete(catalogCache.keys().next().value!)
  catalogCache.set(origin, { at: Date.now(), versions })
  return versions
}

export function forgetHostCatalogs(): void {
  catalogCache.clear()
}
