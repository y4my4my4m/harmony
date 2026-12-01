import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import supertest from 'supertest'

// POST /activities/ticket and /start on the host, /remote/ticket and /remote/start on the player's
// instance (federationRoutes.ts).

const cfg = vi.hoisted(() => ({
  INSTANCE_DOMAIN: 'host.test', APP_URL: 'https://host.test', NODE_ENV: 'test', CORS_ORIGIN: '',
  ALLOW_FEDERATED_ACTIVITIES: true, SUPABASE_SERVICE_ROLE_KEY: 'service-key',
}))
vi.mock('../../config/index.js', () => ({ default: cfg, config: cfg }))
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const state = vi.hoisted(() => ({
  signer: 'https://peer.test/users/zed' as string | null,
  blocked: new Set<string>(),
  switches: { inbound: true, outbound: true },
  takes: new Map<string, number>(),
  limit: 1000,
  rpc: {} as Record<string, (args: any) => { data: unknown; error: { message: string } | null }>,
  profiles: new Map<string, any>(),
  userRpc: {} as Record<string, (args: any) => { data: unknown; error: { message: string } | null }>,
  user: { id: 'auth-bob' } as { id: string } | null,
  hostAnswer: (_url: string, _body: any): Response => new Response('{}', { status: 500 }),
  fetched: [] as Array<{ url: string; body: any }>,
  stored: [] as any[],
  ended: [] as string[],
}))

vi.mock('../../activitypub/SignatureService.js', () => ({
  SignatureService: {
    verifySignature: vi.fn(async () => (state.signer ? { verified: true, actorUrl: state.signer } : { verified: false, error: 'bad' })),
    verifyActorMatch: (a: string, b: string) => a === b,
    signRequest: vi.fn(async () => ({ headers: { Signature: 'sig' } })),
  },
}))
vi.mock('../../services/BlockedInstancesCache.js', () => ({ BlockedInstancesCache: { isBlocked: (d: string) => state.blocked.has(d) } }))
vi.mock('../../services/FederationSwitches.js', () => ({ federationSwitches: async () => state.switches }))
vi.mock('../../middleware/rateLimit.js', () => ({
  createStrictKeyedLimit: ({ name }: { name: string }) => ({
    async tryTake(key: string) {
      const k = `${name}:${key}`
      state.takes.set(k, (state.takes.get(k) ?? 0) + 1)
      return state.takes.get(k)! <= state.limit
    },
  }),
}))
vi.mock('../../utils/sessionAssurance.js', () => ({
  bearerToken: (h?: string) => (h?.startsWith('Bearer ') ? h.slice(7) : null),
  meetsAssurance: () => true,
}))
vi.mock('../../utils/ssrfProtection.js', () => ({
  safeFetch: vi.fn(async (url: string, init: any) => {
    state.fetched.push({ url, body: init?.body ? JSON.parse(init.body) : null })
    if (url.endsWith('/activities/index.json')) return new Response(JSON.stringify({ v: 1, apps: [{ id: 'drawinphone', version: '1.0.0' }] }))
    return state.hostAnswer(url, init?.body ? JSON.parse(init.body) : null)
  }),
}))
vi.mock('../remoteSessions.js', () => ({
  storeRemoteSession: vi.fn(async (input: any) => { state.stored.push(input); return 'stored' }),
  endRemoteSession: vi.fn(async (id: string) => { state.ended.push(id) }),
}))

function table(name: string) {
  const filters: Record<string, unknown> = {}
  const chain: any = {
    select: () => chain,
    eq: (col: string, value: unknown) => { filters[col] = value; return chain },
    maybeSingle: async () => {
      if (name === 'profiles' && filters.federated_id) return { data: state.profiles.get(String(filters.federated_id)) ?? null, error: null }
      if (name === 'profiles' && filters.auth_user_id) return { data: { id: 'p-bob', username: 'bob', is_suspended: false }, error: null }
      if (name === 'remote_activity_sessions') return { data: { ap_id: `https://peer.test/messages/${MESSAGE}` }, error: null }
      if (name === 'channels') return { data: { id: COPY_CHANNEL, server_id: COPY_SERVER }, error: null }
      if (name === 'servers') return { data: { id: COPY_SERVER, ap_id: `https://peer.test/servers/${COPY_SERVER}`, is_local_server: false }, error: null }
      return { data: null, error: null }
    },
  }
  return chain
}

