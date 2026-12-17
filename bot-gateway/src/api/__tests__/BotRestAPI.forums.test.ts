/**
 * Forum routes a Discord bridge relies on (bridge_forums, Harmony 1.9.10): reading a forum,
 * writing its tags, and changing a thread the bridge paired. bot_update_thread, bot_save_forum_tag
 * and bot_delete_forum_tag are rpcs; their SQL is covered by pgTAP test 420.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import supertest from 'supertest'
import { FakeDb, type Row } from '../../__tests__/fakeSupabase.js'

const BOT_ID = '00000000-0000-0000-0000-0000000000b0'
const SERVER_ID = '00000000-0000-0000-0000-00000000005a'
const OWNER_ID = '00000000-0000-0000-0000-0000000000a1'
const FORUM = '00000000-0000-0000-0000-0000000000c1'
const OTHER_FORUM = '00000000-0000-0000-0000-0000000000c2'
const TEXT = '00000000-0000-0000-0000-0000000000c3'
const HIDDEN = '00000000-0000-0000-0000-0000000000c4'
const EVERYONE_ROLE = '00000000-0000-0000-0000-0000000000e0'
const BRIDGE_ID = '00000000-0000-0000-0000-0000000000d0'
const NOTICE = '00000000-0000-0000-0000-0000000000f1'
const POST = '00000000-0000-0000-0000-0000000000a7'
const HIDDEN_POST = '00000000-0000-0000-0000-0000000000a8'
const TAG_BUG = '00000000-0000-0000-0000-0000000000e1'
const TAG_SOLVED = '00000000-0000-0000-0000-0000000000e2'
const VIEW_CHANNEL = 2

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
let calls: Array<{ fn: string; args: Record<string, unknown> }>
type Rpc = (fn: string, args: Record<string, unknown>) => Promise<unknown>

/** Consent lookups answered as an unrestricted Discord bridge, every other rpc by `other`. */
function rpcs(other: Rpc) {
  mocks.rpc.mockImplementation(async (fn: string, args: Record<string, unknown>) => {
    if (fn === 'bridge_channel_platform') return { data: 'discord', error: null }
    if (fn === 'bridge_member_optout_ids') return { data: { user_ids: [] }, error: null }
    calls.push({ fn, args })
    return other(fn, args)
  })
}

