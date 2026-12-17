import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { FakeDb, type Row } from '../../__tests__/fakeSupabase.js'

const SERVER_ID = '00000000-0000-0000-0000-00000000005a'
const OWNER_ID = '00000000-0000-0000-0000-0000000000a1'
const OPEN_BOT = '00000000-0000-0000-0000-0000000000b1'
const SCOPED_BOT = '00000000-0000-0000-0000-0000000000b2'
const GENERAL = '00000000-0000-0000-0000-0000000000c1'
const BRIDGED = '00000000-0000-0000-0000-0000000000c3'
const MODS_ONLY = '00000000-0000-0000-0000-0000000000c2'
const EVERYONE_ROLE = '00000000-0000-0000-0000-0000000000e0'
const THREAD_ID = '00000000-0000-0000-0000-0000000000d1'
const VIEW_CHANNEL = 2

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
}))

vi.mock('../../config/supabase.js', () => ({
  supabase: { rpc: mocks.rpc, from: mocks.from },
  config: {},
}))

import { EventDispatcher, timestampMicros } from '../EventDispatcher.js'
import { forgetBridgeConsent } from '../../bridge/memberConsent.js'
import { upstream } from '../../utils/upstreamBackoff.js'

let db: FakeDb
let sent: Array<{ botIds: string[]; event: any }>
let dispatcher: EventDispatcher

// Database clock for channel_message_changes, in ms; rendered as Postgres renders timestamptz.
const T0 = Date.parse('2026-10-08T12:00:00Z')
let dbClock = T0
const at = (ms: number) => new Date(ms).toISOString().replace('Z', '+00:00')
let feedCalls: Array<{ p_after_at: string | null; p_after_id: string | null; p_limit: number }>
let feedFailure: { message: string } | null
// outgoing_webhook_routes and enqueue_outgoing_webhook_event (migration 20261028600001).
let routes: Array<{ bot_id: string | null; server_id: string | null; events: string[] }>
let enqueued: Array<{ p_event: string; p_server_id: string; p_channel_id: string | null; p_bot_ids: string[]; p_payload: any }>

// channel_message_changes over db.rows('messages'), as migration 20261009000001 defines it.
function channelMessageChanges(args: { p_after_at: string | null; p_after_id: string | null; p_limit: number }) {
  feedCalls.push(args)
  if (feedFailure) return { data: null, error: feedFailure }
  const key = (m: Row): [number, string] => [timestampMicros(m.updated_at), m.id]
  const after: [number, string] | null = args.p_after_at === null ? null : [timestampMicros(args.p_after_at), args.p_after_id!]
  const cmp = (a: [number, string], b: [number, string]) => (a[0] - b[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
  const rows = after === null
    ? []
    : db.rows('messages')
        .filter((m) => m.channel_id != null && timestampMicros(m.updated_at) > timestampMicros(m.created_at))
        .filter((m) => cmp(key(m), after) > 0)
        .sort((a, b) => cmp(key(a), key(b)))
        .slice(0, Math.min(Math.max(args.p_limit, 1), 1000))
  return { data: { now: at(dbClock), messages: rows.map((r) => ({ ...r })) }, error: null }
}

// thread_state_changes and forum_setting_changes over a table's rows, as migration 20261203200001
// defines them.
function stampChanges(table: string, column: string, key: string, args: { p_after_at: string; p_after_id: string; p_limit: number }) {
  const position = (row: Row): [number, string] => [timestampMicros(row[column]), row[key]]
  const after: [number, string] = [timestampMicros(args.p_after_at), args.p_after_id]
  const cmp = (a: [number, string], b: [number, string]) => (a[0] - b[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
  const rows = db.rows(table)
    .filter((row) => row[column] != null && cmp(position(row), after) > 0)
    .sort((a, b) => cmp(position(a), position(b)))
    .slice(0, args.p_limit)
  return { data: { now: at(dbClock), rows: rows.map((row) => ({ ...row })) }, error: null }
}

function installRow(botId: string, extra: Row = {}): Row {
  return {
    id: `${botId}-install`,
    bot_id: botId,
    server_id: SERVER_ID,
    installed_by: OWNER_ID,
    is_active: true,
    read_messages: true,
    send_messages: true,
    ...extra,
  }
}

function message(channelId: string, text: string): Row {
  return {
    id: `${channelId.slice(-2)}-${text}`,
    channel_id: channelId,
    user_id: OWNER_ID,
    bot_id: null,
    content: [{ type: 'text', text }],
    metadata: {},
    encrypted: false,
    created_at: '2026-10-02T00:00:00Z',
    updated_at: '2026-10-02T00:00:00Z',
  }
}

/** Bot ids that received an event of the given type for the given channel. */
function recipients(type: string, channelId: string): string[] {
  return sent
    .filter((s) => s.event.t === type && s.event.d.channel_id === channelId)
    .flatMap((s) => s.botIds)
}

beforeEach(() => {
  db = new FakeDb({
    servers: [{ id: SERVER_ID, owner: OWNER_ID }],
    server_roles: [
      { id: EVERYONE_ROLE, server_id: SERVER_ID, position: 0, permissions: 122646786, is_default: true },
    ],
    channels: [
      { id: GENERAL, server_id: SERVER_ID },
      { id: BRIDGED, server_id: SERVER_ID },
      { id: MODS_ONLY, server_id: SERVER_ID },
    ],
    channel_permission_overrides: [
      { id: 'ov1', channel_id: MODS_ONLY, target_type: 'role', role_id: EVERYONE_ROLE, user_id: null, allow_permissions: 0, deny_permissions: VIEW_CHANNEL },
    ],
    bot_server_permissions: [
      installRow(OPEN_BOT),
      installRow(SCOPED_BOT, { allowed_channel_ids: [BRIDGED] }),
    ],
    profiles: [{ id: OWNER_ID, username: 'alice', display_name: 'Alice', avatar_url: null }],
    emojis: [],
  })
  mocks.from.mockReset()
  mocks.from.mockImplementation((table: string) => db.from(table))
  forgetBridgeConsent()
  dbClock = T0
  feedCalls = []
  feedFailure = null
  mocks.rpc.mockReset()
  routes = []
  enqueued = []
  mocks.rpc.mockImplementation(async (fn: string, args: any) => {
    if (fn === 'channel_message_changes') return channelMessageChanges(args)
    if (fn === 'thread_state_changes') return stampChanges('threads', 'state_changed_at', 'id', args)
    if (fn === 'forum_setting_changes') return stampChanges('forum_settings', 'updated_at', 'channel_id', args)
    // feed_snapshot (20261214100003) of an idle database: no transaction running.
    if (fn === 'feed_snapshot') return { data: { now: at(dbClock), xmin: '1000', next: '1000' }, error: null }
    if (fn === 'outgoing_webhook_routes') return { data: routes, error: null }
    if (fn === 'enqueue_outgoing_webhook_event') {
      enqueued.push(args)
      return { data: 1, error: null }
    }
    throw new Error(`test called unmocked rpc: ${fn}`)
  })

  sent = []
  const gateway = {
    sendToMultipleBots: (botIds: string[], event: any) => {
      sent.push({ botIds: [...botIds], event })
    },
  }
  dispatcher = new EventDispatcher(gateway as any)

  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await dispatcher.shutdown()
  vi.restoreAllMocks()
})

describe('event fan-out follows channel visibility', () => {
  // gw.log of the audit: a read_messages bot received MESSAGE_CREATE from a mods-only channel.
  it('withholds MESSAGE_CREATE of a channel hidden from @everyone', async () => {
    await dispatcher.handleMessageCreate({ new: message(MODS_ONLY, 'private mod note') })
    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'hello') })

    expect(recipients('MESSAGE_CREATE', MODS_ONLY)).toEqual([])
    expect(recipients('MESSAGE_CREATE', GENERAL)).toEqual([OPEN_BOT])
    expect(JSON.stringify(sent)).not.toContain('private mod note')
  })

  it('delivers only the channels in an install\'s allowed_channel_ids', async () => {
    await dispatcher.handleMessageCreate({ new: message(BRIDGED, 'bridged') })
    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'general') })

    expect(recipients('MESSAGE_CREATE', BRIDGED).sort()).toEqual([OPEN_BOT, SCOPED_BOT].sort())
    expect(recipients('MESSAGE_CREATE', GENERAL)).toEqual([OPEN_BOT])
  })

  it('withholds MESSAGE_UPDATE, MESSAGE_DELETE and reaction events of a hidden channel', async () => {
    const d = dispatcher as any
    await d.handleMessageUpdate({ new: message(MODS_ONLY, 'edited') })
    await d.handleMessageDelete({ old: { id: 'm', channel_id: MODS_ONLY, metadata: {} } })
    await d.handleReactionEvent('MESSAGE_REACTION_ADD', {
      id: 'r', message_id: 'm', channel_id: MODS_ONLY, user_id: OWNER_ID, custom_emoji_content: '👍',
    })
    await d.handleMessageUpdate({ new: message(GENERAL, 'edited') })

    expect(sent.map((s) => [s.event.t, s.event.d.channel_id])).toEqual([['MESSAGE_UPDATE', GENERAL]])
  })

  it('withholds MESSAGE_UPDATE of a message older than the install where history is denied', async () => {
    db.rows('channel_permission_overrides').push({
      id: 'ov-history', channel_id: GENERAL, target_type: 'role', role_id: EVERYONE_ROLE, user_id: null,
      allow_permissions: 0, deny_permissions: 1 << 22,
    })
    db.rows('bot_server_permissions')[0].installed_at = '2026-10-05T00:00:00Z'
    const d = dispatcher as any
    await d.handleMessageUpdate({ new: message(GENERAL, 'old edit') })
    await d.handleMessageUpdate({ new: { ...message(GENERAL, 'new edit'), created_at: '2026-10-06T00:00:00Z' } })

    expect(sent.filter((x) => x.event.t === 'MESSAGE_UPDATE').map((x) => [x.event.d.id, x.botIds])).toEqual([
      [`${GENERAL.slice(-2)}-new edit`, [OPEN_BOT]],
    ])
  })

  it('delivers a hidden channel to a bot whose allowed_channel_ids names it', async () => {
    db.rows('bot_server_permissions').push(
      installRow('00000000-0000-0000-0000-0000000000b3', { allowed_channel_ids: [GENERAL, MODS_ONLY] }),
    )
    await dispatcher.handleMessageCreate({ new: message(MODS_ONLY, 'bridged mod note') })

    expect(recipients('MESSAGE_CREATE', MODS_ONLY)).toEqual(['00000000-0000-0000-0000-0000000000b3'])
  })

  it('delivers nothing when visibility cannot be established', async () => {
    db.failures.channel_permission_overrides = { message: 'connection reset' }
    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'hello') })

    expect(sent).toEqual([])
  })

  it('stops delivering a newly hidden channel within the layer cache bound', async () => {
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)

    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'before') })
    expect(recipients('MESSAGE_CREATE', GENERAL)).toEqual([OPEN_BOT])

    db.rows('channel_permission_overrides').push({
      id: 'ov2', channel_id: GENERAL, target_type: 'role', role_id: EVERYONE_ROLE, user_id: null, allow_permissions: 0, deny_permissions: VIEW_CHANNEL,
    })
    clock += 10_001
    sent = []
    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'after') })

    expect(sent).toEqual([])
  })
})

