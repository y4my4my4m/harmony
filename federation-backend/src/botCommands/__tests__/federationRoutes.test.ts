import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import supertest from 'supertest'

// Slash commands across instances (federationRoutes.ts): /list and /invoke on the host, signed by
// a member of another instance; /remote/list and /remote/invoke on the member's instance for its
// signed-in account; /interaction on the member's instance, signed by the server's Group.

const cfg = vi.hoisted(() => ({ INSTANCE_DOMAIN: 'host.test', APP_URL: 'https://host.test', NODE_ENV: 'test' }))
vi.mock('../../config/index.js', () => ({ default: cfg, config: cfg }))
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

type Row = Record<string, any>
const state = vi.hoisted(() => ({
  signer: 'https://peer.test/users/zed' as string | null,
  tables: {} as Record<string, Row[]>,
  rpcCalls: [] as Array<{ fn: string; args: any }>,
  rpc: {} as Record<string, (args: any) => { data: unknown; error: { message: string } | null }>,
  hostAnswer: (_url: string, _body: any): Response => new Response('{}', { status: 500 }),
  fetched: [] as Array<{ url: string; body: any }>,
  since: new Set<string>(['peer.test']),
}))

vi.mock('../../activitypub/SignatureService.js', () => ({
  SignatureService: {
    verifySignature: vi.fn(async () => (state.signer ? { verified: true, actorUrl: state.signer } : { verified: false, error: 'bad' })),
    verifyActorMatch: (a: string, b: string) => a === b,
    signRequest: vi.fn(async () => ({ headers: { Signature: 'sig' } })),
  },
}))
vi.mock('../../services/BlockedInstancesCache.js', () => ({ BlockedInstancesCache: { isBlocked: () => false } }))
vi.mock('../../services/FederationSwitches.js', () => ({ federationSwitches: async () => ({ inbound: true, outbound: true }) }))
vi.mock('../../middleware/rateLimit.js', () => ({ createStrictKeyedLimit: () => ({ tryTake: async () => true }) }))
vi.mock('../../utils/sessionAssurance.js', () => ({
  bearerToken: (h?: string) => (h?.startsWith('Bearer ') ? h.slice(7) : null),
  meetsAssurance: () => true,
}))
vi.mock('../../activitypub/instanceSoftware.js', () => ({ harmonyHostsSince: async () => state.since }))
vi.mock('../../utils/urlUtils.js', () => ({ getFullAvatarUrl: (p: string | null) => (p ? `https://host.test/storage/avatars/${p}` : null) }))
vi.mock('../../activitypub/ActivityProcessor.js', () => ({
  ActivityProcessor: { channelMessageContent: async (object: any) => [...object['harmony:rawContent'], { type: 'converted' }] },
}))
vi.mock('../../utils/ssrfProtection.js', () => ({
  safeFetch: vi.fn(async (url: string, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : null
    state.fetched.push({ url, body })
    return state.hostAnswer(url, body)
  }),
}))

function from(name: string) {
  const filters: Array<(r: Row) => boolean> = []
  let patch: Row | null = null
  let joinServer = false
  const rows = () => (state.tables[name] ??= []).filter((r) => filters.every((f) => f(r)))
  const chain: any = {
    select: (cols?: string) => { joinServer = typeof cols === 'string' && cols.includes('server:servers'); return chain },
    eq: (col: string, value: unknown) => { filters.push((r) => r[col] === value); return chain },
    lt: (col: string, value: number) => { filters.push((r) => Number(r[col]) < value); return chain },
    insert: async (row: Row) => {
      const table = (state.tables[name] ??= [])
      if (row.id && table.some((r) => r.id === row.id)) return { error: { code: '23505', message: 'duplicate' } }
      table.push({ revision: -1, status: 'pending', ...row })
      return { error: null }
    },
    update: (p: Row) => { patch = p; return chain },
    then: (resolve: any) => {
      if (patch) rows().forEach((r) => Object.assign(r, patch))
      return resolve({ data: rows(), error: null })
    },
    maybeSingle: async () => {
      const row = rows()[0]
      if (!row) return { data: null, error: null }
      if (joinServer) return { data: { ...row, server: { ap_id: state.tables.servers.find((s) => s.id === row.server_id)?.ap_id } }, error: null }
      return { data: row, error: null }
    },
  }
  return chain
}
vi.mock('../../config/supabase.js', () => ({
  getSupabaseClient: () => ({
    from,
    rpc: async (fn: string, args: any) => {
      state.rpcCalls.push({ fn, args })
      return state.rpc[fn]?.(args) ?? { data: null, error: { message: `no ${fn}` } }
    },
    auth: { getUser: async () => ({ data: { user: { id: 'auth-bob' } }, error: null }) },
  }),
}))

