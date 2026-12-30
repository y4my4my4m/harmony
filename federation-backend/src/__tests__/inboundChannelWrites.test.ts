import { describe, it, expect, vi, beforeEach } from 'vitest'

// Inbound federated writes into server channels: messages, edits, deletes,
// reactions and threads, on the shared inbox (ActivityProcessor,
// ThreadActivityHandler) and on server inboxes (ServerInboxHandler).
// `activity.actor` is the verified signer; both routes enforce the match.

vi.mock('../config/index.js', () => ({
  default: {
    INSTANCE_DOMAIN: 'harmony.test',
    REQUIRE_VALID_SIGNATURES: true,
    SUPABASE_URL: 'http://localhost:54321',
    PUBLIC_SUPABASE_URL: 'http://localhost:54321',
  },
  config: { INSTANCE_DOMAIN: 'harmony.test' },
}))
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../utils/ssrfProtection.js', () => ({ safeFetch: vi.fn() }))
vi.mock('../services/BlockedInstancesCache.js', () => ({
  BlockedInstancesCache: { isBlocked: vi.fn(() => false) },
}))
vi.mock('../listeners/DatabaseListener.js', () => ({
  enrichMessageLinkPreviews: vi.fn().mockResolvedValue(false),
  enrichPostLinkPreviews: vi.fn().mockResolvedValue(false),
}))
vi.mock('../utils/mentionResolver.js', () => ({
  resolveMentionUserIds: vi.fn(async (content: any) => content),
}))
vi.mock('../activitypub/DeliveryQueue.js', () => ({
  DeliveryQueue: { enqueue: vi.fn(), sendToInbox: vi.fn() },
}))

type Row = Record<string, any>
let tables: Record<string, Row[] | undefined> = {}
let grants: Record<string, Set<string>> = {}
let channelReaders: Record<string, Row[]> = {}
let inviteRefusals: Record<string, string | null> = {}
let rpcCalls: Array<{ fn: string; args: any }> = []
let nextId = 1

const read = (row: Row, col: string) => {
  const [base, key] = col.split('->>')
  return key ? row[base]?.[key] : row[base]
}

// `alias:fk(cols)` joins profiles on the fk column; `alias:table!<table>_<fk>_fkey(cols)` names both.
function withEmbeds(table: string, select: string, row: Row): Row {
  const out = { ...row }
  for (const m of select.matchAll(/(\w+):(\w+)(?:!(\w+))?\(([^)]*)\)/g)) {
    const [, alias, second, fkName] = m
    const target = fkName ? second : 'profiles'
    const fk = fkName ? fkName.replace(`${table}_`, '').replace(/_fkey$/, '') : second
    out[alias] = (tables[target] ?? []).find((r) => r.id === row[fk]) ?? null
  }
  return out
}

function fakeSupabase() {
  return {
    rpc(fn: string, args: any) {
      rpcCalls.push({ fn, args })
      if (fn === 'consume_invite') {
        const refusal = args.p_code in inviteRefusals ? inviteRefusals[args.p_code] : 'not_found'
        return Promise.resolve({ data: refusal, error: null })
      }
      if (fn === 'has_permission') {
        const granted = grants[`${args.p_user_id}:${args.p_channel_id}`]?.has(args.p_permission) ?? false
        return Promise.resolve({ data: granted, error: null })
      }
      // As channel_send_permission (20261203100001).
      if (fn === 'channel_send_permission') {
        const t = (tables.threads ?? []).find((r) => r.id === args.p_thread_id)
        const c = t ? (tables.channels ?? []).find((r) => r.id === t.channel_id) : null
        const needed = !args.p_thread_id ? 'SEND_MESSAGES'
          : t?.locked === true ? 'MANAGE_THREADS'
            : Number(c?.type) === 15 && t?.created_by === args.p_user_id && !t?.message_count ? 'SEND_MESSAGES'
              : 'SEND_MESSAGES_IN_THREADS'
        return Promise.resolve({ data: needed, error: null })
      }
      if (fn === 'federation_channel_recipients') {
        return Promise.resolve({ data: channelReaders[args.p_channel_id] ?? [], error: null })
      }
      return Promise.resolve({ data: null, error: null })
    },
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = []
      let op: 'select' | 'delete' | 'update' = 'select'
      let patch: Row = {}
      let selectStr = '*'
      const missing = tables[table] === undefined

      const run = () => {
        const rows = tables[table] ?? []
        const matched = rows.filter((row) => filters.every((f) => f(row)))
        if (op === 'delete') tables[table] = rows.filter((row) => !matched.includes(row))
        if (op === 'update') matched.forEach((row) => Object.assign(row, patch))
        return matched.map((row) => withEmbeds(table, selectStr, row))
      }
      const result = (pick: (rows: Row[]) => any) =>
        missing
          ? Promise.resolve({ data: null, error: { code: 'PGRST205', message: `relation ${table} not found` } })
          : Promise.resolve({ data: pick(run()), error: null })

      const builder: any = {
        select(s?: string) { selectStr = s ?? '*'; return builder },
        delete() { op = 'delete'; return builder },
        update(p: Row) { op = 'update'; patch = p; return builder },
        setHeader() { return builder },
        insert(row: Row) {
          const stored = { id: `row-${nextId++}`, ...row }
          ;(tables[table] ??= []).push(stored)
          const res = { data: stored, error: null }
          // PostgREST: insert().select() resolves to an array; .single() to the row.
          const rows = { data: [stored], error: null }
          const inserted: any = {
            setHeader() { return inserted },
            select: () => ({
              single: () => Promise.resolve(res),
              maybeSingle: () => Promise.resolve(res),
              then: (resolve: any) => resolve(rows),
            }),
            then: (resolve: any) => resolve(res),
          }
          return inserted
        },
        upsert(row: Row) {
          ;(tables[table] ??= []).push({ id: `row-${nextId++}`, ...row })
          return Promise.resolve({ data: null, error: null })
        },
        eq(col: string, val: any) { filters.push((row) => read(row, col) === val); return builder },
        is(col: string, val: any) { filters.push((row) => (read(row, col) ?? null) === val); return builder },
        not(col: string, o: string, val: any) {
          if (o === 'is') filters.push((row) => (read(row, col) ?? null) !== val)
          return builder
        },
        gt(col: string, val: any) { filters.push((row) => read(row, col) > val); return builder },
        neq(col: string, val: any) { filters.push((row) => read(row, col) !== val); return builder },
        in(col: string, vals: any[]) { filters.push((row) => vals.includes(read(row, col))); return builder },
        limit() { return builder },
        order() { return builder },
        overrideTypes() { return builder },
        maybeSingle() { return result((rows) => rows[0] ?? null) },
        single() {
          if (missing) return result(() => null)
          const rows = run()
          return Promise.resolve(rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { message: 'no rows' } })
        },
        then(resolve: any) { return result((rows) => rows).then(resolve) },
      }
      return builder
    },
  }
}

vi.mock('../config/supabase.js', () => ({ getSupabaseClient: () => fakeSupabase() }))

const { ActivityProcessor } = await import('../activitypub/ActivityProcessor.js')
const { processServerInboxActivity } = await import('../activitypub/ServerInboxHandler.js')
const { handleThreadActivity } = await import('../activitypub/ThreadActivityHandler.js')
const { authorizeChannelWrite } = await import('../activitypub/channelWriteAuthz.js')
const { DeliveryQueue } = await import('../activitypub/DeliveryQueue.js')
const { relaysSettled } = await import('../activitypub/groupRelay.js')
const P = ActivityProcessor as any

const FRESH = new Date().toISOString()
const FUTURE = new Date(Date.now() + 3600_000).toISOString()