describe('author.nickname', () => {
  const OTHER_SERVER = '00000000-0000-0000-0000-00000000005b'
  const OTHER_CHANNEL = '00000000-0000-0000-0000-0000000000c9'
  const BRIDGE_BOT = '00000000-0000-0000-0000-0000000000b9'

  const authorOf = (type: string) => sent.filter((s) => s.event.t === type).map((s) => s.event.d.author)
  const nicknameQueries = () => mocks.from.mock.calls.filter(([table]) => table === 'user_servers').length

  beforeEach(() => {
    db.rows('user_servers').push(
      { user_id: OWNER_ID, server_id: SERVER_ID, nickname: 'Al' },
      { user_id: OWNER_ID, server_id: OTHER_SERVER, nickname: 'Big Al' },
    )
    db.rows('servers').push({ id: OTHER_SERVER, owner: OWNER_ID })
    db.rows('channels').push({ id: OTHER_CHANNEL, server_id: OTHER_SERVER })
    db.rows('server_roles').push({
      id: '00000000-0000-0000-0000-0000000000e9', server_id: OTHER_SERVER, position: 0, permissions: 122646786, is_default: true,
    })
    db.rows('bot_server_permissions').push(installRow(OPEN_BOT, { id: 'other-install', server_id: OTHER_SERVER }))
  })

  it("carries the author's nickname in the channel's server on MESSAGE_CREATE and MESSAGE_UPDATE", async () => {
    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'hello') })
    await (dispatcher as any).handleMessageUpdate({ new: message(GENERAL, 'hello, edited') })
    await dispatcher.handleMessageCreate({ new: message(OTHER_CHANNEL, 'elsewhere') })

    expect(authorOf('MESSAGE_CREATE').map((a) => a.nickname)).toEqual(['Al', 'Big Al'])
    expect(authorOf('MESSAGE_UPDATE')).toMatchObject([{ id: OWNER_ID, username: 'alice', nickname: 'Al' }])
  })

  it('is null without a nickname, for a blank one and for a non-member', async () => {
    db.rows('user_servers')[0].nickname = null
    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'unset') })
    db.rows('user_servers').splice(0)
    db.rows('user_servers').push({ user_id: OWNER_ID, server_id: OTHER_SERVER, nickname: '   ' })
    await dispatcher.handleMessageCreate({ new: message(OTHER_CHANNEL, 'blank') })

    expect(authorOf('MESSAGE_CREATE').map((a) => a.nickname)).toEqual([null, null])
  })

  it('is null for a bot and for a relayed Discord author', async () => {
    db.rows('bots').push({ id: BRIDGE_BOT, username: 'discord-bridge-1', display_name: 'Discord Bridge', avatar_url: null })
    await dispatcher.handleMessageCreate({ new: { ...message(GENERAL, 'from a bot'), user_id: null, bot_id: BRIDGE_BOT } })
    await dispatcher.handleMessageCreate({
      new: {
        ...message(GENERAL, 'from discord'),
        user_id: null,
        bot_id: BRIDGE_BOT,
        metadata: { discord_user: { id: '80351110224678912', username: 'dana', display_name: 'Dana', avatar_url: null } },
      },
    })

    expect(authorOf('MESSAGE_CREATE')).toMatchObject([
      { id: BRIDGE_BOT, bot: true, nickname: null },
      { id: '80351110224678912', discord_user: true, nickname: null },
    ])
    expect(nicknameQueries()).toBe(0)
  })

  it('names a Matrix-relayed message by its matrix_user, not the backing bot', async () => {
    db.rows('bots').push({ id: BRIDGE_BOT, username: 'matrix-bridge', display_name: 'Matrix Bridge', avatar_url: null })
    await dispatcher.handleMessageCreate({
      new: {
        ...message(GENERAL, 'from matrix'),
        user_id: null,
        bot_id: BRIDGE_BOT,
        metadata: { matrix_user: { id: '@sam:example.org', username: 'sam', display_name: 'Sam' }, bridge_source: 'matrix' },
      },
    })

    expect(authorOf('MESSAGE_CREATE')).toEqual([{
      id: '@sam:example.org', username: 'sam', display_name: 'Sam', avatar: undefined,
      nickname: null, bot: false, bridge_source: 'matrix', bridge_author: true,
    }])
    expect(nicknameQueries()).toBe(0)
  })

  it('is null for a system notice, which names its member in metadata', async () => {
    const metadata = { type: 'member_join', subject_id: OWNER_ID }
    await dispatcher.handleMessageCreate({
      new: { ...message(GENERAL, 'has joined the server'), user_id: null, bot_id: null, is_system: true, metadata },
    })

    expect(sent.filter((s) => s.event.t === 'MESSAGE_CREATE').map((s) => s.event.d)).toEqual([
      expect.objectContaining({ server_id: SERVER_ID, author: null, is_system: true, mention_everyone: false, metadata }),
    ])
    expect(nicknameQueries()).toBe(0)
  })

  it('names a webhook message by the name and avatar it was posted under', async () => {
    await dispatcher.handleMessageCreate({
      new: {
        ...message(GENERAL, 'deploy finished'),
        user_id: null,
        bot_id: BRIDGE_BOT,
        metadata: { bot: true, created_via: 'webhook', webhook: { id: 'w1', name: 'Deployer', avatar_url: 'https://cdn.test/d.png' } },
      },
    })

    expect(authorOf('MESSAGE_CREATE')).toEqual([{
      id: BRIDGE_BOT, username: 'Deployer', display_name: 'Deployer', avatar: 'https://cdn.test/d.png',
      nickname: null, bot: true, webhook: true,
    }])
    expect(nicknameQueries()).toBe(0)
  })

  it('shows a nickname change within 60 s and reads it once per server and user meanwhile', async () => {
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)

    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'one') })
    db.rows('user_servers')[0].nickname = 'Alice the Great'
    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'two') })
    expect(nicknameQueries()).toBe(1)

    clock += 60_001
    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'three') })

    expect(authorOf('MESSAGE_CREATE').map((a) => a.nickname)).toEqual(['Al', 'Al', 'Alice the Great'])
  })

  it('does not cache a failed lookup', async () => {
    db.failures.user_servers = { message: 'connection reset' }
    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'one') })
    delete db.failures.user_servers
    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'two') })

    expect(authorOf('MESSAGE_CREATE').map((a) => a.nickname)).toEqual([null, 'Al'])
  })
})