const { default: router, clearRemoteCommandLists } = await import('../federationRoutes.js')

const ZED = 'https://peer.test/users/zed'
const ZED_ID = '99999999-0000-4000-8000-000000000001'
const BOB_ID = '22222222-0000-4000-8000-000000000002'
const AMY_ID = '33333333-0000-4000-8000-000000000003'
const SERVER = 'bbbbbbbb-0000-4000-8000-000000000001'
const CHANNEL = 'cccccccc-0000-4000-8000-000000000001'
const THREAD = 'eeeeeeee-0000-4000-8000-000000000001'
const COMMAND = 'aaaaaaaa-0000-4000-8000-000000000001'
const BOT = 'f0000000-0000-4000-8000-000000000001'
const INTERACTION = 'dddddddd-0000-4000-8000-000000000001'
const CHANNEL_URL = `https://host.test/servers/${SERVER}/channels/${CHANNEL}`
const OPTIONS = [{ type: 6, name: 'who', description: 'Who' }, { type: 3, name: 'note', description: 'Note' }]

const app = express()
app.use(express.json())
app.use('/bot-commands', router)
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(500).json({ error: err.message }))

const hostCommand = { id: COMMAND, name: 'catch', description: 'Catch', options: OPTIONS, bot: { id: BOT, username: 'pokebot', display_name: 'PokéBot', avatar_url: 'b/p.png' } }

beforeEach(() => {
  state.signer = ZED
  state.rpcCalls = []
  state.fetched = []
  state.since = new Set(['peer.test'])
  clearRemoteCommandLists()
  state.tables = {
    profiles: [
      { id: ZED_ID, is_local: false, is_suspended: false, federated_id: ZED, username: 'zed' },
      { id: BOB_ID, is_local: true, username: 'bob', auth_user_id: 'auth-bob', is_suspended: false },
      { id: AMY_ID, is_local: false, federated_id: 'https://third.test/users/amy', username: 'amy' },
    ],
    threads: [{ id: THREAD, channel_id: CHANNEL, ap_id: 'https://peer.test/threads/t1' }],
    bot_commands: [{ id: COMMAND, options: OPTIONS }],
    channels: [{ id: CHANNEL, server_id: SERVER }],
    servers: [{ id: SERVER, ap_id: `https://peer.test/servers/${SERVER}`, is_local_server: false }],
    remote_bot_interactions: [],
  }
  state.rpc = {
    get_channel_bot_commands_as: () => ({ data: [hostCommand], error: null }),
    invoke_bot_command_as: () => ({ data: { id: INTERACTION, respond_in_ms: 5000, expires_in_ms: 900000 }, error: null }),
    can_view_channel: () => ({ data: true, error: null }),
  }
})

