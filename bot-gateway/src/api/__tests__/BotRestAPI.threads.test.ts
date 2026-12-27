/**
 * Thread routes a Discord bridge relies on (bridge 2.4): sending into a thread, creating a
 * thread (paired with a Discord thread or not), finding a pair, reading a thread and pairing a
 * Harmony-created one. bot_create_thread is an rpc; its SQL is covered by pgTAP tests 136
 * and 137.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import supertest from 'supertest'
import { FakeDb, type Row } from '../../__tests__/fakeSupabase.js'

const BOT_ID = '00000000-0000-0000-0000-0000000000b0'
const SERVER_ID = '00000000-0000-0000-0000-00000000005a'
const OWNER_ID = '00000000-0000-0000-0000-0000000000a1'
const PAIRED = '00000000-0000-0000-0000-0000000000c1'
const UNPAIRED = '00000000-0000-0000-0000-0000000000c2'
const EVERYONE_ROLE = '00000000-0000-0000-0000-0000000000e0'
const BRIDGE_ID = '00000000-0000-0000-0000-0000000000d0'
const STARTER = '00000000-0000-0000-0000-0000000000f1'
const THREAD = '00000000-0000-0000-0000-0000000000a7'
const LOCKED = '00000000-0000-0000-0000-0000000000a8'
const OTHER_THREAD = '00000000-0000-0000-0000-0000000000a9'
// A forum the bridge pairs.
const HELP = '00000000-0000-0000-0000-0000000000c6'

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn() }))

vi.mock('../../config/supabase.js', () => ({
  supabase: { rpc: mocks.rpc, from: mocks.from },
  config: {},
}))

vi.mock('../../auth/BotAuthMiddleware.js', () => ({
  botAuthMiddleware: (req: any, _res: any, next: any) => {
    req.bot = { id: BOT_ID, username: 'discord-bridge', scopes: ['bot'] }
    next()
  },
  botRateLimit: (_req: any, _res: any, next: any) => next(),
}))

import { BotRestAPI } from '../BotRestAPI.js'
import { forgetBridgeConsent } from '../../bridge/memberConsent.js'

let db: FakeDb
// Discord opt-outs of the server's members (bridge_member_optout_ids).
let optedOut: string[]
// bot_post_starts (20261203200001): the forum posts of the bot that await a first message, and
// those discarded without one. bot_discard_post_start and bot_reopen_post_start act on them.
let awaiting: Set<string>
let discarded: Set<string>
// Discarded posts whose title AutoMod refuses on reopening: bot_reopen_post_start answers null and
// the row stays.
let titleBlocked: Set<string>
let reopenFailing: Set<string>

type Rpc = (fn: string, args: Record<string, unknown>) => Promise<unknown>

/** The consent lookups answered from `optedOut`, post starts from the sets, every other rpc by `other`. */
function rpcs(other: Rpc) {
  mocks.rpc.mockImplementation(async (fn: string, args: Record<string, unknown>) => {
    if (fn === 'bridge_channel_platform') {
      return { data: db.rows('discord_bridge_channels').some((p) => p.harmony_channel_id === args.p_channel_id) ? 'discord' : null, error: null }
    }
    if (fn === 'bridge_member_optout_ids') return { data: { user_ids: optedOut }, error: null }
    const post = args?.p_thread_id as string
    if (fn === 'bot_discard_post_start') {
      if (!awaiting.delete(post)) return { data: false, error: null }
      db.tables.threads = db.rows('threads').filter((t) => t.id !== post)
      discarded.add(post)
      return { data: true, error: null }
    }
    if (fn === 'bot_reopen_post_start') {
      if (reopenFailing.has(post)) return { data: null, error: { message: 'upstream timed out' } }
      if (titleBlocked.has(post)) return { data: null, error: null }
      if (!discarded.delete(post)) return { data: null, error: null }
      db.rows('threads').push({ id: post, channel_id: args.p_channel_id, parent_message_id: STARTER, name: 'Reopened',
        archived: false, locked: false, created_at: '2026-12-03T00:00:00Z', applied_tags: [] })
      awaiting.add(post)
      return { data: post, error: null }
    }
    return other(fn, args)
  })
}

function seed({ sendMessages = true, botType = 'bridge' as string | null } = {}) {
  const tables: Record<string, Row[]> = {
    bots: [{ id: BOT_ID, username: 'discord-bridge', bot_type: botType }],
    servers: [{ id: SERVER_ID, owner: OWNER_ID }],
    server_roles: [
      { id: EVERYONE_ROLE, server_id: SERVER_ID, name: 'everyone', color: null, position: 0, permissions: 122646786, is_default: true },
    ],
    channels: [
      { id: PAIRED, server_id: SERVER_ID, name: 'general' },
      { id: UNPAIRED, server_id: SERVER_ID, name: 'staff' },
      { id: HELP, server_id: SERVER_ID, name: 'help', type: 15 },
    ],
    channel_permission_overrides: [],
    bot_server_permissions: [{
      id: '00000000-0000-0000-0000-0000000000b9', bot_id: BOT_ID, server_id: SERVER_ID, installed_by: OWNER_ID,
      is_active: true, read_messages: true, send_messages: sendMessages,
    }],
    messages: [{ id: STARTER, channel_id: PAIRED, user_id: OWNER_ID, bot_id: null, content: [], metadata: {} }],
    threads: [
      { id: THREAD, channel_id: PAIRED, parent_message_id: STARTER, name: 'Starter', archived: false, locked: false, created_at: '2026-10-11T00:00:00Z' },
      { id: LOCKED, channel_id: PAIRED, parent_message_id: STARTER, name: 'Locked', archived: false, locked: true, created_at: '2026-10-11T00:00:00Z' },
      { id: OTHER_THREAD, channel_id: UNPAIRED, parent_message_id: STARTER, name: 'Elsewhere', archived: false, locked: false, created_at: '2026-10-11T00:00:00Z' },
    ],
    discord_bridges: [{ id: BRIDGE_ID, server_id: SERVER_ID, bot_id: BOT_ID, mode: 'self' }],
    discord_bridge_channels: [
      { id: 'pair-1', bridge_id: BRIDGE_ID, harmony_channel_id: PAIRED, discord_channel_id: '11' },
      { id: 'pair-3', bridge_id: BRIDGE_ID, harmony_channel_id: HELP, discord_channel_id: '13' },
    ],
    discord_bridge_threads: [],
    instance_config: [],
    bot_audit_log: [],
  }
  db = new FakeDb(tables)
  mocks.from.mockImplementation((table: string) => db.from(table))
  forgetBridgeConsent()
}

const AUTOMOD_BLOCKED = { error: "Blocked by the server's AutoMod", code: 'AUTOMOD_BLOCKED' }

/** Message inserts answer no row, as when the server's AutoMod drops the message. */
function dropMessageInserts() {
  mocks.from.mockImplementation((table: string) => {
    const query = db.from(table)
    if (table === 'messages') query.insert = (() => ({ select: async () => ({ data: [], error: null }) })) as any
    return query
  })
}

function app() {
  const a = express()
  a.use(express.json())
  a.use('/api/v1', new BotRestAPI().router)
  return a
}