describe('message text stays out of the logs', () => {
  it('dispatches a message without writing its text to stdout or stderr', async () => {
    const secret = 'my private zebra words'
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level))
    try {
      // message() puts the text into the id; the id is logged and the text is not.
      await dispatcher.handleMessageCreate({ new: { ...message(GENERAL, secret), id: 'msg-1' } })
      await (dispatcher as any).handleMessageUpdate({ new: { ...message(GENERAL, `${secret}, edited`), id: 'msg-1' } })
      expect(sent.filter((s) => s.event.t === 'MESSAGE_CREATE').map((s) => s.event.d.content)).toEqual([secret])
      const written = spies.flatMap((spy) => spy.mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')))
      expect(written.filter((line) => line.includes('zebra')).join('\n')).toBe('')
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})

describe('message change feed', () => {
  const BRIDGE_METADATA = { discord_message_id: '1300000000000000001', bridge_source: 'discord', discord_user: { id: '8' } }
  const d = () => dispatcher as any
  const events = (type: string) => sent.filter((s) => s.event.t === type).map((s) => s.event.d)
  const poll = () => d().pollMessageChanges()

  /** A channel message as the insert trigger leaves it: updated_at = created_at. */
  function seedMessage(id: string, createdMs: number, extra: Row = {}): Row {
    const row = { ...message(GENERAL, id), id, created_at: at(createdMs), updated_at: at(createdMs), is_deleted: false, ...extra }
    db.rows('messages').push(row)
    return row
  }

  /** handle_messages_updated_at: a content change or a soft delete stamps updated_at with the clock. */
  function edit(id: string, text: string) {
    const row = db.rows('messages').find((m) => m.id === id)!
    row.content = [{ type: 'text', text }]
    row.updated_at = at(dbClock)
  }
  function softDelete(id: string) {
    const row = db.rows('messages').find((m) => m.id === id)!
    row.is_deleted = true
    row.updated_at = at(dbClock)
  }

  async function startFeed() {
    expect(await d().initializeChangeFeed()).toBe(true)
  }

  it('dispatches an edit of a message created before startup', async () => {
    seedMessage('m-old', T0 - 60 * 60 * 1000)
    await startFeed()
    dbClock += 5_000
    edit('m-old', 'fixed a typo')
    await poll()

    expect(events('MESSAGE_UPDATE')).toMatchObject([{
      id: 'm-old',
      channel_id: GENERAL,
      content: 'fixed a typo',
      content_raw: [{ type: 'text', text: 'fixed a typo' }],
      author: { id: OWNER_ID, username: 'alice' },
      timestamp: at(T0 - 60 * 60 * 1000),
      edited_timestamp: at(dbClock),
      metadata: {},
    }])
    expect(recipients('MESSAGE_UPDATE', GENERAL)).toEqual([OPEN_BOT])
  })

  it('dispatches an edit of an old message after more than 100 newer messages', async () => {
    seedMessage('m-first', T0 - 1_000)
    await startFeed()
    for (let i = 0; i < 150; i++) seedMessage(`m-new-${i}`, T0 + 1_000 + i)
    dbClock += 10_000
    await poll()
    edit('m-first', 'edited much later')
    await poll()

    expect(events('MESSAGE_UPDATE').map((e) => [e.id, e.content])).toEqual([['m-first', 'edited much later']])
  })

  it('sends no MESSAGE_UPDATE for a metadata merge', async () => {
    seedMessage('m-bridged', T0 - 1_000)
    await startFeed()
    dbClock += 1_000
    // PATCH /messages/:id/metadata: updated_at stays where the trigger left it.
    db.rows('messages').find((m) => m.id === 'm-bridged')!.metadata = BRIDGE_METADATA
    await poll()
    await poll()

    expect(sent).toEqual([])
  })

  it('dispatches a soft delete once, with the message metadata', async () => {
    seedMessage('m-soft', T0 - 1_000, { metadata: BRIDGE_METADATA })
    await startFeed()
    dbClock += 1_000
    softDelete('m-soft')
    await poll()
    await poll()
    dbClock += 1_000
    db.rows('messages').find((m) => m.id === 'm-soft')!.updated_at = at(dbClock)
    await poll()

    expect(events('MESSAGE_DELETE')).toEqual([{ id: 'm-soft', server_id: SERVER_ID, channel_id: GENERAL, thread_id: null, metadata: BRIDGE_METADATA }])
    expect(events('MESSAGE_UPDATE')).toEqual([])
  })

  it('dispatches a hard delete through the REST API once, with the metadata read before it', async () => {
    seedMessage('m-hard', T0 - 1_000, { metadata: BRIDGE_METADATA })
    await startFeed()
    db.rows('messages').splice(0)
    await dispatcher.messageHardDeleted({ id: 'm-hard', channel_id: GENERAL, thread_id: null, metadata: BRIDGE_METADATA })
    await dispatcher.messageHardDeleted({ id: 'm-hard', channel_id: GENERAL, thread_id: null, metadata: BRIDGE_METADATA })
    await poll()

    expect(events('MESSAGE_DELETE')).toEqual([{ id: 'm-hard', server_id: SERVER_ID, channel_id: GENERAL, thread_id: null, metadata: BRIDGE_METADATA }])
  })

  // A thread's messages carry the parent channel's channel_id plus thread_id.
  it('names the thread of a soft-deleted thread message', async () => {
    seedMessage('m-in-thread', T0 - 1_000, { thread_id: THREAD_ID, metadata: BRIDGE_METADATA })
    await startFeed()
    dbClock += 1_000
    softDelete('m-in-thread')
    await poll()

    expect(events('MESSAGE_DELETE')).toEqual([
      { id: 'm-in-thread', server_id: SERVER_ID, channel_id: GENERAL, thread_id: THREAD_ID, metadata: BRIDGE_METADATA },
    ])
  })

  it('names the thread of a thread message hard-deleted through the REST API', async () => {
    await startFeed()
    await dispatcher.messageHardDeleted({ id: 'm-hard-thread', channel_id: GENERAL, thread_id: THREAD_ID, metadata: null })

    expect(events('MESSAGE_DELETE')).toEqual([
      { id: 'm-hard-thread', server_id: SERVER_ID, channel_id: GENERAL, thread_id: THREAD_ID, metadata: null },
    ])
  })

  it('withholds edits and deletes of a channel hidden from @everyone', async () => {
    seedMessage('m-mods', T0 - 1_000, { channel_id: MODS_ONLY })
    seedMessage('m-mods-2', T0 - 1_000, { channel_id: MODS_ONLY })
    await startFeed()
    dbClock += 1_000
    edit('m-mods', 'private, edited')
    softDelete('m-mods-2')
    await poll()

    expect(sent).toEqual([])
  })

  it('replays nothing on start: changes stamped before the database clock are not sent', async () => {
    seedMessage('m-edited-before', T0 - 60_000)
    seedMessage('m-deleted-before', T0 - 60_000)
    dbClock = T0 - 10_000
    edit('m-edited-before', 'edited while the gateway was down')
    softDelete('m-deleted-before')
    dbClock = T0
    await dispatcher.start()
    await poll()
    await poll()

    expect(sent).toEqual([])
    expect(feedCalls[0]).toMatchObject({ p_after_at: null, p_after_id: null })
  })

  it('starts from the database clock, not the gateway clock', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => T0 + 3_600_000)
    seedMessage('m-skew', T0 - 1_000)
    await startFeed()
    dbClock += 1_000
    edit('m-skew', 'edited one second after start')
    await poll()

    expect(events('MESSAGE_UPDATE').map((e) => e.id)).toEqual(['m-skew'])
  })

  it('sends each edit once although the overlap window re-reads it', async () => {
    seedMessage('m-a', T0 - 1_000)
    await startFeed()
    dbClock += 1_000
    edit('m-a', 'one')
    await poll()
    await poll()
    dbClock += 1_000
    edit('m-a', 'two')
    await poll()
    await poll()

    expect(events('MESSAGE_UPDATE').map((e) => e.content)).toEqual(['one', 'two'])
  })

  it('reads a row committed behind the cursor, and the cursor never moves back', async () => {
    seedMessage('m-early', T0 - 1_000)
    seedMessage('m-late', T0 - 1_000)
    await startFeed()
    dbClock += 60_000
    edit('m-late', 'committed first')
    await poll()
    const cursor = d().changeCursor
    // A transaction that began 5 s earlier commits now; its rows carry the earlier stamp.
    const row = db.rows('messages').find((m) => m.id === 'm-early')!
    row.content = [{ type: 'text', text: 'long transaction' }]
    row.updated_at = at(dbClock - 5_000)
    await poll()

    expect(events('MESSAGE_UPDATE').map((e) => e.content)).toEqual(['committed first', 'long transaction'])
    expect(d().changeCursor).toEqual(cursor)
    expect(timestampMicros(feedCalls.at(-1)!.p_after_at!)).toBe(timestampMicros(cursor.at) - 30_000_000)
  })

  it('keeps the cursor at or before the database clock', async () => {
    seedMessage('m-future', T0 - 1_000)
    seedMessage('m-now', T0 - 1_000)
    await startFeed()
    dbClock += 1_000
    const future = db.rows('messages').find((m) => m.id === 'm-future')!
    future.content = [{ type: 'text', text: 'stamped by a privileged writer' }]
    future.updated_at = at(dbClock + 365 * 24 * 3600 * 1000)
    await poll()
    dbClock += 1_000
    edit('m-now', 'a later ordinary edit')
    await poll()

    expect(timestampMicros(d().changeCursor.at)).toBeLessThanOrEqual(timestampMicros(at(dbClock)))
    expect(events('MESSAGE_UPDATE').map((e) => e.id)).toEqual(['m-future', 'm-now'])
  })

  it('drains a backlog in pages of 500', async () => {
    for (let i = 0; i < 1_200; i++) seedMessage(`m-${String(i).padStart(4, '0')}`, T0 - 1_000)
    await startFeed()
    dbClock += 1_000
    for (let i = 0; i < 1_200; i++) edit(`m-${String(i).padStart(4, '0')}`, `edit ${i}`)
    feedCalls = []
    await poll()

    expect(feedCalls.map((c) => c.p_limit)).toEqual([500, 500, 500])
    expect(events('MESSAGE_UPDATE')).toHaveLength(1_200)
    expect(new Set(events('MESSAGE_UPDATE').map((e) => e.id)).size).toBe(1_200)
  })

  it('stops a tick after ten pages and resumes from the same position', async () => {
    for (let i = 0; i < 5_200; i++) seedMessage(`m-${String(i).padStart(4, '0')}`, T0 - 1_000)
    await startFeed()
    dbClock += 1_000
    for (let i = 0; i < 5_200; i++) edit(`m-${String(i).padStart(4, '0')}`, `edit ${i}`)
    feedCalls = []
    await poll()
    expect(feedCalls).toHaveLength(10)
    expect(events('MESSAGE_UPDATE')).toHaveLength(5_000)

    feedCalls = []
    await poll()
    expect(feedCalls[0]).toMatchObject({ p_after_id: 'm-4999' })
    expect(events('MESSAGE_UPDATE')).toHaveLength(5_200)
    expect(new Set(events('MESSAGE_UPDATE').map((e) => e.id)).size).toBe(5_200)
  })

  it('loses nothing across a failed query', async () => {
    seedMessage('m-retry', T0 - 1_000)
    await startFeed()
    dbClock += 1_000
    edit('m-retry', 'after the outage')
    feedFailure = { message: 'connection reset' }
    await poll()
    expect(sent).toEqual([])

    feedFailure = null
    await poll()
    expect(events('MESSAGE_UPDATE').map((e) => e.id)).toEqual(['m-retry'])
  })

  it('reads the database clock on a later tick when start could not', async () => {
    feedFailure = { message: 'connection reset' }
    await dispatcher.start()
    expect(d().changeCursor).toBeNull()
    seedMessage('m-x', T0 - 1_000)
    feedFailure = null
    await poll()
    dbClock += 1_000
    edit('m-x', 'after recovery')
    await poll()

    expect(events('MESSAGE_UPDATE').map((e) => e.id)).toEqual(['m-x'])
  })

  it('bounds the overlap dedupe to the window', async () => {
    seedMessage('m-1', T0 - 1_000)
    seedMessage('m-2', T0 - 1_000)
    await startFeed()
    dbClock += 1_000
    edit('m-1', 'early')
    await poll()
    dbClock += 60_000
    edit('m-2', 'a minute later')
    await poll()

    expect([...d().changeSeen.keys()]).toEqual(['m-2'])
  })

  it('moves the cursor to the database clock once drained, so a burst is re-read for one overlap only', async () => {
    for (let i = 0; i < 300; i++) seedMessage(`m-${String(i).padStart(3, '0')}`, T0 - 1_000)
    await startFeed()
    dbClock += 1_000
    for (let i = 0; i < 300; i++) softDelete(`m-${String(i).padStart(3, '0')}`)
    await poll()
    expect(events('MESSAGE_DELETE')).toHaveLength(300)

    dbClock += 40_000
    await poll()
    feedCalls = []
    await poll()

    expect(d().changeCursor.at).toBe(at(dbClock))
    expect(timestampMicros(feedCalls[0].p_after_at!)).toBe((dbClock - 30_000) * 1000)
    expect(channelMessageChanges(feedCalls[0]).data!.messages).toEqual([])
    expect(events('MESSAGE_DELETE')).toHaveLength(300)
  })

  it('keeps every row the next read returns in the dedupe, to the microsecond', () => {
    d().changeFloorMicros = 0
    const cursor = { at: '2026-10-08T12:01:00.000500+00:00', id: '00000000-0000-0000-0000-000000000000' }
    d().changeSeen.set('m-edge', '2026-10-08T12:00:30.000200+00:00')
    d().changeSeen.set('m-old', '2026-10-08T12:00:29.999900+00:00')
    const start = d().changeWindowStart(cursor)
    d().pruneChangeSeen(start.micros)

    expect(start.position.at).toBe('2026-10-08T12:00:30.000Z')
    expect([...d().changeSeen.keys()]).toEqual(['m-edge'])
  })
})

describe('reaction removal', () => {
  const EMOJI_ID = '00000000-0000-0000-0000-0000000000f1'
  const BLOBCAT = { id: EMOJI_ID, name: 'blobcat', url: 'https://harmony.test/emoji/blobcat.png' }

  function reaction(id: string, extra: Row): Row {
    return {
      id,
      message_id: 'm1',
      channel_id: GENERAL,
      user_id: OWNER_ID,
      bot_id: null,
      emoji_id: null,
      custom_emoji_content: null,
      metadata: {},
      ...extra,
    }
  }

  const events = (type: string) => sent.filter((s) => s.event.t === type).map((s) => s.event.d)

  beforeEach(() => {
    db.rows('emojis').push(BLOBCAT)
  })

  // A bridge started after the add never saw it; the removal alone must name the emoji and user.
  it('describes a reaction known only from startup by its emoji and user', async () => {
    db.rows('reactions').push(reaction('r1', {
      emoji_id: EMOJI_ID,
      metadata: { source: 'harmony' },
      created_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    }))
    const d = dispatcher as any
    await d.initializeKnownReactions()
    db.rows('reactions').splice(0)
    await d.pollReactions()

    expect(events('MESSAGE_REACTION_REMOVE')).toEqual([{
      reaction_id: 'r1',
      message_id: 'm1',
      server_id: SERVER_ID,
      channel_id: GENERAL,
      user_id: OWNER_ID,
      bot_id: null,
      emoji: { id: EMOJI_ID, name: 'blobcat', url: 'https://harmony.test/emoji/blobcat.png', animated: false },
      metadata: { source: 'harmony' },
    }])
  })

  it('describes a removal exactly as its add', async () => {
    const d = dispatcher as any
    db.rows('reactions').push(reaction('r2', {
      custom_emoji_content: '👍',
      created_at: new Date(Date.now() + 1_000).toISOString(),
    }))
    await d.pollReactions()
    db.rows('reactions').splice(0)
    await d.pollReactions()

    const [added] = events('MESSAGE_REACTION_ADD')
    expect(added).toMatchObject({ reaction_id: 'r2', user_id: OWNER_ID, emoji: { id: null, name: '👍', url: null, animated: false } })
    expect(events('MESSAGE_REACTION_REMOVE')).toEqual([added])
  })

  it('carries an animated custom emoji\'s url, and a bridged reaction\'s Discord CDN url', async () => {
    db.rows('emojis').push({ id: '00000000-0000-0000-0000-0000000000f2', name: 'party', url: 'https://harmony.test/emoji/party.gif' })
    const d = dispatcher as any
    await d.handleReactionEvent('MESSAGE_REACTION_ADD', reaction('r4', { emoji_id: '00000000-0000-0000-0000-0000000000f2' }))
    await d.handleReactionEvent('MESSAGE_REACTION_ADD', reaction('r5', {
      user_id: null,
      bot_id: '00000000-0000-0000-0000-0000000000b9',
      custom_emoji_content: 'discord:wave:1234567890',
      metadata: { remote_emoji_url: 'https://cdn.discordapp.com/emojis/1234567890.gif', discord_user: { id: '8' } },
    }))
    await d.handleReactionEvent('MESSAGE_REACTION_ADD', reaction('r6', {
      custom_emoji_content: 'discord:wave:1234567890',
      metadata: { remote_emoji_url: 'https://tracker.example/pixel.gif' },
    }))

    expect(events('MESSAGE_REACTION_ADD').map((e) => e.emoji)).toEqual([
      { id: '00000000-0000-0000-0000-0000000000f2', name: 'party', url: 'https://harmony.test/emoji/party.gif', animated: true },
      { id: null, name: 'discord:wave:1234567890', url: 'https://cdn.discordapp.com/emojis/1234567890.gif', animated: true },
      { id: null, name: 'discord:wave:1234567890', url: null, animated: false },
    ])
  })

  it('dispatches no removal when the presence lookup fails', async () => {
    db.rows('reactions').push(reaction('r3', {
      custom_emoji_content: '👍',
      created_at: new Date(Date.now() - 60_000).toISOString(),
    }))
    const d = dispatcher as any
    await d.initializeKnownReactions()
    let calls = 0
    const from = mocks.from.getMockImplementation()!
    mocks.from.mockImplementation((table: string) => {
      if (table === 'reactions' && ++calls === 2) {
        const failing = new FakeDb({})
        failing.failures.reactions = { message: 'connection reset' }
        return failing.from(table)
      }
      return from(table)
    })
    await d.pollReactions()

    expect(events('MESSAGE_REACTION_REMOVE')).toEqual([])
    mocks.from.mockImplementation(from)
    await d.pollReactions()
    expect(events('MESSAGE_REACTION_REMOVE')).toEqual([])
  })
})

