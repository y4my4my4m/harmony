/**
 * Activity sessions with players of other instances (federation.ts).
 *
 * On the host, signed by the player's actor (draft-cavage or RFC 9421; the body's actor must be
 * the signer, as POST /api/livekit/federated-token):
 *
 *   POST /ticket {v, actor, session, relay: [versions]}
 *       a ticket (tickets.ts) for the host's profile of `actor`, when activity_session_admit
 *       admits it
 *   POST /start  {v, actor, channel: <channel AP id>, app, relay}
 *       starts in a channel of a server hosted here (start_activity_session_as) and answers
 *       with a ticket; `existing` when the channel already runs a session
 *
 *   200 {v, ticket, expiresAt, activitySession, notice: {id, published}, existing?}
 *   400 {error: BAD_REQUEST | UNSUPPORTED_VERSION}   401 {error: SIGNATURE}
 *   403 {error: FEDERATION_OFF | NOT_FOUND | ENDED | a refusal of activity_join_refusal |
 *        ACTIVITY_APP_UNAVAILABLE | ACTIVITY_CONTEXT_UNSUPPORTED}
 *   429 {error: RATE_LIMITED | ACTIVITY_RATE_LIMITED}
 *
 * On the player's instance, for its signed-in account (Bearer access token):
 *
 *   POST /remote/ticket {session}       the host's ticket for a session held here
 *   POST /remote/start  {channel, app}  a start in a channel copy here, through its host
 *
 *   200 {ticket, expiresAt, host, relay: {url, versions}, app, session?, existing?}
 *   errors as the host's, plus HOST_UNSUPPORTED (the host answers 404: it predates this),
 *   HOST_UNREACHABLE and NOT_REMOTE (a session hosted here).
 */

import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import config from '../config/index.js'
import { getSupabaseClient, getSupabaseClientWithAuth } from '../config/supabase.js'
import { SignatureService } from '../activitypub/SignatureService.js'
import { BlockedInstancesCache } from '../services/BlockedInstancesCache.js'
import { federationSwitches } from '../services/FederationSwitches.js'
import { asyncHandler } from '../middleware/errorHandler.js'
import { createStrictKeyedLimit } from '../middleware/rateLimit.js'
import { bearerToken, meetsAssurance } from '../utils/sessionAssurance.js'
import { safeFetch } from '../utils/ssrfProtection.js'
import { logger } from '../utils/logger.js'
import {
  FEDERATION_VERSION,
  RELAY_VERSIONS,
  activitySessionObject,
  hostBuiltinVersions,
  hostOrigin,
  parseActivitySession,
  sessionNotice,
  type ActivitySessionObject,
  type SessionNotice,
} from './federation.js'
import { endRemoteSession, storeRemoteSession } from './remoteSessions.js'
import { TICKET_PREFIX, mintTicket } from './tickets.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_ANSWER_BYTES = 64 * 1024
const HOST_TIMEOUT_MS = 8000

/** Codes a host may answer that the player's client is shown as they are. */
const PASSED_CODES = new Set([
  'NOT_FOUND', 'ENDED', 'CANNOT_SEND', 'MEMBER_TIMED_OUT', 'NOT_IN_CALL', 'CHANNEL_TYPE',
  'ACTIVITY_APP_UNAVAILABLE', 'ACTIVITY_CONTEXT_UNSUPPORTED', 'ACTIVITY_RATE_LIMITED', 'FEDERATION_OFF',
  'UNSUPPORTED_VERSION', 'RATE_LIMITED', 'FULL',
])

/** start_activity_session's errors: the message is the code. */
const START_CODES = new Set([
  'ACTIVITY_APP_UNAVAILABLE', 'ACTIVITY_CONTEXT_UNSUPPORTED', 'ACTIVITY_RATE_LIMITED',
  'NOT_FOUND', 'CANNOT_SEND', 'MEMBER_TIMED_OUT', 'NOT_IN_CALL', 'CHANNEL_TYPE', 'SERVER_NOT_LOCAL', 'ACTIVITY_CONTEXT',
])