const rpc = async (fn: string, args: any) => state.rpc[fn]?.(args) ?? { data: null, error: { message: `no ${fn}` } }
vi.mock('../../config/supabase.js', () => ({
  getSupabaseClient: () => ({
    from: table,
    rpc,
    auth: { getUser: async () => ({ data: { user: state.user }, error: state.user ? null : { status: 401 } }) },
  }),
  getSupabaseClientWithAuth: () => ({ rpc: async (fn: string, args: any) => state.userRpc[fn]?.(args) ?? { data: null, error: null } }),
}))

const { default: router } = await import('../federationRoutes.js')
const { verifyTicket } = await import('../tickets.js')

const SESSION = 'dddddddd-0000-4000-8000-000000000001'
const MESSAGE = 'aaaaaaaa-0000-4000-8000-000000000001'
const CHANNEL = 'cccccccc-0000-4000-8000-000000000001'
const SERVER = 'bbbbbbbb-0000-4000-8000-000000000001'
const COPY_SERVER = 'bbbbbbbb-0000-4000-8000-000000000002'
const COPY_CHANNEL = 'cccccccc-0000-4000-8000-000000000002'
const ZED = 'https://peer.test/users/zed'
const ZED_ID = '99999999-0000-4000-8000-000000000001'

const app = express()
app.use(express.json())
app.use('/activities', router)
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(500).json({ error: err.message }))

function notice(status = 'active') {
  return {
    id: SESSION, context: 'channel', status, started_at: '2026-12-01T10:00:00Z', ended_at: status === 'ended' ? '2026-12-01T10:05:00Z' : null,
    conversation_id: null, channel_id: CHANNEL, server_id: SERVER,
    app: { id: 'drawinphone', name: 'DrawinPhone', builtin: true, version: null, entry_sha: null, min_players: 2, max_players: 16 },
    message: { id: MESSAGE, created_at: '2026-12-01T10:00:00Z', conversation: null },
    starter: { username: 'alice', federated_id: null, is_local: true },
    players: [], player_count: 0, played: [], played_count: 0, conversation: null,
    channel: { name: 'games', server_name: 'Fun', federates: true },
  }
}

/** A peer host's session object, as /ticket answers it. */
function peerSession(context = 'direct', status = 'active') {
  return {
    type: 'harmony:ActivitySession', id: `https://peer.test/activities/sessions/${SESSION}`, v: 1,
    app: { id: 'drawinphone', name: 'DrawinPhone', builtin: true, version: null, entrySha256: null, minPlayers: 2, maxPlayers: 16 },
    context, status, startedAt: '2026-12-01T10:00:00Z', startedBy: 'https://host.test/users/bob', players: [], playerCount: 0,
    relay: { url: 'wss://peer.test/api/federation/activities/socket', versions: [1] }, web: 'https://peer.test',
  }
}

const ticketBody = (extra: Record<string, unknown> = {}) => ({ v: 1, actor: ZED, session: SESSION, relay: [1], ...extra })
const askTicket = (body = ticketBody()) => supertest(app).post('/activities/ticket').set('Signature', 'sig').send(body)

beforeEach(() => {
  state.signer = ZED
  state.blocked.clear()
  state.switches = { inbound: true, outbound: true }
  state.takes.clear()
  state.limit = 1000
  state.profiles = new Map([[ZED, { id: ZED_ID, is_local: false, is_suspended: false }]])
  state.user = { id: 'auth-bob' }
  state.fetched = []
  state.stored = []
  state.ended = []
  cfg.ALLOW_FEDERATED_ACTIVITIES = true
  state.rpc = {
    activity_session_admit: () => ({ data: { session: { id: SESSION } }, error: null }),
    activity_session_notice: () => ({ data: notice(), error: null }),
    start_activity_session_as: () => ({ data: { session: { id: SESSION }, existing: false }, error: null }),
    can_view_channel: () => ({ data: true, error: null }),
  }
  state.userRpc = {
    get_activity_session: () => ({ data: { id: SESSION, host: 'peer.test', status: 'active', refusal: null }, error: null }),
  }
  state.hostAnswer = () => new Response(JSON.stringify({
    v: 1, ticket: 'hat1.x.y', expiresAt: Date.now() + 600_000, activitySession: peerSession(),
    notice: { id: `https://peer.test/messages/${MESSAGE}`, published: '2026-12-01T10:00:00Z' },
  }))
})