// A bridge install as discord_bridge_provision_bot makes it: read, send and manage_channels
// (MANAGE_CHANNELS and MANAGE_THREADS).
function seed({ bridgeBot = true, manageChannels = true } = {}) {
  const tables: Record<string, Row[]> = {
    bots: [{ id: BOT_ID, username: 'discord-bridge', bot_type: bridgeBot ? 'bridge' : null }],
    servers: [{ id: SERVER_ID, owner: OWNER_ID }],
    server_roles: [
      { id: EVERYONE_ROLE, server_id: SERVER_ID, name: 'everyone', color: null, position: 0, permissions: 122646786, is_default: true },
    ],
    channels: [
      { id: FORUM, server_id: SERVER_ID, name: 'help', type: 15 },
      { id: OTHER_FORUM, server_id: SERVER_ID, name: 'ideas', type: 15 },
      { id: TEXT, server_id: SERVER_ID, name: 'general', type: 0 },
      { id: HIDDEN, server_id: SERVER_ID, name: 'staff', type: 15 },
    ],
    channel_permission_overrides: [
      { id: 'ov1', channel_id: HIDDEN, target_type: 'role', role_id: EVERYONE_ROLE, user_id: null, allow_permissions: 0, deny_permissions: VIEW_CHANNEL },
    ],
    bot_server_permissions: [{
      id: '00000000-0000-0000-0000-0000000000b9', bot_id: BOT_ID, server_id: SERVER_ID, installed_by: OWNER_ID,
      is_active: true, read_messages: true, send_messages: true, manage_channels: manageChannels,
    }],
    messages: [{
      id: NOTICE, channel_id: FORUM, user_id: null, bot_id: null, is_system: true, content: [],
      metadata: { type: 'thread_created', actor_id: OWNER_ID, thread_id: POST, thread_name: 'Crash on start' },
    }],
    threads: [
      { id: POST, channel_id: FORUM, parent_message_id: NOTICE, name: 'Crash on start', archived: false, locked: false,
        created_at: '2026-12-01T00:00:00Z', created_by: OWNER_ID, applied_tags: [TAG_BUG], pinned: false },
      { id: HIDDEN_POST, channel_id: HIDDEN, parent_message_id: NOTICE, name: 'Staff only', archived: false, locked: false,
        created_at: '2026-12-01T00:00:00Z', created_by: OWNER_ID, applied_tags: [], pinned: false },
    ],
    forum_settings: [
      { channel_id: FORUM, require_tag: true, default_sort: 'creation', default_layout: 'gallery',
        default_reaction_emoji: '👍', default_reaction_emoji_id: null },
    ],
    forum_tags: [
      { id: TAG_SOLVED, channel_id: FORUM, name: 'Solved', emoji: null, emoji_id: null, moderated: true, position: 1, created_at: '2026-12-01T00:00:00Z' },
      { id: TAG_BUG, channel_id: FORUM, name: 'Bug', emoji: '🐛', emoji_id: null, moderated: false, position: 0, created_at: '2026-12-01T00:00:00Z' },
    ],
    discord_bridges: [{ id: BRIDGE_ID, server_id: SERVER_ID, bot_id: BOT_ID, mode: 'self' }],
    discord_bridge_channels: [
      { id: 'pair-1', bridge_id: BRIDGE_ID, harmony_channel_id: FORUM, discord_channel_id: '11' },
      { id: 'pair-2', bridge_id: BRIDGE_ID, harmony_channel_id: TEXT, discord_channel_id: '12' },
    ],
    discord_bridge_threads: [{ thread_id: POST, bridge_id: BRIDGE_ID, discord_thread_id: '9001' }],
    instance_config: [],
    bot_audit_log: [],
  }
  db = new FakeDb(tables)
  mocks.from.mockImplementation((table: string) => db.from(table))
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
  calls = []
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

describe('GET /channels/:id/forum', () => {
  it('answers the forum settings and its tags in position order', async () => {
    seed()
    const res = await supertest(app()).get(`/api/v1/channels/${FORUM}/forum`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      channel_id: FORUM, require_tag: true, default_sort: 'creation', default_layout: 'gallery',
      default_reaction_emoji: '👍', default_reaction_emoji_id: null,
      tags: [
        { id: TAG_BUG, name: 'Bug', emoji: '🐛', emoji_id: null, moderated: false, position: 0 },
        { id: TAG_SOLVED, name: 'Solved', emoji: null, emoji_id: null, moderated: true, position: 1 },
      ],
    })
  })

  it('answers 404 for a text channel and for a forum the bot cannot read', async () => {
    seed()
    expect((await supertest(app()).get(`/api/v1/channels/${TEXT}/forum`)).status).toBe(404)
    expect((await supertest(app()).get(`/api/v1/channels/${HIDDEN}/forum`)).status).toBe(404)
    expect((await supertest(app()).get(`/api/v1/channels/not-a-uuid/forum`)).status).toBe(404)
  })
})