beforeEach(() => {
  mocks.rpc.mockReset()
  mocks.from.mockReset()
  forgetBridgeConsent()
  optedOut = []
  awaiting = new Set()
  discarded = new Set()
  titleBlocked = new Set()
  reopenFailing = new Set()
  rpcs(async (fn) => {
    throw new Error(`test called unmocked rpc: ${fn}`)
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('POST /channels/:id/messages with thread_id', () => {
  it('posts into a thread of the channel and answers with its thread_id', async () => {
    seed()
    const res = await supertest(app())
      .post(`/api/v1/channels/${PAIRED}/messages`)
      .send({ content: 'in the thread', thread_id: THREAD })
    expect(res.status).toBe(201)
    expect(res.body.thread_id).toBe(THREAD)
    expect(db.rows('messages').find((m) => m.id === res.body.id)?.thread_id).toBe(THREAD)
  })

  it('refuses a thread of another channel, an unknown id and a locked thread', async () => {
    seed()
    const send = (thread_id: unknown) =>
      supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`).send({ content: 'x', thread_id })
    expect((await send(OTHER_THREAD)).status).toBe(400)
    expect((await send('not-a-thread')).status).toBe(400)
    expect((await send(LOCKED)).status).toBe(403)
  })

  it('posts into a locked thread when the bot holds Manage Threads in the channel and relays no one', async () => {
    const send = (metadata?: Record<string, unknown>) => supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`)
      .send({ content: 'from a moderator', thread_id: LOCKED, ...(metadata ? { metadata } : {}) })
    // Bit 32.
    const MANAGE_THREADS = 4294967296

    // The install's manage_channels flag carries the bit.
    seed({ botType: null })
    db.rows('bot_server_permissions')[0].manage_channels = true
    const moderator = await send()
    expect([moderator.status, moderator.body.thread_id]).toEqual([201, LOCKED])

    // @everyone's override denies the bit in the channel.
    seed({ botType: null })
    db.rows('bot_server_permissions')[0].manage_channels = true
    db.rows('channel_permission_overrides').push({
      id: 'ov-1', channel_id: PAIRED, target_type: 'role', role_id: EVERYONE_ROLE, user_id: null,
      allow_permissions: 0, deny_permissions: MANAGE_THREADS,
    })
    expect((await send()).body).toEqual({ error: 'Thread is locked' })

    // The override allows it to @everyone: a bot without the flag holds it too.
    seed({ botType: null })
    db.rows('channel_permission_overrides').push({
      id: 'ov-2', channel_id: PAIRED, target_type: 'role', role_id: EVERYONE_ROLE, user_id: null,
      allow_permissions: MANAGE_THREADS, deny_permissions: 0,
    })
    expect((await send()).status).toBe(201)
    expect(db.rows('messages').filter((m) => m.thread_id === LOCKED)).toHaveLength(1)
  })

  it('refuses a relayed message in a locked thread whatever the bot holds, as 1.9.9', async () => {
    const send = (metadata?: Record<string, unknown>) => supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`)
      .send({ content: 'from Discord', thread_id: LOCKED, ...(metadata ? { metadata } : {}) })
    const discordUser = { discord_user: { id: '1400000000000000003', username: 'dana' }, discord_message_id: '1400000000000000099' }
    const matrixUser = { bridge_author: { platform: 'matrix', id: '@dana:matrix.example', username: 'dana' } }

    // A Discord bridge bot, provisioned with manage_channels (MANAGE_THREADS).
    seed()
    db.rows('bot_server_permissions')[0].manage_channels = true
    expect([(await send(discordUser)).body, (await send()).body]).toEqual([{ error: 'Thread is locked' }, { error: 'Thread is locked' }])

    // A Matrix bridge bot.
    seed({ botType: null })
    db.rows('bots')[0].bridge_platform = 'matrix'
    db.rows('bot_server_permissions')[0].manage_channels = true
    expect((await send()).body).toEqual({ error: 'Thread is locked' })

    // Any bot naming a relayed author.
    seed({ botType: null })
    db.rows('bot_server_permissions')[0].manage_channels = true
    expect((await send(discordUser)).body).toEqual({ error: 'Thread is locked' })
    expect((await send(matrixUser)).body).toEqual({ error: 'Thread is locked' })
    expect((await send({ bridge_source: 'discord' })).body).toEqual({ error: 'Thread is locked' })

    expect(db.rows('messages').filter((m) => m.thread_id === LOCKED)).toHaveLength(0)
    expect(mocks.rpc).not.toHaveBeenCalledWith('bot_discard_post_start', expect.anything())

    // Unlocked, the relay lands.
    seed()
    db.rows('bot_server_permissions')[0].manage_channels = true
    db.rows('threads').find((t) => t.id === LOCKED)!.locked = false
    const landed = await send(discordUser)
    expect([landed.status, landed.body.thread_id]).toEqual([201, LOCKED])
  })

  it('removes the forum post the bot opened when its first message is refused', async () => {
    seed()
    const POST = '00000000-0000-0000-0000-0000000000f7'
    db.rows('threads').push({ id: POST, channel_id: PAIRED, parent_message_id: STARTER, name: 'Empty', archived: false, locked: false, created_at: '2026-12-03T00:00:00Z' })
    awaiting.add(POST)
    const refused = await supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`).send({ content: [], thread_id: POST })
    expect([refused.status, refused.body.error]).toEqual([400, 'Cannot send an empty message'])
    expect(db.rows('threads').some((t) => t.id === POST)).toBe(false)
    expect(mocks.rpc).toHaveBeenCalledWith('bot_discard_post_start', { p_bot_id: BOT_ID, p_thread_id: POST })
  })

  it('leaves the thread of a stored message alone', async () => {
    seed()
    awaiting.add(THREAD)
    const res = await supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`).send({ content: 'first', thread_id: THREAD })
    expect(res.status).toBe(201)
    expect(mocks.rpc).not.toHaveBeenCalledWith('bot_discard_post_start', expect.anything())
    expect(awaiting.has(THREAD)).toBe(true)
  })

  it('opens a discarded post again, under its id, for a message sent with that id', async () => {
    seed()
    const POST = '00000000-0000-0000-0000-0000000000f8'
    discarded.add(POST)
    const res = await supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`).send({ content: 'a later reply', thread_id: POST })
    expect([res.status, res.body.thread_id]).toEqual([201, POST])
    expect(mocks.rpc).toHaveBeenCalledWith('bot_reopen_post_start', { p_bot_id: BOT_ID, p_channel_id: PAIRED, p_thread_id: POST })

    // No discarded post under the id: as any unknown thread.
    const unknown = await supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`)
      .send({ content: 'x', thread_id: '00000000-0000-0000-0000-0000000000f9' })
    expect([unknown.status, unknown.body.error]).toEqual([400, 'thread_id is not a thread of this channel'])
  })

  it("answers AUTOMOD_BLOCKED when the discarded post's title is refused on reopening", async () => {
    seed()
    const POST = '00000000-0000-0000-0000-0000000000fa'
    discarded.add(POST)
    titleBlocked.add(POST)
    db.tables.bot_post_starts = [{ thread_id: POST, bot_id: BOT_ID, channel_id: PAIRED, discarded_at: '2026-12-03T00:00:00Z' }]
    const res = await supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`).send({ content: 'a later reply', thread_id: POST })
    expect([res.status, res.body]).toEqual([403, AUTOMOD_BLOCKED])
    expect(db.rows('messages').some((m) => m.thread_id === POST)).toBe(false)
  })

  it('answers that the thread is gone when reopening fails, held row or not', async () => {
    seed()
    const POST = '00000000-0000-0000-0000-0000000000fb'
    db.tables.bot_post_starts = [{ thread_id: POST, bot_id: BOT_ID, channel_id: PAIRED, discarded_at: '2026-12-03T00:00:00Z' }]
    reopenFailing.add(POST)
    const res = await supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`).send({ content: 'x', thread_id: POST })
    expect([res.status, res.body.error]).toEqual([400, 'thread_id is not a thread of this channel'])
  })
})

describe.each([
  ['before the insert runs', { code: '42501', message: 'A thread message is in the channel of its thread' }],
  ['while the insert runs', { code: '23503', message: 'insert or update on table "messages" violates foreign key constraint "messages_thread_id_fkey"' }],
])('a forum post that goes %s', (_when, refusal) => {
  const POST = '00000000-0000-0000-0000-0000000000f6'

  // POST awaits its first message. `race` runs at the first insert into POST, before the
  // database checks the thread: what another request or the sweep did meanwhile.
  function seedPost(race: () => void) {
    seed()
    db.rows('threads').push({ id: POST, channel_id: PAIRED, parent_message_id: STARTER, name: 'Fresh', archived: false, locked: false, created_at: '2026-12-03T00:00:00Z' })
    awaiting.add(POST)
    let raced = false
    const from = mocks.from.getMockImplementation()!
    mocks.from.mockImplementation((table: string) => {
      const query = from(table)
      if (table !== 'messages') return query
      const insert = query.insert.bind(query)
      query.insert = ((values: Row) => {
        if (!raced && values.thread_id === POST) {
          raced = true
          race()
        }
        if (values.thread_id && !db.rows('threads').some((t) => t.id === values.thread_id)) {
          return { select: async () => ({ data: null, error: { ...refusal } }) }
        }
        return insert(values)
      }) as any
      return query
    })
  }
  const send = () => supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`).send({ content: 'first words', thread_id: POST })

  it('lands in the post opened again under its id when a refused message of the bot discarded it', async () => {
    seedPost(() => {
      awaiting.delete(POST)
      discarded.add(POST)
      db.tables.threads = db.rows('threads').filter((t) => t.id !== POST)
    })
    const res = await send()
    expect([res.status, res.body.thread_id]).toEqual([201, POST])
    expect(db.rows('messages').filter((m) => m.thread_id === POST)).toHaveLength(1)
    expect(mocks.rpc).toHaveBeenCalledWith('bot_reopen_post_start', { p_bot_id: BOT_ID, p_channel_id: PAIRED, p_thread_id: POST })
  })

  it('answers that the thread is gone, without the database text, when the post cannot be opened again', async () => {
    seedPost(() => {
      awaiting.delete(POST)
      db.tables.threads = db.rows('threads').filter((t) => t.id !== POST)
    })
    const res = await send()
    expect([res.status, res.body]).toEqual([400, { error: 'thread_id is not a thread of this channel' }])
    expect(db.rows('messages').some((m) => m.thread_id === POST)).toBe(false)
  })
})

describe('a thread that cannot be read', () => {
  const POST = '00000000-0000-0000-0000-0000000000f5'

  it('answers 500 to a message sent to it and keeps the post the bot opened', async () => {
    seed()
    db.rows('threads').push({ id: POST, channel_id: PAIRED, parent_message_id: STARTER, name: 'Fresh', archived: false, locked: false, created_at: '2026-12-03T00:00:00Z' })
    awaiting.add(POST)
    db.failures.threads = { message: 'upstream timed out' }
    const res = await supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`).send({ content: 'first words', thread_id: POST })
    expect([res.status, res.body]).toEqual([500, { error: 'Thread unavailable' }])
    expect(mocks.rpc).not.toHaveBeenCalledWith('bot_discard_post_start', expect.anything())
    expect(mocks.rpc).not.toHaveBeenCalledWith('bot_reopen_post_start', expect.anything())
    expect(awaiting.has(POST)).toBe(true)

    delete db.failures.threads
    const sent = await supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`).send({ content: 'first words', thread_id: POST })
    expect([sent.status, sent.body.thread_id]).toEqual([201, POST])
  })

  it('answers 500 to a forum post opened with its message, and keeps the post', async () => {
    seed()
    const FORUM = '00000000-0000-0000-0000-0000000000c5'
    db.rows('channels').push({ id: FORUM, server_id: SERVER_ID, name: 'help', type: 15 })
    rpcs(async (fn, args) => {
      expect(fn).toBe('bot_create_thread')
      db.rows('threads').push({ id: POST, channel_id: FORUM, parent_message_id: STARTER, name: args.p_name,
        archived: false, locked: false, created_at: '2026-12-03T00:00:00Z', applied_tags: [] })
      awaiting.add(POST)
      db.failures.threads = { message: 'upstream timed out' }
      return { data: POST, error: null }
    })
    const res = await supertest(app()).post(`/api/v1/channels/${FORUM}/threads`).send({ name: 'Crash on start', message: { content: 'It crashes' } })
    expect([res.status, res.body]).toEqual([500, { error: 'Thread unavailable' }])
    expect(mocks.rpc).not.toHaveBeenCalledWith('bot_discard_post_start', expect.anything())
    expect(awaiting.has(POST)).toBe(true)
  })

  it('answers 500 on the routes that read a thread', async () => {
    seed()
    db.failures.threads = { message: 'upstream timed out' }
    db.rows('discord_bridge_threads').push({ thread_id: THREAD, bridge_id: BRIDGE_ID, discord_thread_id: '555' })
    const answers = await Promise.all([
      supertest(app()).get(`/api/v1/threads/${THREAD}`),
      supertest(app()).get(`/api/v1/channels/${PAIRED}/threads/lookup?discord_thread_id=555`),
      supertest(app()).put(`/api/v1/threads/${THREAD}/discord`).send({ discord_thread_id: '555' }),
      supertest(app()).patch(`/api/v1/threads/${THREAD}`).send({ locked: true }),
    ])
    expect(answers.map((res) => [res.status, res.body])).toEqual(Array(4).fill([500, { error: 'Thread unavailable' }]))
  })
})