describe('install changes reach the permission cache within the refresh bound', () => {
  const permissionQueries = () => mocks.from.mock.calls.filter(([table]) => table === 'bot_server_permissions').length

  async function deliveredTo(text: string): Promise<string[]> {
    sent = []
    await dispatcher.handleMessageCreate({ new: message(GENERAL, text) })
    return recipients('MESSAGE_CREATE', GENERAL)
  }

  it('stops delivering to a removed bot', async () => {
    expect(await deliveredTo('before')).toEqual([OPEN_BOT])
    const installs = db.rows('bot_server_permissions')
    installs.splice(installs.findIndex((r) => r.bot_id === OPEN_BOT), 1)
    await dispatcher.refreshBotPermissions()

    expect(await deliveredTo('after')).toEqual([])
  })

  it('stops delivering when read_messages is revoked', async () => {
    expect(await deliveredTo('before')).toEqual([OPEN_BOT])
    db.rows('bot_server_permissions').find((r) => r.bot_id === OPEN_BOT)!.read_messages = false
    await dispatcher.refreshBotPermissions()

    expect(await deliveredTo('after')).toEqual([])
  })

  it('applies a narrowed allowed_channel_ids', async () => {
    expect(await deliveredTo('before')).toEqual([OPEN_BOT])
    db.rows('bot_server_permissions').find((r) => r.bot_id === OPEN_BOT)!.allowed_channel_ids = [BRIDGED]
    await dispatcher.refreshBotPermissions()

    expect(await deliveredTo('after')).toEqual([])
  })

  it('delivers to a widened install at once when told of the channel, and reads no other server again', async () => {
    const install = db.rows('bot_server_permissions').find((r) => r.bot_id === OPEN_BOT)!
    install.allowed_channel_ids = [BRIDGED]
    expect(await deliveredTo('before')).toEqual([])
    install.allowed_channel_ids = [BRIDGED, GENERAL]
    expect(await deliveredTo('cached')).toEqual([])
    const queries = permissionQueries()
    await dispatcher.installsChanged('00000000-0000-0000-0000-00000000dead')
    expect(await deliveredTo('another channel')).toEqual([])
    expect(permissionQueries()).toBe(queries)
    await dispatcher.installsChanged(GENERAL)

    expect(await deliveredTo('after')).toEqual([OPEN_BOT])
  })

  it('picks up a new install', async () => {
    db.rows('bot_server_permissions').splice(0)
    expect(await deliveredTo('before')).toEqual([])
    db.rows('bot_server_permissions').push(installRow(OPEN_BOT))
    await dispatcher.refreshBotPermissions()

    expect(await deliveredTo('after')).toEqual([OPEN_BOT])
  })

  it('keeps the cache through a failed refresh', async () => {
    expect(await deliveredTo('before')).toEqual([OPEN_BOT])
    db.rows('bot_server_permissions').splice(0)
    db.failures.bot_server_permissions = { message: 'connection reset' }
    await dispatcher.refreshBotPermissions()
    delete db.failures.bot_server_permissions

    expect(await deliveredTo('cached')).toEqual([OPEN_BOT])
    await dispatcher.refreshBotPermissions()
    expect(await deliveredTo('refreshed')).toEqual([])
  })

  it('keeps unchanged entries, whatever their column order', async () => {
    const d = dispatcher as any
    const reordered = db.rows('bot_server_permissions').map((r) => Object.fromEntries(Object.entries(r).reverse()))
    d.botPermissionsCache.set(SERVER_ID, reordered)
    await dispatcher.refreshBotPermissions()

    const before = permissionQueries()
    expect(await deliveredTo('cached')).toEqual([OPEN_BOT])
    expect(permissionQueries()).toBe(before)
  })

  it('refreshes every cached server, 100 per query', async () => {
    const d = dispatcher as any
    const servers = Array.from({ length: 250 }, (_, i) => `00000000-0000-0000-0001-${i.toString(16).padStart(12, '0')}`)
    for (const id of servers) d.botPermissionsCache.set(id, [])
    db.rows('bot_server_permissions').push(installRow(OPEN_BOT, { id: 'late', server_id: servers[230] }))

    const before = permissionQueries()
    await dispatcher.refreshBotPermissions()

    expect(permissionQueries() - before).toBe(3)
    expect(d.botPermissionsCache.get(servers[230])).toBeUndefined()
    expect(d.botPermissionsCache.get(servers[0])).toEqual([])
  })

  it('runs on a timer from start() until shutdown()', async () => {
    vi.useFakeTimers()
    try {
      const refresh = vi.spyOn(dispatcher, 'refreshBotPermissions')
      await dispatcher.start()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(refresh).toHaveBeenCalledTimes(1)

      await dispatcher.shutdown()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(refresh).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('skips every poll while the API is down, then polls again', async () => {
    vi.useFakeTimers()
    try {
      const d = dispatcher as any
      const polls = ['pollMessages', 'pollMessageChanges', 'pollReactions', 'pollMemberChanges', 'pollModerationEvents',
        'pollThreadChanges', 'pollForumChanges']
        .map((name) => vi.spyOn(d, name).mockResolvedValue(undefined))
      // Third failure in a row: a 4 s pause, past the 1 s and 2 s periods.
      upstream.failed('HTTP 503')
      await vi.advanceTimersByTimeAsync(1_000)
      upstream.failed('HTTP 503')
      await vi.advanceTimersByTimeAsync(2_000)
      upstream.failed('HTTP 503')
      expect(upstream.remainingMs()).toBe(4_000)
      await dispatcher.start()
      await vi.advanceTimersByTimeAsync(3_900)
      expect(polls.map((p) => p.mock.calls.length)).toEqual([0, 0, 0, 0, 0, 0, 0])

      await vi.advanceTimersByTimeAsync(200)
      expect(polls.map((p) => p.mock.calls.length)).toEqual([1, 1, 1, 1, 1, 1, 1])
      await dispatcher.shutdown()
    } finally {
      upstream.succeeded()
      vi.useRealTimers()
    }
  })
})

describe('member bridge opt-outs at event delivery', () => {
  // SCOPED_BOT relays BRIDGED to Matrix; OPEN_BOT is an ordinary bot. OWNER_ID opted out of Matrix.
  let optedOut: Record<string, string[]>
  let optOutsFail: boolean
  const consentLookups = () => mocks.rpc.mock.calls
    .filter(([fn]) => fn === 'bridge_channel_platform' || fn === 'bridge_member_optout_ids')

  beforeEach(() => {
    db.rows('bots').push(
      { id: OPEN_BOT, bot_type: null, bridge_platform: null },
      { id: SCOPED_BOT, bot_type: null, bridge_platform: 'matrix' },
    )
    optedOut = { matrix: [OWNER_ID] }
    optOutsFail = false
    const original = mocks.rpc.getMockImplementation()!
    mocks.rpc.mockImplementation(async (fn: string, args: any) => {
      if (fn === 'bridge_channel_platform') {
        return { data: args.p_bot_id === SCOPED_BOT && args.p_channel_id === BRIDGED ? 'matrix' : null, error: null }
      }
      if (fn === 'bridge_member_optout_ids') {
        if (optOutsFail) return { data: null, error: { message: 'offline' } }
        expect(args.p_server_id).toBe(SERVER_ID)
        return { data: { user_ids: optedOut[args.p_platform] ?? [] }, error: null }
      }
      return original(fn, args)
    })
  })

  it('withholds the create, edit and reaction of a member from the bridge of a platform the member opted out of', async () => {
    const d = dispatcher as any
    await dispatcher.handleMessageCreate({ new: message(BRIDGED, 'hello') })
    await d.handleMessageUpdate({ new: message(BRIDGED, 'edited') })
    await d.handleReactionEvent('MESSAGE_REACTION_ADD', {
      id: 'r1', message_id: 'm', channel_id: BRIDGED, user_id: OWNER_ID, custom_emoji_content: '👍',
    })
    for (const type of ['MESSAGE_CREATE', 'MESSAGE_UPDATE', 'MESSAGE_REACTION_ADD']) {
      expect(recipients(type, BRIDGED)).toEqual([OPEN_BOT])
    }

    forgetBridgeConsent()
    sent = []
    optedOut = { discord: [OWNER_ID] }
    await dispatcher.handleMessageCreate({ new: message(BRIDGED, 'again') })
    expect(recipients('MESSAGE_CREATE', BRIDGED)).toEqual([OPEN_BOT, SCOPED_BOT])
  })

  it("withholds a bot's interaction reply whose invoker opted out", async () => {
    await dispatcher.handleMessageCreate({
      new: {
        ...message(BRIDGED, 'reply'), user_id: null, bot_id: OPEN_BOT,
        metadata: { interaction: { id: 'i1', name: 'weather', user_id: OWNER_ID } },
      },
    })
    expect(recipients('MESSAGE_CREATE', BRIDGED)).toEqual([OPEN_BOT])
  })

  it('withholds the thread_created notice of a member who opted out, which has no author', async () => {
    const notice = (actor: string) => ({
      ...message(BRIDGED, 'notice'), id: `notice-${actor}`, user_id: null, bot_id: null, is_system: true,
      metadata: { type: 'thread_created', actor_id: actor, thread_id: 't1', thread_name: 'private title' },
    })
    const d = dispatcher as any
    await dispatcher.handleMessageCreate({ new: notice(OWNER_ID) })
    await d.handleMessageUpdate({ new: notice(OWNER_ID) })
    for (const type of ['MESSAGE_CREATE', 'MESSAGE_UPDATE']) expect(recipients(type, BRIDGED)).toEqual([OPEN_BOT])

    sent = []
    await dispatcher.handleMessageCreate({ new: notice('00000000-0000-0000-0000-0000000000a9') })
    expect(recipients('MESSAGE_CREATE', BRIDGED)).toEqual([OPEN_BOT, SCOPED_BOT])
  })

  describe('a thread_created notice', () => {
    const MEMBER = '00000000-0000-0000-0000-0000000000a9'
    const STARTER = '00000000-0000-0000-0000-0000000000f3'
    const THREAD = '00000000-0000-0000-0000-0000000000f4'
    const NAMED = 'what the starter says'
    // `creator`'s thread on a message of `author`, named after it.
    const notice = (creator: string, author: string): Row => {
      db.tables.threads = [{ id: THREAD, channel_id: BRIDGED, parent_message_id: STARTER, created_by: creator }]
      db.tables.messages = [{ ...message(BRIDGED, NAMED), id: STARTER, user_id: author }]
      return {
        ...message(BRIDGED, 'notice'), user_id: null, bot_id: null, is_system: true, content: [{ type: 'text', text: 'started a thread' }],
        metadata: { type: 'thread_created', actor_id: creator, thread_id: THREAD, thread_name: NAMED, discord_message_id: '77', bridge_source: 'harmony' },
      }
    }
    /** thread_name by bot, for each bot that got the event. */
    const names = (type: string) => Object.fromEntries(sent.filter(s => s.event.t === type)
      .flatMap(s => s.botIds.map(id => [id, s.event.d.metadata?.thread_name])))

    it.each([
      ['neither', MEMBER, MEMBER, { [OPEN_BOT]: NAMED, [SCOPED_BOT]: NAMED }],
      ['the starter\'s author', MEMBER, OWNER_ID, { [OPEN_BOT]: NAMED, [SCOPED_BOT]: 'Thread' }],
      ['the creator', OWNER_ID, MEMBER, { [OPEN_BOT]: NAMED }],
      ['both', OWNER_ID, OWNER_ID, { [OPEN_BOT]: NAMED }],
    ])('reaches a bridge by its consent when %s opted out', async (_who, creator, author, expected) => {
      await dispatcher.handleMessageCreate({ new: notice(creator, author) })
      await (dispatcher as any).handleMessageUpdate({ new: notice(creator, author) })
      expect(names('MESSAGE_CREATE')).toEqual(expected)
      expect(names('MESSAGE_UPDATE')).toEqual(expected)
    })

    it('reads Thread for a bridge when the thread or its starter cannot be read', async () => {
      const row = notice(MEMBER, MEMBER)
      db.tables.messages = []
      await dispatcher.handleMessageCreate({ new: row })
      expect(names('MESSAGE_CREATE')).toEqual({ [OPEN_BOT]: NAMED, [SCOPED_BOT]: 'Thread' })
      sent = []
      db.failures.threads = { message: 'offline' }
      await dispatcher.handleMessageCreate({ new: row })
      expect(names('MESSAGE_CREATE')).toEqual({ [OPEN_BOT]: NAMED, [SCOPED_BOT]: 'Thread' })
    })

    it('carries the name to no webhook of the bridge, and once to the server\'s', async () => {
      routes = [
        { bot_id: null, server_id: SERVER_ID, events: ['MESSAGE_CREATE', 'MESSAGE_DELETE'] },
        { bot_id: OPEN_BOT, server_id: null, events: ['MESSAGE_CREATE', 'MESSAGE_DELETE'] },
        { bot_id: SCOPED_BOT, server_id: null, events: ['MESSAGE_CREATE', 'MESSAGE_DELETE'] },
      ]
      await (dispatcher as any).webhooks.refresh()
      const row = notice(MEMBER, OWNER_ID)
      await dispatcher.handleMessageCreate({ new: row })
      await dispatcher.messageHardDeleted(row as any)
      expect(enqueued.map(e => [e.p_event, e.p_server_id, e.p_bot_ids, e.p_payload.metadata.thread_name, e.p_payload.server_id])).toEqual([
        ['MESSAGE_CREATE', SERVER_ID, [OPEN_BOT], NAMED, SERVER_ID],
        ['MESSAGE_CREATE', null, [SCOPED_BOT], 'Thread', SERVER_ID],
        ['MESSAGE_DELETE', SERVER_ID, [OPEN_BOT], NAMED, SERVER_ID],
        ['MESSAGE_DELETE', null, [SCOPED_BOT], undefined, SERVER_ID],
      ])
    })

    it.each([
      ['neither', MEMBER, MEMBER, NAMED],
      ['the starter\'s author', MEMBER, OWNER_ID, undefined],
      ['the creator', OWNER_ID, MEMBER, undefined],
    ])('is deleted at a bridge without the name it was withheld from, when %s opted out', async (_who, creator, author, named) => {
      const d = dispatcher as any
      await d.initializeChangeFeed()
      dbClock += 1000
      const row = notice(creator, author)
      db.rows('messages').push({ ...row, is_deleted: true, updated_at: at(dbClock) })
      await d.pollMessageChanges()
      await dispatcher.messageHardDeleted({ ...row, id: 'hard' } as any)
      for (const id of [row.id, 'hard']) {
        const events = sent.filter(s => s.event.t === 'MESSAGE_DELETE' && s.event.d.id === id)
        expect(events.flatMap(s => s.botIds).sort()).toEqual([OPEN_BOT, SCOPED_BOT])
        const metadata = (bot: string) => events.find(s => s.botIds.includes(bot))!.event.d.metadata
        expect(metadata(OPEN_BOT)).toEqual(row.metadata)
        expect(metadata(SCOPED_BOT).thread_name).toBe(named)
        expect(metadata(SCOPED_BOT)).toMatchObject({ discord_message_id: '77', bridge_source: 'harmony' })
      }
    })
  })

  it('deletes a withheld row at the bridge with the mapping alone as its metadata', async () => {
    const mapping = { discord_message_id: '77', discord_message_ids: ['77'], discord_via_webhook: true, bridge_source: 'harmony' }
    const moderator = '00000000-0000-0000-0000-0000000000a9'
    const row = (id: string, extra: Row) => ({ ...message(BRIDGED, id), id, ...extra }) as any
    const system = (metadata: Row) => ({ user_id: null, is_system: true, metadata: { ...metadata, ...mapping } })
    for (const deleted of [
      row('links', { metadata: { embeds: { 'https://private.example': { title: 'private' } }, ...mapping } }),
      row('ban', system({ type: 'member_ban', subject_id: OWNER_ID, actor_id: moderator, reason: 'private' })),
      row('alert', system({ type: 'automod_alert', automod: { user_id: OWNER_ID, excerpt: 'private' } })),
      row('reply', { user_id: null, bot_id: OPEN_BOT, metadata: { interaction: { id: 'i', name: 'private', user_id: OWNER_ID }, ...mapping } }),
    ]) {
      sent = []
      await dispatcher.messageHardDeleted(deleted)
      expect(sent.map(s => [s.botIds, s.event.d.metadata])).toEqual([[[OPEN_BOT], deleted.metadata], [[SCOPED_BOT], mapping]])
    }
    sent = []
    await dispatcher.messageHardDeleted(row('other', { user_id: moderator, metadata: { embeds: {}, ...mapping } }))
    expect(sent.map(s => [s.botIds, s.event.d.metadata])).toEqual([[[OPEN_BOT, SCOPED_BOT], { embeds: {}, ...mapping }]])

    // A delete is not held up by a failed consent lookup.
    sent = []
    optOutsFail = true
    forgetBridgeConsent()
    await dispatcher.messageHardDeleted(row('offline', { user_id: moderator, metadata: { embeds: {}, ...mapping } }))
    expect(sent.map(s => [s.botIds, s.event.d.metadata])).toEqual([[[OPEN_BOT], { embeds: {}, ...mapping }], [[SCOPED_BOT], mapping]])
  })

  it('withholds a removal notice from a bridge when the moderator or the removed member opted out', async () => {
    const other = '00000000-0000-0000-0000-0000000000a9'
    const ban = (subject: string, actor: string) => ({
      ...message(BRIDGED, 'ban'), user_id: null, is_system: true,
      metadata: { type: 'member_ban', subject_id: subject, actor_id: actor, reason: 'private' },
    })
    for (const [subject, actor, readers] of [
      [other, OWNER_ID, [OPEN_BOT]], [OWNER_ID, other, [OPEN_BOT]], [other, other, [OPEN_BOT, SCOPED_BOT]],
    ] as Array<[string, string, string[]]>) {
      sent = []
      await dispatcher.handleMessageCreate({ new: ban(subject, actor) })
      expect(recipients('MESSAGE_CREATE', BRIDGED)).toEqual(readers)
    }
  })

  it('sends deletes and reaction removals to every reader', async () => {
    const d = dispatcher as any
    await d.initializeChangeFeed()
    dbClock += 1000
    db.rows('messages').push({ ...message(BRIDGED, 'soft'), is_deleted: true, updated_at: at(dbClock) })
    await d.pollMessageChanges()
    await dispatcher.messageHardDeleted({ id: 'hard', channel_id: BRIDGED, thread_id: null, metadata: {} })
    const before = consentLookups()
    db.rows('reactions').push({
      id: 'r-gone', message_id: 'm', channel_id: BRIDGED, user_id: OWNER_ID, bot_id: null, emoji_id: null,
      custom_emoji_content: '👍', metadata: {}, created_at: new Date(Date.now() - 1000).toISOString(),
    })
    await d.initializeKnownReactions()
    db.rows('reactions').splice(0)
    await d.pollReactions()

    expect(sent.filter((s) => s.event.t === 'MESSAGE_DELETE').map((s) => [s.event.d.id, s.botIds])).toEqual([
      [`${BRIDGED.slice(-2)}-soft`, [OPEN_BOT]],
      [`${BRIDGED.slice(-2)}-soft`, [SCOPED_BOT]],
      ['hard', [OPEN_BOT, SCOPED_BOT]],
    ])
    expect(recipients('MESSAGE_REACTION_REMOVE', BRIDGED)).toEqual([OPEN_BOT, SCOPED_BOT])
    expect(consentLookups()).toEqual(before)
  })

  it('reads reactions without their parent message', async () => {
    const selects: Array<{ mock: { calls: unknown[][] } }> = []
    mocks.from.mockImplementation((table: string) => {
      const query = db.from(table)
      if (table === 'reactions') selects.push(vi.spyOn(query, 'select'))
      return query
    })
    db.rows('reactions').push({
      id: 'r1', message_id: 'm', channel_id: BRIDGED, user_id: OWNER_ID, bot_id: null, emoji_id: null,
      custom_emoji_content: '👍', metadata: {}, created_at: new Date(Date.now() + 1000).toISOString(),
    })
    const d = dispatcher as any
    await d.initializeKnownReactions()
    await d.pollReactions()

    const columns = selects.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])))
    expect(columns.length).toBeGreaterThan(0)
    for (const list of columns) expect(list).not.toMatch(/messages|source/)
  })

  it('withholds from the bridge only when the opt-outs cannot be read', async () => {
    optOutsFail = true
    await dispatcher.handleMessageCreate({ new: message(BRIDGED, 'hello') })
    expect(recipients('MESSAGE_CREATE', BRIDGED)).toEqual([OPEN_BOT])
  })

  it('applies an opt-out to events once the 5 s opt-out cache expires', async () => {
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    optedOut = {}
    await dispatcher.handleMessageCreate({ new: message(BRIDGED, 'before') })
    optedOut = { matrix: [OWNER_ID] }
    clock += 4_000
    await dispatcher.handleMessageCreate({ new: message(BRIDGED, 'cached') })
    clock += 1_001
    await dispatcher.handleMessageCreate({ new: message(BRIDGED, 'after') })

    expect(sent.map((s) => [s.event.d.id, s.botIds])).toEqual([
      [`${BRIDGED.slice(-2)}-before`, [OPEN_BOT, SCOPED_BOT]],
      [`${BRIDGED.slice(-2)}-cached`, [OPEN_BOT, SCOPED_BOT]],
      [`${BRIDGED.slice(-2)}-after`, [OPEN_BOT]],
    ])
  })
})