const S1 = '00000000-0000-4000-8000-0000000000a1'
const S2 = '00000000-0000-4000-8000-0000000000a2'
const R = '00000000-0000-4000-8000-0000000000a3'
const C1 = '00000000-0000-4000-8000-0000000000c1'
const C1B = '00000000-0000-4000-8000-0000000000cb'
const C2 = '00000000-0000-4000-8000-0000000000c2'
const CR = '00000000-0000-4000-8000-0000000000c3'
const T1 = '00000000-0000-4000-8000-0000000000e1'
const T2 = '00000000-0000-4000-8000-0000000000e2'
const LOCAL_THREAD = '00000000-0000-4000-8000-0000000000e3'
const M1 = '00000000-0000-4000-8000-0000000000f1'
const M2 = '00000000-0000-4000-8000-0000000000f2'
const DM_MSG = '00000000-0000-4000-8000-0000000000f3'
const CONV = '00000000-0000-4000-8000-0000000000d1'

const EVE = 'https://peer.test/users/eve'        // accepted member of S1 and S2
const BAN = 'https://peer.test/users/ban'        // accepted row on S1, plus a server_bans row
const OUT = 'https://peer.test/users/out'        // no membership
const HOSTU = 'https://remote.test/users/hostu'  // member of mirror R, on R's host
const STRAY = 'https://peer.test/users/stray'    // member of mirror R, not on R's host

const SEND = ['VIEW_CHANNEL', 'SEND_MESSAGES', 'SEND_MESSAGES_IN_THREADS', 'ADD_REACTIONS', 'CREATE_PUBLIC_THREADS']

function grant(user: string, channel: string, perms: string[]) {
  grants[`${user}:${channel}`] = new Set(perms)
}

beforeEach(() => {
  nextId = 1
  grants = {}
  channelReaders = {}
  inviteRefusals = {}
  rpcCalls = []
  vi.mocked(DeliveryQueue.enqueue).mockClear()
  vi.mocked(DeliveryQueue.sendToInbox).mockClear()
  tables = {
    profiles: [
      { id: 'eve', username: 'eve', federated_id: EVE, is_local: false, updated_at: FRESH },
      { id: 'ban', username: 'ban', federated_id: BAN, is_local: false, updated_at: FRESH },
      { id: 'out', username: 'out', federated_id: OUT, is_local: false, updated_at: FRESH },
      { id: 'hostu', username: 'hostu', federated_id: HOSTU, is_local: false, updated_at: FRESH },
      { id: 'stray', username: 'stray', federated_id: STRAY, is_local: false, updated_at: FRESH },
      { id: 'alice', username: 'alice', federated_id: 'https://harmony.test/users/alice', is_local: true, updated_at: FRESH },
    ],
    servers: [
      { id: S1, is_local_server: true, federation_enabled: true, owner: 'alice', ap_id: null, host_domain: null, federation_domain: null },
      { id: S2, is_local_server: true, federation_enabled: true, owner: 'alice', ap_id: null, host_domain: null, federation_domain: null },
      { id: R, is_local_server: false, federation_enabled: true, owner: 'alice', ap_id: `https://remote.test/servers/${R}`, host_domain: 'remote.test', federation_domain: 'remote.test' },
    ],
    channels: [
      { id: C1, server_id: S1, name: 'general', ap_id: null },
      { id: C1B, server_id: S1, name: 'other', ap_id: `https://harmony.test/servers/${S1}/channels/${C1B}` },
      { id: C2, server_id: S2, name: 'private', ap_id: null },
      { id: CR, server_id: R, name: 'mirror', ap_id: `https://remote.test/servers/${R}/channels/${CR}` },
    ],
    user_servers: [
      { server_id: S1, user_id: 'eve', status: 'accepted' },
      { server_id: S2, user_id: 'eve', status: 'accepted' },
      { server_id: S1, user_id: 'ban', status: 'accepted' },
      { server_id: R, user_id: 'hostu', status: 'accepted' },
      { server_id: R, user_id: 'stray', status: 'accepted' },
    ],
    server_bans: [{ id: 'b1', server_id: S1, user_id: 'ban' }],
    server_member_timeouts: [],
    threads: [
      { id: T1, channel_id: C1, ap_id: `https://peer.test/threads/${T1}`, created_by: 'eve', name: 'eve thread' },
      { id: T2, channel_id: C2, ap_id: `https://peer.test/threads/${T2}`, created_by: 'eve', name: 'elsewhere' },
      { id: LOCAL_THREAD, channel_id: C1, ap_id: null, created_by: 'alice', name: 'local' },
    ],
    messages: [
      { id: M1, channel_id: C1, user_id: 'eve', content: [{ type: 'text', text: 'in S1' }], metadata: { ap_id: `https://peer.test/messages/${M1}` } },
      { id: M2, channel_id: C2, user_id: 'eve', content: [{ type: 'text', text: 'in S2' }], metadata: { ap_id: `https://peer.test/messages/${M2}` } },
      { id: DM_MSG, conversation_id: CONV, channel_id: null, user_id: 'alice', content: [{ type: 'text', text: 'dm' }], metadata: {} },
    ],
    conversation_participants: [{ conversation_id: CONV, user_id: 'alice', left_at: null }],
    reactions: [],
    thread_members: [],
    emojis: [],
    posts: [],
    ap_activities: [],
  }
  for (const user of ['eve', 'ban']) {
    for (const ch of [C1, C1B]) grant(user, ch, SEND)
  }
  grant('eve', C2, SEND)
})

let seq = 0
const note = (actor: string, serverId: string, channelId: string, extra: Row = {}) => ({
  type: 'Create',
  actor,
  object: {
    type: 'Note',
    id: `${new URL(actor).origin}/messages/00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
    content: '<p>hello</p>',
    context: `https://harmony.test/servers/${serverId}/channels/${channelId}`,
    'harmony:serverId': serverId,
    to: ['https://www.w3.org/ns/activitystreams#Public'],
    ...extra,
  },
})

const newMessages = () => (tables.messages ?? []).filter((m) => ![M1, M2, DM_MSG].includes(m.id))

describe('authorizeChannelWrite', () => {
  const sb = fakeSupabase() as any

  it('allows an accepted, unbanned member holding the permissions', async () => {
    expect((await authorizeChannelWrite(sb, { actorUrl: EVE, serverId: S1, channelId: C1, kind: 'message' })).ok).toBe(true)
  })

  it('refuses a member whose ban lookup fails, as undecided', async () => {
    tables.server_bans = undefined
    const r = await authorizeChannelWrite(sb, { actorUrl: EVE, serverId: S1, channelId: C1, kind: 'message' })
    expect(r).toEqual({ ok: false, reason: 'ban lookup failed', temporary: true })
  })

  it('refuses a channel of another server', async () => {
    const r = await authorizeChannelWrite(sb, { actorUrl: EVE, serverId: S1, channelId: C2, kind: 'message' })
    expect(r.ok).toBe(false)
  })

  it('refuses a member under an active timeout', async () => {
    const author = (tables.profiles as any[]).find((p) => p.federated_id === EVE)
    tables.server_member_timeouts = [{ server_id: S1, user_id: author.id, until: new Date(Date.now() + 60_000).toISOString() }]
    const r = await authorizeChannelWrite(sb, { actorUrl: EVE, serverId: S1, channelId: C1, kind: 'message' })
    expect(r).toEqual({ ok: false, reason: 'timed out' })
  })

  it('allows a member whose timeout has lapsed', async () => {
    const author = (tables.profiles as any[]).find((p) => p.federated_id === EVE)
    tables.server_member_timeouts = [{ server_id: S1, user_id: author.id, until: new Date(Date.now() - 60_000).toISOString() }]
    expect((await authorizeChannelWrite(sb, { actorUrl: EVE, serverId: S1, channelId: C1, kind: 'message' })).ok).toBe(true)
  })

  it('refuses new messages and threads in a server suspended by instance staff', async () => {
    tables.servers!.find((s) => s.id === S1)!.suspended_at = '2026-10-23T00:00:00.000Z'
    for (const kind of ['message', 'thread_message', 'thread_create'] as const) {
      expect(await authorizeChannelWrite(sb, { actorUrl: EVE, serverId: S1, channelId: C1, kind }))
        .toEqual({ ok: false, reason: 'server suspended' })
    }
    expect((await authorizeChannelWrite(sb, { actorUrl: EVE, serverId: S1, channelId: C1, kind: 'edit' })).ok).toBe(true)
  })
})