describe('POST /activities/ticket (host)', () => {
  it('answers a ticket for the host\'s profile of the signer, bound to the session, and the session object', async () => {
    const res = await askTicket()
    expect(res.status).toBe(200)
    expect(verifyTicket(res.body.ticket)).toMatchObject({ session: SESSION, profileId: ZED_ID })
    expect(res.body.activitySession).toMatchObject({ id: `https://host.test/activities/sessions/${SESSION}`, relay: { versions: [1] } })
    expect(res.body.notice).toEqual({ id: `https://host.test/messages/${MESSAGE}`, published: '2026-12-01T10:00:00Z' })
  })

  it('refuses an unsigned request, and one whose actor is not the signer', async () => {
    state.signer = null
    expect((await askTicket()).status).toBe(401)
    state.signer = 'https://peer.test/users/other'
    expect((await askTicket()).body).toEqual({ error: 'NOT_FOUND' })
  })

  it('passes the admission\'s refusal', async () => {
    state.rpc.activity_session_admit = () => ({ data: { refusal: 'CANNOT_SEND' }, error: null })
    const res = await askTicket()
    expect([res.status, res.body.error]).toEqual([403, 'CANNOT_SEND'])
  })

  it.each([
    ['a blocked instance', () => state.blocked.add('peer.test'), 403, 'NOT_FOUND'],
    ['an unknown actor', () => state.profiles.clear(), 403, 'NOT_FOUND'],
    ['a suspended profile', () => state.profiles.set(ZED, { id: ZED_ID, is_local: false, is_suspended: true }), 403, 'NOT_FOUND'],
    ['the switch off', () => { cfg.ALLOW_FEDERATED_ACTIVITIES = false }, 403, 'FEDERATION_OFF'],
    ['inbound federation off', () => { state.switches.inbound = false }, 403, 'FEDERATION_OFF'],
    ['past its limit', () => { state.limit = 0 }, 429, 'RATE_LIMITED'],
  ])('refuses %s', async (_name, arrange, status, code) => {
    arrange()
    const res = await askTicket()
    expect([res.status, res.body.error]).toEqual([status, code])
  })

  it('refuses a relay or federation version it does not speak', async () => {
    expect((await askTicket(ticketBody({ relay: [2] }))).body).toEqual({ error: 'UNSUPPORTED_VERSION' })
    expect((await askTicket(ticketBody({ v: 2 }))).status).toBe(400)
  })

  it('counts 20 a minute per actor and 600 per instance', async () => {
    await askTicket()
    expect(state.takes.get(`activity-ticket-actor:${ZED}`)).toBe(1)
    expect(state.takes.get('activity-ticket-instance:peer.test')).toBe(1)
  })
})

describe('POST /activities/start (host)', () => {
  const start = (channel = `https://host.test/servers/${SERVER}/channels/${CHANNEL}`) =>
    supertest(app).post('/activities/start').set('Signature', 'sig').send({ v: 1, actor: ZED, channel, app: 'drawinphone', relay: [1] })

  it('starts as the host\'s profile of the signer and answers with a ticket', async () => {
    const res = await start()
    expect(res.status).toBe(200)
    expect(res.body.existing).toBe(false)
    expect(verifyTicket(res.body.ticket)?.session).toBe(SESSION)
  })

  it('refuses a channel on another host', async () => {
    expect((await start(`https://evil.test/servers/${SERVER}/channels/${CHANNEL}`)).body).toEqual({ error: 'NOT_FOUND' })
  })

  it.each([
    ['ACTIVITY_RATE_LIMITED', 429, 'ACTIVITY_RATE_LIMITED'],
    ['CANNOT_SEND', 403, 'CANNOT_SEND'],
    ['SERVER_NOT_LOCAL', 403, 'NOT_FOUND'],
  ])('answers the start error %s', async (message, status, code) => {
    state.rpc.start_activity_session_as = () => ({ data: null, error: { message } })
    const res = await start()
    expect([res.status, res.body.error]).toEqual([status, code])
  })
})