describe('forum tag writes', () => {
  const tagRow = (over: Row = {}) => ({ id: TAG_BUG, channel_id: FORUM, name: 'Docs', emoji: '📄', emoji_id: null, moderated: false, position: 2, ...over })

  it('creates a tag through bot_save_forum_tag with only the tag fields, and answers it', async () => {
    seed()
    rpcs(async () => ({ data: tagRow(), error: null }))
    const res = await supertest(app())
      .post(`/api/v1/channels/${FORUM}/forum/tags`)
      .send({ name: 'Docs', emoji: '📄', moderated: false, position: 99, id: 'x' })
    expect(res.status).toBe(201)
    expect(res.body).toEqual({ id: TAG_BUG, name: 'Docs', emoji: '📄', emoji_id: null, moderated: false, position: 2 })
    expect(calls).toEqual([{
      fn: 'bot_save_forum_tag',
      args: { p_bot_id: BOT_ID, p_channel_id: FORUM, p_tag_id: null, p_tag: { name: 'Docs', emoji: '📄', moderated: false } },
    }])
  })

  it('changes and deletes a tag', async () => {
    seed()
    rpcs(async (fn) => fn === 'bot_delete_forum_tag' ? { data: true, error: null } : { data: [tagRow({ moderated: true })], error: null })
    const patched = await supertest(app()).patch(`/api/v1/channels/${FORUM}/forum/tags/${TAG_BUG}`).send({ moderated: true })
    expect(patched.status).toBe(200)
    expect(patched.body.moderated).toBe(true)
    const deleted = await supertest(app()).delete(`/api/v1/channels/${FORUM}/forum/tags/${TAG_BUG}`)
    expect(deleted.status).toBe(204)
    expect(calls.map((c) => [c.fn, c.args.p_tag_id])).toEqual([['bot_save_forum_tag', TAG_BUG], ['bot_delete_forum_tag', TAG_BUG]])
  })

  it('records each tag and settings write in the bot audit log, and no write that changed nothing', async () => {
    seed()
    const audit = () => db.rows('bot_audit_log').map((row) => [row.action_type, row.channel_id, row.metadata])
    rpcs(async (fn) => fn === 'bot_save_forum_tag' ? { data: tagRow(), error: null }
      : fn === 'bot_delete_forum_tag' ? { data: true, error: null } : { data: null, error: null })
    await supertest(app()).post(`/api/v1/channels/${FORUM}/forum/tags`).send({ name: 'Docs', emoji: '📄' })
    await supertest(app()).patch(`/api/v1/channels/${FORUM}/forum/tags/${TAG_BUG}`).send({ moderated: true })
    await supertest(app()).delete(`/api/v1/channels/${FORUM}/forum/tags/${TAG_BUG}`)
    await supertest(app()).patch(`/api/v1/channels/${FORUM}/forum`).send({ require_tag: true })
    expect(audit()).toEqual([
      ['forum_tag_created', FORUM, { channel_id: FORUM, tag_id: TAG_BUG, fields: ['name', 'emoji'] }],
      ['forum_tag_updated', FORUM, { channel_id: FORUM, tag_id: TAG_BUG, fields: ['moderated'] }],
      ['forum_tag_deleted', FORUM, { channel_id: FORUM, tag_id: TAG_BUG }],
      ['forum_updated', FORUM, { channel_id: FORUM, fields: ['require_tag'] }],
    ])

    // A tag already gone, and a refused write.
    db.rows('bot_audit_log').length = 0
    rpcs(async (fn) => fn === 'bot_delete_forum_tag' ? { data: false, error: null }
      : { data: null, error: { message: 'FORUM_TAG_DUPLICATE', code: '22023' } })
    await supertest(app()).delete(`/api/v1/channels/${FORUM}/forum/tags/${TAG_BUG}`)
    await supertest(app()).post(`/api/v1/channels/${FORUM}/forum/tags`).send({ name: 'bug' })
    expect(audit()).toEqual([])
  })

  it('answers the coded refusals: 409 for a taken name, 400 past 20 tags, 404 for an unknown tag', async () => {
    seed()
    const refuse = (message: string, code: string, hint?: string) => rpcs(async () => ({ data: null, error: { message, code, hint } }))
    refuse('FORUM_TAG_DUPLICATE', '22023', 'Two tags have the same name.')
    const taken = await supertest(app()).post(`/api/v1/channels/${FORUM}/forum/tags`).send({ name: 'bug' })
    expect([taken.status, taken.body]).toEqual([409, { error: 'Two tags have the same name.', code: 'FORUM_TAG_DUPLICATE' }])
    refuse('FORUM_TAGS_LIMIT', '22023', 'A forum has at most 20 tags.')
    expect((await supertest(app()).post(`/api/v1/channels/${FORUM}/forum/tags`).send({ name: 'x' })).status).toBe(400)
    refuse('Tag not found', 'P0002')
    expect((await supertest(app()).patch(`/api/v1/channels/${FORUM}/forum/tags/${TAG_SOLVED}`).send({ name: 'x' })).status).toBe(404)
  })

  it('refuses a bot whose bridge does not pair the forum, and an empty body, before any rpc', async () => {
    seed()
    expect((await supertest(app()).post(`/api/v1/channels/${OTHER_FORUM}/forum/tags`).send({ name: 'x' })).status).toBe(403)
    expect((await supertest(app()).post(`/api/v1/channels/${FORUM}/forum/tags`).send({})).status).toBe(400)
    expect((await supertest(app()).delete(`/api/v1/channels/${HIDDEN}/forum/tags/${TAG_BUG}`)).status).toBe(404)
    seed({ bridgeBot: false })
    forgetBridgeConsent()
    expect((await supertest(app()).post(`/api/v1/channels/${FORUM}/forum/tags`).send({ name: 'x' })).status).toBe(403)
    expect(calls).toEqual([])
  })
})

