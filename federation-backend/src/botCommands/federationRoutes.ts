/**
 * Slash commands of a server's bots for members on other instances.
 *
 * On the host, signed by the member's actor (draft-cavage or RFC 9421; the body's actor must be
 * the signer, as activities/federationRoutes.ts):
 *
 *   POST /list   {v, actor, channel, thread?}
 *       the commands the member may run there (get_channel_bot_commands_as)
 *   POST /invoke {v, actor, channel, thread?, command, path, options}
 *       invoke_bot_command_as for the member. A USER option is an actor URL.
 *
 *   `channel` is the channel's URL under its Group (/servers/<s>/channels/<c>), `thread` the
 *   thread's id (its ap_id, or /threads/<id> on the instance that opened it).
 *
 *   200 {v, commands}  |  {v, id, respondInMs, expiresInMs}
 *   400 {error: BAD_REQUEST | UNSUPPORTED_VERSION | BOT_COMMAND_INVALID_OPTION[:name]}
 *   401 {error: SIGNATURE}
 *   403 {error: FEDERATION_OFF | NOT_FOUND | BOT_COMMAND_<code>}
 *   429 {error: RATE_LIMITED | BOT_COMMAND_RATE_LIMITED:<s> | BOT_COMMAND_SLOWMODE:<s>}
 *
 * On the member's instance, signed by the server's Group:
 *
 *   POST /interaction {v, actor, interaction}
 *       the state of an interaction a local account started on that server
 *       (queue/handlers/botInteractionRemoteHandler.ts), kept in remote_bot_interactions when its
 *       revision is newer than the one held. 202, or 403 {error: NOT_FOUND}.
 *
 * On the member's instance, for its signed-in account (Bearer access token), in a channel of a
 * copy:
 *
 *   POST /remote/list   {channel, thread?}                          -> {commands}
 *   POST /remote/invoke {channel, thread?, command, path, options}  -> {id, respond_in_ms, expires_in_ms}
 *
 *   The host's errors, plus HOST_UNSUPPORTED (a host before 1.9.10, or one answering 404),
 *   HOST_UNREACHABLE and NOT_REMOTE (a server hosted here, where invoke_bot_command applies).
 */

import { randomUUID } from 'node:crypto'
import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import config from '../config/index.js'
import { getSupabaseClient } from '../config/supabase.js'
import { SignatureService } from '../activitypub/SignatureService.js'
import { harmonyHostsSince } from '../activitypub/instanceSoftware.js'
import { BlockedInstancesCache } from '../services/BlockedInstancesCache.js'
import { federationSwitches } from '../services/FederationSwitches.js'
import { asyncHandler } from '../middleware/errorHandler.js'
import { createStrictKeyedLimit } from '../middleware/rateLimit.js'
import { safeFetch } from '../utils/ssrfProtection.js'
import { sameUrl } from '../utils/apOrigin.js'
import { getFullAvatarUrl } from '../utils/urlUtils.js'
import { logger } from '../utils/logger.js'
import { Refusal, hostOrigin, member, refuse, remoteProfile, signedActor, type Member } from '../utils/peerRequests.js'
import { BOT_COMMANDS_VERSION } from './protocol.js'
import { profileOfActor } from '../activitypub/interactionLine.js'

/** First Harmony version whose hosts answer /bot-commands. */
const HOSTS_SINCE = [1, 9, 10]
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HOST_TIMEOUT_MS = 8000
const MAX_ANSWER_BYTES = 256 * 1024
/** Commands a list keeps, as get_channel_bot_commands returns them. */
const MAX_COMMANDS = 200
/** A member's list of a channel, reused by its next list or invocation there. */
const LIST_TTL_MS = 60_000
const LIST_CACHE_MAX = 2000
/** Added to the host's answer deadline for the round trip of its update. */
export const REMOTE_GRACE_MS = 2000
const STATUSES = new Set(['pending', 'delivered', 'deferred', 'responding', 'responded', 'failed', 'expired'])
const ERRORS = new Set(['offline', 'bot_cannot_post', 'automod_blocked', 'thread_locked', 'failed'])
/** Codes of the host a member's client is shown as they are. */
const PASSED_CODES = new Set(['NOT_FOUND', 'FEDERATION_OFF', 'RATE_LIMITED', 'UNSUPPORTED_VERSION'])
const BOT_CODE = /^BOT_COMMAND_[A-Z_]{2,40}(:[^\s]{1,64})?$/