describe('mention_everyone', () => {
  const HERE = { type: 'role_mention', roleId: 'here', roleName: 'here', roleColor: null }
  const EVERYONE = { type: 'role_mention', roleId: EVERYONE_ROLE, roleName: 'everyone', roleColor: null }
  const CREW = { type: 'role_mention', roleId: '00000000-0000-0000-0000-0000000000e1', roleName: 'crew', roleColor: null }
  let granted: boolean
  let asked: Array<[string, any]>

  beforeEach(() => {
    granted = true
    asked = []
    mocks.rpc.mockImplementation(async (fn: string, args: any) => {
      asked.push([fn, args])
      if (fn === 'has_permission' || fn === 'check_bot_permission') return { data: granted, error: null }
      throw new Error(`test called unmocked rpc: ${fn}`)
    })
  })

  async function flag(content: unknown[], author: Row = {}): Promise<boolean> {
    sent = []
    await dispatcher.handleMessageCreate({ new: { ...message(GENERAL, 'x'), content, ...author } })
    return sent[0].event.d.mention_everyone
  }

  it('is true for @here or @everyone from an author holding MENTION_EVERYONE', async () => {
    expect(await flag([HERE])).toBe(true)
    expect(await flag([EVERYONE])).toBe(true)
    expect(asked[0]).toEqual(['has_permission', {
      p_user_id: OWNER_ID, p_server_id: SERVER_ID, p_permission: 'MENTION_EVERYONE', p_channel_id: GENERAL,
    }])
  })

  it('asks a bot author for mention_everyone', async () => {
    const BOT = '00000000-0000-0000-0000-0000000000b7'
    expect(await flag([HERE], { user_id: null, bot_id: BOT })).toBe(true)
    expect(asked[0]).toEqual(['check_bot_permission', {
      p_bot_id: BOT, p_server_id: SERVER_ID, p_permission: 'mention_everyone',
    }])
  })

  it('is false without the right, and for other roles or none', async () => {
    granted = false
    expect(await flag([HERE])).toBe(false)
    granted = true
    expect(await flag([CREW])).toBe(false)
    expect(await flag([{ type: 'text', text: '@here' }])).toBe(false)
    expect(asked).toEqual([['has_permission', expect.anything()]])
  })
})