describe('a channel whose type cannot be read', () => {
  it('answers 503 to a thread create and opens nothing, then opens the forum post with its message and tags', async () => {
    seed()
    const TAG = '00000000-0000-0000-0000-0000000000d7'
    const POST = '00000000-0000-0000-0000-0000000000f6'
    const calls: Record<string, unknown>[] = []
    rpcs(async (fn, args) => {
      expect(fn).toBe('bot_create_thread')
      calls.push(args)
      db.rows('threads').push({ id: POST, channel_id: HELP, parent_message_id: STARTER, name: args.p_name,
        archived: false, locked: false, created_at: '2026-12-03T00:00:00Z', applied_tags: args.p_applied_tags })
      awaiting.add(POST)
      return { data: POST, error: null }
    })
    const body = { name: 'Crash on start', applied_tags: [TAG], message: { content: 'It crashes' } }
    // The first channels read fails; the reads after it succeed.
    const route = mocks.from.getMockImplementation()!
    let failing = true
    mocks.from.mockImplementation((table: string) => {
      const query = route(table)
      if (table === 'channels' && failing) {
        failing = false
        ;(query as any).maybeSingle = async () => ({ data: null, error: { message: 'upstream timed out' } })
      }
      return query
    })
    const res = await supertest(app()).post(`/api/v1/channels/${HELP}/threads`).send(body)
    expect([res.status, res.body]).toEqual([503, { error: 'Channel unavailable' }])
    expect(calls).toEqual([])

    const opened = await supertest(app()).post(`/api/v1/channels/${HELP}/threads`).send(body)
    expect([opened.status, opened.body.applied_tags, opened.body.message?.content]).toEqual([201, [TAG], 'It crashes'])
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ p_applied_tags: [TAG] })
  })
})

