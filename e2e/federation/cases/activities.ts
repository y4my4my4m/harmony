// Play together with players of other instances (migration 20261130100001,
// federation-backend src/activities/federationRoutes.ts, notices.ts, noticeInbound.ts).
//
// Hosted here (the private server's #general, the peer's user a member):
//   - alice's start sends the Group's Create carrying harmony:activitySession to the peer;
//   - the peer's user asks for a ticket, signed, and plays over a real socket to this relay from
//     the peer's page origin, beside alice on her access token; an access token from that origin is
//     refused; the member change goes out as an Update naming both players;
//   - with ALLOW_FEDERATED_ACTIVITIES off the next readmit removes the remote player;
//   - alice's end goes out as an Update with activity_ended;
//   - refusals: a signer that is not the actor, a session the actor cannot see.
//
// Hosted by the peer:
//   - its user's DM notice lands in the DM fx_bob holds with it, never in a conversation that does
//     not exist; fx_bob gets a ticket from the peer through this instance, signed as fx_bob; the
//     player change and the end arrive as Updates;
//   - a channel notice of its Group lands in the copy's channel; the same Note from a member does
//     not;
//   - fx_bob starts in the copy's channel through the peer and holds the session at once;
//   - a peer answering 404 is HOST_UNSUPPORTED.

import crypto from 'node:crypto'
import type http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import type { SupabaseClient } from '@supabase/supabase-js'
import { deliver } from './groupActor.ts'

const AS = 'https://www.w3.org/ns/activitystreams'

interface Captured {
  method: string
  url: string
  headers: Record<string, string>
  raw: Buffer
}

export interface ActivitiesContext {
  db: SupabaseClient
  peer: {
    base: string
    actorUrl: string
    groupUrl: string
    strangerUrl: string
    key: { privateKey: string }
    groupKey: { privateKey: string }
    strangerKey: { privateKey: string }
    captured: Captured[]
    extraGet?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean
    extraPost?: (req: http.IncomingMessage, raw: Buffer, res: http.ServerResponse) => boolean
    localPostSigner(req: http.IncomingMessage, raw: Buffer): Promise<string | null>
  }
  localUrl: string
  localServer: http.Server
  instanceDomain: string
  backendRoot: string
  ids: {
    alice: string
    aliceAuth: string
    bob: string
    bobAuth: string
    carol: string
    remote: string
    hostedServer: string
    hostedChannel: string
    remoteRef: string
    remoteChannel: string
    conversation: string
    callConversation: string
  }
  post: (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>
  signedHeaders: (url: string, body: string, privateKey: string, keyId: string) => Record<string, string>
  bearer: (authUserId: string) => string
  asUser: (authUserId: string) => SupabaseClient
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
}

async function poll<T>(find: () => Promise<T | null | undefined> | T | null | undefined, ms = 8000): Promise<T | null | undefined> {
  const until = Date.now() + ms
  for (;;) {
    const got = await find()
    if (got || Date.now() > until) return got
    await new Promise((r) => setTimeout(r, 100))
  }
}

class Player {
  readonly frames: any[] = []
  readonly closed: Promise<number>
  constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => this.frames.push(JSON.parse(data.toString())))
    this.closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)))
  }
  static async open(url: string, origin?: string): Promise<Player> {
    const ws = new WebSocket(url, origin ? { headers: { Origin: origin } } : {})
    const player = new Player(ws)
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject) })
    return player
  }
  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame))
  }
  async next(op: string, where: (f: any) => boolean = () => true): Promise<any> {
    return poll(() => {
      const i = this.frames.findIndex((f) => f.op === op && where(f))
      return i >= 0 ? this.frames.splice(i, 1)[0] : null
    }, 5000)
  }
}