const actorLimit = createStrictKeyedLimit({ name: 'bot-commands-actor', windowMs: 60_000, maxRequests: 60, message: 'RATE_LIMITED' })
const instanceLimit = createStrictKeyedLimit({ name: 'bot-commands-instance', windowMs: 60_000, maxRequests: 1200, message: 'RATE_LIMITED' })
const memberLimit = createStrictKeyedLimit({ name: 'bot-commands-member', windowMs: 60_000, maxRequests: 60, message: 'RATE_LIMITED' })

const pathSchema = z.array(z.string().min(1).max(32)).max(2)
const optionsSchema = z.record(z.string().min(1).max(32), z.union([z.string().max(6000), z.number(), z.boolean()]))
  .refine((o) => Object.keys(o).length <= 25)
const listBody = z.object({
  v: z.number().int(),
  actor: z.string().url().max(2048),
  channel: z.string().url().max(2048),
  thread: z.string().url().max(2048).nullish(),
})
const invokeBody = listBody.extend({
  command: z.string().regex(UUID),
  path: pathSchema,
  options: optionsSchema,
})
const remoteListBody = z.object({
  channel: z.string().regex(UUID),
  thread: z.string().regex(UUID).nullish(),
})
const remoteInvokeBody = remoteListBody.extend({
  command: z.string().regex(UUID),
  path: pathSchema,
  options: optionsSchema,
})

export interface RemoteCommand {
  id: string
  name: string
  description: string
  options: unknown[]
  bot: { id: string; username: string; display_name: string | null; avatar_url: string | null }
}

/** The status of a refused invocation: rate limits 429, a bad option 400, anything else 403. */
function botCodeStatus(code: string): number {
  if (/^BOT_COMMAND_(RATE_LIMITED|SLOWMODE)\b/.test(code)) return 429
  if (code.startsWith('BOT_COMMAND_INVALID_OPTION')) return 400
  return 403
}

/** The options of the subcommand `path` names, or of the command itself. */
export function leafOptions(options: unknown, path: string[]): any[] {
  let level: any[] = Array.isArray(options) ? options : []
  for (const name of path) {
    const next = level.find((o: any) => o && (o.type === 1 || o.type === 2) && o.name === name)
    if (!next) return []
    level = Array.isArray(next.options) ? next.options : []
  }
  return level
}

/* ---------------------------------------------------------------------------------------------- */
/* Host                                                                                            */
/* ---------------------------------------------------------------------------------------------- */

async function hostHandler(res: Response, run: () => Promise<unknown>): Promise<void> {
  try {
    if (!(await federationSwitches()).inbound) throw new Refusal(403, 'FEDERATION_OFF')
    res.json(await run())
  } catch (error) {
    if (error instanceof Refusal) return refuse(res, error.status, error.code)
    throw error
  }
}

async function limitActor(actor: string): Promise<void> {
  const instance = new URL(actor).host.toLowerCase()
  if (!(await actorLimit.tryTake(actor)) || !(await instanceLimit.tryTake(instance))) throw new Refusal(429, 'RATE_LIMITED')
}

/** The id of a channel of a server hosted here, from its URL under the Group. */
function localChannelId(ref: string): string {
  const url = new URL(ref)
  const id = url.pathname.match(/^\/servers\/[0-9a-f-]{36}\/channels\/([0-9a-f-]{36})$/i)?.[1]?.toLowerCase()
  if (url.host.toLowerCase() !== config.INSTANCE_DOMAIN.toLowerCase() || !id || !UUID.test(id)) throw new Refusal(403, 'NOT_FOUND')
  return id
}

/** The id here of a thread of `channelId`, from its AP id. */
async function localThreadId(ref: string, channelId: string): Promise<string> {
  const url = new URL(ref)
  const own = url.host.toLowerCase() === config.INSTANCE_DOMAIN.toLowerCase()
    ? url.pathname.match(/^\/threads\/([0-9a-f-]{36})$/i)?.[1]?.toLowerCase()
    : undefined
  const query = getSupabaseClient().from('threads').select('id, channel_id')
  const { data } = own && UUID.test(own) ? await query.eq('id', own).maybeSingle() : await query.eq('ap_id', ref).maybeSingle()
  if (!data?.id || data.channel_id !== channelId) throw new Refusal(403, 'NOT_FOUND')
  return data.id as string
}