describe('POST /channels/:id/threads', () => {
  it('creates a thread on a message, paired with a Discord thread, through bot_create_thread', async () => {
    seed()
    rpcs(async (fn, args) => {
      expect(fn).toBe('bot_create_thread')
      expect(args).toEqual({
        p_bot_id: BOT_ID, p_channel_id: PAIRED, p_name: 'From Discord',
        p_parent_message_id: STARTER, p_discord_thread_id: '1234567890123', p_discord_user: null,
        p_created_at: null, p_starter_discord_user_id: null, p_applied_tags: null, p_auto_archive_duration: null,
      })
      db.rows('discord_bridge_threads').push({ thread_id: THREAD, bridge_id: BRIDGE_ID, discord_thread_id: '1234567890123' })
      return { data: THREAD, error: null }
    })
    const res = await supertest(app())
      .post(`/api/v1/channels/${PAIRED}/threads`)
      .send({ name: 'From Discord', message_id: STARTER, discord_thread_id: '1234567890123' })
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ id: THREAD, channel_id: PAIRED, parent_message_id: STARTER, discord_thread_id: '1234567890123' })
  })

  it("passes the Discord thread's auto-archive duration; outside a forum one Discord does not use is ignored, as before forums", async () => {
    seed()
    const calls: Record<string, unknown>[] = []
    rpcs(async (_fn, args) => {
      calls.push(args)
      return { data: THREAD, error: null }
    })
    const create = (auto_archive_duration: unknown, channel = PAIRED) => supertest(app()).post(`/api/v1/channels/${channel}/threads`)
      .send({ name: 'x', discord_thread_id: '1234567890123', auto_archive_duration })
    expect((await create(10080)).status).toBe(201)
    expect((await create(30)).status).toBe(201)
    expect((await create('1440')).status).toBe(201)
    expect((await create(30, HELP)).status).toBe(400)
    expect((await create('1440', HELP)).status).toBe(400)
    expect(calls.map(c => c.p_auto_archive_duration)).toEqual([10080, null, null])
  })

  it('names the notice after the Discord member who started the thread, only for a paired thread', async () => {
    seed()
    const calls: Record<string, unknown>[] = []
    rpcs(async (_fn, args) => {
      calls.push(args)
      return { data: THREAD, error: null }
    })
    const dana = { id: '1400000000000000003', username: 'dana', display_name: 'Dana', avatar_url: 'https://cdn.discordapp.com/a.png', discriminator: '0', bot: true }
    await supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`)
      .send({ name: 'x', discord_thread_id: '1234567890123', discord_user: dana })
    await supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`)
      .send({ name: 'x', discord_thread_id: '1234567890124', discord_user: { id: 'dana' } })
    await supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`).send({ name: 'x', discord_user: dana })
    expect(calls.map(c => c.p_discord_user)).toEqual([
      { id: '1400000000000000003', username: 'dana', display_name: 'Dana', avatar_url: 'https://cdn.discordapp.com/a.png' },
      null,
      null,
    ])
  })

  it('refuses a Discord pair in a channel the bot does not bridge, and a bot without send_messages', async () => {
    seed()
    expect((await supertest(app()).post(`/api/v1/channels/${UNPAIRED}/threads`)
      .send({ name: 'x', discord_thread_id: '1234567890123' })).status).toBe(403)
    seed({ sendMessages: false })
    expect((await supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`).send({ name: 'x' })).status).toBe(403)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('passes the Discord thread\'s creation time and its starter message\'s author, only for a paired thread', async () => {
    seed()
    const calls: Record<string, unknown>[] = []
    rpcs(async (_fn, args) => {
      calls.push(args)
      return { data: THREAD, error: null }
    })
    const post = (body: object) => supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`).send(body)
    await post({ name: 'x', discord_thread_id: '1234567890123', created_at: '2026-11-20T10:00:00.000Z', starter_discord_user_id: '1400000000000000003' })
    await post({ name: 'x', created_at: '2026-11-20T10:00:00.000Z', starter_discord_user_id: '1400000000000000003' })
    await post({ name: 'x', discord_thread_id: '1234567890124' })
    expect(calls.map(c => [c.p_created_at, c.p_starter_discord_user_id])).toEqual([
      ['2026-11-20T10:00:00.000Z', '1400000000000000003'],
      [null, null],
      [null, null],
    ])
  })

  it('validates its body', async () => {
    seed()
    const post = (body: unknown) => supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`).send(body as object)
    expect((await post({ name: '  ' })).status).toBe(400)
    expect((await post({ name: 'x', message_id: 'nope' })).status).toBe(400)
    expect((await post({ name: 'x', discord_thread_id: 'abc' })).status).toBe(400)
    expect((await post({ name: 'x', discord_thread_id: '1234567890123', created_at: 'yesterday' })).status).toBe(400)
    expect((await post({ name: 'x', discord_thread_id: '1234567890123', starter_discord_user_id: 'dana' })).status).toBe(400)
    const inForum = (body: unknown) => supertest(app()).post(`/api/v1/channels/${HELP}/threads`).send(body as object)
    expect((await inForum({ name: 'x', applied_tags: 'question' })).status).toBe(400)
    expect((await inForum({ name: 'x', applied_tags: ['question'] })).status).toBe(400)
    expect((await inForum({ name: 'x', applied_tags: Array.from({ length: 6 }, () => STARTER) })).status).toBe(400)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('ignores applied_tags and message outside a forum, as before forums', async () => {
    seed()
    const calls: Record<string, unknown>[] = []
    rpcs(async (_fn, args) => {
      calls.push(args)
      return { data: THREAD, error: null }
    })
    const post = (body: object) => supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`).send(body)
    const answers = [
      await post({ name: 'x', applied_tags: ['1300000000000000001'] }),
      await post({ name: 'x', applied_tags: 'question' }),
      await post({ name: 'x', message: { content: 'first' } }),
      await post({ name: 'x', message: 'first' }),
    ]
    expect(answers.map((res) => [res.status, res.body.message])).toEqual(Array(4).fill([201, undefined]))
    expect(calls.map((c) => c.p_applied_tags)).toEqual([null, null, null, null])
    expect(db.rows('messages').filter((m) => m.thread_id === THREAD)).toHaveLength(0)
  })

  it('opens a forum post with its tags and answers them', async () => {
    seed()
    const tag = '00000000-0000-0000-0000-0000000000f1'
    rpcs(async (fn, args) => {
      expect(fn).toBe('bot_create_thread')
      expect(args).toMatchObject({ p_parent_message_id: null, p_applied_tags: [tag] })
      db.rows('threads').push({ id: '00000000-0000-0000-0000-0000000000f7', channel_id: HELP, parent_message_id: STARTER,
        name: 'Release 2.0', archived: false, locked: false, created_at: '2026-12-03T00:00:00Z', applied_tags: [tag] })
      return { data: '00000000-0000-0000-0000-0000000000f7', error: null }
    })
    const res = await supertest(app()).post(`/api/v1/channels/${HELP}/threads`).send({ name: 'Release 2.0', applied_tags: [tag] })
    expect(res.status).toBe(201)
    expect(res.body.applied_tags).toEqual([tag])
  })

  describe('with message', () => {
    const FORUM = '00000000-0000-0000-0000-0000000000c5'
    const POST = '00000000-0000-0000-0000-0000000000f7'

    // A forum the bridge pairs; bot_create_thread opens POST in it.
    function seedForum() {
      seed()
      db.rows('channels').push({ id: FORUM, server_id: SERVER_ID, name: 'help', type: 15 })
      db.rows('discord_bridge_channels').push({ id: 'pair-2', bridge_id: BRIDGE_ID, harmony_channel_id: FORUM, discord_channel_id: '12' })
      rpcs(async (fn, args) => {
        expect(fn).toBe('bot_create_thread')
        db.rows('threads').push({ id: POST, channel_id: FORUM, parent_message_id: STARTER, name: args.p_name,
          archived: false, locked: false, created_at: '2026-12-03T00:00:00Z', applied_tags: [] })
        awaiting.add(POST)
        return { data: POST, error: null }
      })
    }
    const open = (body: Record<string, unknown>, channel = FORUM) =>
      supertest(app()).post(`/api/v1/channels/${channel}/threads`).send({ name: 'Crash on start', ...body })

    it('opens the post with its first message and answers both', async () => {
      seedForum()
      const res = await open({ message: { content: 'It crashes', metadata: { discord_message_id: '555' } }, discord_thread_id: '555' })
      expect(res.status).toBe(201)
      expect(res.body).toMatchObject({ id: POST, channel_id: FORUM, name: 'Crash on start' })
      expect(res.body.message).toMatchObject({ channel_id: FORUM, thread_id: POST, content: 'It crashes' })
      const stored = db.rows('messages').find((m) => m.id === res.body.message.id)
      expect(stored).toMatchObject({ thread_id: POST, bot_id: BOT_ID, metadata: { discord_message_id: '555' } })
      expect(db.rows('threads').some((t) => t.id === POST)).toBe(true)
    })

    it('leaves no post when the message is refused, and answers as Create message does', async () => {
      seedForum()
      const empty = await open({ message: { content: [] } })
      expect([empty.status, empty.body]).toEqual([400, { error: 'Cannot send an empty message' }])
      expect(db.rows('threads').some((t) => t.id === POST)).toBe(false)
      expect(db.rows('messages').some((m) => m.thread_id === POST)).toBe(false)
    })

    it('takes message in a forum, as an object', async () => {
      seedForum()
      expect((await open({ message: 'x' })).body).toEqual({ error: 'message must be an object' })
      expect(mocks.rpc).not.toHaveBeenCalledWith('bot_create_thread', expect.anything())
    })

    it('answers a title AutoMod blocks as a blocked message, without the database text, and leaves no post', async () => {
      seedForum()
      const refusals = [
        { data: null, error: { code: 'P0001', message: 'AUTOMOD_BLOCKED:keyword', hint: 'No slurs here.',
          details: '{"rule_type": "keyword", "rule_name": "Slurs", "message": "No slurs here."}' } },
        { data: null, error: { code: '42501', message: 'AUTOMOD_BLOCKED', hint: 'No slurs here.' } },
        { data: null, error: null },
      ]
      for (const refusal of refusals) {
        rpcs(async () => refusal)
        const res = await open({ message: { content: 'It crashes' } })
        expect([res.status, res.body]).toEqual([403, AUTOMOD_BLOCKED])
      }
      expect(db.rows('threads').some((t) => t.id === POST)).toBe(false)
      expect(db.writesTo('messages', 'insert')).toEqual([])
    })

    it('answers a first message AutoMod drops as Create message does, and removes the post', async () => {
      seedForum()
      dropMessageInserts()
      const res = await open({ message: { content: 'blocked words' } })
      expect([res.status, res.body]).toEqual([403, AUTOMOD_BLOCKED])
      expect(db.rows('threads').some((t) => t.id === POST)).toBe(false)
      expect(discarded.has(POST)).toBe(true)

      seedForum()
      const opened = await open({})
      expect(opened.status).toBe(201)
      dropMessageInserts()
      const first = await supertest(app()).post(`/api/v1/channels/${FORUM}/messages`).send({ content: 'blocked words', thread_id: POST })
      expect([first.status, first.body]).toEqual([403, AUTOMOD_BLOCKED])
      expect(db.rows('threads').some((t) => t.id === POST)).toBe(false)
    })

    it('opens the post without a message as before: the next message sent with its id is its first', async () => {
      seedForum()
      const opened = await open({})
      expect(opened.status).toBe(201)
      expect(opened.body).not.toHaveProperty('message')
      const first = await supertest(app()).post(`/api/v1/channels/${FORUM}/messages`).send({ content: 'It crashes', thread_id: POST })
      expect([first.status, first.body.thread_id]).toEqual([201, POST])
      expect(db.rows('threads').some((t) => t.id === POST)).toBe(true)
    })
  })

  it('answers a refused tag with its sentence and code', async () => {
    seed()
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'FORUM_TAG_MODERATED', hint: 'Only members who can manage threads apply or remove this tag.' } })
    const res = await supertest(app()).post(`/api/v1/channels/${HELP}/threads`)
      .send({ name: 'x', applied_tags: ['00000000-0000-0000-0000-0000000000f2'] })
    expect(res.status).toBe(403)
    expect(res.body).toEqual({ error: 'Only members who can manage threads apply or remove this tag.', code: 'FORUM_TAG_MODERATED' })
  })

  it('maps rpc refusals to statuses', async () => {
    seed()
    mocks.rpc.mockResolvedValue({ data: null, error: { code: 'P0002', message: 'Message not found in this channel' } })
    expect((await supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`)
      .send({ name: 'x', message_id: STARTER })).status).toBe(404)
  })
})