describe('outgoing webhooks', () => {
  const OTHER_BOT = '00000000-0000-0000-0000-0000000000b9'

  it('queues nothing, and asks nothing, without a webhook taking the event', async () => {
    await (dispatcher as any).webhooks.refresh()
    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'hello') })
    expect(enqueued).toEqual([])
  })

  it('hands a reading bot\'s webhook the event as its connection gets it, with the server id', async () => {
    routes = [{ bot_id: OPEN_BOT, server_id: null, events: ['MESSAGE_CREATE'] }, { bot_id: OTHER_BOT, server_id: null, events: ['MESSAGE_CREATE'] }]
    await (dispatcher as any).webhooks.refresh()
    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'hello') })
    expect(enqueued).toHaveLength(1)
    expect(enqueued[0]).toMatchObject({ p_event: 'MESSAGE_CREATE', p_server_id: SERVER_ID, p_channel_id: GENERAL, p_bot_ids: [OPEN_BOT] })
    expect(enqueued[0].p_payload).toEqual({ ...sent[0].event.d, server_id: SERVER_ID })
  })

  it('withholds a bot\'s webhook from a channel its bot cannot read', async () => {
    routes = [{ bot_id: OPEN_BOT, server_id: null, events: ['MESSAGE_CREATE'] }]
    await (dispatcher as any).webhooks.refresh()
    await dispatcher.handleMessageCreate({ new: message(MODS_ONLY, 'private') })
    expect(enqueued).toEqual([])
  })

  it('hands a server\'s webhook events no bot reads, the database checking its creator', async () => {
    db.tables.bot_server_permissions = []
    routes = [{ bot_id: null, server_id: SERVER_ID, events: ['MESSAGE_CREATE', 'MESSAGE_DELETE'] }]
    await (dispatcher as any).webhooks.refresh()
    await dispatcher.handleMessageCreate({ new: message(MODS_ONLY, 'private') })
    expect(sent).toEqual([])
    expect(enqueued).toHaveLength(1)
    expect(enqueued[0]).toMatchObject({ p_event: 'MESSAGE_CREATE', p_channel_id: MODS_ONLY, p_bot_ids: [] })
  })

  it('never queues an encrypted message', async () => {
    routes = [{ bot_id: null, server_id: SERVER_ID, events: ['MESSAGE_CREATE'] }]
    await (dispatcher as any).webhooks.refresh()
    await dispatcher.handleMessageCreate({ new: { ...message(GENERAL, 'secret'), encrypted: true } })
    expect(enqueued).toEqual([])
  })

  it('keeps the last routes when they cannot be read', async () => {
    routes = [{ bot_id: null, server_id: SERVER_ID, events: ['MESSAGE_CREATE'] }]
    await (dispatcher as any).webhooks.refresh()
    mocks.rpc.mockImplementation(async (fn: string, args: any) => {
      if (fn === 'outgoing_webhook_routes') return { data: null, error: { message: 'down' } }
      if (fn === 'enqueue_outgoing_webhook_event') { enqueued.push(args); return { data: 1, error: null } }
      throw new Error(`test called unmocked rpc: ${fn}`)
    })
    await (dispatcher as any).webhooks.refresh()
    await dispatcher.handleMessageCreate({ new: message(GENERAL, 'hello') })
    expect(enqueued).toHaveLength(1)
  })
})