describe('a forum whose access cannot be read', () => {
  it('answers 503 to tag and settings writes, before any rpc, and 404 to a read', async () => {
    const tags = `/api/v1/channels/${FORUM}/forum/tags`
    for (const table of ['channels', 'bot_server_permissions', 'server_roles', 'channel_permission_overrides']) {
      seed()
      db.failures[table] = { message: 'upstream timed out' }
      const writes = [
        await supertest(app()).post(tags).send({ name: 'Idea' }),
        await supertest(app()).patch(`${tags}/${TAG_BUG}`).send({ name: 'Defect' }),
        await supertest(app()).delete(`${tags}/${TAG_BUG}`),
        await supertest(app()).patch(`/api/v1/channels/${FORUM}/forum`).send({ require_tag: false }),
      ]
      expect([table, ...writes.map((res) => [res.status, res.body])]).toEqual([
        table, ...Array(4).fill([503, { error: 'Channel access unavailable' }]),
      ])
      expect((await supertest(app()).get(`/api/v1/channels/${FORUM}/forum`)).status).toBe(404)
    }
    expect(calls).toEqual([])
  })

  it('keeps 404 for a forum the bot cannot see or may not read', async () => {
    const write = (forum: string) => supertest(app()).post(`/api/v1/channels/${forum}/forum/tags`).send({ name: 'Idea' })
    seed()
    expect((await write(HIDDEN)).status).toBe(404)
    db.rows('bot_server_permissions')[0].read_messages = false
    expect((await write(FORUM)).status).toBe(404)
  })
})

describe('PATCH /channels/:id/forum', () => {
  it('sets the forum settings through bot_update_forum_settings and answers the forum', async () => {
    seed()
    rpcs(async (_fn, args) => {
      Object.assign(db.rows('forum_settings').find((r) => r.channel_id === args.p_channel_id)!, args.p_settings)
      return { data: null, error: null }
    })
    const res = await supertest(app())
      .patch(`/api/v1/channels/${FORUM}/forum`)
      .send({ require_tag: false, default_sort: 'activity', default_layout: 'list', default_reaction_emoji: null, tags: [] })
    expect(res.status).toBe(200)
    expect(calls).toEqual([{
      fn: 'bot_update_forum_settings',
      args: { p_bot_id: BOT_ID, p_channel_id: FORUM, p_settings: { require_tag: false, default_sort: 'activity', default_layout: 'list', default_reaction_emoji: null } },
    }])
    expect(res.body).toMatchObject({ channel_id: FORUM, require_tag: false, default_sort: 'activity', default_reaction_emoji: null })
  })

  it('answers the coded refusal and refuses an empty body', async () => {
    seed()
    rpcs(async () => ({ data: null, error: { message: 'FORUM_SETTING_INVALID', code: '22023', hint: 'default_sort is not a forum setting or not a value it takes.' } }))
    const bad = await supertest(app()).patch(`/api/v1/channels/${FORUM}/forum`).send({ default_sort: 'random' })
    expect([bad.status, bad.body.code]).toEqual([400, 'FORUM_SETTING_INVALID'])
    expect((await supertest(app()).patch(`/api/v1/channels/${FORUM}/forum`).send({})).status).toBe(400)
    expect((await supertest(app()).patch(`/api/v1/channels/${OTHER_FORUM}/forum`).send({ require_tag: true })).status).toBe(403)
  })
})