describe('thread bits of the channel (channel_send_permission, create_thread)', () => {
  const SEND_MESSAGES = 4096
  const SEND_MESSAGES_IN_THREADS = 8192
  const CREATE_PUBLIC_THREADS = 16384
  const POST = '00000000-0000-0000-0000-0000000000f4'
  const deny = (channel: string, bits: number) => db.rows('channel_permission_overrides').push({
    id: `deny-${channel}-${bits}`, channel_id: channel, target_type: 'role', role_id: EVERYONE_ROLE, user_id: null,
    allow_permissions: 0, deny_permissions: bits,
  })
  const reply = (channel: string, thread: string, content = 'a reply') =>
    supertest(app()).post(`/api/v1/channels/${channel}/messages`).send({ content, thread_id: thread })

  it('refuses a reply in a thread where @everyone is denied Send Messages in Threads, and keeps top-level messages', async () => {
    seed({ botType: null })
    deny(PAIRED, SEND_MESSAGES_IN_THREADS)
    const refused = await reply(PAIRED, THREAD)
    expect([refused.status, refused.body]).toEqual([403, { error: 'Missing permission in this channel: send_messages_in_threads' }])
    expect((await supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`).send({ content: 'top level' })).status).toBe(201)
    expect(db.rows('messages').filter((m) => m.thread_id === THREAD)).toHaveLength(0)
  })

  it('takes a reply in a thread where @everyone is denied Send Messages only, as a member', async () => {
    seed()
    deny(PAIRED, SEND_MESSAGES)
    expect((await reply(PAIRED, THREAD)).status).toBe(201)
    expect((await supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`).send({ content: 'top level' })).status).toBe(403)
  })

  it('takes the first message of a post the bot opened with Send Messages, and its later replies with the thread bit', async () => {
    seed({ botType: null })
    deny(HELP, SEND_MESSAGES_IN_THREADS)
    db.rows('threads').push({ id: POST, channel_id: HELP, parent_message_id: STARTER, name: 'Opened', archived: false, locked: false, created_at: '2026-12-03T00:00:00Z' })
    db.tables.bot_post_starts = [{ thread_id: POST, bot_id: BOT_ID, channel_id: HELP, discarded_at: null }]
    awaiting.add(POST)
    expect((await reply(HELP, POST, 'first')).status).toBe(201)
    const second = await reply(HELP, POST, 'second')
    expect([second.status, second.body.error]).toEqual([403, 'Missing permission in this channel: send_messages_in_threads'])
    expect(db.rows('messages').filter((m) => m.thread_id === POST)).toHaveLength(1)

    // Another bot's post start is not this bot's.
    seed({ botType: null })
    deny(HELP, SEND_MESSAGES_IN_THREADS)
    db.rows('threads').push({ id: POST, channel_id: HELP, parent_message_id: STARTER, name: 'Opened', archived: false, locked: false, created_at: '2026-12-03T00:00:00Z' })
    db.tables.bot_post_starts = [{ thread_id: POST, bot_id: '00000000-0000-0000-0000-0000000000b8', channel_id: HELP, discarded_at: null }]
    expect((await reply(HELP, POST, 'first')).status).toBe(403)
  })

  it('answers 503 for the first message of a post whose start cannot be read', async () => {
    for (const table of ['bot_post_starts', 'messages']) {
      seed({ botType: null })
      deny(HELP, SEND_MESSAGES_IN_THREADS)
      db.rows('threads').push({ id: POST, channel_id: HELP, parent_message_id: STARTER, name: 'Opened', archived: false, locked: false, created_at: '2026-12-03T00:00:00Z' })
      db.tables.bot_post_starts = [{ thread_id: POST, bot_id: BOT_ID, channel_id: HELP, discarded_at: null }]
      db.failures[table] = { message: 'upstream timed out' }
      const res = await reply(HELP, POST, 'first')
      expect([table, res.status, res.body]).toEqual([table, 503, { error: 'Channel access unavailable' }])
      delete db.failures[table]
      expect((await reply(HELP, POST, 'first')).status).toBe(201)
    }
  })

  it('refuses a thread outside a forum where @everyone is denied Create Public Threads, and opens forum posts with Send Messages', async () => {
    seed({ botType: null })
    const calls: Record<string, unknown>[] = []
    rpcs(async (_fn, args) => {
      calls.push(args)
      return { data: THREAD, error: null }
    })
    deny(PAIRED, CREATE_PUBLIC_THREADS)
    deny(HELP, CREATE_PUBLIC_THREADS)
    const onMessage = await supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`).send({ name: 'x', message_id: STARTER })
    const standalone = await supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`).send({ name: 'x', discord_thread_id: '1234567890123' })
    expect([onMessage.status, onMessage.body, standalone.status, standalone.body]).toEqual([
      403, { error: 'Missing permission in this channel: create_public_threads' },
      403, { error: 'The channel is not bridged by this bot' },
    ])
    expect(calls).toEqual([])
    expect((await supertest(app()).post(`/api/v1/channels/${HELP}/threads`).send({ name: 'A post' })).status).toBe(201)
    expect(calls).toHaveLength(1)
  })

  it('keeps bridges working on a default server: threads, replies and posts', async () => {
    seed()
    rpcs(async (_fn, args) => {
      const id = args.p_channel_id === HELP ? POST : THREAD
      if (args.p_channel_id === HELP) {
        db.rows('threads').push({ id: POST, channel_id: HELP, parent_message_id: STARTER, name: 'Post', archived: false, locked: false, created_at: '2026-12-03T00:00:00Z' })
      }
      return { data: id, error: null }
    })
    const created = await supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`).send({ name: 'From Discord', message_id: STARTER, discord_thread_id: '1234567890123' })
    const post = await supertest(app()).post(`/api/v1/channels/${HELP}/threads`)
      .send({ name: 'Post', discord_thread_id: '1234567890124', message: { content: 'first', metadata: { discord_message_id: '1234567890124' } } })
    expect([created.status, post.status, (await reply(PAIRED, THREAD)).status, (await reply(HELP, POST)).status]).toEqual([201, 201, 201, 201])
  })
})

describe('relayed thread writes where @everyone is denied a thread bit (1.9.9: Send Messages)', () => {
  const SEND_MESSAGES = 4096
  const SEND_MESSAGES_IN_THREADS = 8192
  const CREATE_PUBLIC_THREADS = 16384
  const discordUser = { id: '1400000000000000003', username: 'dana' }
  const deny = (bits: number) => db.rows('channel_permission_overrides').push({
    id: `deny-${bits}`, channel_id: PAIRED, target_type: 'role', role_id: EVERYONE_ROLE, user_id: null,
    allow_permissions: 0, deny_permissions: bits,
  })
  // discord_bridge_provision_bot (20261009700001): read, send, manage_channels, manage_roles.
  const provision = () => Object.assign(db.rows('bot_server_permissions')[0], { manage_channels: true, manage_roles: true })
  const created = () => (mocks.rpc.mock.calls as Array<[string, Record<string, unknown>]>).filter(([fn]) => fn === 'bot_create_thread')
  const createRpc = () => rpcs(async (fn) => {
    expect(fn).toBe('bot_create_thread')
    return { data: THREAD, error: null }
  })
  const relay = (metadata: Record<string, unknown> = { discord_user: discordUser, discord_message_id: '1400000000000000070' }) =>
    supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`).send({ content: 'a Discord reply', thread_id: THREAD, metadata })
  const inThread = () => db.rows('messages').filter((m) => m.thread_id === THREAD)

  it('opens a Discord thread where @everyone is denied Create Public Threads', async () => {
    seed()
    provision()
    deny(CREATE_PUBLIC_THREADS)
    createRpc()
    const res = await supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`)
      .send({ name: 'From Discord', message_id: STARTER, discord_thread_id: '1400000000000000060', discord_user: discordUser })
    expect([res.status, res.body.id]).toEqual([201, THREAD])
    expect(created()).toHaveLength(1)
  })

  it('opens a bridge bot\'s thread without a Discord pair there too, and refuses both without Send Messages', async () => {
    seed()
    deny(CREATE_PUBLIC_THREADS)
    createRpc()
    expect((await supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`).send({ name: 'x', message_id: STARTER })).status).toBe(201)
    expect(created()).toHaveLength(1)

    seed()
    deny(CREATE_PUBLIC_THREADS | SEND_MESSAGES)
    mocks.rpc.mockClear()
    createRpc()
    const refused = await Promise.all([
      supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`).send({ name: 'x', message_id: STARTER }),
      supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`).send({ name: 'x', discord_thread_id: '1400000000000000061' }),
    ])
    expect(refused.map((res) => [res.status, res.body])).toEqual(
      Array(2).fill([403, { error: 'Missing permission in this channel: create_public_threads' }]),
    )
    expect(created()).toHaveLength(0)
  })

  it('takes a bridge bot\'s thread replies where @everyone is denied Send Messages in Threads, relayed or not', async () => {
    seed()
    provision()
    deny(SEND_MESSAGES_IN_THREADS)
    const relayed = await relay()
    const own = await relay({})
    expect([relayed.status, relayed.body.thread_id, own.status]).toEqual([201, THREAD, 201])
    expect(inThread()).toHaveLength(2)
    expect(inThread()[0].metadata).toMatchObject({ discord_user: { id: discordUser.id } })
  })

  it('refuses a bridge bot\'s thread reply where @everyone is denied Send Messages as well', async () => {
    seed()
    deny(SEND_MESSAGES_IN_THREADS | SEND_MESSAGES)
    const res = await relay()
    expect([res.status, res.body]).toEqual([403, { error: 'Missing permission in this channel: send_messages_in_threads' }])
    expect(inThread()).toHaveLength(0)
  })

  it('keeps the thread bits for an ordinary bot that names a relayed author', async () => {
    seed({ botType: null })
    deny(SEND_MESSAGES_IN_THREADS)
    const res = await relay()
    expect([res.status, res.body]).toEqual([403, { error: 'Missing permission in this channel: send_messages_in_threads' }])
    expect(inThread()).toHaveLength(0)
  })

  describe('of a bridge bot in a channel it does not bridge', () => {
    const bits = SEND_MESSAGES_IN_THREADS | CREATE_PUBLIC_THREADS
    const denyUnpaired = () => db.rows('channel_permission_overrides').push({
      id: 'deny-unpaired', channel_id: UNPAIRED, target_type: 'role', role_id: EVERYONE_ROLE, user_id: null,
      allow_permissions: 0, deny_permissions: bits,
    })
    const open = () => supertest(app()).post(`/api/v1/channels/${UNPAIRED}/threads`).send({ name: 'x', message_id: STARTER })
    const send = (metadata: Record<string, unknown> = {}) => supertest(app()).post(`/api/v1/channels/${UNPAIRED}/messages`)
      .send({ content: 'a reply', thread_id: OTHER_THREAD, metadata })

    const inOther = () => db.rows('messages').filter((m) => m.thread_id === OTHER_THREAD)
    const refusals = [
      [403, 'Missing permission in this channel: create_public_threads'],
      [403, 'Missing permission in this channel: send_messages_in_threads'],
    ]

    it.each([
      ['a bridge of another channel', () => {}],
      ['a bridge without pairs', () => { db.tables.discord_bridge_channels = [] }],
      ['a bridge_platform', () => {
        Object.assign(db.tables, { discord_bridges: [], discord_bridge_channels: [] })
        db.rows('bots')[0].bridge_platform = 'matrix'
      }],
    ])('takes the thread bits, a relayed author named or not, with %s', async (_name, arrange) => {
      seed()
      arrange()
      denyUnpaired()
      mocks.rpc.mockClear()
      createRpc()
      const answers = [await open(), await send(), await send({ discord_user: discordUser })]
      expect(answers.map((res) => [res.status, res.body.error])).toEqual([...refusals, refusals[1]])
      expect(created()).toHaveLength(0)
      expect(inOther()).toHaveLength(0)
    })

    describe('and that no registration names (a v1 bridge without a pairing code)', () => {
      const unregister = () => {
        seed()
        Object.assign(db.tables, { discord_bridges: [], discord_bridge_channels: [] })
        denyUnpaired()
      }

      it('takes Send Messages for a relayed author\'s message, and the thread bits for its own messages and threads', async () => {
        unregister()
        mocks.rpc.mockClear()
        createRpc()
        const relayed = await send({ discord_user: discordUser, discord_message_id: '1400000000000000090' })
        expect([relayed.status, relayed.body.thread_id]).toEqual([201, OTHER_THREAD])
        expect([await open(), await send()].map((res) => [res.status, res.body.error])).toEqual(refusals)
        expect(created()).toHaveLength(0)
        expect(inOther()).toHaveLength(1)
      })

      it('refuses the relayed message where Send Messages is denied too', async () => {
        unregister()
        db.rows('channel_permission_overrides')[0].deny_permissions = bits | SEND_MESSAGES
        expect((await send({ discord_user: discordUser })).status).toBe(403)
        expect(inOther()).toHaveLength(0)
      })

      it('answers 503 when its registration cannot be read', async () => {
        unregister()
        db.failures.discord_bridges = { message: 'upstream timed out' }
        const res = await send({ discord_user: discordUser })
        expect([res.status, res.body]).toEqual([503, { error: 'Bridge registration unavailable' }])
        expect(inOther()).toHaveLength(0)
        delete db.failures.discord_bridges
        expect((await send({ discord_user: discordUser })).status).toBe(201)
      })
    })

    it('reads no registration for a relayed message in a channel it bridges', async () => {
      seed()
      deny(SEND_MESSAGES_IN_THREADS)
      expect((await relay()).status).toBe(201)
      mocks.from.mockClear()
      mocks.rpc.mockClear()
      // matrix_user names a relayed author and no bridge pair, whose check reads the same tables.
      expect((await relay({ matrix_user: { id: '@dana:matrix.example' } })).status).toBe(201)
      expect(mocks.from.mock.calls.map(([table]) => table).filter((table) => table === 'bots' || table === 'discord_bridges')).toEqual([])
      expect(mocks.rpc.mock.calls.map(([fn]) => fn)).not.toContain('bridge_channel_platform')
    })

    it('takes Send Messages from the moment the channel is paired', async () => {
      seed()
      denyUnpaired()
      expect((await send()).status).toBe(403)
      db.rows('discord_bridge_channels').push({ id: 'pair-2', bridge_id: BRIDGE_ID, harmony_channel_id: UNPAIRED, discord_channel_id: '12' })
      expect((await send()).status).toBe(201)
    })

    it('answers 503 when the bridge\'s registration cannot be read', async () => {
      seed()
      deny(SEND_MESSAGES_IN_THREADS)
      mocks.rpc.mockImplementation(async (fn: string) => {
        expect(fn).toBe('bridge_channel_platform')
        return { data: null, error: { message: 'upstream timed out' } }
      })
      const res = await relay()
      expect([res.status, res.body]).toEqual([503, { error: 'Bridge registration unavailable' }])
      expect(inThread()).toHaveLength(0)
    })
  })

  it('answers 503 and stores nothing when the bot\'s kind cannot be read', async () => {
    seed()
    deny(SEND_MESSAGES_IN_THREADS)
    db.failures.bots = { message: 'upstream timed out' }
    const res = await relay()
    expect([res.status, res.body]).toEqual([503, { error: 'Bridge registration unavailable' }])
    expect(inThread()).toHaveLength(0)

    delete db.failures.bots
    expect((await relay()).status).toBe(201)
    expect(inThread()).toHaveLength(1)
  })
})