const router = Router()

router.post('/list', asyncHandler(async (req: Request, res: Response) => {
  await hostHandler(res, async () => {
    const body = listBody.safeParse(req.body)
    if (!body.success) throw new Refusal(400, 'BAD_REQUEST')
    const { v, actor, channel, thread } = body.data
    await signedActor(req, actor)
    if (v !== BOT_COMMANDS_VERSION) throw new Refusal(400, 'UNSUPPORTED_VERSION')
    await limitActor(actor)
    const profileId = await remoteProfile(actor)
    const channelId = localChannelId(channel)
    const threadId = thread ? await localThreadId(thread, channelId) : null
    const { data, error } = await getSupabaseClient().rpc('get_channel_bot_commands_as', {
      p_profile_id: profileId, p_channel_id: channelId, p_thread_id: threadId,
    })
    if (error) throw new Error(`get_channel_bot_commands_as: ${error.message}`)
    const commands = (Array.isArray(data) ? data : []).map((c: any) => ({
      ...c,
      bot: { ...c.bot, avatar_url: getFullAvatarUrl(c.bot?.avatar_url) },
    }))
    return { v: BOT_COMMANDS_VERSION, commands }
  })
}))

router.post('/invoke', asyncHandler(async (req: Request, res: Response) => {
  await hostHandler(res, async () => {
    const body = invokeBody.safeParse(req.body)
    if (!body.success) throw new Refusal(400, 'BAD_REQUEST')
    const { v, actor, channel, thread, command, path, options } = body.data
    await signedActor(req, actor)
    if (v !== BOT_COMMANDS_VERSION) throw new Refusal(400, 'UNSUPPORTED_VERSION')
    await limitActor(actor)
    const profileId = await remoteProfile(actor)
    const channelId = localChannelId(channel)
    const threadId = thread ? await localThreadId(thread, channelId) : null

    // A USER option names an actor; invoke_bot_command_as reads the profile here.
    const supabase = getSupabaseClient()
    const { data: stored } = await supabase.from('bot_commands').select('options').eq('id', command).maybeSingle()
    const values: Record<string, string | number | boolean> = { ...options }
    for (const option of leafOptions(stored?.options, path)) {
      if (option?.type !== 6 || values[option.name] === undefined) continue
      const named = typeof values[option.name] === 'string' ? await profileOfActor(values[option.name] as string) : null
      if (!named) throw new Refusal(400, `BOT_COMMAND_INVALID_OPTION:${option.name}`)
      values[option.name] = named
    }

    const { data, error } = await supabase.rpc('invoke_bot_command_as', {
      p_profile_id: profileId, p_channel_id: channelId, p_thread_id: threadId,
      p_command_id: command, p_path: path, p_options: values,
    })
    if (error) {
      const code = error.message?.trim() ?? ''
      if (BOT_CODE.test(code)) throw new Refusal(botCodeStatus(code), code)
      throw new Error(`invoke_bot_command_as: ${error.message}`)
    }
    const answer = data as { id?: string; respond_in_ms?: number; expires_in_ms?: number } | null
    if (!answer?.id) throw new Error('invoke_bot_command_as answered no id')
    return { v: BOT_COMMANDS_VERSION, id: answer.id, respondInMs: answer.respond_in_ms ?? 0, expiresInMs: answer.expires_in_ms ?? 0 }
  })
}))

/* ---------------------------------------------------------------------------------------------- */
/* Member's instance                                                                               */
/* ---------------------------------------------------------------------------------------------- */

interface CopyChannel {
  serverId: string
  channelId: string
  threadId: string | null
  origin: string
  host: string
  channelRef: string
  threadRef: string | null
}