const actorLimit = createStrictKeyedLimit({ name: 'activity-ticket-actor', windowMs: 60_000, maxRequests: 20, message: 'RATE_LIMITED' })
const instanceLimit = createStrictKeyedLimit({ name: 'activity-ticket-instance', windowMs: 60_000, maxRequests: 600, message: 'RATE_LIMITED' })
const memberLimit = createStrictKeyedLimit({ name: 'activity-remote-member', windowMs: 60_000, maxRequests: 30, message: 'RATE_LIMITED' })

const versionsSchema = z.array(z.number().int().positive()).min(1).max(8)
const ticketBody = z.object({
  v: z.number().int(),
  actor: z.string().url().max(2048),
  session: z.string().regex(UUID),
  relay: versionsSchema,
})
const startBody = z.object({
  v: z.number().int(),
  actor: z.string().url().max(2048),
  channel: z.string().url().max(2048),
  app: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
  relay: versionsSchema,
})

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code)
  }
}

function refuse(res: Response, status: number, code: string): void {
  res.status(status).json({ error: code })
}

async function federationOn(direction: 'inbound' | 'outbound'): Promise<boolean> {
  return config.ALLOW_FEDERATED_ACTIVITIES && (await federationSwitches())[direction]
}

/* ---------------------------------------------------------------------------------------------- */
/* Host                                                                                            */
/* ---------------------------------------------------------------------------------------------- */

/**
 * The signer of `req`, when it is `actor`; throws a Refusal otherwise. The signer names the path
 * under /api/federation, which nginx and Caddy strip before this router's /activities mount.
 */
async function signedActor(req: Request, actor: string): Promise<void> {
  const signature = req.headers.signature
  if (typeof signature !== 'string' || !signature) throw new Refusal(401, 'SIGNATURE')
  const path = req.originalUrl || req.path
  const verification = await SignatureService.verifySignature(
    signature,
    req.headers as Record<string, string>,
    req.method,
    path.startsWith('/api/federation/') ? path : `/api/federation${path}`,
    (req as any).rawBody || req.body,
    req.protocol,
  )
  if (!verification.verified || !verification.actorUrl) throw new Refusal(401, 'SIGNATURE')
  if (!SignatureService.verifyActorMatch(actor, verification.actorUrl)) throw new Refusal(403, 'NOT_FOUND')
}

/** This instance's profile of a remote actor; a Refusal for an unknown, local or blocked one. */
async function remoteProfile(actor: string): Promise<string> {
  const host = new URL(actor).hostname.toLowerCase()
  if (BlockedInstancesCache.isBlocked(host)) throw new Refusal(403, 'NOT_FOUND')
  const { data, error } = await getSupabaseClient()
    .from('profiles')
    .select('id, is_local, is_suspended')
    .eq('federated_id', actor)
    .maybeSingle()
  if (error) throw new Error(`profile of ${actor}: ${error.message}`)
  if (!data?.id || data.is_local !== false || data.is_suspended === true) throw new Refusal(403, 'NOT_FOUND')
  return data.id as string
}

async function limitActor(actor: string): Promise<void> {
  const instance = new URL(actor).host.toLowerCase()
  if (!(await actorLimit.tryTake(actor)) || !(await instanceLimit.tryTake(instance))) throw new Refusal(429, 'RATE_LIMITED')
}

function noticeRef(notice: SessionNotice): { id: string; published: string } | null {
  return notice.message ? { id: `${hostOrigin()}/messages/${notice.message.id}`, published: notice.message.created_at } : null
}

async function ticketAnswer(sessionId: string, profileId: string, extra: Record<string, unknown> = {}) {
  const notice = await sessionNotice(sessionId)
  if (!notice) throw new Refusal(403, 'NOT_FOUND')
  const ticket = mintTicket(sessionId, profileId)
  return {
    v: FEDERATION_VERSION,
    ticket: ticket.token,
    expiresAt: ticket.expiresAt,
    activitySession: activitySessionObject(notice),
    notice: noticeRef(notice),
    ...extra,
  }
}

async function hostHandler(res: Response, run: () => Promise<unknown>): Promise<void> {
  try {
    if (!(await federationOn('inbound'))) throw new Refusal(403, 'FEDERATION_OFF')
    res.json(await run())
  } catch (error) {
    if (error instanceof Refusal) return refuse(res, error.status, error.code)
    throw error
  }
}