describe('host', () => {
  const list = (body: Record<string, unknown> = {}) =>
    supertest(app).post('/bot-commands/list').set('Signature', 'sig').send({ v: 1, actor: ZED, channel: CHANNEL_URL, ...body })
  const invoke = (body: Record<string, unknown> = {}) => supertest(app).post('/bot-commands/invoke').set('Signature', 'sig')
    .send({ v: 1, actor: ZED, channel: CHANNEL_URL, command: COMMAND, path: [], options: {}, ...body })

  it('lists the commands of the channel for the signing member, with absolute bot avatars', async () => {
    const res = await list()
    expect(res.status).toBe(200)
    expect(state.rpcCalls).toEqual([{ fn: 'get_channel_bot_commands_as', args: { p_profile_id: ZED_ID, p_channel_id: CHANNEL, p_thread_id: null } }])
    expect(res.body.commands[0].bot.avatar_url).toBe('https://host.test/storage/avatars/b/p.png')
  })

  it('refuses an unsigned request, another signer, and a channel of another host', async () => {
    state.signer = null
    expect((await list()).body).toEqual({ error: 'SIGNATURE' })
    state.signer = 'https://peer.test/users/other'
    expect((await list()).body).toEqual({ error: 'NOT_FOUND' })
    state.signer = ZED
    expect((await list({ channel: `https://elsewhere.test/servers/${SERVER}/channels/${CHANNEL}` })).body).toEqual({ error: 'NOT_FOUND' })
    expect(state.rpcCalls).toEqual([])
  })

  it('reads a thread by its AP id, and refuses one of another channel', async () => {
    await list({ thread: 'https://peer.test/threads/t1' })
    expect(state.rpcCalls[0].args.p_thread_id).toBe(THREAD)
    state.tables.threads[0].channel_id = 'cccccccc-0000-4000-8000-000000000099'
    expect((await list({ thread: 'https://peer.test/threads/t1' })).body).toEqual({ error: 'NOT_FOUND' })
  })

  it('invokes for the signing member, a USER option read as the profile of its actor', async () => {
    const res = await invoke({ options: { who: 'https://host.test/users/bob', note: 'https://example.com/a' } })
    expect(res.body).toEqual({ v: 1, id: INTERACTION, respondInMs: 5000, expiresInMs: 900000 })
    expect(state.rpcCalls[0]).toEqual({
      fn: 'invoke_bot_command_as',
      args: {
        p_profile_id: ZED_ID, p_channel_id: CHANNEL, p_thread_id: null, p_command_id: COMMAND, p_path: [],
        p_options: { who: BOB_ID, note: 'https://example.com/a' },
      },
    })
    await invoke({ options: { who: 'https://third.test/users/amy' } })
    expect(state.rpcCalls[1].args.p_options).toEqual({ who: AMY_ID })
  })

  it('refuses a USER option naming an actor it holds no profile of', async () => {
    const res = await invoke({ options: { who: 'https://nowhere.test/users/x' } })
    expect([res.status, res.body]).toEqual([400, { error: 'BOT_COMMAND_INVALID_OPTION:who' }])
    expect(state.rpcCalls).toEqual([])
  })

  it('answers a refusal of the database with its code and status', async () => {
    state.rpc.invoke_bot_command_as = () => ({ data: null, error: { message: 'BOT_COMMAND_SLOWMODE:12' } })
    expect([(await invoke()).status, (await invoke()).body]).toEqual([429, { error: 'BOT_COMMAND_SLOWMODE:12' }])
    state.rpc.invoke_bot_command_as = () => ({ data: null, error: { message: 'BOT_COMMAND_FORBIDDEN' } })
    expect([(await invoke()).status, (await invoke()).body]).toEqual([403, { error: 'BOT_COMMAND_FORBIDDEN' }])
  })
})