/** A channel of a copy the member may view, with its host and its references there. */
async function copyChannel(m: Member, channelId: string, threadId: string | null): Promise<CopyChannel> {
  const supabase = getSupabaseClient()
  const { data: channel } = await supabase.from('channels').select('id, server_id').eq('id', channelId).maybeSingle()
  const { data: server } = channel
    ? await supabase.from('servers').select('id, ap_id, is_local_server').eq('id', channel.server_id).maybeSingle()
    : { data: null }
  if (!channel || !server) throw new Refusal(403, 'NOT_FOUND')
  if (server.is_local_server !== false) throw new Refusal(400, 'NOT_REMOTE')
  if (typeof server.ap_id !== 'string') throw new Refusal(403, 'NOT_FOUND')
  const { data: viewable } = await supabase.rpc('can_view_channel', { p_user_id: m.profileId, p_channel_id: channelId })
  if (viewable !== true) throw new Refusal(403, 'NOT_FOUND')
  let origin: string
  try {
    origin = new URL(server.ap_id).origin
  } catch {
    throw new Refusal(403, 'NOT_FOUND')
  }
  const host = new URL(origin).host.toLowerCase()
  if (BlockedInstancesCache.isBlocked(new URL(origin).hostname.toLowerCase())) throw new Refusal(403, 'NOT_FOUND')

  let threadRef: string | null = null
  if (threadId) {
    const { data: thread } = await supabase.from('threads').select('id, channel_id, ap_id').eq('id', threadId).maybeSingle()
    if (!thread || thread.channel_id !== channelId) throw new Refusal(403, 'NOT_FOUND')
    threadRef = typeof thread.ap_id === 'string' && /^https?:\/\//i.test(thread.ap_id) ? thread.ap_id : `${hostOrigin()}/threads/${thread.id}`
  }
  return {
    serverId: server.id, channelId, threadId, origin, host,
    channelRef: `${server.ap_id.replace(/\/+$/, '')}/channels/${channelId}`,
    threadRef,
  }
}

async function hostSupported(origin: string): Promise<void> {
  const hostname = new URL(origin).hostname.toLowerCase()
  const host = new URL(origin).host.toLowerCase()
  const since = await harmonyHostsSince([host], HOSTS_SINCE)
  if (!since.has(host) && !since.has(hostname)) throw new Refusal(502, 'HOST_UNSUPPORTED')
}

/** POST `path` of the host's /bot-commands, signed as the member; the parsed answer, or a Refusal. */
async function askHost(origin: string, path: string, body: Record<string, unknown>, signer: string): Promise<any> {
  const host = new URL(origin).host.toLowerCase()
  const endpoint = `${origin}/api/federation/bot-commands${path}`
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
    logger.warn(`Bot command host ${host} unreachable: ${(error as Error).message}`)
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
    const code = typeof answer?.error === 'string' && (PASSED_CODES.has(answer.error) || BOT_CODE.test(answer.error))
      ? answer.error
      : 'HOST_UNREACHABLE'
    if (code === 'HOST_UNREACHABLE') throw new Refusal(502, code)
    throw new Refusal(res.status === 429 ? 429 : res.status === 400 ? 400 : 403, code)
  }
  return answer
}

const httpsUrl = (value: unknown): string | null =>
  typeof value === 'string' && value.length <= 2048 && /^https?:\/\//i.test(value) ? value : null
const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length >= 1 && value.length <= max ? value : null

/** The host's commands, each checked for the fields the command bar reads. */
export function parseCommands(raw: unknown): RemoteCommand[] {
  if (!Array.isArray(raw)) return []
  const out: RemoteCommand[] = []
  for (const c of raw.slice(0, MAX_COMMANDS)) {
    const id = typeof c?.id === 'string' && UUID.test(c.id) ? c.id.toLowerCase() : null
    const name = text(c?.name, 32)
    const botId = typeof c?.bot?.id === 'string' && UUID.test(c.bot.id) ? c.bot.id.toLowerCase() : null
    const username = text(c?.bot?.username, 64)
    if (!id || !name || !botId || !username || !Array.isArray(c?.options) || JSON.stringify(c.options).length > 32_768) continue
    out.push({
      id,
      name,
      description: typeof c.description === 'string' ? c.description.slice(0, 100) : '',
      options: c.options,
      bot: { id: botId, username, display_name: text(c.bot.display_name, 64), avatar_url: httpsUrl(c.bot.avatar_url) },
    })
  }
  return out
}

const lists = new Map<string, { at: number; commands: RemoteCommand[] }>()

async function listOf(m: Member, copy: CopyChannel, fresh: boolean): Promise<RemoteCommand[]> {
  const key = `${m.profileId}|${copy.channelId}|${copy.threadId ?? ''}`
  const held = lists.get(key)
  if (!fresh && held && Date.now() - held.at < LIST_TTL_MS) return held.commands
  await hostSupported(copy.origin)
  const answer = await askHost(copy.origin, '/list', {
    v: BOT_COMMANDS_VERSION, actor: m.actor, channel: copy.channelRef, ...(copy.threadRef ? { thread: copy.threadRef } : {}),
  }, m.profileId)
  const commands = parseCommands(answer?.commands)
  lists.delete(key)
  lists.set(key, { at: Date.now(), commands })
  while (lists.size > LIST_CACHE_MAX) lists.delete(lists.keys().next().value as string)
  return commands
}