describe('PATCH /threads/:id', () => {
  it('changes a paired post through bot_update_thread and answers the thread with pinned and tags', async () => {
    seed()
    rpcs(async (_fn, args) => {
      const t = db.rows('threads').find((r) => r.id === args.p_thread_id)!
      Object.assign(t, args.p_patch)
      return { data: args.p_thread_id, error: null }
    })
    const res = await supertest(app())
      .patch(`/api/v1/threads/${POST}`)
      .send({ locked: true, pinned: true, applied_tags: [TAG_SOLVED], auto_archive_duration: 10080, created_by: null })
    expect(res.status).toBe(200)
    expect(calls).toEqual([{
      fn: 'bot_update_thread',
      args: { p_bot_id: BOT_ID, p_thread_id: POST, p_patch: { locked: true, pinned: true, applied_tags: [TAG_SOLVED], auto_archive_duration: 10080 } },
    }])
    expect(res.body).toMatchObject({
      id: POST, name: 'Crash on start', locked: true, pinned: true, applied_tags: [TAG_SOLVED], auto_archive_duration: 10080,
      discord_thread_id: '9001',
    })
  })

  it('passes the id of the Discord starter with a rename, and with nothing else', async () => {
    seed()
    rpcs(async (_fn, args) => ({ data: args.p_thread_id, error: null }))
    const starter = { id: '4200000000000000042', username: 'mona', avatar_url: 'https://cdn.discordapp.com/a.png' }
    await supertest(app()).patch(`/api/v1/threads/${POST}`).send({ name: 'Renamed', discord_user: starter })
    await supertest(app()).patch(`/api/v1/threads/${POST}`).send({ locked: true, discord_user: starter })
    await supertest(app()).patch(`/api/v1/threads/${POST}`).send({ name: 'Renamed', discord_user: { id: 'not a snowflake' } })
    expect(calls.map((c) => c.args.p_patch)).toEqual([
      { name: 'Renamed', discord_user: { id: '4200000000000000042' } },
      { locked: true },
      { name: 'Renamed' },
    ])
    expect((await supertest(app()).patch(`/api/v1/threads/${POST}`).send({ discord_user: starter })).status).toBe(400)
    expect(db.rows('bot_audit_log').map((row) => row.metadata.fields)).toEqual([['name'], ['locked'], ['name']])
  })

  it('answers the coded refusal of bot_update_thread', async () => {
    seed()
    rpcs(async () => ({ data: null, error: { message: 'BRIDGE_THREAD_NOT_PAIRED', code: '42501', hint: 'Only the bridge that paired the thread changes it.' } }))
    const res = await supertest(app()).patch(`/api/v1/threads/${POST}`).send({ locked: true })
    expect([res.status, res.body]).toEqual([403, { error: 'Only the bridge that paired the thread changes it.', code: 'BRIDGE_THREAD_NOT_PAIRED' }])
  })

  it('answers a name AutoMod blocks with AUTOMOD_BLOCKED, without the database text', async () => {
    seed()
    const refusals = [
      { data: null, error: { code: 'P0001', message: 'AUTOMOD_BLOCKED:keyword', hint: 'No slurs here.',
        details: '{"rule_type": "keyword", "rule_name": "Slurs", "message": "No slurs here."}' } },
      { data: null, error: { code: '42501', message: 'AUTOMOD_BLOCKED', hint: 'No slurs here.' } },
      { data: null, error: null },
    ]
    for (const refusal of refusals) {
      rpcs(async () => refusal)
      const res = await supertest(app()).patch(`/api/v1/threads/${POST}`).send({ name: 'blocked words' })
      expect([res.status, res.body]).toEqual([403, { error: "Blocked by the server's AutoMod", code: 'AUTOMOD_BLOCKED' }])
    }
    expect(db.rows('threads').find((t) => t.id === POST)!.name).toBe('Crash on start')
    expect(db.rows('bot_audit_log')).toEqual([])
  })

  it('refuses an empty change, an unreadable thread and a bot whose bridge does not pair the channel', async () => {
    seed()
    expect((await supertest(app()).patch(`/api/v1/threads/${POST}`).send({ created_by: null })).status).toBe(400)
    expect((await supertest(app()).patch(`/api/v1/threads/${HIDDEN_POST}`).send({ locked: true })).status).toBe(404)
    seed({ bridgeBot: false })
    forgetBridgeConsent()
    expect((await supertest(app()).patch(`/api/v1/threads/${POST}`).send({ locked: true })).status).toBe(403)
    expect(calls).toEqual([])
  })

  it('GET /threads/:id answers pinned', async () => {
    seed()
    const res = await supertest(app()).get(`/api/v1/threads/${POST}`)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ id: POST, pinned: false, applied_tags: [TAG_BUG], auto_archived: false, auto_archive_duration: 1440 })
  })

  it('GET /threads/:id marks a close by auto_archive_threads() as auto_archived', async () => {
    seed()
    Object.assign(db.rows('threads').find((t) => t.id === POST)!, {
      archived: true, auto_archived: true, auto_archive_duration: 1440,
    })
    const res = await supertest(app()).get(`/api/v1/threads/${POST}`)
    expect(res.body).toMatchObject({ archived: true, auto_archived: true })
  })
})