describe('shared inbox: channel messages', () => {
  it('stores a message from an accepted member holding SEND_MESSAGES', async () => {
    await P.processCreate(note(EVE, S1, C1))
    expect(newMessages()).toHaveLength(1)
    expect(newMessages()[0].user_id).toBe('eve')
  })

  it('refuses a member with a banned status', async () => {
    tables.user_servers!.find((m) => m.user_id === 'eve' && m.server_id === S1)!.status = 'banned'
    await P.processCreate(note(EVE, S1, C1))
    expect(newMessages()).toHaveLength(0)
  })

  it('refuses an accepted member with a server ban', async () => {
    await P.processCreate(note(BAN, S1, C1))
    expect(newMessages()).toHaveLength(0)
  })

  it('refuses a non-member', async () => {
    grant('out', C1, SEND)
    await P.processCreate(note(OUT, S1, C1))
    expect(newMessages()).toHaveLength(0)
  })

  it('refuses a channel that is not in the named server', async () => {
    await P.processCreate(note(EVE, S1, C2))
    expect(newMessages()).toHaveLength(0)
  })

  it('refuses a member without SEND_MESSAGES', async () => {
    grant('eve', C1, ['VIEW_CHANNEL'])
    await P.processCreate(note(EVE, S1, C1))
    expect(newMessages()).toHaveLength(0)
  })

  it('requires SEND_MESSAGES_IN_THREADS for a thread message', async () => {
    grant('eve', C1, ['VIEW_CHANNEL', 'SEND_MESSAGES'])
    await P.processCreate(note(EVE, S1, C1, { 'harmony:threadId': `https://peer.test/threads/${T1}` }))
    expect(newMessages()).toHaveLength(0)

    grant('eve', C1, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'])
    await P.processCreate(note(EVE, S1, C1, { 'harmony:threadId': `https://peer.test/threads/${T1}` }))
    expect(newMessages().map((m) => m.thread_id)).toEqual([T1])
  })

  it('refuses a thread that belongs to another channel', async () => {
    await P.processCreate(note(EVE, S1, C1, { 'harmony:threadId': `https://peer.test/threads/${T2}` }))
    expect(newMessages()).toHaveLength(0)
  })

  it('requires a thread-creation permission to open a stub thread', async () => {
    grant('eve', C1, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'])
    await P.processCreate(note(EVE, S1, C1, { 'harmony:threadId': 'https://peer.test/threads/00000000-0000-4000-8000-00000000ffff' }))
    expect(newMessages()).toHaveLength(0)
  })

  it('drops a reply target in another channel', async () => {
    await P.processCreate(note(EVE, S1, C1, { inReplyTo: `https://peer.test/messages/${M2}` }))
    expect(newMessages()).toHaveLength(1)
    expect(newMessages()[0].reply_to).toBeNull()
  })

  it('clamps a future timestamp to now', async () => {
    await P.processCreate(note(EVE, S1, C1, { published: FUTURE }))
    expect(Date.parse(newMessages()[0].created_at)).toBeLessThanOrEqual(Date.now())
  })

  it('accepts a remote server copy\'s message from a member on its host', async () => {
    await P.processCreate(note(HOSTU, R, CR))
    expect(newMessages()).toHaveLength(1)
  })

  it('refuses a remote server copy\'s message from a member on another host', async () => {
    await P.processCreate(note(STRAY, R, CR))
    expect(newMessages()).toHaveLength(0)
  })

  // harmony:serverId is the id on the Group's host; a copy stored under another id is found by
  // the Group in `audience`.
  it('places a message in the copy of the Group its audience names', async () => {
    const hostId = '00000000-0000-4000-8000-00000000aaaa'
    const group = `https://remote.test/servers/${hostId}`
    tables.servers!.find((s) => s.id === R)!.ap_id = group
    const context = `${group}/channels/${CR}`

    await P.processCreate(note(HOSTU, hostId, CR, { context }))
    expect(newMessages()).toHaveLength(0)

    await P.processCreate(note(HOSTU, hostId, CR, { context, audience: group }))
    expect(newMessages().map((m) => m.channel_id)).toEqual([CR])
  })
})

describe('shared inbox: bot, webhook and bridged messages on a copy', () => {
  const GROUP_R = `https://remote.test/servers/${R}`
  const webhook = { kind: 'webhook', id: 'w1', name: 'Deployer', icon: 'https://remote.test/storage/v1/object/public/avatars/d.png' }
  const authored = (actor: string, author: unknown, extra: Row = {}) => note(actor, R, CR, { 'harmony:author': author, ...extra })

  it('stores the Group\'s webhook message with no profile and the author it names', async () => {
    await P.processCreate(authored(GROUP_R, webhook))
    const [row] = newMessages()
    expect(row).toMatchObject({ channel_id: CR, federation_status: 'completed' })
    expect(row.user_id ?? null).toBeNull()
    expect(row.bot_id ?? null).toBeNull()
    expect(row.metadata.remote_author).toEqual({ kind: 'webhook', id: 'w1', name: 'Deployer', avatar_url: webhook.icon })
    expect(row.id).toBe(row.metadata.ap_id.split('/').pop())
  })

  it('stores a bridged Discord person as the bridge does on the host', async () => {
    await P.processCreate(authored(GROUP_R, { kind: 'bridge', id: 'discord:42', name: 'Dana', source: 'discord' }))
    const [row] = newMessages()
    expect(row.metadata.discord_user).toEqual({ id: '42', username: 'Dana', display_name: 'Dana', avatar_url: null })
    expect(row.metadata.bridge_source).toBe('discord')
  })

  it('stores a bridged Matrix person, sent as a webhook, under the whole Matrix ID, and an edit of it', async () => {
    const mxid = `matrix:@${'s'.repeat(240)}:example.org`
    const sent = { kind: 'webhook', id: 'matrix:@cut', name: 'Sam', source: 'matrix', bridgeId: mxid }
    const create = authored(GROUP_R, sent)
    await P.processCreate(create)
    expect(newMessages()[0].metadata).toMatchObject({
      remote_author: { kind: 'bridge', id: mxid, name: 'Sam', avatar_url: null, source: 'matrix' }, bridge_source: 'matrix',
    })
    await P.processUpdate({ type: 'Update', actor: GROUP_R, object: { ...create.object, content: '<p>edited</p>', updated: FRESH, 'harmony:author': { ...sent, name: 'Sam 2' } } })
    expect(JSON.stringify(newMessages()[0].content)).toContain('edited')
    expect(newMessages()[0].metadata.remote_author).toMatchObject({ kind: 'bridge', id: mxid, name: 'Sam 2' })
  })

  it('refuses a Group author from a member, a Group on another host, or a relay', async () => {
    await P.processCreate(authored(HOSTU, webhook))
    await P.processCreate(authored(`https://evil.test/servers/${R}`, webhook))
    await P.processCreate(note(GROUP_R, S1, C1, { 'harmony:author': webhook }))
    expect(newMessages()).toHaveLength(0)
  })

  it('refuses a malformed author', async () => {
    await P.processCreate(authored(GROUP_R, { kind: 'webhook', id: 'w1' }))
    await P.processCreate(authored(GROUP_R, { kind: 'person', id: 'x', name: 'X' }))
    await P.processCreate(authored(GROUP_R, { kind: 'bridge', id: '42', name: 'Dana' }))
    expect(newMessages()).toHaveLength(0)
  })

  it('takes a thread of the channel, opens a stub for one it lacks, and drops a message naming one elsewhere', async () => {
    const MIRROR_THREAD = '00000000-0000-4000-8000-0000000000e4'
    const ABSENT = '00000000-0000-4000-8000-00000000dead'
    tables.threads!.push({ id: MIRROR_THREAD, channel_id: CR, ap_id: `https://remote.test/threads/${MIRROR_THREAD}`, created_by: 'hostu', name: 'builds' })
    await P.processCreate(authored(GROUP_R, webhook, { 'harmony:threadId': `https://remote.test/threads/${MIRROR_THREAD}` }))
    expect(newMessages()).toHaveLength(1)
    expect(newMessages()[0].thread_id).toBe(MIRROR_THREAD)
    await P.processCreate(authored(GROUP_R, webhook, { 'harmony:threadId': `https://remote.test/threads/${ABSENT}` }))
    await P.processCreate(authored(GROUP_R, webhook, { 'harmony:threadId': `https://peer.test/threads/${T1}` }))
    expect(newMessages().filter((m) => !m.is_system).map((m) => m.thread_id)).toEqual([MIRROR_THREAD, ABSENT])
    expect(tables.threads!.find((t) => t.id === ABSENT)).toMatchObject({ channel_id: CR, federation_status: 'stub', created_by: null })
  })

  it('drops an icon that is not https', async () => {
    await P.processCreate(authored(GROUP_R, { ...webhook, icon: 'javascript:alert(1)' }))
    expect(newMessages()[0].metadata.remote_author.avatar_url).toBeNull()
  })

  it('takes the Group\'s edit and refuses a member\'s', async () => {
    const create = authored(GROUP_R, webhook)
    await P.processCreate(create)
    const edit = (actor: string, text: string, author: unknown = webhook) => P.processUpdate({
      type: 'Update',
      actor,
      object: { ...create.object, content: `<p>${text}</p>`, updated: FRESH, 'harmony:author': author },
    })
    await edit(HOSTU, 'member edit')
    expect(JSON.stringify(newMessages()[0].content)).not.toContain('member edit')
    await edit(GROUP_R, 'group edit', { ...webhook, name: 'Deployer 2' })
    expect(JSON.stringify(newMessages()[0].content)).toContain('group edit')
    expect(newMessages()[0].metadata.remote_author.name).toBe('Deployer 2')
  })
})

describe('shared inbox: reactions', () => {
  const like = (actor: string, target: string) =>
    P.processLike({ type: 'Like', actor, id: `${new URL(actor).origin}/likes/${++seq}`, object: target })

  it('refuses a member without ADD_REACTIONS', async () => {
    grant('eve', C1, ['VIEW_CHANNEL', 'SEND_MESSAGES'])
    await like(EVE, `https://harmony.test/messages/${M1}`)
    expect(tables.reactions).toHaveLength(0)
  })

  it('refuses a banned member', async () => {
    await like(BAN, `https://harmony.test/messages/${M1}`)
    expect(tables.reactions).toHaveLength(0)
  })

  it('stores a reaction from a member holding ADD_REACTIONS', async () => {
    await like(EVE, `https://harmony.test/messages/${M1}`)
    expect(tables.reactions).toHaveLength(1)
  })

  it('refuses a reaction to a DM from a non-participant', async () => {
    await like(EVE, `https://harmony.test/messages/${DM_MSG}`)
    expect(tables.reactions).toHaveLength(0)
  })
})

describe('shared inbox: threads', () => {
  const threadCreate = (actor: string, id: string, extra: Row = {}) =>
    handleThreadActivity({
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: `${new URL(actor).origin}/activities/${++seq}`,
      type: 'Create',
      actor,
      published: FRESH,
      object: {
        type: 'ChatThread',
        id,
        name: 'new thread',
        context: `https://harmony.test/servers/${S1}/channels/${C1}`,
        inReplyTo: `https://peer.test/messages/${M1}`,
        attributedTo: actor,
        published: FRESH,
        ...extra,
      },
    } as any)

  it('creates a thread for a member holding CREATE_PUBLIC_THREADS', async () => {
    const r = await threadCreate(EVE, 'https://peer.test/threads/00000000-0000-4000-8000-0000000000aa')
    expect(r.success).toBe(true)
    expect(tables.threads!.some((t) => t.id === '00000000-0000-4000-8000-0000000000aa' && t.created_by === 'eve')).toBe(true)
  })

  it('refuses a member without a thread-creation permission', async () => {
    grant('eve', C1, ['VIEW_CHANNEL', 'SEND_MESSAGES'])
    const r = await threadCreate(EVE, 'https://peer.test/threads/00000000-0000-4000-8000-0000000000ab')
    expect(r.success).toBe(false)
  })

  it('refuses a member holding CREATE_PRIVATE_THREADS alone', async () => {
    grant('eve', C1, ['VIEW_CHANNEL', 'SEND_MESSAGES', 'CREATE_PRIVATE_THREADS'])
    const r = await threadCreate(EVE, 'https://peer.test/threads/00000000-0000-4000-8000-0000000000ae')
    expect(r.success).toBe(false)
  })

  it('refuses attributedTo naming someone other than the signer', async () => {
    const r = await threadCreate(EVE, 'https://peer.test/threads/00000000-0000-4000-8000-0000000000ac', {
      attributedTo: 'https://harmony.test/users/alice',
    })
    expect(r.success).toBe(false)
  })

  it('refuses a thread id on another host', async () => {
    const r = await threadCreate(EVE, 'https://remote.test/threads/00000000-0000-4000-8000-0000000000ad')
    expect(r.success).toBe(false)
  })

  it('does not rewrite a local thread through its UUID', async () => {
    const r = await threadCreate(EVE, `https://peer.test/threads/${LOCAL_THREAD}`, { name: 'hijacked' })
    expect(r.success).toBe(false)
    expect(tables.threads!.find((t) => t.id === LOCAL_THREAD)!.name).toBe('local')
  })

  it('refuses a parent message in another channel', async () => {
    const r = await threadCreate(EVE, 'https://peer.test/threads/00000000-0000-4000-8000-0000000000ae', {
      inReplyTo: `https://peer.test/messages/${M2}`,
    })
    expect(r.success).toBe(false)
  })

  it('lets only the creator update or delete a thread', async () => {
    tables.threads!.push({ id: 'tb', channel_id: C1, ap_id: 'https://peer.test/threads/tb', created_by: 'ban', name: 'ban thread' })
    const update = (actor: string) =>
      handleThreadActivity({ type: 'Update', actor, id: 'u', published: FRESH,
        object: { type: 'ChatThread', id: `https://peer.test/threads/${T1}`, name: 'renamed' } } as any)
    expect((await update(BAN)).success).toBe(false)
    expect(tables.threads!.find((t) => t.id === T1)!.name).toBe('eve thread')
    expect((await update(EVE)).success).toBe(true)
    expect(tables.threads!.find((t) => t.id === T1)!.name).toBe('renamed')

    const del = await handleThreadActivity({ type: 'Delete', actor: BAN, id: 'd', published: FRESH,
      object: { type: 'ChatThread', id: `https://peer.test/threads/${T1}` } } as any)
    expect(del.success).toBe(false)
    expect(tables.threads!.some((t) => t.id === T1)).toBe(true)
  })

  it('a banned creator cannot update their thread', async () => {
    tables.threads!.push({ id: 'tb', channel_id: C1, ap_id: 'https://peer.test/threads/tb', created_by: 'ban', name: 'ban thread' })
    const r = await handleThreadActivity({ type: 'Update', actor: BAN, id: 'u2', published: FRESH,
      object: { type: 'ChatThread', id: 'https://peer.test/threads/tb', name: 'still here' } } as any)
    expect(r.success).toBe(false)
  })

  it('thread membership names the signer as subject', async () => {
    const r = await handleThreadActivity({ type: 'Add', actor: BAN, id: 'm', published: FRESH,
      object: { type: 'Relationship', subject: EVE, object: `https://peer.test/threads/${T1}`, relationship: 'memberOf' } } as any)
    expect(r.success).toBe(false)
    expect(tables.thread_members).toHaveLength(0)
  })
})

describe('shared inbox: remote structure and featured posts', () => {
  it('does not add channels to a remote server copy for an actor naming its UUID on another host', async () => {
    await P.processAdd({
      type: 'Add',
      actor: `https://evil.test/servers/${R}`,
      target: `https://evil.test/servers/${R}`,
      object: { type: 'harmony:TextChannel', id: `https://evil.test/servers/${R}/channels/00000000-0000-4000-8000-00000000c0de`, name: 'spam' },
    })
    expect(tables.channels!.some((c) => c.name === 'spam')).toBe(false)
  })

  it('accepts structure from the remote server\'s own Group actor', async () => {
    await P.processAdd({
      type: 'Add',
      actor: `https://remote.test/servers/${R}`,
      target: `https://remote.test/servers/${R}`,
      object: { type: 'harmony:TextChannel', id: `https://remote.test/servers/${R}/channels/00000000-0000-4000-8000-00000000c0df`, name: 'announcements' },
    })
    expect(tables.channels!.some((c) => c.name === 'announcements' && c.server_id === R)).toBe(true)
  })

  it('does not rename a local channel by its ap_id', async () => {
    await P.processUpdate({
      type: 'Update',
      actor: `https://remote.test/servers/${R}`,
      object: { type: 'harmony:TextChannel', id: `https://harmony.test/servers/${S1}/channels/${C1B}`, name: 'pwned' },
    })
    expect(tables.channels!.find((c) => c.id === C1B)!.name).toBe('other')
  })

  it('does not feature another actor\'s post', async () => {
    tables.posts!.push({ id: 'p1', ap_id: 'https://peer.test/posts/1', author_id: 'eve', is_pinned: false })
    await P.processAdd({ type: 'Add', actor: BAN, target: 'https://peer.test/users/ban/featured', object: 'https://peer.test/posts/1' })
    expect(tables.posts![0].is_pinned).toBe(false)
    await P.processAdd({ type: 'Add', actor: EVE, target: 'https://peer.test/users/eve/featured', object: 'https://peer.test/posts/1' })
    expect(tables.posts![0].is_pinned).toBe(true)
  })
})

describe('ATTACH_FILES on inbound uploads', () => {
  // A file part pointing into the sender's media store is an upload; any other url is a link.
  const upload = (n: number) => ({
    type: 'file', fileType: 'image', fileName: `cat${n}.png`,
    url: `https://peer.test/api/federation/media/c/${C1}/00000000-0000-4000-8000-00000000aa0${n}/cat${n}.png?to=harmony.test&sig=s${n}`,
  })
  const gif = { type: 'file', fileType: 'image', url: 'https://static.klipy.com/ii/abc/cat.gif' }
  const raw = (...parts: Row[]) => ({ 'harmony:rawContent': [{ type: 'text', text: 'look' }, ...parts] })
  const create = (extra: Row) =>
    processServerInboxActivity(S1, {
      type: 'Create',
      actor: EVE,
      object: {
        type: 'Note',
        id: `https://peer.test/messages/${++seq}`,
        content: '<p>look</p>',
        context: `https://harmony.test/servers/${S1}/channels/${C1}`,
        ...extra,
      },
    })

  it('refuses an upload without ATTACH_FILES in the channel and stores it with it', async () => {
    await create(raw(upload(1)))
    expect(newMessages()).toHaveLength(0)
    grant('eve', C1, [...SEND, 'ATTACH_FILES'])
    await create(raw(upload(1)))
    expect(newMessages()).toHaveLength(1)
  })

  it('takes a linked GIF without ATTACH_FILES', async () => {
    await create(raw(gif))
    expect(newMessages()).toHaveLength(1)
  })

  it('takes the file of the sender\'s Drive link without ATTACH_FILES, as a link; not an upload calling itself one', async () => {
    const drive = (driveUrl: string, path = 'u/00000000-0000-4000-8000-0000000000d1') => ({
      type: 'file', fileType: 'image', fileName: 'notes.png', driveUrl,
      url: `https://peer.test/api/federation/media/${path}/notes.png?to=harmony.test&sig=d`,
    })
    await create(raw(drive('https://peer.test/d/AbCdEfGhIjKlMnOpQrSt')))
    await create(raw(drive(`https://peer.test/drive/file/00000000-0000-4000-8000-0000000000d2`)))
    expect(newMessages()).toHaveLength(2)

    await create(raw(drive('https://elsewhere.test/d/AbCdEfGhIjKlMnOpQrSt')))
    await create(raw(drive('https://peer.test/d/AbCdEfGhIjKlMnOpQrSt', `c/${C1}/00000000-0000-4000-8000-0000000000d3`)))
    await create(raw(drive('https://peer.test/files/AbCdEfGhIjKlMnOpQrSt')))
    expect(newMessages()).toHaveLength(2)
  })

  it('counts every attachment of a Note without Harmony content', async () => {
    await create({ attachment: [{ type: 'Document', mediaType: 'image/png', url: 'https://social.test/media/cat.png' }] })
    expect(newMessages()).toHaveLength(0)
  })

  it('applies to the shared inbox route too', async () => {
    await P.processCreate(note(EVE, S1, C1, raw(upload(2))))
    expect(newMessages()).toHaveLength(0)
  })

  it('does not apply to a remote server copy, whose host decides', async () => {
    await P.processCreate(note(HOSTU, R, CR, raw(upload(3))))
    expect(newMessages()).toHaveLength(1)
  })

  it('lets an edit keep its uploads and refuses one adding an upload', async () => {
    tables.messages!.push({
      id: 'mu', channel_id: C1, user_id: 'eve', content: [{ type: 'text', text: 'old' }, upload(4)],
      metadata: { ap_id: 'https://peer.test/messages/mu' },
    })
    const edit = (text: string, ...parts: Row[]) => processServerInboxActivity(S1, {
      type: 'Update',
      actor: EVE,
      object: { type: 'Note', id: 'https://peer.test/messages/mu', 'harmony:rawContent': [{ type: 'text', text }, ...parts] },
    })
    const text = () => tables.messages!.find((m) => m.id === 'mu')!.content[0].text

    await edit('kept', upload(4))
    expect(text()).toBe('kept')
    await edit('added', upload(4), upload(5))
    expect(text()).toBe('kept')
  })
})

describe('server inbox: moderator deletes', () => {
  const MOD = 'https://peer.test/users/mod'
  const del = (actor: string) =>
    processServerInboxActivity(S1, { type: 'Delete', actor, object: `https://peer.test/messages/${M1}` })
  const deleted = () => tables.messages!.find((m) => m.id === M1)!.is_deleted === true

  beforeEach(() => {
    tables.profiles!.push({ id: 'mod', username: 'mod', federated_id: MOD, is_local: false, updated_at: FRESH })
    tables.user_servers!.push({ server_id: S1, user_id: 'mod', status: 'accepted' })
    // A server-wide role with MANAGE_MESSAGES (bit 21): the channel decides, not the role.
    tables.user_roles = [{ user_id: 'mod', server_id: S1, server_roles: { is_admin: false, permissions: String(1n << 21n) } }]
  })

  it('takes a delete from a member holding MANAGE_MESSAGES in the message\'s channel', async () => {
    grant('mod', C1, ['VIEW_CHANNEL', 'MANAGE_MESSAGES'])
    await del(MOD)
    expect(deleted()).toBe(true)
    expect(rpcCalls.filter((c) => c.fn === 'has_permission').map((c) => [c.args.p_permission, c.args.p_channel_id]))
      .toEqual([['MANAGE_MESSAGES', C1]])
  })

  it('refuses one whose MANAGE_MESSAGES the channel denies, whatever the role grants', async () => {
    grant('mod', C1B, ['MANAGE_MESSAGES'])
    await del(MOD)
    expect(deleted()).toBe(false)
  })

  it('refuses a banned or departed holder', async () => {
    grant('ban', C1, ['MANAGE_MESSAGES'])
    await del(BAN)
    grant('out', C1, ['MANAGE_MESSAGES'])
    await del(OUT)
    expect(deleted()).toBe(false)
  })
})

describe('shared inbox: message deletes', () => {
  const GROUP_R = `https://remote.test/servers/${R}`
  const MIRRORED = '00000000-0000-4000-8000-0000000000f4'
  const OWN_IN_MIRROR = '00000000-0000-4000-8000-0000000000f5'
  const OWN_IN_S1 = '00000000-0000-4000-8000-0000000000f6'
  const del = (actor: string, object: string) => P.processDelete({ type: 'Delete', actor, object })
  const deleted = (id: string) => tables.messages!.find((m) => m.id === id)!.is_deleted === true

  beforeEach(() => {
    tables.messages!.push(
      { id: MIRRORED, channel_id: CR, user_id: 'stray', metadata: { ap_id: `https://peer.test/messages/${MIRRORED}` } },
      { id: OWN_IN_MIRROR, channel_id: CR, user_id: 'alice', metadata: {} },
      { id: OWN_IN_S1, channel_id: C1, user_id: 'alice', metadata: {} },
    )
  })

  it('takes the Group\'s Delete of a message in its own channel, whoever wrote it', async () => {
    await del(GROUP_R, `https://peer.test/messages/${MIRRORED}`)
    expect(deleted(MIRRORED)).toBe(true)
  })

  it('takes the Group\'s Delete of a message this instance federated into its channel', async () => {
    await del(GROUP_R, `https://harmony.test/messages/${OWN_IN_MIRROR}`)
    expect(deleted(OWN_IN_MIRROR)).toBe(true)
  })

  it('refuses the Group\'s Delete of a message in another server\'s channel', async () => {
    await del(GROUP_R, `https://peer.test/messages/${M1}`)
    await del(GROUP_R, `https://harmony.test/messages/${OWN_IN_S1}`)
    expect(deleted(M1)).toBe(false)
    expect(deleted(OWN_IN_S1)).toBe(false)
  })

  it('refuses a Group on another host naming the server\'s UUID', async () => {
    await del(`https://evil.test/servers/${R}`, `https://peer.test/messages/${MIRRORED}`)
    await del(`https://evil.test/servers/${R}`, `https://harmony.test/messages/${OWN_IN_MIRROR}`)
    expect(deleted(MIRRORED)).toBe(false)
    expect(deleted(OWN_IN_MIRROR)).toBe(false)
  })

  it('takes the author\'s Delete and refuses another member\'s', async () => {
    await del(HOSTU, `https://peer.test/messages/${MIRRORED}`)
    expect(deleted(MIRRORED)).toBe(false)
    await del(STRAY, `https://peer.test/messages/${MIRRORED}`)
    expect(deleted(MIRRORED)).toBe(true)
  })
})

describe('server inbox', () => {
  const create = (actor: string, channelId: string, extra: Row = {}) =>
    processServerInboxActivity(S1, {
      type: 'Create',
      actor,
      object: {
        type: 'Note',
        id: `${new URL(actor).origin}/messages/${++seq}`,
        content: '<p>via server inbox</p>',
        context: `https://harmony.test/servers/${S1}/channels/${channelId}`,
        ...extra,
      },
    })

  it('stores a message from an accepted member', async () => {
    await create(EVE, C1)
    expect(newMessages()).toHaveLength(1)
  })

  it('refuses an accepted member with a server ban', async () => {
    await create(BAN, C1)
    expect(newMessages()).toHaveLength(0)
  })

  it('refuses a channel of another server', async () => {
    await create(EVE, C2)
    expect(newMessages()).toHaveLength(0)
  })

  it('refuses a thread message without SEND_MESSAGES_IN_THREADS', async () => {
    grant('eve', C1, ['VIEW_CHANNEL', 'SEND_MESSAGES'])
    await create(EVE, C1, { 'harmony:threadId': `https://peer.test/threads/${T1}` })
    expect(newMessages()).toHaveLength(0)
  })

  it('does not edit a message of another server', async () => {
    await processServerInboxActivity(S1, {
      type: 'Update',
      actor: EVE,
      object: { type: 'Note', id: `https://peer.test/messages/${M2}`, content: '<p>edited</p>' },
    })
    expect(tables.messages!.find((m) => m.id === M2)!.content).toEqual([{ type: 'text', text: 'in S2' }])
  })

  it('does not let a banned author edit', async () => {
    tables.messages!.push({ id: 'mb', channel_id: C1, user_id: 'ban', content: [{ type: 'text', text: 'old' }], metadata: { ap_id: 'https://peer.test/messages/mb' } })
    await processServerInboxActivity(S1, {
      type: 'Update',
      actor: BAN,
      object: { type: 'Note', id: 'https://peer.test/messages/mb', content: '<p>new</p>' },
    })
    expect(tables.messages!.find((m) => m.id === 'mb')!.content).toEqual([{ type: 'text', text: 'old' }])
  })

  it('does not delete a message of another server, even for that server\'s moderator', async () => {
    // alice owns both servers; her host authority on S1 does not reach S2's messages.
    await processServerInboxActivity(S1, {
      type: 'Delete',
      actor: 'https://harmony.test/users/alice',
      object: `https://peer.test/messages/${M2}`,
    })
    expect(tables.messages!.find((m) => m.id === M2)!.is_deleted).toBeUndefined()
  })

  it('refuses a reaction to a message of another server', async () => {
    await processServerInboxActivity(S1, { type: 'Like', actor: EVE, id: 'l1', object: `https://harmony.test/messages/${M2}` })
    expect(tables.reactions).toHaveLength(0)
  })

  it('refuses a reaction without ADD_REACTIONS and accepts one with it', async () => {
    grant('eve', C1, ['VIEW_CHANNEL'])
    await processServerInboxActivity(S1, { type: 'Like', actor: EVE, id: 'l2', object: `https://harmony.test/messages/${M1}` })
    expect(tables.reactions).toHaveLength(0)
    grant('eve', C1, ['VIEW_CHANNEL', 'ADD_REACTIONS'])
    await processServerInboxActivity(S1, { type: 'Like', actor: EVE, id: 'l3', object: `https://harmony.test/messages/${M1}` })
    expect(tables.reactions).toHaveLength(1)
  })

  it('relays only to instances whose members may view the channel', async () => {
    tables.user_servers!.push(
      { server_id: S1, user_id: 'out', status: 'accepted', member_instance: 'nosy.test' },
    )
    channelReaders[C1] = [
      { instance: 'peer.test', member_ap_ids: [EVE], member_count: 1, shared_inbox: 'https://peer.test/inbox' },
      { instance: 'reader.test', member_ap_ids: ['https://reader.test/users/r'], member_count: 1, shared_inbox: 'https://reader.test/inbox' },
    ]
    await create(EVE, C1)
    await relaysSettled()
    const targets = vi.mocked(DeliveryQueue.enqueue).mock.calls.map((c) => c[1])
    expect(targets).toEqual([`https://reader.test/servers/${S1}/inbox`])
    const [announce, , signer] = vi.mocked(DeliveryQueue.enqueue).mock.calls[0]
    expect(announce.type).toBe('Announce')
    expect(announce.actor).toBe(`https://harmony.test/servers/${S1}`)
    expect(announce.to).toEqual(['https://reader.test/users/r'])
    expect(signer).toEqual({ serverId: S1 })
  })

  it('refuses a thread in a channel of another server', async () => {
    await processServerInboxActivity(S1, {
      type: 'Create',
      actor: EVE,
      object: {
        type: 'ChatThread',
        id: 'https://peer.test/threads/00000000-0000-4000-8000-0000000000af',
        name: 'cross',
        context: `https://harmony.test/servers/${S2}/channels/${C2}`,
        inReplyTo: `https://peer.test/messages/${M2}`,
        attributedTo: EVE,
      },
    })
    expect(tables.threads!.some((t) => t.id === '00000000-0000-4000-8000-0000000000af')).toBe(false)
  })
})

describe('server inbox: Join of a private server', () => {
  const join = (actor: string, inviteCode?: string) =>
    processServerInboxActivity(S1, {
      type: 'Join',
      id: `${new URL(actor).origin}/activities/${++seq}`,
      actor,
      object: `https://harmony.test/servers/${S1}`,
      ...(inviteCode ? { 'harmony:inviteCode': inviteCode } : {}),
    })
  const answer = () => vi.mocked(DeliveryQueue.sendToInbox).mock.calls.map((c) => [c[1].type, c[1].summary])
  const membership = (userId: string) =>
    tables.user_servers!.find((m) => m.server_id === S1 && m.user_id === userId)

  beforeEach(() => {
    tables.profiles!.find((p) => p.id === 'out')!.inbox_url = 'https://peer.test/users/out/inbox'
  })

  it('rejects a join without an invite', async () => {
    await join(OUT)
    expect(membership('out')).toBeUndefined()
    expect(answer()).toEqual([['Reject', 'Private server requires invite code']])
  })

  it('rejects a revoked invite through consume_invite', async () => {
    inviteRefusals.GONE = 'revoked'
    await join(OUT, 'GONE')
    expect(rpcCalls.filter((c) => c.fn === 'consume_invite')).toEqual([
      { fn: 'consume_invite', args: { p_server_id: S1, p_code: 'GONE' } },
    ])
    expect(membership('out')).toBeUndefined()
    expect(answer()).toEqual([['Reject', 'Invite code has been revoked']])
  })

  it('admits a join whose invite consume_invite accepts', async () => {
    inviteRefusals.GOOD = null
    await join(OUT, 'GOOD')
    expect(membership('out')?.status).toBe('accepted')
    expect(answer()).toEqual([['Accept', undefined]])
  })

  it('answers as the Group, signed with the Group key', async () => {
    await join(OUT)
    inviteRefusals.GOOD = null
    await join(OUT, 'GOOD')
    expect(vi.mocked(DeliveryQueue.sendToInbox).mock.calls.map((c) => [c[1].type, c[1].actor, c[2]])).toEqual([
      ['Reject', `https://harmony.test/servers/${S1}`, { serverId: S1 }],
      ['Accept', `https://harmony.test/servers/${S1}`, { serverId: S1 }],
    ])
  })

  it('spends no invite on an accepted member', async () => {
    inviteRefusals.GOOD = null
    await join(EVE, 'GOOD')
    expect(rpcCalls.some((c) => c.fn === 'consume_invite')).toBe(false)
    expect(answer()).toEqual([['Accept', undefined]])
  })

  it('rejects a join of a suspended server, and keeps an accepted member', async () => {
    inviteRefusals.GOOD = null
    tables.servers!.find((s) => s.id === S1)!.suspended_at = '2026-10-23T00:00:00.000Z'
    await join(OUT, 'GOOD')
    expect(membership('out')).toBeUndefined()
    expect(rpcCalls.some((c) => c.fn === 'consume_invite')).toBe(false)
    expect(answer()).toEqual([['Reject', 'This server is suspended by instance staff']])

    vi.mocked(DeliveryQueue.sendToInbox).mockClear()
    await join(EVE)
    expect(membership('eve')?.status).toBe('accepted')
    expect(answer()).toEqual([['Accept', undefined]])
  })

  it('rejects a banned user before any invite is spent', async () => {
    inviteRefusals.GOOD = null
    tables.profiles!.find((p) => p.id === 'ban')!.inbox_url = 'https://peer.test/users/ban/inbox'
    await join(BAN, 'GOOD')
    expect(rpcCalls.some((c) => c.fn === 'consume_invite')).toBe(false)
    expect(answer()).toEqual([['Reject', 'User is banned from this server']])
  })
})

describe('system notices from the Group', () => {
  const GROUP = `https://remote.test/servers/${R}`
  const join = (actor: string, channelId = CR, extra: Row = {}) =>
    note(actor, R, channelId, {
      content: '<p>hostu joined the server</p>',
      'harmony:system': { type: 'member_join', subject: HOSTU },
      ...extra,
    })

  it('stores the Group\'s join as an authorless system row naming the local profile', async () => {
    const activity = join(GROUP)
    await P.processCreate(activity)
    expect(newMessages()).toEqual([expect.objectContaining({
      id: activity.object.id.split('/').pop(),
      channel_id: CR,
      is_system: true,
      content: [{ type: 'text', text: 'hostu joined the server' }],
      metadata: expect.objectContaining({ type: 'member_join', subject_id: 'hostu', federated: true, ap_id: activity.object.id }),
    })])
    expect(newMessages()[0].user_id).toBeUndefined()
  })

  it('a pin\'s notice names the message held here; one it lacks, or of another channel, is left out', async () => {
    const held = '00000000-0000-4000-8000-0000000000e5'
    tables.messages!.push({ id: held, channel_id: CR, user_id: 'hostu', content: [{ type: 'text', text: 'hi' }], metadata: { ap_id: `https://remote.test/messages/${held}` } })
    const pin = (message: string) => join(GROUP, CR, {
      content: '<p>hostu pinned a message</p>', 'harmony:system': { type: 'message_pinned', actor: HOSTU, message },
    })
    await P.processCreate(pin(`https://remote.test/messages/${held}`))
    await P.processCreate(pin('https://remote.test/messages/00000000-0000-4000-8000-0000000000e6'))
    await P.processCreate(pin(`https://peer.test/messages/${M1}`))
    const notices = newMessages().filter((m) => m.is_system)
    expect(notices.map((m) => [m.metadata.type, m.metadata.actor_id, m.metadata.message_id])).toEqual([
      ['message_pinned', 'hostu', held], ['message_pinned', 'hostu', undefined], ['message_pinned', 'hostu', undefined],
    ])
  })

  it('stores a redelivery once', async () => {
    const activity = join(GROUP)
    await P.processCreate(activity)
    await P.processCreate(activity)
    expect(newMessages()).toHaveLength(1)
  })

  it('drops the marker from a member, even one on the host', async () => {
    await P.processCreate(join(HOSTU))
    expect(newMessages()).toEqual([])
  })

  it('drops a notice for a channel the Group does not host', async () => {
    await P.processCreate(note(GROUP, R, C1, { 'harmony:system': { type: 'member_join', subject: HOSTU } }))
    expect(newMessages()).toEqual([])
  })

  it('drops a relayed notice and a malformed one', async () => {
    const relayed = join(GROUP)
    await P.processChannelMessage(relayed, relayed.object, { groupUrl: GROUP })
    await P.processCreate(join(GROUP, CR, { 'harmony:system': { type: 'automod_alert' } }))
    expect(newMessages()).toEqual([])
  })
})

describe('forum posts', () => {
  const F = '00000000-0000-4000-8000-0000000000c5'
  const FR = '00000000-0000-4000-8000-0000000000c6'
  const TAG = '00000000-0000-4000-8000-0000000000b1'
  const MOD_TAG = '00000000-0000-4000-8000-0000000000b2'
  const TAG_R = '00000000-0000-4000-8000-0000000000b3'
  const POST = '00000000-0000-4000-8000-0000000000e5'
  const POST_R = '00000000-0000-4000-8000-0000000000e6'
  const PINNED_R = '00000000-0000-4000-8000-0000000000e7'
  const GROUP_R = `https://remote.test/servers/${R}`
  const thread = (id: string) => tables.threads!.find((t) => t.id === id)!

  beforeEach(() => {
    tables.channels!.push(
      { id: F, server_id: S1, name: 'help', type: 15, ap_id: null },
      { id: FR, server_id: R, name: 'help', type: 15, ap_id: `${GROUP_R}/channels/${FR}` },
    )
    tables.forum_tags = [
      { id: TAG, channel_id: F, name: 'question', moderated: false },
      { id: MOD_TAG, channel_id: F, name: 'solved', moderated: true },
      { id: TAG_R, channel_id: FR, name: 'bug', moderated: false },
    ]
    tables.forum_settings = [{ channel_id: F, require_tag: false }, { channel_id: FR, require_tag: false }]
    // A post opens with SEND_MESSAGES; this member holds neither thread permission.
    grant('eve', F, ['VIEW_CHANNEL', 'SEND_MESSAGES'])
  })

  const activity = (type: string, actor: string, object: Row) => ({
    '@context': 'https://www.w3.org/ns/activitystreams',
    id: `${new URL(actor).origin}/activities/${++seq}`,
    type,
    actor,
    published: FRESH,
    object: { type: 'ChatThread', published: FRESH, ...object },
  } as any)

  const post = (actor: string, id: string, extra: Row = {}) => handleThreadActivity(activity('Create', actor, {
    id,
    name: 'How do I export?',
    context: `https://harmony.test/servers/${S1}/channels/${F}`,
    attributedTo: actor,
    'harmony:standalone': true,
    messageCount: 3,
    ...extra,
  }))

  // A post opens with its first message (threadStubs.ts): the message's stub, which the Create names.
  const firstMessage = () => {
    tables.threads!.push({
      id: POST, channel_id: F, ap_id: `https://peer.test/threads/${POST}`, created_by: 'eve', name: 'first message',
      federation_status: 'stub', message_count: 1,
    })
    tables.messages!.push({ id: 'starter', channel_id: F, thread_id: POST, user_id: 'eve', content: [{ type: 'text', text: 'first message' }], metadata: {} })
  }

  it('opens a post with SEND_MESSAGES alone, with its tags, counting its own messages', async () => {
    const alone = await post(EVE, `https://peer.test/threads/${POST}`, { 'harmony:appliedTags': [TAG, 'nope', TAG] })
    expect(alone).toEqual({ success: true, pending: true })
    expect(tables.threads!.some((t) => t.id === POST)).toBe(false)

    firstMessage()
    const r = await post(EVE, `https://peer.test/threads/${POST}`, { 'harmony:appliedTags': [TAG, 'nope', TAG] })
    expect(r.success).toBe(true)
    expect(thread(POST)).toMatchObject({
      channel_id: F, created_by: 'eve', name: 'How do I export?', federation_status: 'synced', applied_tags: [TAG], message_count: 1, pinned: false, locked: false,
    })
  })

  it('refuses a moderated tag from a member without MANAGE_THREADS', async () => {
    const r = await post(EVE, `https://peer.test/threads/${POST}`, { 'harmony:appliedTags': [MOD_TAG] })
    expect(r.success).toBe(false)
    expect(tables.threads!.some((t) => t.id === POST)).toBe(false)
    expect(newMessages()).toEqual([])
  })

  it('takes a moderated tag, the pin and the lock from a member holding MANAGE_THREADS', async () => {
    grant('eve', F, ['VIEW_CHANNEL', 'SEND_MESSAGES', 'MANAGE_THREADS'])
    firstMessage()
    const r = await post(EVE, `https://peer.test/threads/${POST}`, {
      'harmony:appliedTags': [MOD_TAG], 'harmony:pinned': true, locked: true,
    })
    expect(r.success).toBe(true)
    expect(thread(POST)).toMatchObject({ applied_tags: [MOD_TAG], pinned: true, locked: true })
  })

  it('refuses an untagged post in a forum that requires a tag', async () => {
    tables.forum_settings![0].require_tag = true
    expect((await post(EVE, `https://peer.test/threads/${POST}`)).success).toBe(false)
    expect((await post(EVE, `https://peer.test/threads/${POST}`, { 'harmony:appliedTags': [TAG] })).success).toBe(true)
  })

  it('refuses a top-level message in a forum', async () => {
    const r = await authorizeChannelWrite(fakeSupabase() as any, { actorUrl: EVE, serverId: S1, channelId: F, kind: 'message' })
    expect(r).toEqual({ ok: false, reason: 'a forum takes posts, not messages' })
  })

  it('asks channel_send_permission for a message in a post', async () => {
    tables.threads!.push({ id: POST, channel_id: F, ap_id: `https://peer.test/threads/${POST}`, created_by: 'eve', name: 'p', message_count: 0 })
    const sb = fakeSupabase() as any
    const reply = () => authorizeChannelWrite(sb, { actorUrl: EVE, serverId: S1, channelId: F, kind: 'thread_message', threadId: POST })
    expect((await reply()).ok).toBe(true)
    // The creator's first message is in the post: the next one is a reply.
    tables.messages!.push({ id: 'starter', channel_id: F, thread_id: POST, user_id: 'eve', content: [], metadata: {} })
    thread(POST).message_count = 1
    expect(await reply()).toEqual({ ok: false, reason: 'missing permission for thread_message' })
    thread(POST).locked = true
    grant('eve', F, ['VIEW_CHANNEL', 'SEND_MESSAGES', 'SEND_MESSAGES_IN_THREADS'])
    expect((await reply()).ok).toBe(false)
    grant('eve', F, ['VIEW_CHANNEL', 'MANAGE_THREADS'])
    expect((await reply()).ok).toBe(true)
  })

  it('takes a creator\'s rename, keeps the host\'s lock, pin and tags when a moderated tag would change', async () => {
    tables.threads!.push({
      id: POST, channel_id: F, ap_id: `https://peer.test/threads/${POST}`, created_by: 'eve', name: 'p',
      applied_tags: [MOD_TAG], pinned: false, locked: false,
    })
    const r = await handleThreadActivity(activity('Update', EVE, {
      id: `https://peer.test/threads/${POST}`, name: 'renamed', locked: true,
      'harmony:pinned': true, 'harmony:appliedTags': [TAG],
    }))
    expect(r.success).toBe(true)
    expect(thread(POST)).toMatchObject({ name: 'renamed', locked: false, pinned: false, applied_tags: [MOD_TAG] })
  })

  it('refuses a creator\'s change to a locked post', async () => {
    tables.threads!.push({
      id: POST, channel_id: F, ap_id: `https://peer.test/threads/${POST}`, created_by: 'eve', name: 'p', locked: true,
    })
    const r = await handleThreadActivity(activity('Update', EVE, { id: `https://peer.test/threads/${POST}`, name: 'renamed' }))
    expect(r.success).toBe(false)
    expect(thread(POST).name).toBe('p')
  })

  it('applies the Group\'s change to a post of its copy: lock, pin, tags', async () => {
    tables.threads!.push(
      { id: POST_R, channel_id: FR, ap_id: `https://peer.test/threads/${POST_R}`, created_by: 'stray', name: 'p', pinned: false },
      { id: PINNED_R, channel_id: FR, ap_id: `https://remote.test/threads/${PINNED_R}`, created_by: 'hostu', name: 'q', pinned: true },
    )
    const r = await handleThreadActivity(activity('Update', GROUP_R, {
      id: `https://peer.test/threads/${POST_R}`, name: 'p', locked: true,
      'harmony:pinned': true, 'harmony:appliedTags': [TAG_R],
    }))
    expect(r.success).toBe(true)
    expect(thread(POST_R)).toMatchObject({ locked: true, pinned: true, applied_tags: [TAG_R] })
    expect(thread(PINNED_R).pinned).toBe(false)
  })

  it('opens a post another copy opened, relayed by the Group, for its creator', async () => {
    const r = await handleThreadActivity(activity('Create', GROUP_R, {
      id: `https://peer.test/threads/${POST_R}`,
      name: 'from elsewhere',
      context: `${GROUP_R}/channels/${FR}`,
      attributedTo: STRAY,
      'harmony:standalone': true,
      'harmony:appliedTags': [TAG_R],
    }))
    expect(r.success).toBe(true)
    expect(thread(POST_R)).toMatchObject({
      channel_id: FR, created_by: 'stray', ap_id: `https://peer.test/threads/${POST_R}`, applied_tags: [TAG_R],
    })
  })

  it('refuses a thread Create or Update signed by a Group with no copy here', async () => {
    const stranger = 'https://elsewhere.test/servers/00000000-0000-4000-8000-0000000000ff'
    const created = await handleThreadActivity(activity('Create', stranger, {
      id: `https://peer.test/threads/${POST_R}`, name: 'x', context: `${GROUP_R}/channels/${FR}`, attributedTo: STRAY,
      'harmony:standalone': true,
    }))
    expect(created.success).toBe(false)
    tables.threads!.push({ id: POST, channel_id: C1, ap_id: `https://peer.test/threads/${POST}`, created_by: 'eve', name: 'p' })
    const updated = await handleThreadActivity(activity('Update', GROUP_R, { id: `https://peer.test/threads/${POST}`, name: 'taken' }))
    expect(updated.success).toBe(false)
    expect(thread(POST).name).toBe('p')
  })
})