/** Clears the held lists, for tests. */
export function clearRemoteCommandLists(): void {
  lists.clear()
}

/** The actor URL of a profile: this instance's /users/<name>, or a remote profile's own id. */
async function actorOfProfile(profileId: string): Promise<string | null> {
  const { data } = await getSupabaseClient()
    .from('profiles').select('username, is_local, federated_id').eq('id', profileId).maybeSingle()
  if (!data) return null
  if (data.is_local) return data.username ? `${hostOrigin()}/users/${data.username}` : null
  return typeof data.federated_id === 'string' ? data.federated_id : null
}

async function memberHandler(req: Request, res: Response, run: (m: Member) => Promise<unknown>): Promise<void> {
  try {
    const m = await member(req)
    if (!(await federationSwitches()).outbound) throw new Refusal(403, 'FEDERATION_OFF')
    if (!(await memberLimit.tryTake(m.profileId))) throw new Refusal(429, 'RATE_LIMITED')
    res.json(await run(m))
  } catch (error) {
    if (error instanceof Refusal) return refuse(res, error.status, error.code)
    throw error
  }
}

router.post('/remote/list', asyncHandler(async (req: Request, res: Response) => {
  await memberHandler(req, res, async (m) => {
    const body = remoteListBody.safeParse(req.body)
    if (!body.success) throw new Refusal(400, 'BAD_REQUEST')
    const copy = await copyChannel(m, body.data.channel.toLowerCase(), body.data.thread?.toLowerCase() ?? null)
    return { commands: await listOf(m, copy, true) }
  })
}))

router.post('/remote/invoke', asyncHandler(async (req: Request, res: Response) => {
  await memberHandler(req, res, async (m) => {
    const body = remoteInvokeBody.safeParse(req.body)
    if (!body.success) throw new Refusal(400, 'BAD_REQUEST')
    const { command, path, options } = body.data
    const copy = await copyChannel(m, body.data.channel.toLowerCase(), body.data.thread?.toLowerCase() ?? null)
    const listed = (await listOf(m, copy, false)).find((c) => c.id === command.toLowerCase())
      ?? (await listOf(m, copy, true)).find((c) => c.id === command.toLowerCase())
    if (!listed) throw new Refusal(403, 'BOT_COMMAND_UNAVAILABLE')

    // A USER option is a profile here; the host reads its actor.
    const values: Record<string, string | number | boolean> = { ...options }
    for (const option of leafOptions(listed.options, path)) {
      if (option?.type !== 6 || values[option.name] === undefined) continue
      const value = values[option.name]
      const actor = typeof value === 'string' && UUID.test(value) ? await actorOfProfile(value) : null
      if (!actor) throw new Refusal(400, `BOT_COMMAND_INVALID_OPTION:${option.name}`)
      values[option.name] = actor
    }

    const answer = await askHost(copy.origin, '/invoke', {
      v: BOT_COMMANDS_VERSION, actor: m.actor, channel: copy.channelRef,
      ...(copy.threadRef ? { thread: copy.threadRef } : {}),
      command: listed.id, path, options: values,
    }, m.profileId)
    const id = typeof answer?.id === 'string' && UUID.test(answer.id) ? answer.id.toLowerCase() : null
    const respondInMs = Number.isFinite(answer?.respondInMs) ? Math.max(0, Math.min(answer.respondInMs, 60_000)) : null
    const expiresInMs = Number.isFinite(answer?.expiresInMs) ? Math.max(0, Math.min(answer.expiresInMs, 3_600_000)) : null
    if (!id || respondInMs === null || expiresInMs === null) throw new Refusal(502, 'HOST_UNREACHABLE')

    const now = Date.now()
    const { error } = await getSupabaseClient().from('remote_bot_interactions').insert({
      id,
      host: copy.host,
      server_id: copy.serverId,
      channel_id: copy.channelId,
      thread_id: copy.threadId,
      user_id: m.profileId,
      bot: listed.bot,
      command_name: [listed.name, ...path].join(' '),
      respond_by: new Date(now + respondInMs + REMOTE_GRACE_MS).toISOString(),
      expires_at: new Date(now + expiresInMs).toISOString(),
    })
    if (error) {
      logger.warn(`Remote interaction ${id} from ${copy.host} not stored: ${error.message}`)
      throw new Refusal(502, 'HOST_UNREACHABLE')
    }
    return { id, respond_in_ms: respondInMs + REMOTE_GRACE_MS, expires_in_ms: expiresInMs }
  })
}))