export async function caseActivities(ctx: ActivitiesContext): Promise<void> {
  console.log('\nPlay together across instances -> tickets, the relay from another origin, notices both ways')
  const { db, peer, localUrl, instanceDomain, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const [{ ActivityRelay }, { supabaseRelayDeps }, { sendDueActivityNotices }, { default: config }] = await Promise.all([
    backend('activities/relay.ts'),
    backend('activities/relayDeps.ts'),
    backend('activities/notices.ts'),
    backend('config/index.ts'),
  ])
  const relay = new ActivityRelay(supabaseRelayDeps(), {
    allowedOrigins: [`https://${instanceDomain}`],
    instanceDomain,
    publicOrigin: `https://${instanceDomain}`,
    readmitMs: 400,
    syncDebounceMs: 50,
  })
  relay.attach(ctx.localServer)
  const socketUrl = `${localUrl.replace(/^http/, 'ws')}/api/federation/activities/socket`
  const peerKey = `${peer.actorUrl}#main-key`
  const peerHost = new URL(peer.base).host
  const opened: Player[] = []
  const players = async (url: string, origin?: string) => {
    const p = await Player.open(url, origin)
    opened.push(p)
    return p
  }
  const notices = (sessionId: string) => peer.captured
    .map((c) => { try { return JSON.parse(c.raw.toString('utf-8')) } catch { return null } })
    .filter((a) => a?.object?.['harmony:activitySession']?.id?.endsWith(`/activities/sessions/${sessionId}`))
  const askTicket = (body: Record<string, unknown>, key = peer.key.privateKey, keyId = peerKey) => {
    const text = JSON.stringify(body)
    const url = `${localUrl}/api/federation/activities/ticket`
    return ctx.post(url, ctx.signedHeaders(url, text, key, keyId), text)
  }
  const dueNow = (sessionId: string) => db.from('activity_session_outbox').update({ due_at: new Date().toISOString() }).eq('session_id', sessionId)

  try {
    // ---------------------------------------------------------------------------- hosted here
    const started = await ctx.asUser(ids.aliceAuth).rpc('start_activity_session', { p_app: 'drawinphone', p_channel: ids.hostedChannel })
    assert(!started.error, 'alice starts DrawinPhone in the private server\'s #general', started.error?.message)
    const sessionId = (started.data as any)?.session?.id as string
    const messageId = (started.data as any)?.session?.message_id as string
    const queued = await db.from('activity_session_outbox').select('session_id').eq('session_id', sessionId).maybeSingle()
    assert(queued.data, 'a channel with a member elsewhere queues its notice')

    await sendDueActivityNotices()
    const create = await poll(() => notices(sessionId).find((a) => a.type === 'Create'))
    assert(create, 'the peer receives the start', peer.captured.length)
    eq(create?.actor, `https://${instanceDomain}/servers/${ids.hostedServer}`, 'from the server\'s Group')
    eq(create?.object?.id, `https://${instanceDomain}/messages/${messageId}`, 'as the Note of the system row')
    eq(create?.object?.['harmony:system']?.type, 'activity_started', 'of type activity_started')
    eq(create?.object?.['harmony:activitySession']?.relay?.url, `wss://${instanceDomain}/api/federation/activities/socket`, 'naming this relay')

    const answer = await askTicket({ v: 1, actor: peer.actorUrl, session: sessionId, relay: [1] })
    eq(answer.status, 200, 'the peer\'s user gets a ticket, signed as itself')
    const ticket = JSON.parse(answer.body || '{}')
    assert(typeof ticket.ticket === 'string' && ticket.ticket.startsWith('hat1.'), 'a hat1 ticket', answer.body)
    eq(ticket.activitySession?.id, `https://${instanceDomain}/activities/sessions/${sessionId}`, 'with the session it opens')

    const forged = await askTicket({ v: 1, actor: peer.actorUrl, session: sessionId, relay: [1] }, peer.strangerKey.privateKey, `${peer.strangerUrl}#main-key`)
    eq(forged.status, 403, 'another actor\'s signature gets none')
    const unknown = await askTicket({ v: 1, actor: peer.actorUrl, session: crypto.randomUUID(), relay: [1] })
    eq(JSON.parse(unknown.body || '{}').error, 'NOT_FOUND', 'nor does a session it cannot see')
    const newer = await askTicket({ v: 1, actor: peer.actorUrl, session: sessionId, relay: [9] })
    eq(JSON.parse(newer.body || '{}').error, 'UNSUPPORTED_VERSION', 'nor a relay version this instance does not speak')

    const alice = await players(socketUrl)
    alice.send({ op: 'hello', v: 1, token: ctx.bearer(ids.aliceAuth), session: sessionId })
    const aliceWelcome = await alice.next('welcome')
    assert(aliceWelcome, 'alice plays on her access token', alice.frames)

    const remote = await players(socketUrl, peer.base)
    remote.send({ op: 'hello', v: 1, token: ticket.ticket, session: sessionId })
    const remoteWelcome = await remote.next('welcome')
    assert(remoteWelcome, 'the peer\'s user plays on its ticket from the peer\'s page origin', remote.frames)
    eq(remoteWelcome?.you?.actor, peer.actorUrl, 'named by its actor id')
    eq(remoteWelcome?.you?.instance, peerHost, 'and its instance')
    assert(await alice.next('join', (f) => f.member?.id === ids.remote), 'alice sees it join')
    remote.send({ op: 'send', data: { word: 'cat' } })
    const heard = await alice.next('message', (f) => f.from === ids.remote)
    eq(heard?.data?.word, 'cat', 'and hears what it sends')

    const stolen = await players(socketUrl, peer.base)
    stolen.send({ op: 'hello', v: 1, token: ctx.bearer(ids.aliceAuth), session: sessionId })
    eq(await stolen.closed, 4001, 'an access token from another instance\'s page is refused')

    await poll(async () => ((await db.from('activity_sessions').select('members').eq('id', sessionId).single()).data?.members ?? []).length === 2 || null)
    await dueNow(sessionId)
    await sendDueActivityNotices()
    const update = await poll(() => notices(sessionId).find((a) => a.type === 'Update' && a.object['harmony:activitySession'].players.length === 2))
    assert(update, 'the player change goes out as an Update')
    assert(update?.object?.['harmony:activitySession']?.players?.includes(peer.actorUrl), 'naming the peer\'s user')
    eq(update?.object?.id, create?.object?.id, 'of the same Note')

    config.ALLOW_FEDERATED_ACTIVITIES = false
    try {
      eq(await poll(() => remote.closed, 4000), 4001, 'with federated activities off the next readmit removes the remote player')
      assert(alice.ws.readyState === WebSocket.OPEN, 'and keeps alice')
      const off = await askTicket({ v: 1, actor: peer.actorUrl, session: sessionId, relay: [1] })
      eq(JSON.parse(off.body || '{}').error, 'FEDERATION_OFF', 'and refuses tickets')
    } finally {
      config.ALLOW_FEDERATED_ACTIVITIES = true
    }

    alice.send({ op: 'end' })
    await poll(async () => (await db.from('activity_sessions').select('status').eq('id', sessionId).single()).data?.status === 'ended' || null)
    await sendDueActivityNotices()
    const ended = await poll(() => notices(sessionId).find((a) => a.object['harmony:system']?.type === 'activity_ended'))
    assert(ended, 'alice\'s end goes out')
    eq(ended?.type, 'Update', 'as an Update')
    eq(ended?.object?.['harmony:activitySession']?.status, 'ended', 'saying ended')
    const gone = await db.from('activity_session_outbox').select('session_id').eq('session_id', sessionId).maybeSingle()
    eq(gone.data, null, 'and the session leaves the outbox')

    // ---------------------------------------------------------------------- hosted by the peer
    const peerSession = crypto.randomUUID()
    const peerMessage = crypto.randomUUID()
    const bobUrl = `https://${instanceDomain}/users/fx_bob`
    const object = (extra: Record<string, unknown> = {}) => ({
      type: 'harmony:ActivitySession', id: `${peer.base}/activities/sessions/${peerSession}`, v: 1,
      app: { id: 'drawinphone', name: 'DrawinPhone', builtin: true, version: null, entrySha256: null, minPlayers: 2, maxPlayers: 16 },
      context: 'direct', status: 'active', startedAt: new Date().toISOString(), startedBy: peer.actorUrl,
      players: [peer.actorUrl], playerCount: 1,
      relay: { url: `${peer.base.replace(/^http/, 'ws')}/api/federation/activities/socket`, versions: [1] }, web: peer.base,
      ...extra,
    })
    const dmNotice = (type: 'Create' | 'Update', session: Record<string, unknown>, to = bobUrl) => JSON.stringify({
      '@context': [AS, { harmony: 'https://mony.lol/ns#' }],
      id: `${peer.actorUrl}#activity-${crypto.randomUUID()}`, type, actor: peer.actorUrl, to: [to],
      object: {
        type: 'Note', id: `${peer.base}/messages/${peerMessage}`, attributedTo: peer.actorUrl, directMessage: true,
        content: '<p>started DrawinPhone</p>', to: [to], published: new Date().toISOString(),
        'harmony:system': { type: session.status === 'ended' ? 'activity_ended' : 'activity_started', actor: peer.actorUrl },
        'harmony:activitySession': session,
      },
    })
    const inbox = `${localUrl}/users/fx_bob/inbox`
    const carolInbox = `${localUrl}/users/fx_carol/inbox`
    const row = () => db.from('remote_activity_sessions').select('*').eq('id', peerSession).maybeSingle().then((r) => r.data)

    const carolBefore = (await db.from('conversation_participants').select('conversation_id').eq('user_id', ids.carol)).data?.length ?? 0
    eq(await deliver(ctx.post, ctx.signedHeaders, carolInbox, dmNotice('Create', object({ id: `${peer.base}/activities/sessions/${crypto.randomUUID()}` }), `https://${instanceDomain}/users/fx_carol`),
      peer.key.privateKey, peerKey) < 300, true, 'the inbox takes a notice for someone it shares no DM with')
    eq(await deliver(ctx.post, ctx.signedHeaders, inbox, dmNotice('Create', object()), peer.key.privateKey, peerKey) < 300, true,
      'and the peer\'s DM notice to fx_bob')
    const held = await poll(row)
    assert(held, 'the session is held here')
    eq(held?.conversation_id, ids.callConversation, 'in the DM fx_bob and the peer\'s user share')
    eq(held?.host_domain, peerHost, 'hosted on the peer')
    const notice = (await db.from('messages').select('is_system, conversation_id, metadata').eq('id', peerMessage).maybeSingle()).data
    eq(notice?.metadata?.type, 'activity_started', 'with its system row')
    eq(notice?.metadata?.session_id, peerSession, 'naming the session')
    const carolConversations = await db.from('conversation_participants').select('conversation_id').eq('user_id', ids.carol)
    eq((carolConversations.data ?? []).length, carolBefore, 'a notice opens no conversation')

    const listed = await ctx.asUser(ids.bobAuth).rpc('get_activity_sessions', { p_conversation: ids.callConversation })
    eq((listed.data as any[])?.[0]?.host, peerHost, 'fx_bob sees it, hosted on the peer')

    const ticketRequests: Array<{ signer: string | null; body: any; url: string }> = []
    let hostAnswer: (body: any) => { status: number; body: unknown } = () => ({ status: 404, body: {} })
    peer.extraGet = (req, res) => {
      if (req.url !== '/activities/index.json') return false
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ v: 1, apps: [{ id: 'drawinphone', version: '1.0.0' }] }))
      return true
    }
    peer.extraPost = (req, raw, res) => {
      if (req.url !== '/api/federation/activities/ticket' && req.url !== '/api/federation/activities/start') return false
      void peer.localPostSigner(req, raw).then((signer) => {
        const body = JSON.parse(raw.toString('utf-8'))
        ticketRequests.push({ signer, body, url: req.url ?? '' })
        const answer = signer === body.actor ? hostAnswer(body) : { status: 401, body: { error: 'SIGNATURE' } }
        res.writeHead(answer.status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(answer.body))
      })
      return true
    }
    const remoteTicket = async () => {
      const res = await fetch(`${localUrl}/api/federation/activities/remote/ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.bearer(ids.bobAuth)}` },
        body: JSON.stringify({ session: peerSession }),
      })
      return { status: res.status, body: await res.json().catch(() => ({})) as any }
    }

    eq((await remoteTicket()).body.error, 'HOST_UNSUPPORTED', 'a host that predates federated activities is HOST_UNSUPPORTED')
    hostAnswer = () => ({ status: 403, body: { error: 'MEMBER_TIMED_OUT' } })
    eq((await remoteTicket()).body.error, 'MEMBER_TIMED_OUT', 'the host\'s refusal reaches fx_bob as it is')
    hostAnswer = () => ({
      status: 200,
      body: { v: 1, ticket: 'hat1.peer.ticket', expiresAt: Date.now() + 600_000, activitySession: object(),
        notice: { id: `${peer.base}/messages/${peerMessage}`, published: new Date().toISOString() } },
    })
    const got = await remoteTicket()
    eq(got.status, 200, 'fx_bob gets a ticket from the peer through this instance')
    eq(ticketRequests.at(-1)?.signer, bobUrl, 'asked for signed as fx_bob')
    eq(ticketRequests.at(-1)?.body?.session, peerSession, 'for that session')
    eq(got.body.ticket, 'hat1.peer.ticket', 'answering the peer\'s ticket')
    eq(got.body.relay?.url, `${peer.base.replace(/^http/, 'ws')}/api/federation/activities/socket`, 'the peer\'s relay')
    eq(got.body.app?.version, '1.0.0', 'and the version of the built-in the peer runs')

    eq(await deliver(ctx.post, ctx.signedHeaders, inbox, dmNotice('Update', object({ players: [peer.actorUrl, bobUrl], playerCount: 2 })),
      peer.key.privateKey, peerKey) < 300, true, 'the peer sends the player change')
    const playing = await poll(async () => ((await row())?.players ?? []).length === 2 ? row() : null)
    assert(playing?.players?.includes(ids.bob) && playing?.players?.includes(ids.remote), 'naming fx_bob and the peer\'s user here', playing)

    eq(await deliver(ctx.post, ctx.signedHeaders, inbox, dmNotice('Update', object({ status: 'ended', endedAt: new Date().toISOString(),
      players: [], playerCount: 0, played: [peer.actorUrl, bobUrl], playedCount: 2 })), peer.key.privateKey, peerKey) < 300, true,
    'and the end')
    const over = await poll(async () => ((await row())?.status === 'ended' ? row() : null))
    eq(over?.status, 'ended', 'which ends the session here')
    const played = (await db.from('messages').select('metadata').eq('id', peerMessage).maybeSingle()).data
    eq(played?.metadata?.type, 'activity_ended', 'and turns its notice into played')
    eq(played?.metadata?.player_count, 2, 'by two')

    // A channel of the peer's server.
    const channelSession = crypto.randomUUID()
    const channelMessage = crypto.randomUUID()
    const channelNotice = (actor: string) => JSON.stringify({
      '@context': [AS, { harmony: 'https://mony.lol/ns#' }],
      id: `${peer.groupUrl}/activities/${channelMessage}`, type: 'Create', actor, to: [bobUrl],
      object: {
        type: 'Note', id: `${peer.base}/messages/${channelMessage}`, attributedTo: actor,
        context: `${peer.groupUrl}/channels/${ids.remoteChannel}`, content: '<p>started DrawinPhone</p>', published: new Date().toISOString(),
        'harmony:serverId': ids.remoteRef, 'harmony:system': { type: 'activity_started', actor: peer.actorUrl },
        'harmony:activitySession': object({ id: `${peer.base}/activities/sessions/${channelSession}`, context: 'channel' }),
      },
    })
    eq(await deliver(ctx.post, ctx.signedHeaders, `${localUrl}/inbox`, channelNotice(peer.actorUrl), peer.key.privateKey, peerKey) < 300, true,
      'the inbox takes a channel notice from a member')
    await new Promise((r) => setTimeout(r, 500))
    eq((await db.from('remote_activity_sessions').select('id').eq('id', channelSession).maybeSingle()).data, null,
      'which is not stored: only the Group speaks for its channel')
    eq(await deliver(ctx.post, ctx.signedHeaders, `${localUrl}/inbox`, channelNotice(peer.groupUrl), peer.groupKey.privateKey, `${peer.groupUrl}#main-key`) < 300, true,
      'the Group\'s channel notice')
    const inChannel = await poll(() => db.from('remote_activity_sessions').select('channel_id, status').eq('id', channelSession).maybeSingle().then((r) => r.data))
    eq(inChannel?.channel_id, ids.remoteChannel, 'lands in the copy\'s channel')

    // A start in the copy's channel, through the peer.
    const startedThere = crypto.randomUUID()
    const startMessage = crypto.randomUUID()
    hostAnswer = (body) => ({
      status: 200,
      body: { v: 1, ticket: 'hat1.peer.start', expiresAt: Date.now() + 600_000, existing: false,
        activitySession: object({ id: `${peer.base}/activities/sessions/${startedThere}`, context: 'channel', startedBy: body.actor, players: [] , playerCount: 0 }),
        notice: { id: `${peer.base}/messages/${startMessage}`, published: new Date().toISOString() } },
    })
    // The Group's notice above holds the channel; a newer start from the same host replaces it.
    const start = await fetch(`${localUrl}/api/federation/activities/remote/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.bearer(ids.bobAuth)}` },
      body: JSON.stringify({ channel: ids.remoteChannel, app: 'drawinphone' }),
    })
    const startBody = await start.json().catch(() => ({})) as any
    eq(start.status, 200, 'fx_bob starts DrawinPhone in the copy\'s channel through the peer')
    eq(ticketRequests.at(-1)?.url, '/api/federation/activities/start', 'asking the peer to start it')
    eq(ticketRequests.at(-1)?.body?.channel, `${peer.groupUrl}/channels/${ids.remoteChannel}`, 'in the channel by its id on the peer')
    eq(startBody.session?.id, startedThere, 'and holds the session at once')
    eq(startBody.session?.host, peerHost, 'hosted on the peer')
    const replaced = await db.from('remote_activity_sessions').select('status').eq('id', channelSession).maybeSingle()
    eq(replaced.data?.status, 'ended', 'the session the Group announced before is over')
  } finally {
    peer.extraGet = undefined
    peer.extraPost = undefined
    for (const p of opened) p.ws.terminate()
    await relay.close()
    await db.from('activity_sessions').update({ status: 'ended', ended_at: new Date().toISOString() }).eq('status', 'active')
    await db.from('remote_activity_sessions').delete().eq('host_domain', peerHost)
  }
}
