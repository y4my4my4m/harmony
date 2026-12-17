import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import supertest from 'supertest'

const BOT_ID = '00000000-0000-0000-0000-0000000000b0'
const EMOJI_ID = '00000000-0000-0000-0000-0000000000e1'

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  config: {
    supabaseUrl: 'http://localhost:54321',
    port: 3002,
    nodeEnv: 'test',
    instanceDomain: 'harmony.test',
    websocket: { heartbeatInterval: 30_000, maxConnectionsPerBot: 5 },
    rateLimit: { windowMs: 60_000, maxRequests: 100 },
  },
}))

vi.mock('../../config/supabase.js', () => ({
  supabase: { rpc: mocks.rpc, from: mocks.from },
  config: mocks.config,
}))

// Auth and rate limiting are covered in src/auth/__tests__; here every request is already a bot.
vi.mock('../../auth/BotAuthMiddleware.js', () => ({
  botAuthMiddleware: (req: any, _res: any, next: any) => {
    req.bot = { id: BOT_ID, username: 'testbot', scopes: ['bot'] }
    next()
  },
  botRateLimit: (_req: any, _res: any, next: any) => next(),
}))

import { BotRestAPI, botContentParts, botSuppliedMetadata, claimsBridgeAuthor, claimsBridgeMapping, reactionMetadata } from '../BotRestAPI.js'

type Result = { data: unknown; error: unknown }

/** Terminal results keyed by table; every builder method chains. */
function routeTables(tables: Record<string, Result>) {
  mocks.from.mockImplementation((table: string) => {
    const result = tables[table] ?? { data: null, error: { message: `no fixture for ${table}` } }
    const builder: any = new Proxy(
      {
        single: async () => result,
        maybeSingle: async () => result,
        then: (resolve: any) => resolve(result),
      },
      {
        get(target, prop) {
          if (prop in target) return (target as any)[prop]
          return () => builder
        },
      },
    )
    return builder
  })
}

function routeRpc(handlers: Record<string, (args: any) => Result>) {
  mocks.rpc.mockImplementation(async (fn: string, args: any) => {
    const handler = handlers[fn]
    if (!handler) throw new Error(`test called unmocked rpc: ${fn}`)
    return handler(args)
  })
}

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/v1', new BotRestAPI().router)
  return app
}

// An active installation with send_messages, and @everyone's default mask with no override:
// every channel visible. Channel visibility is covered in BotRestAPI.permissions.test.ts.
const OPEN_CHANNEL_FIXTURES: Record<string, Result> = {
  bot_server_permissions: {
    data: { bot_id: BOT_ID, server_id: '00000000-0000-0000-0000-0000000000s1', is_active: true, read_messages: true, send_messages: true },
    error: null,
  },
  server_roles: { data: { id: '00000000-0000-0000-0000-0000000000e0', permissions: 122646786 }, error: null },
  channel_permission_overrides: { data: [], error: null },
}

const EMOJI_ROW = {
  id: EMOJI_ID,
  created_at: '2026-01-01T00:00:00Z',
  name: 'blobcat',
  url: 'https://remote.test/emoji/blobcat.png',
  server_id: null,
  uploader: '00000000-0000-0000-0000-0000000000a1',
  domain: 'remote.test',
  scope: 'instance',
}