describe('malformed content', () => {
  const MESSAGE = '00000000-0000-0000-0000-0000000000f8'
  const card = { type: 'card', title: 'Status', fields: [] }
  const cases: Array<[unknown, string]> = [
    [card, 'content must be a string or an array of message parts'],
    [42, 'content must be a string or an array of message parts'],
    [[null], 'Each message part must be an object with a type'],
    [['text'], 'Each message part must be an object with a type'],
    [[{ type: 'text', text: card }], 'The text of a text part must be a string'],
  ]

  it('is refused by create, edit and the silent update, and nothing is written', async () => {
    seed()
    const stored = [{ type: 'text', text: 'first' }]
    db.rows('messages').push({ id: MESSAGE, channel_id: PAIRED, thread_id: null, user_id: null, bot_id: BOT_ID, content: stored, metadata: {} })
    const count = db.rows('messages').length
    for (const [content, error] of cases) {
      const posted = await supertest(app()).post(`/api/v1/channels/${PAIRED}/messages`).send({ content })
      expect([posted.status, posted.body]).toEqual([400, { error }])
      const edited = await supertest(app()).patch(`/api/v1/messages/${MESSAGE}`).send({ content })
      expect([edited.status, edited.body]).toEqual([400, { error }])
      expect((await supertest(app()).patch(`/api/v1/messages/${MESSAGE}/content-silent`).send({ content })).status).toBe(400)
    }
    expect(db.rows('messages')).toHaveLength(count)
    expect(db.rows('messages').find((m) => m.id === MESSAGE)?.content).toEqual(stored)
  })
})