describe('a bridge without Manage Channels or Manage Threads in the forum', () => {
  // Bits 2 and 32.
  const MANAGE_CHANNELS = 4
  const MANAGE_THREADS = 4294967296
  const writes = async () => {
    const tag = await supertest(app()).post(`/api/v1/channels/${FORUM}/forum/tags`).send({ name: 'Docs' })
    const untag = await supertest(app()).delete(`/api/v1/channels/${FORUM}/forum/tags/${TAG_SOLVED}`)
    const settings = await supertest(app()).patch(`/api/v1/channels/${FORUM}/forum`).send({ require_tag: false })
    const locked = await supertest(app()).patch(`/api/v1/threads/${POST}`).send({ locked: true })
    const closed = await supertest(app()).patch(`/api/v1/threads/${POST}`).send({ archived: true })
    const pinned = await supertest(app()).patch(`/api/v1/threads/${POST}`).send({ pinned: true })
    const tagged = await supertest(app()).patch(`/api/v1/threads/${POST}`).send({ applied_tags: [TAG_SOLVED] })
    return [tag, untag, settings, locked, closed, pinned, tagged].map((res) => [res.status, res.body.code ?? res.body.error])
  }
  const refused = [
    [403, 'Missing permission in this channel: manage_channels'],
    [403, 'Missing permission in this channel: manage_channels'],
    [403, 'Missing permission in this channel: manage_channels'],
    [403, 'MANAGE_THREADS_REQUIRED'],
    [403, 'MANAGE_THREADS_REQUIRED'],
    [403, 'MANAGE_THREADS_REQUIRED'],
    [403, 'MANAGE_THREADS_REQUIRED'],
  ]

  it('refuses tag, settings, lock, close, pin and tag changes with a read and send install, before any rpc', async () => {
    seed({ manageChannels: false })
    expect(await writes()).toEqual(refused)
    expect(calls).toEqual([])
  })

  it('refuses them where @everyone\'s override denies the bits to a provisioned bridge', async () => {
    seed()
    db.rows('channel_permission_overrides').push({
      id: 'ov2', channel_id: FORUM, target_type: 'role', role_id: EVERYONE_ROLE, user_id: null,
      allow_permissions: 0, deny_permissions: MANAGE_CHANNELS + MANAGE_THREADS,
    })
    expect(await writes()).toEqual(refused)
    expect(calls).toEqual([])
  })

  it('renames, keeps the state it is sent unchanged and sets the archive duration without them', async () => {
    seed({ manageChannels: false })
    rpcs(async (_fn, args) => ({ data: args.p_thread_id, error: null }))
    const res = await supertest(app()).patch(`/api/v1/threads/${POST}`)
      .send({ name: 'Renamed', locked: false, archived: false, pinned: false, applied_tags: [TAG_BUG], auto_archive_duration: 60 })
    expect(res.status).toBe(200)
    expect(calls.map((c) => c.fn)).toEqual(['bot_update_thread'])
  })
})