function checkVersions(v: number, relay: number[]): void {
  if (v !== FEDERATION_VERSION || !relay.some((n) => RELAY_VERSIONS.includes(n))) throw new Refusal(400, 'UNSUPPORTED_VERSION')
}

const router = Router()

router.post('/ticket', asyncHandler(async (req: Request, res: Response) => {
  await hostHandler(res, async () => {
    const body = ticketBody.safeParse(req.body)
    if (!body.success) throw new Refusal(400, 'BAD_REQUEST')
    const { v, actor, session, relay } = body.data
    await signedActor(req, actor)
    checkVersions(v, relay)
    await limitActor(actor)
    const profileId = await remoteProfile(actor)
    const { data: admission, error } = await getSupabaseClient().rpc('activity_session_admit', { p_session: session, p_profile: profileId })
    if (error) throw new Error(`activity_session_admit: ${error.message}`)
    const refusal = (admission as { refusal?: string } | null)?.refusal
    if (!admission || refusal) throw new Refusal(403, refusal ?? 'NOT_FOUND')
    return ticketAnswer(session.toLowerCase(), profileId)
  })
}))

router.post('/start', asyncHandler(async (req: Request, res: Response) => {
  await hostHandler(res, async () => {
    const body = startBody.safeParse(req.body)
    if (!body.success) throw new Refusal(400, 'BAD_REQUEST')
    const { v, actor, channel, app, relay } = body.data
    await signedActor(req, actor)
    checkVersions(v, relay)
    await limitActor(actor)
    const channelUrl = new URL(channel)
    const channelId = channelUrl.pathname.match(/\/channels\/([0-9a-f-]{36})$/i)?.[1]?.toLowerCase()
    if (channelUrl.host.toLowerCase() !== config.INSTANCE_DOMAIN.toLowerCase() || !channelId || !UUID.test(channelId)) {
      throw new Refusal(403, 'NOT_FOUND')
    }
    const profileId = await remoteProfile(actor)
    const { data, error } = await getSupabaseClient().rpc('start_activity_session_as', { p_profile: profileId, p_app: app, p_channel: channelId })
    if (error) {
      const code = error.message?.trim()
      if (code === 'ACTIVITY_RATE_LIMITED') throw new Refusal(429, code)
      if (code === 'SERVER_NOT_LOCAL' || code === 'ACTIVITY_CONTEXT') throw new Refusal(403, 'NOT_FOUND')
      if (START_CODES.has(code)) throw new Refusal(403, code)
      throw new Error(`start_activity_session_as: ${error.message}`)
    }
    const started = data as { session?: { id?: string }; existing?: boolean }
    if (!started?.session?.id) throw new Refusal(403, 'NOT_FOUND')
    return ticketAnswer(started.session.id, profileId, { existing: started.existing === true })
  })
}))

/* ---------------------------------------------------------------------------------------------- */
/* Player's instance                                                                               */
/* ---------------------------------------------------------------------------------------------- */

interface Member {
  profileId: string
  actor: string
  token: string
}

/** The signed-in local account of a Bearer access token; a Refusal otherwise. */
async function member(req: Request): Promise<Member> {
  const token = bearerToken(req.headers.authorization)
  if (!token) throw new Refusal(401, 'UNAUTHORIZED')
  const supabase = getSupabaseClient()
  const { data: { user }, error } = await supabase.auth.getUser(token)
  if (error || !user || !meetsAssurance(user, token)) throw new Refusal(401, 'UNAUTHORIZED')
  const { data: profile } = await supabase
    .from('profiles')
    .select('id, username, is_suspended')
    .eq('auth_user_id', user.id)
    .eq('is_local', true)
    .maybeSingle()
  if (!profile?.id || !profile.username || profile.is_suspended === true) throw new Refusal(401, 'UNAUTHORIZED')
  return { profileId: profile.id, actor: `${hostOrigin()}/users/${profile.username}`, token }
}

interface HostAnswer {
  ticket: string
  expiresAt: number
  session: ActivitySessionObject & { sessionId: string }
  notice: { id: string; published: string } | null
  existing: boolean
}

/**
 * POST `path` on the host at `origin` (the origin of its notices), signed as the member; the parsed
 * answer, or a Refusal.
 */