describe('changes of the bot\'s message in a thread (messageThread\'s bits)', () => {
  const SEND_MESSAGES = 4096
  const SEND_MESSAGES_IN_THREADS = 8192
  const REPLY = '00000000-0000-0000-0000-0000000000f5'
  const TOP_LEVEL = '00000000-0000-0000-0000-0000000000f6'
  const denied = (bits: number, threadId: string, botType: string | null) => {
    seed({ botType })
    if (bits > 0) {
      db.rows('channel_permission_overrides').push({
        id: 'deny', channel_id: PAIRED, target_type: 'role', role_id: EVERYONE_ROLE, user_id: null, allow_permissions: 0, deny_permissions: bits,
      })
    }
    const row = { channel_id: PAIRED, user_id: null, bot_id: BOT_ID, content: [{ type: 'text', text: 'first' }], metadata: {} }
    db.rows('messages').push({ ...row, id: REPLY, thread_id: threadId }, { ...row, id: TOP_LEVEL, thread_id: null })
    rpcs(async (fn) => {
      expect(fn).toBe('update_message_content_silent')
      return { data: true, error: null }
    })
  }
  const changes = async (id: string) => {
    const answers = [
      await supertest(app()).patch(`/api/v1/messages/${id}`).send({ content: 'edited' }),
      await supertest(app()).patch(`/api/v1/messages/${id}/content-silent`).send({ content: [{ type: 'text', text: 're-signed' }] }),
      await supertest(app()).patch(`/api/v1/messages/${id}/metadata`).send({ metadata: { note: 'kept' } }),
    ]
    return answers.map((res) => res.status)
  }

  it.each([null, 'bridge'])('pass where @everyone is denied Send Messages and may send in threads (bot_type %s); top-level ones stay refused', async (botType) => {
    denied(SEND_MESSAGES, THREAD, botType)
    expect(await changes(REPLY)).toEqual([200, 200, 200])
    expect(db.rows('messages').find((m) => m.id === REPLY)).toMatchObject({ content: [{ type: 'text', text: 'edited' }], metadata: { note: 'kept' } })
    expect(await changes(TOP_LEVEL)).toEqual([403, 403, 403])
  })

  it.each([
    ['nothing is denied', 0, THREAD],
    ['only Send Messages in Threads is denied', SEND_MESSAGES_IN_THREADS, THREAD],
    ['the thread is locked', 0, LOCKED],
  ])('pass where %s', async (_name, bits, threadId) => {
    denied(bits, threadId, null)
    expect(await changes(REPLY)).toEqual([200, 200, 200])
    expect(await changes(TOP_LEVEL)).toEqual([200, 200, 200])
  })

  it('are refused where both are denied', async () => {
    denied(SEND_MESSAGES | SEND_MESSAGES_IN_THREADS, THREAD, null)
    expect(await changes(REPLY)).toEqual([403, 403, 403])
    expect(db.writesTo('messages')).toEqual([])
  })

  it('of a person\'s reply store the bridge\'s Discord mapping where only Send Messages is denied', async () => {
    denied(SEND_MESSAGES, THREAD, 'bridge')
    const MEMBER_REPLY = '00000000-0000-0000-0000-0000000000f7'
    db.rows('messages').push({ id: MEMBER_REPLY, channel_id: PAIRED, thread_id: THREAD, user_id: OWNER_ID, bot_id: null, content: [], metadata: {} })
    const res = await supertest(app()).patch(`/api/v1/messages/${MEMBER_REPLY}/metadata`).send({ metadata: { discord_message_id: '1400000000000000080' } })
    expect(res.status).toBe(200)
    expect(db.rows('messages').find((m) => m.id === MEMBER_REPLY)!.metadata).toEqual({ discord_message_id: '1400000000000000080' })
  })
})