describe("member's instance", () => {
  const remote = (path: string, body: Record<string, unknown>) =>
    supertest(app).post(`/bot-commands/remote${path}`).set('Authorization', 'Bearer token').send(body)

  it('asks the host for a copy channel\'s commands, signed as the member, and keeps well-formed ones', async () => {
    state.hostAnswer = () => new Response(JSON.stringify({ v: 1, commands: [hostCommand, { id: 'x', name: 'bad' }] }))
    const res = await remote('/list', { channel: CHANNEL })
    expect(res.status).toBe(200)
    expect(res.body.commands.map((c: any) => c.name)).toEqual(['catch'])
    expect(state.fetched[0]).toEqual({
      url: 'https://peer.test/api/federation/bot-commands/list',
      body: { v: 1, actor: 'https://host.test/users/bob', channel: `https://peer.test/servers/${SERVER}/channels/${CHANNEL}` },
    })
  })

  it('refuses a channel of a server hosted here, and a host before 1.9.10', async () => {
    state.tables.servers[0].is_local_server = true
    expect((await remote('/list', { channel: CHANNEL })).body).toEqual({ error: 'NOT_REMOTE' })
    state.tables.servers[0].is_local_server = false
    state.since = new Set()
    expect((await remote('/list', { channel: CHANNEL })).body).toEqual({ error: 'HOST_UNSUPPORTED' })
    expect(state.fetched).toEqual([])
  })

  it('invokes on the host with a USER option as the actor, and keeps the interaction', async () => {
    state.hostAnswer = (url) => new Response(JSON.stringify(url.endsWith('/list')
      ? { v: 1, commands: [hostCommand] }
      : { v: 1, id: INTERACTION, respondInMs: 4000, expiresInMs: 900000 }))
    const res = await remote('/invoke', { channel: CHANNEL, thread: THREAD, command: COMMAND, path: [], options: { who: AMY_ID } })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ id: INTERACTION, respond_in_ms: 6000, expires_in_ms: 900000 })
    expect(state.fetched.at(-1)!.body).toMatchObject({
      command: COMMAND, options: { who: 'https://third.test/users/amy' }, thread: 'https://peer.test/threads/t1',
    })
    expect(state.tables.remote_bot_interactions[0]).toMatchObject({
      id: INTERACTION, host: 'peer.test', server_id: SERVER, channel_id: CHANNEL, thread_id: THREAD, user_id: BOB_ID,
      bot: { id: BOT, username: 'pokebot', display_name: 'PokéBot', avatar_url: null }, command_name: 'catch',
    })
  })

  it('passes the host\'s refusal, and reads a host answering 404 as one that predates this', async () => {
    state.hostAnswer = (url) => url.endsWith('/list')
      ? new Response(JSON.stringify({ v: 1, commands: [hostCommand] }))
      : new Response(JSON.stringify({ error: 'BOT_COMMAND_RATE_LIMITED:3' }), { status: 429 })
    expect((await remote('/invoke', { channel: CHANNEL, command: COMMAND, path: [], options: {} })).body)
      .toEqual({ error: 'BOT_COMMAND_RATE_LIMITED:3' })
    clearRemoteCommandLists()
    state.hostAnswer = () => new Response('', { status: 404 })
    expect((await remote('/list', { channel: CHANNEL })).body).toEqual({ error: 'HOST_UNSUPPORTED' })
  })
})

describe('interaction updates', () => {
  const GROUP = `https://peer.test/servers/${SERVER}`
  const send = (interaction: Record<string, unknown>) => supertest(app).post('/bot-commands/interaction').set('Signature', 'sig')
    .send({ v: 1, actor: state.signer, interaction: { id: INTERACTION, status: 'responded', error: null, ephemeral: true, replies: [], revision: 2, ...interaction } })

  beforeEach(() => {
    state.signer = GROUP
    state.tables.remote_bot_interactions = [{ id: INTERACTION, host: 'peer.test', server_id: SERVER, channel_id: CHANNEL, revision: 0, status: 'pending' }]
  })

  it('applies a newer state from the server\'s Group, replies converted as channel messages are', async () => {
    const res = await send({
      replies: [{ id: 'ffffffff-0000-4000-8000-000000000001', content: [{ type: 'text', text: 'caught!' }], created_at: '2026-12-20T00:00:00Z' }],
      response: `https://peer.test/messages/${INTERACTION}`,
    })
    expect(res.status).toBe(202)
    expect(state.tables.remote_bot_interactions[0]).toMatchObject({
      status: 'responded', ephemeral: true, revision: 2, response_message_id: INTERACTION,
      replies: [{ content: [{ type: 'text', text: 'caught!' }, { type: 'converted' }] }],
    })
  })

  it('keeps a newer state over an older one', async () => {
    await send({ revision: 3, status: 'deferred' })
    await send({ revision: 2, status: 'responded' })
    expect(state.tables.remote_bot_interactions[0]).toMatchObject({ revision: 3, status: 'deferred' })
  })

  it('refuses a body naming another actor than its signer', async () => {
    const res = await supertest(app).post('/bot-commands/interaction').set('Signature', 'sig')
      .send({ v: 1, actor: 'https://peer.test/servers/other', interaction: { id: INTERACTION, status: 'responded', revision: 5 } })
    expect([res.status, res.body]).toEqual([403, { error: 'NOT_FOUND' }])
  })

  it('refuses a signer other than the server\'s Group', async () => {
    state.signer = 'https://peer.test/servers/someone-else'
    const res = await send({})
    expect([res.status, res.body]).toEqual([403, { error: 'NOT_FOUND' }])
    expect(state.tables.remote_bot_interactions[0].status).toBe('pending')
  })
})