async function askHost(origin: string, path: string, body: Record<string, unknown>, signer: string): Promise<HostAnswer> {
  const host = new URL(origin).host.toLowerCase()
  const endpoint = `${origin}/api/federation/activities${path}`
  const text = JSON.stringify(body)
  let res: globalThis.Response
  try {
    const { headers } = await SignatureService.signRequest(endpoint, 'POST', text, signer)
    res = await safeFetch(endpoint, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: text,
      timeoutMs: HOST_TIMEOUT_MS,
      maxRedirects: 0,
      maxBodyBytes: MAX_ANSWER_BYTES,
    })
  } catch (error) {
    logger.warn(`Activity host ${host} unreachable: ${(error as Error).message}`)
    throw new Refusal(502, 'HOST_UNREACHABLE')
  }
  if (res.status === 404 || res.status === 405) throw new Refusal(502, 'HOST_UNSUPPORTED')
  let answer: any = null
  try {
    answer = await res.json()
  } catch {
    answer = null
  }
  if (!res.ok) {
    const code = typeof answer?.error === 'string' && PASSED_CODES.has(answer.error) ? answer.error : 'HOST_UNREACHABLE'
    throw new Refusal(res.status === 429 ? 429 : code === 'HOST_UNREACHABLE' ? 502 : res.status === 400 ? 400 : 403, code)
  }
  const session = parseActivitySession(answer?.activitySession, host)
  const ticket = typeof answer?.ticket === 'string' && answer.ticket.startsWith(TICKET_PREFIX) && answer.ticket.length <= 512 ? answer.ticket : null
  const expiresAt = typeof answer?.expiresAt === 'number' && Number.isFinite(answer.expiresAt) ? answer.expiresAt : null
  if (!session || !ticket || !expiresAt) {
    logger.warn(`Activity host ${host} answered ${path} with a malformed body`)
    throw new Refusal(502, 'HOST_UNREACHABLE')
  }
  let notice: HostAnswer['notice'] = null
  const noticeId = typeof answer?.notice?.id === 'string' ? answer.notice.id : null
  if (noticeId) {
    try {
      if (new URL(noticeId).host.toLowerCase() === host && /\/messages\/[0-9a-f-]{36}$/i.test(noticeId)) {
        notice = { id: noticeId, published: typeof answer.notice.published === 'string' ? answer.notice.published : session.startedAt }
      }
    } catch {
      notice = null
    }
  }
  return { ticket, expiresAt, session, notice, existing: answer?.existing === true }
}

/** The app a player's client runs, with the host's built-in version when its catalog says. */
async function clientApp(session: HostAnswer['session']) {
  const app = { ...session.app }
  if (app.builtin) app.version = session.web ? (await hostBuiltinVersions(session.web))?.get(app.id) ?? null : null
  return app
}

async function playerHandler(req: Request, res: Response, run: (m: Member) => Promise<unknown>): Promise<void> {
  try {
    const m = await member(req)
    if (!(await federationOn('outbound'))) throw new Refusal(403, 'FEDERATION_OFF')
    if (!(await memberLimit.tryTake(m.profileId))) throw new Refusal(429, 'RATE_LIMITED')
    res.json(await run(m))
  } catch (error) {
    if (error instanceof Refusal) return refuse(res, error.status, error.code)
    throw error
  }
}