/** The local message id of a reply's AP id on the host: copies keep the host's message ids. */
function messageIdOf(ref: unknown, host: string): string | null {
  if (typeof ref !== 'string') return null
  try {
    const url = new URL(ref)
    const id = url.pathname.match(/\/messages\/([0-9a-f-]{36})$/i)?.[1]?.toLowerCase()
    return url.host.toLowerCase() === host && id && UUID.test(id) ? id : null
  } catch {
    return null
  }
}

router.post('/interaction', asyncHandler(async (req: Request, res: Response) => {
  const signature = req.headers.signature
  if (typeof signature !== 'string' || !signature) return refuse(res, 401, 'SIGNATURE')
  const path = req.originalUrl || req.path
  const verification = await SignatureService.verifySignature(
    signature,
    req.headers as Record<string, string>,
    req.method,
    path.startsWith('/api/federation/') ? path : `/api/federation${path}`,
    (req as any).rawBody || req.body,
    req.protocol,
  )
  if (!verification.verified || !verification.actorUrl) return refuse(res, 401, 'SIGNATURE')
  if (typeof req.body?.actor !== 'string' || !SignatureService.verifyActorMatch(req.body.actor, verification.actorUrl)) {
    return refuse(res, 403, 'NOT_FOUND')
  }

  const it = req.body?.interaction
  const id = typeof it?.id === 'string' && UUID.test(it.id) ? it.id.toLowerCase() : null
  if (req.body?.v !== BOT_COMMANDS_VERSION || !id) return refuse(res, 400, 'BAD_REQUEST')

  const supabase = getSupabaseClient()
  const { data: row } = await supabase
    .from('remote_bot_interactions')
    .select('id, host, revision, channel_id, server:servers!remote_bot_interactions_server_id_fkey(ap_id)')
    .eq('id', id)
    .maybeSingle()
  const group = (row as any)?.server?.ap_id
  if (!row || typeof group !== 'string' || !sameUrl(group, verification.actorUrl)) return refuse(res, 403, 'NOT_FOUND')

  const revision = Number(it.revision)
  if (!Number.isSafeInteger(revision) || revision <= Number(row.revision)) {
    res.status(202).json({ message: 'Already held' })
    return
  }
  const status = STATUSES.has(it.status) ? it.status : null
  const error = it.error === null || it.error === undefined ? null : ERRORS.has(it.error) ? it.error : 'failed'
  if (!status) return refuse(res, 400, 'BAD_REQUEST')

  // Loaded on use: ActivityProcessor imports most of the backend.
  const { ActivityProcessor } = await import('../activitypub/ActivityProcessor.js')
  const replies = []
  for (const reply of Array.isArray(it.replies) ? it.replies.slice(0, 11) : []) {
    if (!Array.isArray(reply?.content) || JSON.stringify(reply.content).length > 65_536) continue
    const content = await (ActivityProcessor as any).channelMessageContent({ 'harmony:rawContent': reply.content }, group, true)
    replies.push({
      id: typeof reply.id === 'string' && UUID.test(reply.id) ? reply.id : randomUUID(),
      content,
      created_at: typeof reply.created_at === 'string' ? reply.created_at : new Date().toISOString(),
      ...(typeof reply.edited_at === 'string' ? { edited_at: reply.edited_at } : {}),
    })
  }

  const { error: updateError } = await supabase
    .from('remote_bot_interactions')
    .update({
      status,
      error,
      ephemeral: it.ephemeral === true,
      response_message_id: messageIdOf(it.response, row.host),
      replies,
      revision,
    })
    .eq('id', id)
    .lt('revision', revision)
  if (updateError) {
    logger.warn(`Remote interaction ${id} not updated: ${updateError.message}`)
    return refuse(res, 500, 'NOT_STORED')
  }
  res.status(202).json({ message: 'Interaction updated' })
}))

export default router