describe('POST /activities/remote/ticket (player\'s instance)', () => {
  const remote = () => supertest(app).post('/activities/remote/ticket').set('Authorization', 'Bearer token').send({ session: SESSION })

  it('asks the host, signed as the member, and answers its ticket, relay and app with the host\'s built-in version', async () => {
    const res = await remote()
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      ticket: 'hat1.x.y', host: 'peer.test',
      relay: { url: 'wss://peer.test/api/federation/activities/socket', versions: [1] },
      app: { id: 'drawinphone', builtin: true, version: '1.0.0' },
    })
    expect(state.fetched[0]).toEqual({
      url: 'https://peer.test/api/federation/activities/ticket',
      body: { v: 1, actor: 'https://host.test/users/bob', session: SESSION, relay: [1] },
    })
  })

  it('refuses a session hosted here, and one the member cannot see', async () => {
    state.userRpc.get_activity_session = () => ({ data: { id: SESSION, host: null, status: 'active' }, error: null })
    expect((await remote()).body).toEqual({ error: 'NOT_REMOTE' })
    state.userRpc.get_activity_session = () => ({ data: null, error: null })
    expect((await remote()).body).toEqual({ error: 'NOT_FOUND' })
  })

  it.each([
    ['a host that predates federated activities', () => new Response('Not found', { status: 404 }), 'HOST_UNSUPPORTED'],
    ['a refusal of the host', () => new Response(JSON.stringify({ error: 'MEMBER_TIMED_OUT' }), { status: 403 }), 'MEMBER_TIMED_OUT'],
    ['a code it does not know', () => new Response(JSON.stringify({ error: '<script>' }), { status: 403 }), 'HOST_UNREACHABLE'],
    ['a relay on another host', () => new Response(JSON.stringify({
      v: 1, ticket: 'hat1.x.y', expiresAt: Date.now() + 1, activitySession: { ...peerSession(), relay: { url: 'wss://evil.test/s', versions: [1] } },
    })), 'HOST_UNREACHABLE'],
    ['no ticket', () => new Response(JSON.stringify({ v: 1, activitySession: peerSession() })), 'HOST_UNREACHABLE'],
  ])('answers %s', async (_name, answer, code) => {
    state.hostAnswer = answer
    expect((await remote()).body.error).toBe(code)
  })

  it('ends the row of a session its host says has ended', async () => {
    state.hostAnswer = () => new Response(JSON.stringify({ error: 'ENDED' }), { status: 403 })
    expect((await remote()).body).toEqual({ error: 'ENDED' })
    expect(state.ended).toEqual([SESSION])
  })

  it('asks nothing while outbound federation or the switch is off', async () => {
    state.switches.outbound = false
    expect((await remote()).body).toEqual({ error: 'FEDERATION_OFF' })
    expect(state.fetched).toEqual([])
  })

  it('refuses without a signed-in account', async () => {
    state.user = null
    expect((await remote()).status).toBe(401)
  })
})

describe('POST /activities/remote/start (player\'s instance)', () => {
  it('starts on the host of the copy\'s server and stores the session at once', async () => {
    state.hostAnswer = () => new Response(JSON.stringify({
      v: 1, ticket: 'hat1.x.y', expiresAt: Date.now() + 600_000, existing: false,
      activitySession: { ...peerSession('channel'), startedBy: 'https://host.test/users/bob' },
      notice: { id: `https://peer.test/messages/${MESSAGE}`, published: '2026-12-01T10:00:00Z' },
    }))
    state.userRpc.get_activity_session = () => ({ data: { id: SESSION, host: 'peer.test' }, error: null })
    const res = await supertest(app).post('/activities/remote/start').set('Authorization', 'Bearer token').send({ channel: COPY_CHANNEL, app: 'drawinphone' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ticket: 'hat1.x.y', host: 'peer.test', session: { id: SESSION }, existing: false })
    expect(state.fetched[0]).toMatchObject({
      url: 'https://peer.test/api/federation/activities/start',
      body: { actor: 'https://host.test/users/bob', channel: `https://peer.test/servers/${COPY_SERVER}/channels/${COPY_CHANNEL}`, app: 'drawinphone' },
    })
    expect(state.stored[0]).toMatchObject({ host: 'peer.test', messageId: MESSAGE, target: { channel_id: COPY_CHANNEL }, starterId: 'p-bob' })
  })

  it('stores the session\'s start as the notice time when the host\'s is not a date', async () => {
    state.hostAnswer = () => new Response(JSON.stringify({
      v: 1, ticket: 'hat1.x.y', expiresAt: Date.now() + 600_000, existing: false,
      activitySession: { ...peerSession('channel'), startedBy: 'https://host.test/users/bob' },
      notice: { id: `https://peer.test/messages/${MESSAGE}`, published: 'epoch' },
    }))
    const res = await supertest(app).post('/activities/remote/start').set('Authorization', 'Bearer token').send({ channel: COPY_CHANNEL, app: 'drawinphone' })
    expect(res.status).toBe(200)
    expect(state.stored[0].createdAt).toBe(state.stored[0].session.startedAt)
  })

  it('refuses a channel the member cannot view', async () => {
    state.rpc.can_view_channel = () => ({ data: false, error: null })
    const res = await supertest(app).post('/activities/remote/start').set('Authorization', 'Bearer token').send({ channel: COPY_CHANNEL, app: 'drawinphone' })
    expect(res.body).toEqual({ error: 'NOT_FOUND' })
  })
})