router.post('/remote/ticket', asyncHandler(async (req: Request, res: Response) => {
  await playerHandler(req, res, async (m) => {
    const sessionId = typeof req.body?.session === 'string' && UUID.test(req.body.session) ? req.body.session.toLowerCase() : null
    if (!sessionId) throw new Refusal(400, 'BAD_REQUEST')
    const { data: view, error } = await getSupabaseClientWithAuth(m.token).rpc('get_activity_session', { p_session: sessionId })
    if (error) throw new Error(`get_activity_session: ${error.message}`)
    const row = view as { host?: string | null; status?: string; refusal?: string | null } | null
    if (!row) throw new Refusal(403, 'NOT_FOUND')
    if (!row.host) throw new Refusal(400, 'NOT_REMOTE')
    if (row.status !== 'active') throw new Refusal(403, 'ENDED')
    if (row.refusal) throw new Refusal(403, row.refusal)
    const host = row.host
    if (BlockedInstancesCache.isBlocked(host.split(':')[0])) throw new Refusal(403, 'NOT_FOUND')
    const { data: held } = await getSupabaseClient().from('remote_activity_sessions').select('ap_id').eq('id', sessionId).maybeSingle()
    const origin = held?.ap_id ? new URL(held.ap_id).origin : `https://${host}`
    let answer: HostAnswer
    try {
      answer = await askHost(origin, '/ticket', { v: FEDERATION_VERSION, actor: m.actor, session: sessionId, relay: RELAY_VERSIONS }, m.profileId)
    } catch (e) {
      if (e instanceof Refusal && (e.code === 'ENDED' || e.code === 'NOT_FOUND')) await endRemoteSession(sessionId)
      throw e
    }
    if (answer.session.sessionId !== sessionId) throw new Refusal(502, 'HOST_UNREACHABLE')
    if (answer.session.status === 'ended') {
      await endRemoteSession(sessionId)
      throw new Refusal(403, 'ENDED')
    }
    return {
      ticket: answer.ticket,
      expiresAt: answer.expiresAt,
      host,
      relay: answer.session.relay,
      app: await clientApp(answer.session),
    }
  })
}))

router.post('/remote/start', asyncHandler(async (req: Request, res: Response) => {
  await playerHandler(req, res, async (m) => {
    const channelId = typeof req.body?.channel === 'string' && UUID.test(req.body.channel) ? req.body.channel.toLowerCase() : null
    const appId = typeof req.body?.app === 'string' && /^[a-z][a-z0-9-]{1,39}$/.test(req.body.app) ? req.body.app : null
    if (!channelId || !appId) throw new Refusal(400, 'BAD_REQUEST')
    const supabase = getSupabaseClient()
    const { data: channel } = await supabase.from('channels').select('id, server_id').eq('id', channelId).maybeSingle()
    const { data: server } = channel
      ? await supabase.from('servers').select('id, ap_id, is_local_server').eq('id', channel.server_id).maybeSingle()
      : { data: null }
    if (!channel || !server || server.is_local_server !== false || typeof server.ap_id !== 'string') throw new Refusal(403, 'NOT_FOUND')
    const { data: viewable } = await supabase.rpc('can_view_channel', { p_user_id: m.profileId, p_channel_id: channelId })
    if (viewable !== true) throw new Refusal(403, 'NOT_FOUND')
    let origin: string
    try {
      origin = new URL(server.ap_id).origin
    } catch {
      throw new Refusal(403, 'NOT_FOUND')
    }
    const host = new URL(origin).host.toLowerCase()
    if (BlockedInstancesCache.isBlocked(host.split(':')[0])) throw new Refusal(403, 'NOT_FOUND')
    const channelRef = `${server.ap_id.replace(/\/+$/, '')}/channels/${channelId}`
    const answer = await askHost(origin, '/start', {
      v: FEDERATION_VERSION, actor: m.actor, channel: channelRef, app: appId, relay: RELAY_VERSIONS,
    }, m.profileId)
    if (!answer.notice || (answer.session.context !== 'channel' && answer.session.context !== 'voice')) {
      throw new Refusal(502, 'HOST_UNREACHABLE')
    }
    const messageId = answer.notice.id.match(/\/messages\/([0-9a-f-]{36})$/i)![1].toLowerCase()
    const starter = answer.session.startedBy === m.actor ? m.profileId : null
    const stored = await storeRemoteSession({
      host,
      session: answer.session,
      noticeId: answer.notice.id,
      messageId,
      createdAt: answer.notice.published,
      target: { channel_id: channelId },
      starterId: starter,
    })
    if (stored === 'conflict' || stored === 'error') throw new Refusal(502, 'HOST_UNREACHABLE')
    const { data: view } = await getSupabaseClientWithAuth(m.token).rpc('get_activity_session', { p_session: answer.session.sessionId })
    return {
      ticket: answer.ticket,
      expiresAt: answer.expiresAt,
      host,
      relay: answer.session.relay,
      app: await clientApp(answer.session),
      session: view ?? null,
      existing: answer.existing,
    }
  })
}))

export default router