describe('member and moderation events', () => {
  const MALLORY = '00000000-0000-0000-0000-0000000000a9'

  beforeEach(() => {
    db.tables.server_member_changes = [{ id: 7, server_id: SERVER_ID, user_id: OWNER_ID, change: 'join', created_at: at(T0) }]
    db.tables.server_membership_events = []
    db.tables.profiles.push({ id: MALLORY, username: 'mallory', display_name: 'Mallory', avatar_url: null })
  })

  it('sends joins and leaves after the start position, in order, to the server\'s bots and webhooks', async () => {
    await (dispatcher as any).initializeMemberFeed()
    routes = [{ bot_id: null, server_id: SERVER_ID, events: ['SERVER_MEMBER_REMOVE'] }]
    await (dispatcher as any).webhooks.refresh()
    db.tables.server_member_changes.push(
      { id: 8, server_id: SERVER_ID, user_id: MALLORY, change: 'join', created_at: at(T0 + 1) },
      { id: 9, server_id: SERVER_ID, user_id: MALLORY, change: 'leave', created_at: at(T0 + 2) },
    )
    await (dispatcher as any).pollMemberChanges()
    expect(sent.map((s) => s.event.t)).toEqual(['SERVER_MEMBER_ADD', 'SERVER_MEMBER_REMOVE'])
    expect(sent[0].botIds.sort()).toEqual([OPEN_BOT, SCOPED_BOT].sort())
    expect(sent[0].event.d).toEqual({ server_id: SERVER_ID, user: { id: MALLORY, username: 'mallory', display_name: 'Mallory', avatar_url: null } })
    expect(enqueued.map((e) => e.p_event)).toEqual(['SERVER_MEMBER_REMOVE'])
    await (dispatcher as any).pollMemberChanges()
    expect(sent).toHaveLength(2)
  })

  it('sends a join committed after a later one', async () => {
    await (dispatcher as any).initializeMemberFeed()
    db.tables.server_member_changes.push({ id: 9, server_id: SERVER_ID, user_id: MALLORY, change: 'join', created_at: at(T0 + 2) })
    await (dispatcher as any).pollMemberChanges()
    db.tables.server_member_changes.push({ id: 8, server_id: SERVER_ID, user_id: OWNER_ID, change: 'leave', created_at: at(T0 + 1) })
    await (dispatcher as any).pollMemberChanges()
    await (dispatcher as any).pollMemberChanges()
    expect(sent.map((s) => s.event.t)).toEqual(['SERVER_MEMBER_ADD', 'SERVER_MEMBER_REMOVE'])
  })

  it('sends a change inside the re-read window once, however long it stays there', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await (dispatcher as any).initializeMemberFeed()
      db.tables.server_member_changes.push({ id: 8, server_id: SERVER_ID, user_id: MALLORY, change: 'join', created_at: at(T0 + 1) })
      await (dispatcher as any).pollMemberChanges()
      vi.setSystemTime(Date.now() + 11 * 60 * 1000)
      await (dispatcher as any).pollMemberChanges()
      expect(sent.map((s) => s.event.t)).toEqual(['SERVER_MEMBER_ADD'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends a kick inside the re-read window once, however long it stays there', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      db.tables.server_membership_events.push(
        { id: 'k9', server_id: SERVER_ID, user_id: MALLORY, event_type: 'kick', created_at: new Date().toISOString() })
      await (dispatcher as any).pollModerationEvents()
      vi.setSystemTime(Date.now() + 11 * 60 * 1000)
      await (dispatcher as any).pollModerationEvents()
      expect(sent.map((s) => s.event.t)).toEqual(['SERVER_MEMBER_KICK'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads past a full page of moderation events of one timestamp instead of stalling on it', async () => {
    const recent = new Date().toISOString()
    for (let i = 0; i < 205; i++) {
      db.tables.server_membership_events.push({ id: `e${String(i).padStart(3, '0')}`, server_id: SERVER_ID, user_id: MALLORY, event_type: 'ban', created_at: recent })
    }
    await (dispatcher as any).pollModerationEvents()
    expect(sent.filter((s) => s.event.t === 'SERVER_BAN_ADD')).toHaveLength(205)
  })

  it('sends a kick, a ban and an unban once each', async () => {
    const recent = new Date().toISOString()
    db.tables.server_membership_events.push(
      { id: 'k1', server_id: SERVER_ID, user_id: MALLORY, event_type: 'kick', created_at: recent },
      { id: 'b1', server_id: SERVER_ID, user_id: MALLORY, event_type: 'ban', created_at: recent },
      { id: 'u1', server_id: SERVER_ID, user_id: MALLORY, event_type: 'unban', created_at: recent },
    )
    await (dispatcher as any).pollModerationEvents()
    await (dispatcher as any).pollModerationEvents()
    expect(sent.map((s) => s.event.t)).toEqual(['SERVER_MEMBER_KICK', 'SERVER_BAN_ADD', 'SERVER_BAN_REMOVE'])
  })
})

describe('imported history', () => {
  it('skips rows marked history_import: no dispatch to bots, no outgoing webhook, no lookups', async () => {
    routes = [{ bot_id: null, server_id: SERVER_ID, events: ['MESSAGE_CREATE'] }]
    await (dispatcher as any).webhooks.refresh()
    const dispatchSpy = vi.spyOn(dispatcher as any, 'dispatch')
    const wantsSpy = vi.spyOn((dispatcher as any).webhooks, 'wants')
    const resolveSpy = vi.spyOn(dispatcher as any, 'resolveServerId')

    await dispatcher.handleMessageCreate({ new: { ...message(GENERAL, 'old news'), metadata: { history_import: true } } })

    expect(dispatchSpy).not.toHaveBeenCalled()
    expect(wantsSpy).not.toHaveBeenCalled()
    expect(resolveSpy).not.toHaveBeenCalled()
    expect(sent).toEqual([])
    expect(enqueued).toEqual([])
  })

  it('does not dispatch MESSAGE_UPDATE for an imported row', async () => {
    routes = [{ bot_id: null, server_id: SERVER_ID, events: ['MESSAGE_UPDATE'] }]
    await (dispatcher as any).webhooks.refresh()
    const dispatchSpy = vi.spyOn(dispatcher as any, 'dispatch')
    const resolveSpy = vi.spyOn(dispatcher as any, 'resolveServerId')

    await (dispatcher as any).handleMessageUpdate({
      new: { ...message(GENERAL, 'edited old news'), metadata: { history_import: true } },
      old: { id: 'x' },
    })

    expect(dispatchSpy).not.toHaveBeenCalled()
    expect(resolveSpy).not.toHaveBeenCalled()
    expect(sent).toEqual([])
    expect(enqueued).toEqual([])
  })

  it('does not dispatch MESSAGE_DELETE for an imported row', async () => {
    routes = [{ bot_id: null, server_id: SERVER_ID, events: ['MESSAGE_DELETE'] }]
    await (dispatcher as any).webhooks.refresh()
    const dispatchSpy = vi.spyOn(dispatcher as any, 'dispatch')
    const resolveSpy = vi.spyOn(dispatcher as any, 'resolveServerId')

    await (dispatcher as any).handleMessageDelete({
      old: { id: 'm1', channel_id: GENERAL, thread_id: null, metadata: { history_import: true } },
    })

    expect(dispatchSpy).not.toHaveBeenCalled()
    expect(resolveSpy).not.toHaveBeenCalled()
    expect(sent).toEqual([])
    expect(enqueued).toEqual([])
  })

  it('does not dispatch MESSAGE_DELETE or MESSAGE_UPDATE for the tombstone of an erased relayed author', async () => {
    routes = [{ bot_id: null, server_id: SERVER_ID, events: ['MESSAGE_DELETE', 'MESSAGE_UPDATE'] }]
    await (dispatcher as any).webhooks.refresh()
    const dispatchSpy = vi.spyOn(dispatcher as any, 'dispatch')

    await (dispatcher as any).handleMessageDelete({
      old: { id: 'm1', channel_id: GENERAL, thread_id: null, metadata: { bridge_erased: true, bot: true } },
    })
    await (dispatcher as any).handleMessageUpdate({
      new: { ...message(GENERAL, ''), metadata: { bridge_erased: true, bot: true } },
      old: { id: 'x' },
    })

    expect(dispatchSpy).not.toHaveBeenCalled()
    expect(sent).toEqual([])
    expect(enqueued).toEqual([])
  })

  it('still dispatches MESSAGE_DELETE for a row without the marker', async () => {
    await (dispatcher as any).handleMessageDelete({
      old: { id: 'm2', channel_id: GENERAL, thread_id: null, metadata: { bot: true } },
    })
    expect(recipients('MESSAGE_DELETE', GENERAL)).toEqual([OPEN_BOT])
  })

  it('still dispatches a row whose metadata has no history_import', async () => {
    await dispatcher.handleMessageCreate({ new: { ...message(GENERAL, 'live'), metadata: { history_import: false } } })
    expect(recipients('MESSAGE_CREATE', GENERAL)).toEqual([OPEN_BOT])
  })
})

describe('message poll cursor', () => {
  it('does not pass the clock behind a row stamped in the future', async () => {
    const start = new Date(Date.now() - 60_000)
    ;(dispatcher as any).lastProcessedTimestamp = start
    const ahead = new Date(Date.now() + 3_600_000).toISOString()
    db.rows('messages').push({ ...message(GENERAL, 'from the future'), id: 'future', created_at: ahead, updated_at: ahead })

    await (dispatcher as any).pollMessages()
    expect((dispatcher as any).lastProcessedTimestamp.getTime()).toBe(start.getTime())

    const now = new Date(Date.now() - 1_000).toISOString()
    db.rows('messages').push({ ...message(GENERAL, 'live'), id: 'live', created_at: now, updated_at: now })
    sent.length = 0
    await (dispatcher as any).pollMessages()

    expect(sent.filter((s) => s.event.t === 'MESSAGE_CREATE').map((s) => s.event.d.id)).toEqual(['live'])
    expect((dispatcher as any).lastProcessedTimestamp.toISOString()).toBe(now)
  })
})

describe('THREAD_UPDATE and FORUM_UPDATE (20261203200001_forum_bridge_feed.sql)', () => {
  // OPEN_BOT reads every channel; SCOPED_BOT reads BRIDGED only and runs the Discord bridge that
  // paired thread PAIRED.
  const BRIDGE = '00000000-0000-0000-0000-0000000000f0'
  const stamp = (ms: number) => new Date(ms).toISOString()
  const PAIRED = '00000000-0000-0000-0000-0000000000f1'

  function thread(id: string, channelId: string, ms: number, extra: Row = {}): Row {
    return {
      id, channel_id: channelId, parent_message_id: null, name: `Thread ${id}`, archived: false, locked: false,
      created_at: '2026-10-01T00:00:00.000Z', created_by: OWNER_ID, applied_tags: [], pinned: false,
      state_changed_at: stamp(ms), ...extra,
    }
  }

  beforeEach(async () => {
    db.rows('bots').push(
      { id: OPEN_BOT, bot_type: null, bridge_platform: null },
      { id: SCOPED_BOT, bot_type: 'bridge', bridge_platform: null },
    )
    db.rows('discord_bridges').push({ id: BRIDGE, server_id: SERVER_ID, bot_id: SCOPED_BOT })
    db.rows('discord_bridge_threads').push({ thread_id: PAIRED, bridge_id: BRIDGE, discord_thread_id: '123456789012345678' })
    db.rows('messages').length = 0
    const original = mocks.rpc.getMockImplementation()!
    mocks.rpc.mockImplementation(async (fn: string, args: any) => {
      if (fn === 'bridge_channel_platform') return { data: args.p_bot_id === SCOPED_BOT ? 'discord' : null, error: null }
      if (fn === 'bridge_member_optout_ids') return { data: { user_ids: [] }, error: null }
      return original(fn, args)
    })
    expect(await (dispatcher as any).initializeChangeFeed()).toBe(true)
  })

  const threadUpdates = () => sent.filter((s) => s.event.t === 'THREAD_UPDATE').map((u) => u.event.d.id)

  it('sends a thread state change once to the readers of its channel; only the pairing bridge gets the Discord id', async () => {
    // The starter notice names the member the title speaks for; nobody opted out.
    db.rows('messages').push({
      ...message(BRIDGED, 'notice'), id: 'n-paired', user_id: null, is_system: true,
      metadata: { type: 'thread_created', actor_id: OWNER_ID, thread_id: PAIRED, thread_name: `Thread ${PAIRED}` },
    })
    db.rows('threads').push(
      thread(PAIRED, BRIDGED, dbClock + 1_000, { locked: true, pinned: true, applied_tags: ['tag-1'], parent_message_id: 'n-paired' }),
      thread('t-hidden', MODS_ONLY, dbClock + 2_000),
      thread('t-old', GENERAL, dbClock - 1_000),
    )
    const d = dispatcher as any
    await d.pollThreadChanges()
    await d.pollThreadChanges()

    const updates = sent.filter((s) => s.event.t === 'THREAD_UPDATE')
    expect(updates.map((u) => [u.event.d.id, u.botIds])).toEqual([
      [PAIRED, [OPEN_BOT]],
      [PAIRED, [SCOPED_BOT]],
    ])
    expect(updates[0].event.d).toMatchObject({ locked: true, pinned: true, applied_tags: ['tag-1'], auto_archive_duration: 1440, discord_thread_id: null })
    expect(updates[1].event.d).toMatchObject({ name: `Thread ${PAIRED}`, discord_thread_id: '123456789012345678' })
  })

  it('a bridge reader gets the withheld name of a thread whose title cannot be checked', async () => {
    // No starter message: whom the title speaks for is unknown.
    const UNNAMED = '00000000-0000-0000-0000-0000000000f2'
    db.rows('threads').push(thread(UNNAMED, BRIDGED, dbClock + 1_000, { name: 'Secret plans' }))
    await (dispatcher as any).pollThreadChanges()

    const updates = sent.filter((s) => s.event.t === 'THREAD_UPDATE')
    expect(updates.map((u) => [u.botIds, u.event.d.name])).toEqual([[[OPEN_BOT], 'Secret plans'], [[SCOPED_BOT], 'Thread']])
  })

  describe('while whom the name speaks for cannot be read', () => {
    const errors = () => (console.error as any).mock.calls.map((call: unknown[]) => call.join(' '))
      .filter((line: string) => line.startsWith('THREAD_UPDATE'))

    beforeEach(() => {
      db.rows('messages').push({
        ...message(BRIDGED, 'notice'), id: 'n-paired', user_id: null, is_system: true,
        metadata: { type: 'thread_created', actor_id: OWNER_ID, thread_id: PAIRED, thread_name: 'Launch plans' },
      })
      db.rows('threads').push(thread(PAIRED, BRIDGED, dbClock + 1_000, { name: 'Launch plans', parent_message_id: 'n-paired' }))
    })

    it('sends the thread to no reader, and with its name on a later poll, when the starter message cannot be read', async () => {
      const d = dispatcher as any
      db.failures.messages = { message: 'upstream timed out' }
      await d.pollThreadChanges()
      expect(threadUpdates()).toEqual([])

      delete db.failures.messages
      await d.pollThreadChanges()
      const updates = sent.filter((s) => s.event.t === 'THREAD_UPDATE')
      expect(updates.map((u) => [u.botIds, u.event.d.name])).toEqual([[[OPEN_BOT], 'Launch plans'], [[SCOPED_BOT], 'Launch plans']])
      expect(errors()).toEqual([`THREAD_UPDATE ${PAIRED} failed; retried on the next polls: upstream timed out`])
    })

    it.each([
      ['opt-outs', 'bridge_member_optout_ids'],
      ['bridge pairing', 'bridge_channel_platform'],
    ])('sends the thread to no reader, and with its name on a later poll, when the %s cannot be read', async (_what, fn) => {
      const original = mocks.rpc.getMockImplementation()!
      let failing = true
      mocks.rpc.mockImplementation(async (name: string, args: any) =>
        name === fn && failing ? { data: null, error: { message: 'offline' } } : original(name, args))
      const d = dispatcher as any
      await d.pollThreadChanges()
      expect(threadUpdates()).toEqual([])

      failing = false
      await d.pollThreadChanges()
      expect(sent.filter((s) => s.event.t === 'THREAD_UPDATE').map((u) => [u.botIds, u.event.d.name]))
        .toEqual([[[OPEN_BOT], 'Launch plans'], [[SCOPED_BOT], 'Launch plans']])
      expect(errors()).toHaveLength(1)
    })

    it('still withholds the name of a member who opted out', async () => {
      const original = mocks.rpc.getMockImplementation()!
      mocks.rpc.mockImplementation(async (name: string, args: any) =>
        name === 'bridge_member_optout_ids' ? { data: { user_ids: [OWNER_ID] }, error: null } : original(name, args))
      await (dispatcher as any).pollThreadChanges()
      expect(sent.filter((s) => s.event.t === 'THREAD_UPDATE').map((u) => [u.botIds, u.event.d.name]))
        .toEqual([[[OPEN_BOT], 'Launch plans'], [[SCOPED_BOT], 'Thread']])
    })
  })

  it('reads the starter messages of a page once, and none for a page no bridge reads', async () => {
    const reads: Array<[string, number]> = []
    const from = mocks.from.getMockImplementation()!
    mocks.from.mockImplementation((table: string) => {
      const query = from(table)
      if (table === 'messages' || table === 'threads') {
        const filter = query.in.bind(query)
        query.in = (column: string, values: readonly unknown[]) => { reads.push([table, values.length]); return filter(column, values) }
      }
      return query
    })
    for (let n = 0; n < 3; n++) {
      db.rows('messages').push({ ...message(BRIDGED, `starter-${n}`), id: `s-${n}` })
      db.rows('threads').push(thread(`t-b${n}`, BRIDGED, dbClock + 1_000 + n, { parent_message_id: `s-${n}` }))
    }
    db.rows('threads').push(thread('t-general', GENERAL, dbClock + 1_100, { parent_message_id: 's-0' }))
    const d = dispatcher as any
    await d.pollThreadChanges()
    expect(threadUpdates()).toEqual(['t-b0', 't-b1', 't-b2', 't-general'])
    expect(reads).toEqual([['messages', 3]])

    reads.length = 0
    dbClock += 2_000
    db.rows('threads').find((t) => t.id === 't-general')!.state_changed_at = stamp(dbClock + 500)
    await d.pollThreadChanges()
    expect(threadUpdates().slice(4)).toEqual(['t-general'])
    expect(reads).toEqual([])
  })

  it('sends a thread again when it changes again', async () => {
    db.rows('threads').push(thread('t-twice', GENERAL, dbClock + 1_000))
    const d = dispatcher as any
    await d.pollThreadChanges()
    db.rows('threads')[0].state_changed_at = stamp(dbClock + 3_000)
    db.rows('threads')[0].archived = true
    await d.pollThreadChanges()

    expect(sent.filter((s) => s.event.t === 'THREAD_UPDATE').map((u) => u.event.d.archived)).toEqual([false, true])
  })

  it('marks a close by auto_archive_threads() as auto_archived', async () => {
    const idle = { archived: true, auto_archive_duration: 1440 }
    db.rows('threads').push(
      thread('t-idle', GENERAL, dbClock + 1_000, { ...idle, auto_archived: true }),
      thread('t-closed', GENERAL, dbClock + 2_000, { ...idle, auto_archived: false }),
    )
    await (dispatcher as any).pollThreadChanges()

    expect(sent.filter((s) => s.event.t === 'THREAD_UPDATE').map((u) => [u.event.d.id, u.event.d.auto_archived]))
      .toEqual([['t-idle', true], ['t-closed', false]])
  })

  it("sends a forum's settings and tags when they change, to the forum's readers", async () => {
    db.rows('channels').push({ id: 'forum-1', server_id: SERVER_ID, type: 15 })
    db.rows('channels').find((c) => c.id === GENERAL)!.type = 0
    db.rows('forum_settings').push(
      { channel_id: 'forum-1', require_tag: true, default_sort: 'activity', default_layout: 'list',
        default_reaction_emoji: null, default_reaction_emoji_id: null, updated_at: stamp(dbClock + 1_000) },
      { channel_id: GENERAL, require_tag: false, updated_at: stamp(dbClock + 1_000) },
    )
    db.rows('forum_tags').push(
      { id: 'tag-1', channel_id: 'forum-1', name: 'Bug', emoji: '🐛', emoji_id: null, moderated: false, position: 0, created_at: stamp(T0) },
      { id: 'tag-2', channel_id: 'forum-1', name: 'Solved', emoji: null, emoji_id: null, moderated: true, position: 1, created_at: stamp(T0) },
    )
    await (dispatcher as any).pollForumChanges()

    const updates = sent.filter((s) => s.event.t === 'FORUM_UPDATE')
    expect(updates).toHaveLength(1)
    expect(updates[0].botIds).toEqual([OPEN_BOT])
    expect(updates[0].event.d).toEqual({
      channel_id: 'forum-1', require_tag: true, default_sort: 'activity', default_layout: 'list',
      default_reaction_emoji: null, default_reaction_emoji_id: null,
      tags: [
        { id: 'tag-1', name: 'Bug', emoji: '🐛', emoji_id: null, moderated: false, position: 0 },
        { id: 'tag-2', name: 'Solved', emoji: null, emoji_id: null, moderated: true, position: 1 },
      ],
    })
  })

  it('reads pages of 50, whose ids fit one lookup, and sends a burst over them once each', async () => {
    const lookups: number[] = []
    const from = mocks.from.getMockImplementation()!
    mocks.from.mockImplementation((table: string) => {
      const query = from(table)
      if (table === 'discord_bridge_threads') {
        const filter = query.in.bind(query)
        query.in = (column: string, values: readonly unknown[]) => { lookups.push(values.length); return filter(column, values) }
      }
      return query
    })
    for (let n = 0; n < 120; n++) db.rows('threads').push(thread(`t-${String(n).padStart(3, '0')}`, GENERAL, dbClock + 1_000 + n))
    const d = dispatcher as any
    await d.pollThreadChanges()
    await d.pollThreadChanges()

    expect(lookups).toEqual([50, 50, 20])
    expect(threadUpdates()).toEqual(db.rows('threads').map((t) => t.id))
    const reads = mocks.rpc.mock.calls.filter(([fn]) => fn === 'thread_state_changes').map(([, args]) => args.p_limit)
    expect(new Set(reads)).toEqual(new Set([50]))
  })

  it('sends a thread whose readers could not be read on a later poll, once', async () => {
    db.rows('threads').push(thread('t-retry', GENERAL, dbClock + 1_000))
    const d = dispatcher as any
    db.failures.bot_server_permissions = { message: 'upstream timed out' }
    await d.pollThreadChanges()
    await d.pollThreadChanges()
    expect(threadUpdates()).toEqual([])

    delete db.failures.bot_server_permissions
    await d.pollThreadChanges()
    await d.pollThreadChanges()
    expect(threadUpdates()).toEqual(['t-retry'])
    const errors = (console.error as any).mock.calls.map((call: unknown[]) => call.join(' '))
    expect(errors).toEqual(['THREAD_UPDATE t-retry failed; retried on the next polls: upstream timed out'])
  })

  it('sends a thread whose server or Discord pair could not be read on a later poll', async () => {
    db.rows('threads').push(thread(PAIRED, BRIDGED, dbClock + 1_000))
    const d = dispatcher as any
    db.failures.discord_bridge_threads = { message: 'upstream timed out' }
    await d.pollThreadChanges()
    delete db.failures.discord_bridge_threads
    db.failures.channels = { message: 'schema cache reloading', code: 'PGRST002' }
    await d.pollThreadChanges()
    expect(threadUpdates()).toEqual([])

    delete db.failures.channels
    await d.pollThreadChanges()
    const updates = sent.filter((s) => s.event.t === 'THREAD_UPDATE')
    expect(updates.map((u) => [u.botIds, u.event.d.discord_thread_id])).toEqual([
      [[OPEN_BOT], null],
      [[SCOPED_BOT], '123456789012345678'],
    ])
  })

  it('drops a thread whose dispatch keeps failing after its attempts and sends the next', async () => {
    db.rows('threads').push(thread('t-broken', MODS_ONLY, dbClock + 1_000), thread('t-next', GENERAL, dbClock + 2_000))
    db.rows('channels').find((c) => c.id === MODS_ONLY)!.server_id = 'server-unreadable'
    db.rows('bot_server_permissions').push(installRow(OPEN_BOT, { id: 'install-unreadable', server_id: 'server-unreadable' }))
    // No @everyone layer: loadEveryoneLayer cannot parse the server's mask.
    db.rows('server_roles').push({ id: 'everyone-unreadable', server_id: 'server-unreadable', position: 0, permissions: 'not a mask', is_default: true })
    const d = dispatcher as any
    for (let tick = 0; tick < 10; tick++) await d.pollThreadChanges()
    expect(threadUpdates()).toEqual(['t-next'])
    const errors = (console.error as any).mock.calls.map((call: unknown[]) => call.join(' ')).filter((line: string) => line.startsWith('THREAD_UPDATE'))
    expect(errors).toEqual([
      `THREAD_UPDATE t-broken failed; retried on the next polls: Channel ${MODS_ONLY}: visibility unknown`,
      `THREAD_UPDATE t-broken dropped after 10 attempts: Channel ${MODS_ONLY}: visibility unknown`,
    ])
  })

  it('sends a forum whose settings or tags could not be read on a later poll', async () => {
    db.rows('channels').push({ id: 'forum-2', server_id: SERVER_ID, type: 15 })
    db.rows('forum_settings').push({
      channel_id: 'forum-2', require_tag: false, default_sort: 'activity', default_layout: 'list',
      default_reaction_emoji: null, default_reaction_emoji_id: null, updated_at: stamp(dbClock + 1_000),
    })
    const d = dispatcher as any
    db.failures.forum_tags = { message: 'upstream timed out' }
    await d.pollForumChanges()
    expect(sent.filter((s) => s.event.t === 'FORUM_UPDATE')).toEqual([])

    delete db.failures.forum_tags
    await d.pollForumChanges()
    await d.pollForumChanges()
    expect(sent.filter((s) => s.event.t === 'FORUM_UPDATE').map((u) => u.event.d.channel_id)).toEqual(['forum-2'])
  })

  describe('while the gateway shuts down', () => {
    const fresh = () => new EventDispatcher({ sendToMultipleBots: (botIds: string[], event: any) => sent.push({ botIds, event }) } as any)
    const saved = () => db.rows('bot_gateway_feeds').find((row) => row.feed === 'thread_state_changes')

    /** A dispatcher resuming this gateway's feeds, past their grace. */
    async function resumed(): Promise<EventDispatcher> {
      const next = fresh()
      expect(await (next as any).initializeChangeFeed()).toBe(true)
      const now = Date.now()
      vi.spyOn(Date, 'now').mockImplementation(() => now + 80_000)
      return next
    }

    it('marks no change delivered once the connections are closed; the next gateway sends it', async () => {
      db.rows('threads').push(thread('t-before', GENERAL, dbClock + 1_000))
      const d = dispatcher as any
      await d.pollThreadChanges()
      expect(threadUpdates()).toEqual(['t-before'])

      d.gateway.closed = true
      db.rows('threads').push(thread('t-during', GENERAL, dbClock + 2_000))
      await d.pollThreadChanges()
      expect(threadUpdates()).toEqual(['t-before'])
      await dispatcher.shutdown()
      expect(saved()!.state.seen.map(([id]: [string]) => id)).toEqual(['t-before'])

      const next = await resumed()
      await (next as any).pollThreadChanges()
      expect(threadUpdates()).toEqual(['t-before', 't-during'])
      await next.shutdown()
    })

    it('stops following threads and forums at stopFeeds, and saves the position before what changed after', async () => {
      await dispatcher.stopFeeds()
      db.rows('threads').push(thread('t-after', GENERAL, dbClock + 1_000))
      await (dispatcher as any).pollThreadChanges()
      expect(threadUpdates()).toEqual([])
      expect(saved()!.state.seen).toEqual([])

      const next = await resumed()
      await (next as any).pollThreadChanges()
      expect(threadUpdates()).toEqual(['t-after'])
      await next.shutdown()
    })
  })

  it('sends a change made during the hold once more after it, to the connections opened since and to no webhook', async () => {
    const d = dispatcher as any
    await d.pollThreadChanges()
    await d.pollForumChanges()
    await dispatcher.shutdown()
    routes = [{ bot_id: OPEN_BOT, server_id: null, events: ['THREAD_UPDATE', 'FORUM_UPDATE'] }, { bot_id: null, server_id: SERVER_ID, events: ['THREAD_UPDATE', 'FORUM_UPDATE'] }]

    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    // WebSocketGateway: an event goes to the bot's connections open at that time, and with `since`
    // to those opened at or after it.
    const connections: Array<{ bot: string; connectedAt: number; got: string[] }> = []
    const connect = (bot: string) => {
      const connection = { bot, connectedAt: now, got: [] as string[] }
      connections.push(connection)
      return connection
    }
    const next = new EventDispatcher({
      sendToMultipleBots: (ids: string[], event: any, since = 0) => {
        for (const c of connections) if (ids.includes(c.bot) && c.connectedAt >= since) c.got.push(`${event.t} ${event.d.id ?? event.d.channel_id}`)
      },
    } as any, undefined) as any
    const early = connect(OPEN_BOT)
    dbClock = T0 + 10_000
    expect(await next.initializeChangeFeed()).toBe(true)
    await next.webhooks.refresh()
    const poll = async (ms: number) => {
      now += ms
      dbClock += ms
      await next.pollThreadChanges()
      await next.pollForumChanges()
    }

    db.rows('channels').push({ id: 'forum-9', server_id: SERVER_ID, type: 15 })
    db.rows('threads').push(thread(PAIRED, BRIDGED, T0 + 11_000, { locked: true }))
    db.rows('forum_settings').push({
      channel_id: 'forum-9', require_tag: true, default_sort: 'activity', default_layout: 'list',
      default_reaction_emoji: null, default_reaction_emoji_id: null, updated_at: stamp(T0 + 11_000),
    })
    await poll(2_000)
    const once = [`THREAD_UPDATE ${PAIRED}`, 'FORUM_UPDATE forum-9']
    expect(early.got).toEqual(once)
    const queued = enqueued.length
    expect(queued).toBeGreaterThan(0)

    // The bridge's bot and a second connection of the other bot arrive while the feed holds.
    now += 12_000
    const bridge = connect(SCOPED_BOT)
    const second = connect(OPEN_BOT)
    await poll(2_000)
    expect([bridge.got, second.got]).toEqual([[], []])

    await poll(75_000)
    await poll(2_000)
    expect([early.got, bridge.got, second.got]).toEqual([once, [`THREAD_UPDATE ${PAIRED}`], once])
    expect(enqueued).toHaveLength(queued)

    // No hold runs: one send.
    db.rows('threads').push(thread('t-later', BRIDGED, dbClock + 1_000))
    await poll(2_000)
    await poll(2_000)
    expect([early.got, bridge.got].map((got) => got.filter((line) => line.endsWith('t-later')))).toEqual([['THREAD_UPDATE t-later'], ['THREAD_UPDATE t-later']])
    await next.shutdown()
  })

  it('waits for the database clock before following threads', async () => {
    const fresh = new EventDispatcher({ sendToMultipleBots: (botIds: string[], event: any) => sent.push({ botIds, event }) } as any)
    db.rows('threads').push(thread('t-early', GENERAL, dbClock + 1_000))
    await (fresh as any).pollThreadChanges()
    expect(sent.filter((s) => s.event.t === 'THREAD_UPDATE')).toEqual([])
    await fresh.shutdown()
  })
})