describe('POST /channels/:id/threads with a Discord thread already paired', () => {
  it('answers 409 when the pair is a thread of another channel, and nothing of it', async () => {
    seed()
    db.rows('discord_bridge_channels').push({ id: 'pair-2', bridge_id: BRIDGE_ID, harmony_channel_id: UNPAIRED, discord_channel_id: '12' })
    // bot_create_thread answers the standing pair first: OTHER_THREAD, in UNPAIRED.
    rpcs(async () => ({ data: OTHER_THREAD, error: null }))
    const res = await supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`)
      .send({ name: 'x', discord_thread_id: '1234567890123', message_id: STARTER })
    expect([res.status, res.body]).toEqual([409, { error: 'The Discord thread is paired with a thread of another channel' }])
    expect(db.rows('bot_audit_log')).toEqual([])

    rpcs(async () => ({ data: THREAD, error: null }))
    expect((await supertest(app()).post(`/api/v1/channels/${PAIRED.toUpperCase()}/threads`)
      .send({ name: 'x', discord_thread_id: '1234567890123' })).status).not.toBe(409)
  })
})

describe('a paired forum post\'s tags', () => {
  const BUG = '00000000-0000-0000-0000-0000000000e1'
  const SOLVED = '00000000-0000-0000-0000-0000000000e2'

  function seedTags() {
    seed()
    db.tables.forum_tags = [
      { id: BUG, channel_id: HELP, name: 'bug', moderated: false, position: 0 },
      { id: SOLVED, channel_id: HELP, name: 'solved', moderated: true, position: 1 },
    ]
  }
  const open = () => supertest(app()).post(`/api/v1/channels/${HELP}/threads`)
    .send({ name: 'Crash', discord_thread_id: '1234567890123', applied_tags: [BUG, SOLVED] })

  it('keeps moderated tags for a bridge holding Manage Threads, and drops them otherwise', async () => {
    const tags: unknown[] = []
    const POST = '00000000-0000-0000-0000-0000000000f2'
    seedTags()
    db.rows('threads').push({ id: POST, channel_id: HELP, parent_message_id: STARTER, name: 'Crash', archived: false, locked: false, created_at: '2026-12-03T00:00:00Z' })
    rpcs(async (_fn, args) => {
      tags.push(args.p_applied_tags)
      return { data: POST, error: null }
    })
    expect((await open()).status).toBe(201)
    db.rows('bot_server_permissions')[0].manage_channels = true
    expect((await open()).status).toBe(201)
    expect(tags).toEqual([[BUG], [BUG, SOLVED]])
  })
})

describe('a forum post the bot opened that a moderator locked', () => {
  it('stays when the bot\'s message is refused', async () => {
    seed()
    const POST = '00000000-0000-0000-0000-0000000000f3'
    db.rows('threads').push({ id: POST, channel_id: HELP, parent_message_id: STARTER, name: 'Empty', archived: false, locked: true, created_at: '2026-12-03T00:00:00Z' })
    awaiting.add(POST)
    const res = await supertest(app()).post(`/api/v1/channels/${HELP}/messages`).send({ content: 'x', thread_id: POST })
    expect([res.status, res.body]).toEqual([403, { error: 'Thread is locked' }])
    expect(mocks.rpc).not.toHaveBeenCalledWith('bot_discard_post_start', expect.anything())
    expect(db.rows('threads').filter((t) => t.id === POST)).toHaveLength(1)
  })
})

describe('thread pairs', () => {
  it('finds a Harmony thread by its Discord thread id, only in its own channel', async () => {
    seed()
    db.rows('discord_bridge_threads').push({ thread_id: THREAD, bridge_id: BRIDGE_ID, discord_thread_id: '555' })
    const found = await supertest(app()).get(`/api/v1/channels/${PAIRED}/threads/lookup?discord_thread_id=555`)
    expect(found.status).toBe(200)
    expect(found.body).toMatchObject({ id: THREAD, discord_thread_id: '555' })
    expect((await supertest(app()).get(`/api/v1/channels/${PAIRED}/threads/lookup?discord_thread_id=556`)).status).toBe(404)
    expect((await supertest(app()).get(`/api/v1/channels/${UNPAIRED}/threads/lookup?discord_thread_id=555`)).status).toBe(404)
  })

  it('reads a thread and pairs a Harmony-created one once', async () => {
    seed()
    const read = await supertest(app()).get(`/api/v1/threads/${THREAD}`)
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({ id: THREAD, name: 'Starter', discord_thread_id: null })

    const paired = await supertest(app()).put(`/api/v1/threads/${THREAD}/discord`).send({ discord_thread_id: '777' })
    expect(paired.status).toBe(200)
    expect(paired.body.discord_thread_id).toBe('777')
    expect((await supertest(app()).put(`/api/v1/threads/${THREAD}/discord`).send({ discord_thread_id: '777' })).status).toBe(200)
    const other = await supertest(app()).put(`/api/v1/threads/${THREAD}/discord`).send({ discord_thread_id: '778' })
    expect(other.status).toBe(409)
    expect(other.body.discord_thread_id).toBe('777')
    expect(db.rows('discord_bridge_threads').filter((r) => r.thread_id === THREAD).map((r) => r.discord_thread_id)).toEqual(['777'])
  })

  it('pairs only threads of bridged channels', async () => {
    seed()
    expect((await supertest(app()).put(`/api/v1/threads/${OTHER_THREAD}/discord`).send({ discord_thread_id: '1' })).status).toBe(403)
    expect((await supertest(app()).put(`/api/v1/threads/${THREAD}/discord`).send({ discord_thread_id: 'x' })).status).toBe(400)
  })
})

describe('a thread title and its members\' opt-outs', () => {
  const read = (id = THREAD) => supertest(app()).get(`/api/v1/threads/${id}`)

  it('is Thread for a bridge whose platform the thread\'s creator opted out of, and stays readable', async () => {
    seed()
    db.rows('threads')[0].created_by = OWNER_ID
    db.rows('messages')[0].user_id = null
    expect((await read()).body.name).toBe('Starter')

    optedOut = [OWNER_ID]
    forgetBridgeConsent()
    const res = await read()
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ id: THREAD, parent_message_id: STARTER, name: 'Thread' })
  })

  it('is Thread when the author of the starter message, or the member its notice names, opted out', async () => {
    optedOut = [OWNER_ID]
    seed()
    expect((await read()).body.name).toBe('Thread')

    db.rows('messages')[0].user_id = null
    expect((await read()).body.name).toBe('Starter')
    Object.assign(db.rows('messages')[0], { is_system: true, metadata: { type: 'thread_created', actor_id: OWNER_ID, thread_id: THREAD } })
    expect((await read()).body.name).toBe('Thread')
  })

  it('hides it on every route that answers a thread', async () => {
    optedOut = [OWNER_ID]
    seed()
    db.rows('threads')[0].created_by = OWNER_ID
    db.rows('discord_bridge_threads').push({ thread_id: THREAD, bridge_id: BRIDGE_ID, discord_thread_id: '555' })
    expect((await supertest(app()).get(`/api/v1/channels/${PAIRED}/threads/lookup?discord_thread_id=555`)).body.name).toBe('Thread')
    expect((await supertest(app()).put(`/api/v1/threads/${THREAD}/discord`).send({ discord_thread_id: '555' })).body.name).toBe('Thread')
    // A message holds one thread: bot_create_thread answers the one already there.
    rpcs(async () => ({ data: THREAD, error: null }))
    const existing = await supertest(app()).post(`/api/v1/channels/${PAIRED}/threads`).send({ name: 'x', message_id: STARTER })
    expect(existing.body.name).toBe('Thread')
  })

  it('answers 500 without a title while the starter message cannot be read, and Thread once it is gone', async () => {
    seed()
    expect((await read()).body.name).toBe('Starter')
    db.failures.messages = { message: 'offline' }
    const failed = await read()
    expect(failed.status).toBe(500)
    expect(failed.body).not.toHaveProperty('name')
    delete db.failures.messages
    db.rows('messages').splice(0)
    expect((await read()).body.name).toBe('Thread')
  })

  it('answers 500 without a title while the opt-outs or the pairing cannot be read', async () => {
    seed()
    for (const fn of ['bridge_member_optout_ids', 'bridge_channel_platform']) {
      forgetBridgeConsent()
      rpcs(async (name) => { throw new Error(`test called unmocked rpc: ${name}`) })
      const original = mocks.rpc.getMockImplementation()!
      mocks.rpc.mockImplementation(async (name: string, args: any) =>
        name === fn ? { data: null, error: { message: 'offline' } } : original(name, args))
      const failed = await read()
      expect(failed.status).toBe(500)
      expect(failed.body).not.toHaveProperty('name')
    }
  })

  it('reaches an ordinary bot, without reading the starter message', async () => {
    optedOut = [OWNER_ID]
    seed()
    db.rows('bots')[0].bot_type = null
    db.failures.messages = { message: 'offline' }
    expect((await read()).body.name).toBe('Starter')
  })
})