beforeEach(() => {
  mocks.rpc.mockReset()
  mocks.from.mockReset()
  routeTables({ bot_audit_log: { data: null, error: null } })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('POST /emojis', () => {
  it('rejects a body without name or url', async () => {
    routeRpc({})
    const res = await supertest(makeApp()).post('/api/v1/emojis').send({ name: 'blobcat' })

    expect(res.status).toBe(400)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Bot-created emojis are instance-scoped. A server_id would put a bot's emoji
  // inside a guild it has no claim on.
  it('rejects a server-scoped emoji', async () => {
    routeRpc({})
    const res = await supertest(makeApp())
      .post('/api/v1/emojis')
      .send({ name: 'blobcat', url: EMOJI_ROW.url, server_id: '00000000-0000-0000-0000-00000000000f' })

    expect(res.status).toBe(403)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Argument names are the RPC's contract: PostgREST matches by name, and a rename
  // on either side answers PGRST202 rather than failing to compile.
  it('calls create_federated_emoji with the bot id as creator and returns the row', async () => {
    routeRpc({ create_federated_emoji: () => ({ data: [EMOJI_ROW], error: null }) })

    const res = await supertest(makeApp())
      .post('/api/v1/emojis')
      .send({ name: 'blobcat', url: EMOJI_ROW.url, domain: 'remote.test' })

    expect(mocks.rpc).toHaveBeenCalledWith('create_federated_emoji', {
      p_name: 'blobcat',
      p_url: EMOJI_ROW.url,
      p_created_by: BOT_ID,
      p_domain: 'remote.test',
    })
    expect(res.status).toBe(201)
    expect(res.body).toEqual(EMOJI_ROW)
  })

  it('answers 5xx when the RPC raises', async () => {
    routeRpc({
      create_federated_emoji: () => ({
        data: null,
        error: {
          code: '42702',
          message: 'column reference "id" is ambiguous',
          details: 'It could refer to either a PL/pgSQL variable or a table column.',
          hint: null,
        },
      }),
    })

    const res = await supertest(makeApp())
      .post('/api/v1/emojis')
      .send({ name: 'blobcat', url: EMOJI_ROW.url, domain: 'remote.test' })

    expect(res.status).toBe(500)
  })

  it('answers 5xx when the RPC returns no row', async () => {
    routeRpc({ create_federated_emoji: () => ({ data: [], error: null }) })

    const res = await supertest(makeApp())
      .post('/api/v1/emojis')
      .send({ name: 'blobcat', url: EMOJI_ROW.url, domain: 'remote.test' })

    expect(res.status).toBe(500)
  })
})

describe('route table', () => {
  // Express matches in registration order. /users/@me must be registered ahead of
  // /users/:userId or "@me" reaches a uuid column and the route answers 404.
  it('GET /users/@me resolves to the calling bot', async () => {
    routeTables({
      bots: { data: { id: BOT_ID, username: 'testbot', discriminator: '0000' }, error: null },
      profiles: {
        data: null,
        error: { code: '22P02', message: 'invalid input syntax for type uuid: "@me"' },
      },
    })

    const res = await supertest(makeApp()).get('/api/v1/users/@me')

    expect(res.status).toBe(200)
    expect(res.body.id).toBe(BOT_ID)
    expect(res.body.capabilities).toEqual([
      'bridge_sound_sync', 'bridge_emoji_sync', 'bridge_sticker_sync', 'bridge_history_import', 'bridge_privacy',
      'matrix_bridge_v2',
      'matrix_bridge_check',
      'cards',
      'bridge_forums',
      'message_parts',
    ])
  })

  it('GET /users/:id answers 404 for an unknown profile', async () => {
    routeTables({
      profiles: { data: null, error: { code: 'PGRST116', message: 'no rows returned' } },
    })

    const res = await supertest(makeApp()).get(
      '/api/v1/users/00000000-0000-0000-0000-0000000000ff',
    )

    expect(res.status).toBe(404)
  })
})

describe('PATCH /messages/:id/metadata', () => {
  const MESSAGE_ID = '00000000-0000-0000-0000-0000000000c1'

  // The write runs as service role; ownership is the only thing stopping a bot
  // from rewriting discord_user on a human's message and changing its author.
  it("refuses a message the bot didn't send", async () => {
    routeTables({
      messages: {
        data: { channel_id: 'ch', metadata: {}, bot_id: null },
        error: null,
      },
    })

    const res = await supertest(makeApp())
      .patch(`/api/v1/messages/${MESSAGE_ID}/metadata`)
      .send({ metadata: { discord_user: { username: 'spoofed' } } })

    expect(res.status).toBe(403)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it("refuses another bot's message", async () => {
    routeTables({
      messages: {
        data: { channel_id: 'ch', metadata: {}, bot_id: '00000000-0000-0000-0000-0000000000b9' },
        error: null,
      },
    })

    const res = await supertest(makeApp())
      .patch(`/api/v1/messages/${MESSAGE_ID}/metadata`)
      .send({ metadata: { discord_message_id: '1' } })

    expect(res.status).toBe(403)
  })

  // Federation identity and notice types are server statements: a bot naming them
  // would squat a remote message's ap_id or restyle its message as a notice.
  it('keeps server-only keys out of a metadata merge', async () => {
    const updates: any[] = []
    mocks.from.mockImplementation((table: string) => {
      const result =
        table === 'messages'
          ? { data: { channel_id: 'ch', metadata: { bot: true, created_via: 'bot_api' }, bot_id: BOT_ID }, error: null }
          : OPEN_CHANNEL_FIXTURES[table] ?? { data: { server_id: 'srv' }, error: null }
      const builder: any = new Proxy(
        {
          single: async () => result,
          maybeSingle: async () => result,
          then: (resolve: any) => resolve(
            table === 'channel_permission_overrides' ? result : { data: null, error: null },
          ),
          update: (patch: any) => { updates.push(patch); return builder },
        },
        { get: (target, prop) => (prop in target ? (target as any)[prop] : () => builder) },
      )
      return builder
    })
    routeRpc({})

    const res = await supertest(makeApp())
      .patch(`/api/v1/messages/${MESSAGE_ID}/metadata`)
      .send({ metadata: { discord_message_id: '42', ap_id: 'https://peer.test/m/1', federated: true, type: 'member_ban', bot: false } })

    expect(res.status).toBe(200)
    // The bot is no bridge of the channel: the Discord message id goes with the server-only keys.
    expect(updates).toEqual([
      { metadata: { bot: true, created_via: 'bot_api' } },
    ])
  })
})

describe('botSuppliedMetadata', () => {
  // embeds holds link-preview payloads embed parts render; webhook names a webhook author.
  it('drops server-only keys, link previews and webhook authorship among them', () => {
    expect(botSuppliedMetadata({
      discord_message_id: '1', embeds: { 'https://x.test': { provider: 'generic' } }, suppress_embeds: true,
      webhook: { name: 'CI' }, federated: true, created_via: 'x',
    })).toEqual({ discord_message_id: '1' })
  })

  it('keeps the relayed author only for a relaying bridge', () => {
    const metadata = { discord_user: { id: '1', username: 'alice' }, bridge_source: 'discord', discord_message_id: '2' }
    expect(botSuppliedMetadata(metadata)).toEqual({ discord_message_id: '2' })
    expect(botSuppliedMetadata(metadata, { bridgeAuthor: true })).toEqual(metadata)
    expect(claimsBridgeAuthor(metadata)).toBe(true)
    expect(claimsBridgeAuthor({ discord_message_id: '2' })).toBe(false)
  })

  it('keeps a Discord message id only for the channel\'s bridge: the id is unique per channel', () => {
    const metadata = { discord_message_id: '2', discord_via_webhook: true, bridge_source: 'harmony', label: 'x' }
    expect(claimsBridgeMapping(metadata)).toBe(true)
    expect(claimsBridgeMapping({ label: 'x', bridge_source: 'discord' })).toBe(false)
    expect(botSuppliedMetadata(metadata, { bridgeMapping: false })).toEqual({ label: 'x' })
    expect(botSuppliedMetadata(metadata, { bridgeMapping: true })).toEqual({ discord_message_id: '2', discord_via_webhook: true, label: 'x' })
    expect(botSuppliedMetadata(metadata, { bridgeAuthor: true, bridgeMapping: true })).toEqual(metadata)
  })

  it('reads anything but a plain object as empty', () => {
    expect(botSuppliedMetadata(null)).toEqual({})
    expect(botSuppliedMetadata(['ap_id'])).toEqual({})
    expect(botSuppliedMetadata('x')).toEqual({})
  })
})

describe('botContentParts', () => {
  it('drops system parts and malformed embeds and keeps an embed part\'s own fields', () => {
    const system = { type: 'system', event_type: 'join', user: { id: 'u', username: 'admin', display_name: 'Admin' } }
    expect(botContentParts([
      { type: 'text', text: 'hi' },
      system,
      { type: 'embed', url: 'https://x.test/a', provider: 'generic', previewId: 'https://x.test/a', collapsed: true, html: '<iframe>' },
      { type: 'embed', url: 'javascript:alert(1)', provider: 'generic', previewId: 'p' },
      { type: 'embed', url: 'https://x.test/b', provider: 'evil', previewId: 'p' },
      { type: 'embed', title: 'Discord-style', description: 'no url' },
      { type: 'url', url: 'https://x.test/c', preview: true },
    ])).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'embed', url: 'https://x.test/a', provider: 'generic', previewId: 'https://x.test/a', collapsed: true },
      { type: 'url', url: 'https://x.test/c', preview: true },
    ])
  })
})

describe('AutoMod rejections', () => {
  const CHANNEL_ID = '00000000-0000-0000-0000-0000000000c1'

  function sendFixtures(messages: Result) {
    routeTables({
      ...OPEN_CHANNEL_FIXTURES,
      channels: { data: { server_id: '00000000-0000-0000-0000-0000000000s1' }, error: null },
      instance_config: { data: null, error: null },
      bot_audit_log: { data: null, error: null },
      messages,
    })
    routeRpc({})
  }

  it('answers 403 AUTOMOD_BLOCKED when the insert returns no row', async () => {
    sendFixtures({ data: [], error: null })
    const res = await supertest(makeApp())
      .post(`/api/v1/channels/${CHANNEL_ID}/messages`)
      .send({ content: 'blocked words' })

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('AUTOMOD_BLOCKED')
  })

  it('answers 403 when the database raises AUTOMOD_BLOCKED', async () => {
    sendFixtures({ data: null, error: { message: 'AUTOMOD_BLOCKED:keyword', details: '{}' } })
    const res = await supertest(makeApp())
      .post(`/api/v1/channels/${CHANNEL_ID}/messages`)
      .send({ content: 'blocked words' })

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('AUTOMOD_BLOCKED')
  })

  it('returns the created message otherwise', async () => {
    sendFixtures({
      data: [{ id: 'm1', channel_id: CHANNEL_ID, content: [{ type: 'text', text: 'hi' }], bot_id: BOT_ID }],
      error: null,
    })
    const res = await supertest(makeApp())
      .post(`/api/v1/channels/${CHANNEL_ID}/messages`)
      .send({ content: 'hi' })

    expect(res.status).toBe(201)
  })
})

describe('GET /channels/:id/messages system notices', () => {
  const CHANNEL_ID = '00000000-0000-0000-0000-0000000000c1'

  it('lists a join notice with no author and is_system set', async () => {
    routeTables({
      ...OPEN_CHANNEL_FIXTURES,
      channels: { data: { server_id: '00000000-0000-0000-0000-0000000000s1' }, error: null },
      bots: { data: [{ id: BOT_ID, bot_type: null, bridge_platform: null }], error: null },
      messages: {
        data: [{
          id: 'n1', channel_id: CHANNEL_ID, user_id: null, bot_id: null, user: null, bot: null, is_system: true,
          content: [{ type: 'text', text: 'has joined the server' }],
          metadata: { type: 'member_join', subject_id: '00000000-0000-0000-0000-0000000000a1' },
          created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
        }],
        error: null,
      },
    })
    routeRpc({})
    const res = await supertest(makeApp()).get(`/api/v1/channels/${CHANNEL_ID}/messages`)

    expect(res.status).toBe(200)
    expect(res.body).toEqual([expect.objectContaining({
      id: 'n1',
      author: null,
      is_system: true,
      metadata: { type: 'member_join', subject_id: '00000000-0000-0000-0000-0000000000a1' },
    })])
  })
})

/** routeTables, plus the payload of each insert into `table`. */
function captureInserts(table: string, tables: Record<string, Result>): unknown[] {
  routeTables(tables)
  const inserts: unknown[] = []
  const route = mocks.from.getMockImplementation()!
  mocks.from.mockImplementation((name: string) => {
    const builder = route(name)
    if (name !== table) return builder
    return new Proxy(builder, {
      get(target, prop) {
        if (prop === 'insert') {
          return (payload: unknown) => {
            inserts.push(payload)
            return builder
          }
        }
        return target[prop]
      },
    })
  })
  return inserts
}

describe('POST /channels/:id/messages file parts', () => {
  const CHANNEL_ID = '00000000-0000-0000-0000-0000000000c1'

  it('stores audio and Discord sticker parts as sent, without a bot-supplied path', async () => {
    const inserts = captureInserts('messages', {
      ...OPEN_CHANNEL_FIXTURES,
      bots: { data: { id: BOT_ID, bridge_platform: null }, error: null },
      channels: { data: { server_id: '00000000-0000-0000-0000-0000000000s1' }, error: null },
      instance_config: { data: { config_value: '"link"' }, error: null },
      bot_audit_log: { data: null, error: null },
      messages: { data: [{ id: 'm1', channel_id: CHANNEL_ID, content: [], bot_id: BOT_ID }], error: null },
    })
    routeRpc({})
    const voice = {
      type: 'file',
      fileType: 'audio',
      url: 'https://cdn.discordapp.com/attachments/1/2/voice-message.ogg?ex=1',
      fileName: 'voice-message.ogg',
    }
    const sticker = { type: 'file', fileType: 'image', url: 'https://media.discordapp.net/stickers/749054660769218631.png?size=160' }

    const res = await supertest(makeApp())
      .post(`/api/v1/channels/${CHANNEL_ID}/messages`)
      .send({ content: [voice, { ...sticker, path: 'c/other/u/secret.png' }] })

    expect(res.status).toBe(201)
    expect(inserts).toHaveLength(1)
    expect((inserts[0] as { content: unknown }).content).toEqual([voice, sticker])
  })

  const NATIVE_STICKER = {
    type: 'sticker',
    id: '00000000-0000-0000-0000-0000000000a1',
    url: 'https://db.test/storage/v1/object/public/stickers/server/s/u.png',
    name: 'wave',
    description: 'A wave',
  }
  const NATIVE_FILE = { type: 'file', fileType: 'image', url: NATIVE_STICKER.url, stickerId: NATIVE_STICKER.id }
  const STICKER_FIXTURES = {
    ...OPEN_CHANNEL_FIXTURES,
    channels: { data: { server_id: '00000000-0000-0000-0000-0000000000s1' }, error: null },
    instance_config: { data: null, error: null },
    bot_audit_log: { data: null, error: null },
  }

  it('stores a native sticker pair as sent', async () => {
    const inserts = captureInserts('messages', {
      ...STICKER_FIXTURES,
      messages: { data: [{ id: 'm1', channel_id: CHANNEL_ID, content: [], bot_id: BOT_ID }], error: null },
    })
    routeRpc({})

    const res = await supertest(makeApp())
      .post(`/api/v1/channels/${CHANNEL_ID}/messages`)
      .send({ content: [NATIVE_STICKER, NATIVE_FILE] })

    expect(res.status).toBe(201)
    expect((inserts[0] as { content: unknown }).content).toEqual([NATIVE_STICKER, NATIVE_FILE])
  })

  it.each(['STICKER_UNKNOWN', 'STICKER_FALLBACK'])('maps %s on send to 422 STICKER_REFUSED', async (code) => {
    routeTables({
      ...STICKER_FIXTURES,
      messages: { data: null, error: { code: '22023', message: `${code}: a sticker part names a sticker` } },
    })
    routeRpc({})

    const res = await supertest(makeApp())
      .post(`/api/v1/channels/${CHANNEL_ID}/messages`)
      .send({ content: [NATIVE_STICKER, NATIVE_FILE] })

    expect(res.status).toBe(422)
    expect(res.body.code).toBe('STICKER_REFUSED')
    expect(res.body.error).toMatch(new RegExp(`^${code}`))
  })

  it('answers a message outside a forum post with FORUM_POST_REQUIRED', async () => {
    routeTables({
      ...STICKER_FIXTURES,
      messages: { data: null, error: { code: '42501', message: 'a forum takes messages in its posts' } },
    })
    routeRpc({})

    const res = await supertest(makeApp())
      .post(`/api/v1/channels/${CHANNEL_ID}/messages`)
      .send({ content: 'hello' })

    expect(res.status).toBe(400)
    expect(res.body.code).toBe('FORUM_POST_REQUIRED')
  })

  it('maps STICKER_UNKNOWN on edit to 422 STICKER_REFUSED', async () => {
    routeTables({ ...STICKER_FIXTURES, messages: { data: null, error: null } })
    const route = mocks.from.getMockImplementation()!
    mocks.from.mockImplementation((table: string) => {
      if (table !== 'messages') return route(table)
      const own = { data: { user_id: null, bot_id: BOT_ID, channel_id: CHANNEL_ID, metadata: {} }, error: null }
      const refused = { data: null, error: { code: '22023', message: 'STICKER_UNKNOWN: a sticker part names a sticker' } }
      let updating = false
      const builder: any = new Proxy(
        {
          single: async () => own,
          then: (resolve: any) => resolve(updating ? refused : own),
          update: () => { updating = true; return builder },
        },
        { get: (target, prop) => (prop in target ? (target as any)[prop] : () => builder) },
      )
      return builder
    })
    routeRpc({})

    const res = await supertest(makeApp())
      .patch('/api/v1/messages/00000000-0000-0000-0000-0000000000f1')
      .send({ content: [NATIVE_STICKER, NATIVE_FILE] })

    expect(res.status).toBe(422)
    expect(res.body.code).toBe('STICKER_REFUSED')
  })

  const PARENT_ID = '00000000-0000-0000-0000-0000000000f2'
  const SENT = { data: [{ id: 'm1', channel_id: CHANNEL_ID, content: [], bot_id: BOT_ID }], error: null }
  const OUT_OF_SCOPE = {
    data: null,
    error: { code: '23514', message: 'REPLY_OUT_OF_SCOPE: a reply names a message in the same channel or conversation' },
  }

  /** messages: an insert naming a reply is refused; the parent lookup answers `parent`. */
  function routeReplies(parent: Result): Array<{ reply_to: unknown }> {
    routeTables({ ...STICKER_FIXTURES, messages: { data: null, error: null } })
    const route = mocks.from.getMockImplementation()!
    const inserts: Array<{ reply_to: unknown }> = []
    mocks.from.mockImplementation((table: string) => {
      if (table !== 'messages') return route(table)
      let result: Result = parent
      const builder: any = new Proxy(
        {
          insert: (row: { reply_to: unknown }) => {
            inserts.push(row)
            result = row.reply_to ? OUT_OF_SCOPE : SENT
            return builder
          },
          maybeSingle: async () => result,
          then: (resolve: any) => resolve(result),
        },
        { get: (target, prop) => (prop in target ? (target as any)[prop] : () => builder) },
      )
      return builder
    })
    return inserts
  }

  it('sends a reply to a message that no longer exists without the reply', async () => {
    const inserts = routeReplies({ data: null, error: null })
    routeRpc({})

    const res = await supertest(makeApp())
      .post(`/api/v1/channels/${CHANNEL_ID}/messages`)
      .send({ content: [{ type: 'text', text: 'answering an erased message' }], reply_to: PARENT_ID })

    expect(res.status).toBe(201)
    expect(inserts.map((row) => row.reply_to)).toEqual([PARENT_ID, null])
  })

  it('answers 400 REPLY_OUT_OF_SCOPE for a reply to a message of another channel', async () => {
    const inserts = routeReplies({ data: { id: PARENT_ID }, error: null })
    routeRpc({})

    const res = await supertest(makeApp())
      .post(`/api/v1/channels/${CHANNEL_ID}/messages`)
      .send({ content: [{ type: 'text', text: 'answering elsewhere' }], reply_to: PARENT_ID })

    expect(res.status).toBe(400)
    expect(res.body.code).toBe('REPLY_OUT_OF_SCOPE')
    expect(inserts).toHaveLength(1)
  })
})

describe('reactionMetadata', () => {
  it('keeps a Discord CDN remote_emoji_url, animated included', () => {
    const metadata = {
      remote_emoji_url: 'https://cdn.discordapp.com/emojis/1234567890.gif',
      remote_emoji_name: 'party',
      discord_user: { id: '80351110224678912' },
    }
    expect(reactionMetadata(metadata)).toEqual(metadata)
    expect(reactionMetadata({ remote_emoji_url: 'https://media.discordapp.net/emojis/1.webp?size=48' }))
      .toEqual({ remote_emoji_url: 'https://media.discordapp.net/emojis/1.webp?size=48' })
  })

  it('drops a remote_emoji_url off Discord\'s CDN or over http', () => {
    for (const url of [
      'https://tracker.example/pixel.gif',
      'http://cdn.discordapp.com/emojis/1.png',
      'https://cdn.discordapp.com.evil.example/emojis/1.png',
      'javascript:alert(1)',
      42,
    ]) {
      expect(reactionMetadata({ remote_emoji_url: url, remote_emoji_name: 'x' })).toEqual({ remote_emoji_name: 'x' })
    }
  })

  it('leaves absent metadata absent', () => {
    expect(reactionMetadata(undefined)).toBeNull()
    expect(reactionMetadata(null)).toBeNull()
  })
})

describe('PUT /messages/:id/reactions/:emoji', () => {
  const MESSAGE_ID = '00000000-0000-0000-0000-0000000000a1'

  it('stores a reaction without a remote_emoji_url outside Discord\'s CDN', async () => {
    const install = OPEN_CHANNEL_FIXTURES.bot_server_permissions.data as Record<string, unknown>
    const inserts = captureInserts('reactions', {
      ...OPEN_CHANNEL_FIXTURES,
      bot_server_permissions: { data: { ...install, add_reactions: true }, error: null },
      messages: { data: { channel_id: 'c1' }, error: null },
      channels: { data: { server_id: 's1' }, error: null },
      reactions: { data: null, error: null },
    })

    const res = await supertest(makeApp())
      .put(`/api/v1/messages/${MESSAGE_ID}/reactions/${encodeURIComponent('discord:party:1234567890')}`)
      .send({ metadata: { remote_emoji_url: 'https://tracker.example/p.gif', remote_emoji_name: 'party' } })

    expect(res.status).toBe(204)
    expect(inserts).toEqual([{
      message_id: MESSAGE_ID,
      bot_id: BOT_ID,
      metadata: { remote_emoji_name: 'party' },
      custom_emoji_content: 'discord:party:1234567890',
      emoji_id: null,
    }])
  })

  it('answers 403 BRIDGE_AUTHOR_OPTED_OUT for a reaction of an opted-out relayed author', async () => {
    const install = OPEN_CHANNEL_FIXTURES.bot_server_permissions.data as Record<string, unknown>
    routeTables({
      ...OPEN_CHANNEL_FIXTURES,
      bot_server_permissions: { data: { ...install, add_reactions: true }, error: null },
      messages: { data: { channel_id: 'c1' }, error: null },
      channels: { data: { server_id: 's1' }, error: null },
      reactions: { data: null, error: { code: '23514', message: 'BRIDGE_AUTHOR_OPTED_OUT' } },
    })

    const res = await supertest(makeApp()).put(`/api/v1/messages/${MESSAGE_ID}/reactions/%F0%9F%9A%80`).send({})

    expect(res.status).toBe(403)
    expect(res.body).toEqual({ error: 'The author opted out of this bridge', code: 'BRIDGE_AUTHOR_OPTED_OUT' })
  })

  it('answers a twenty-first emoji on a message with Discord\'s 30010', async () => {
    const install = OPEN_CHANNEL_FIXTURES.bot_server_permissions.data as Record<string, unknown>
    routeTables({
      ...OPEN_CHANNEL_FIXTURES,
      bot_server_permissions: { data: { ...install, add_reactions: true }, error: null },
      messages: { data: { channel_id: 'c1' }, error: null },
      channels: { data: { server_id: 's1' }, error: null },
      reactions: { data: null, error: { code: '23514', message: 'REACTION_LIMIT: 20 different emoji per message' } },
    })

    const res = await supertest(makeApp()).put(`/api/v1/messages/${MESSAGE_ID}/reactions/%F0%9F%9A%80`).send({})

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'Maximum number of reactions reached (20)', code: 30010 })
  })
})

/** Builder calls on `table`, as [method, args], in call order. */
function recordCalls(table: string, tables: Record<string, Result>): Array<[string, unknown[]]> {
  routeTables(tables)
  const calls: Array<[string, unknown[]]> = []
  const route = mocks.from.getMockImplementation()!
  mocks.from.mockImplementation((name: string) => {
    const builder = route(name)
    if (name !== table) return builder
    const recorder: any = new Proxy(builder, {
      get(target, prop) {
        const value = target[prop]
        if (prop === 'then' || typeof value !== 'function') return value
        return (...args: unknown[]) => {
          calls.push([String(prop), args])
          const result = value(...args)
          return result === builder ? recorder : result
        }
      },
    })
    return recorder
  })
  return calls
}

describe('server routes', () => {
  const SERVER_ID = '00000000-0000-0000-0000-00000000005a'
  const INSTALLED = { bot_server_permissions: { data: { id: 'install' }, error: null } }
  const env = { ...process.env }

  afterEach(() => {
    process.env = { ...env }
  })

  describe('GET /servers/:id/members', () => {
    const ALICE = '00000000-0000-0000-0000-0000000000a1'
    const membership = {
      id: 'm1',
      user_id: ALICE,
      server_id: SERVER_ID,
      nickname: 'Al',
      created_at: '2026-10-01T09:00:00+00:00',
      user: { id: ALICE, username: 'alice', display_name: 'Alice', avatar_url: null, domain: null, is_local: true },
    }

    it('reports joined_at from the membership row and the member\'s role ids', async () => {
      routeTables({
        ...INSTALLED,
        user_servers: { data: [membership], error: null },
        user_roles: { data: [{ user_id: ALICE, role_id: '00000000-0000-0000-0000-0000000000e1' }], error: null },
      })
      const res = await supertest(makeApp()).get(`/api/v1/servers/${SERVER_ID}/members`)

      expect(res.status).toBe(200)
      expect(res.body).toEqual([{
        user: { id: ALICE, username: 'alice', display_name: 'Alice', domain: null, is_local: true },
        nick: 'Al',
        roles: ['00000000-0000-0000-0000-0000000000e1'],
        joined_at: '2026-10-01T09:00:00+00:00',
      }])
    })

    // user_servers has no joined_at column; the cursor is the last user.id of the previous page.
    it('pages by user id', async () => {
      const calls = recordCalls('user_servers', { ...INSTALLED, user_servers: { data: [], error: null } })
      const res = await supertest(makeApp()).get(`/api/v1/guilds/${SERVER_ID}/members?limit=2&after=${ALICE}`)

      expect(res.status).toBe(200)
      expect(calls).toContainEqual(['order', ['user_id']])
      expect(calls).toContainEqual(['gt', ['user_id', ALICE]])
      expect(calls).toContainEqual(['limit', [2]])
      expect(JSON.stringify(calls)).not.toContain('joined_at')
    })

    it('reads at most 1000 members a page and defaults a malformed limit to 100', async () => {
      const calls = recordCalls('user_servers', { ...INSTALLED, user_servers: { data: [], error: null } })
      const app = makeApp()
      await supertest(app).get(`/api/v1/servers/${SERVER_ID}/members?limit=5000`)
      await supertest(app).get(`/api/v1/servers/${SERVER_ID}/members?limit=ten`)

      expect(calls.filter(([method]) => method === 'limit')).toEqual([['limit', [1000]], ['limit', [100]]])
    })

    it('orders by user id without a cursor', async () => {
      const calls = recordCalls('user_servers', { ...INSTALLED, user_servers: { data: [], error: null } })
      await supertest(makeApp()).get(`/api/v1/servers/${SERVER_ID}/members`)

      expect(calls).toContainEqual(['order', ['user_id']])
      expect(calls.some(([method]) => method === 'gt')).toBe(false)
    })

    it('refuses a cursor that is not a user id', async () => {
      routeTables({ ...INSTALLED, user_servers: { data: [], error: null } })
      const res = await supertest(makeApp()).get(`/api/v1/servers/${SERVER_ID}/members?after=2026-10-01T00:00:00Z`)

      expect(res.status).toBe(400)
      expect(res.body).toEqual({ error: 'after must be a user id' })
    })
  })

  describe('GET /servers/:id', () => {
    const server = (icon: string | null) => ({
      ...INSTALLED,
      servers: {
        data: { id: SERVER_ID, name: 'Lounge', icon, owner: 'o1', description: null, member_count: 0 },
        error: null,
      },
      server_member_stats: { data: { member_count: 3 }, error: null },
    })

    it('reports servers.icon as an absolute URL', async () => {
      process.env.PUBLIC_URL = 'https://db.harmony.test'
      routeTables(server(`${SERVER_ID}/icon.png`))
      const res = await supertest(makeApp()).get(`/api/v1/servers/${SERVER_ID}`)

      expect(res.status).toBe(200)
      expect(res.body).toEqual({
        id: SERVER_ID,
        name: 'Lounge',
        icon: `https://db.harmony.test/storage/v1/render/image/public/server_icons/${SERVER_ID}/icon.png?width=128&height=128&resize=contain&quality=80`,
        owner_id: 'o1',
        description: null,
        member_count: 3,
      })
    })

    it('reports a server without an icon as icon null', async () => {
      routeTables(server(null))
      const res = await supertest(makeApp()).get(`/api/v1/guilds/${SERVER_ID}`)

      expect(res.body.icon).toBeNull()
    })
  })

  describe('GET /servers/:id/channels', () => {
    it('reports channels.type in Discord numbering', async () => {
      routeTables({
        ...INSTALLED,
        // @everyone views every channel; no override.
        server_roles: { data: [{ id: 'everyone', server_id: SERVER_ID, permissions: 2 }], error: null },
        channel_permission_overrides: { data: [], error: null },
        channels: {
          data: [
            { id: 'text', server_id: SERVER_ID, name: 'general', type: 0, order: 0, category: null },
            { id: 'voice', server_id: SERVER_ID, name: 'Lounge', type: 1, order: 1, category: null },
            { id: 'category', server_id: SERVER_ID, name: 'Info', type: 2, order: 2, category: null },
            { id: 'untyped', server_id: SERVER_ID, name: 'legacy', type: null, order: 3, category: null },
          ],
          error: null,
        },
      })
      const res = await supertest(makeApp()).get(`/api/v1/servers/${SERVER_ID}/channels`)

      expect(res.status).toBe(200)
      expect(res.body.map((c: { id: string; type: number }) => [c.id, c.type])).toEqual([
        ['text', 0],
        ['voice', 2],
        ['category', 4],
        ['untyped', 0],
      ])
    })
  })

  describe('POST /servers/:id/channels', () => {
    it('returns the name the database stored under the naming rule', async () => {
      routeRpc({ check_bot_permission: () => ({ data: true, error: null }) })
      routeTables({
        bot_audit_log: { data: null, error: null },
        channels: {
          data: { id: 'made', server_id: SERVER_ID, name: 'release-notes', type: 0, order: 0, category: null },
          error: null,
        },
      })
      const res = await supertest(makeApp()).post(`/api/v1/servers/${SERVER_ID}/channels`).send({ name: 'Release Notes' })

      expect(res.status).toBe(201)
      expect(res.body.name).toBe('release-notes')
    })

    it('creates a forum (type 15) and answers it as type 15', async () => {
      routeRpc({ check_bot_permission: () => ({ data: true, error: null }) })
      routeTables({
        bot_audit_log: { data: null, error: null },
        channels: { data: { id: 'forum', server_id: SERVER_ID, name: 'support', type: 15, order: 0, category: null }, error: null },
      })
      const tables = mocks.from.getMockImplementation()!
      const inserted: any[] = []
      mocks.from.mockImplementation((table: string) => {
        const builder = tables(table)
        if (table !== 'channels') return builder
        return new Proxy(builder, {
          get(target, prop) {
            if (prop === 'insert') return (values: any) => { inserted.push(values); return builder }
            return target[prop]
          },
        })
      })
      const res = await supertest(makeApp()).post(`/api/v1/servers/${SERVER_ID}/channels`).send({ name: 'support', type: 15, description: 'Be kind' })

      expect(res.status).toBe(201)
      expect(res.body.type).toBe(15)
      expect(inserted).toEqual([expect.objectContaining({ name: 'support', type: 15, description: 'Be kind' })])
    })

    it('answers 400 for a name the naming rule empties', async () => {
      routeRpc({ check_bot_permission: () => ({ data: true, error: null }) })
      routeTables({
        channels: {
          data: null,
          error: { code: '23514', message: 'channel name has no characters the naming rule keeps' },
        },
      })
      const res = await supertest(makeApp()).post(`/api/v1/servers/${SERVER_ID}/channels`).send({ name: '!!!' })

      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/naming rule/)
    })
  })
})
