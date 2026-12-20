import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Threads and forum posts across instances: a message that arrives before its thread, what a
// remote actor may change of a thread, who signs what leaves, and what a remote ChatThread may
// say of its last message (ThreadActivityHandler, threadStubs, queue/handlers/threadHandler).
//
// The store below runs the rules of the schema these paths meet:
//   refuse_forum_top_level_message   a forum takes no message outside a post (20261203100002)
//   thread_message_handler           a thread counts its messages and takes the newest one's time
//   delete_thread_messages           a forum post goes with its messages and its notice (20261203100001)
//   automod_message_guard            a blocked message is dropped: the insert returns no row
//   automod_thread_name_guard        a new thread outside a forum whose name is blocked, written
//                                    for an actor (x-harmony-actor), raises AUTOMOD_BLOCKED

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
  DeliveryQueue: { enqueue: vi.fn(), sendToInbox: vi.fn(), pace: vi.fn() },
}))

type Row = Record<string, any>
let tables: Record<string, Row[]> = {}
let grants: Record<string, Set<string>> = {}
let readers: Record<string, Row[]> = {}
// Every row an insert stored, as stored: a row removed since is still here.
let everStored: string[] = []
let seq = 0
// x-harmony-actor of each write: the profile automod_thread_name_guard judges a rename by.
let actorHeaders: Array<{ table: string; actor: string }> = []
// Runs before a threads row is stored: a row another writer stores meanwhile.
let beforeThreadInsert: (() => void) | null = null
// `<table>:<op>` and RPC names that answer with an error, as a failed read or write does.
let failing = new Set<string>()

const AUTOMOD_BLOCKS = 'buy cheap pills'
const FORUM = 15

const uuid = () => `00000000-0000-4000-9000-${String(++seq).padStart(12, '0')}`
const read = (row: Row, col: string) => col.split(/->>?|\./).reduce((value: any, key) => value?.[key], row)
const text = (content: unknown) =>
  Array.isArray(content) ? content.map((p: any) => p?.text ?? '').join(' ') : String(content ?? '')

function embed(table: string, select: string, row: Row): Row {
  if (table !== 'threads') return row
  const out = { ...row }
  if (select.includes('creator:')) {
    out.creator = (tables.profiles ?? []).find((p) => p.id === row.created_by) ?? null
  }
  if (select.includes('channel:')) {
    const channel = (tables.channels ?? []).find((c) => c.id === row.channel_id) ?? null
    out.channel = channel && { ...channel, server: (tables.servers ?? []).find((s) => s.id === channel.server_id) ?? null }
  }
  return out
}

/** A messages or threads row as the schema would store it, or the error its triggers raise. */
function stored(table: string, row: Row, actor: string | null = null): { row?: Row; error?: Row; dropped?: boolean } {
  if (table === 'threads' && beforeThreadInsert) {
    const race = beforeThreadInsert
    beforeThreadInsert = null
    race()
  }
  const rows = (tables[table] ??= [])
  const next: Row = { id: uuid(), created_at: new Date().toISOString(), ...row }
  if (rows.some((r) => r.id === next.id)) return { error: { code: '23505', message: `duplicate key ${next.id}` } }
  if (table === 'threads' && next.ap_id && rows.some((r) => r.ap_id === next.ap_id)) {
    return { error: { code: '23505', message: `duplicate ap_id ${next.ap_id}` } }
  }
  if (table === 'threads' && actor && text(next.name).includes(AUTOMOD_BLOCKS)) {
    const channel = (tables.channels ?? []).find((c) => c.id === next.channel_id)
    if (Number(channel?.type) !== FORUM) return { error: { code: 'P0001', message: 'AUTOMOD_BLOCKED:keyword' } }
  }
  if (table === 'messages') {
    const channel = (tables.channels ?? []).find((c) => c.id === next.channel_id)
    if (Number(channel?.type) === FORUM && !next.thread_id && next.is_system !== true) {
      return { error: { code: '42501', message: 'a forum takes messages in its posts' } }
    }
    if (next.is_system !== true && text(next.content).includes(AUTOMOD_BLOCKS)) return { dropped: true }
    const thread = next.thread_id ? (tables.threads ?? []).find((t) => t.id === next.thread_id) : null
    if (thread) {
      thread.message_count = (thread.message_count ?? 0) + 1
      thread.last_message_id = next.id
      thread.last_message_at = next.created_at
    }
  }
  rows.push(next)
  everStored.push(JSON.stringify(next))
  return { row: next }
}

function fakeSupabase() {
  return {
    rpc(fn: string, args: any) {
      if (failing.has(fn) || (fn === 'has_permission' && failing.has(`${fn}:${args.p_user_id}`))) {
        return Promise.resolve({ data: null, error: { message: `${fn} failed` } })
      }
      // As held_chat_thread_creates (20261214200002).
      if (fn === 'held_chat_thread_creates') {
        const rows = (tables.ap_activities ?? []).filter((a) => a.ap_type === 'Create'
          && a.activity_data?.object?.type === 'ChatThread' && a.activity_data?.object?.id === args.p_thread_ap_id)
        return Promise.resolve({ data: rows.map((a) => ({ actor_ap_id: a.actor_ap_id, activity_data: a.activity_data, created_at: a.created_at })), error: null })
      }
      if (fn === 'has_permission') {
        return Promise.resolve({ data: grants[`${args.p_user_id}:${args.p_channel_id}`]?.has(args.p_permission) ?? false, error: null })
      }
      // As channel_send_permission (20261203100001).
      if (fn === 'channel_send_permission') {
        const t = (tables.threads ?? []).find((r) => r.id === args.p_thread_id)
        const c = t ? (tables.channels ?? []).find((r) => r.id === t.channel_id) : null
        const needed = !args.p_thread_id ? 'SEND_MESSAGES'
          : t?.locked === true ? 'MANAGE_THREADS'
            : Number(c?.type) === FORUM && t?.created_by === args.p_user_id && !t?.message_count ? 'SEND_MESSAGES'
              : 'SEND_MESSAGES_IN_THREADS'
        return Promise.resolve({ data: needed, error: null })
      }
      if (fn === 'channel_messages_encrypted') return Promise.resolve({ data: false, error: null })
      if (fn === 'federation_channel_recipients') {
        return Promise.resolve({ data: readers[args.p_channel_id] ?? [], error: null })
      }
      return Promise.resolve({ data: null, error: null })
    },
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = []
      let op: 'select' | 'delete' | 'update' = 'select'
      let patch: Row = {}
      let cols = '*'
      let head = false
      const orders: Array<{ col: string; ascending: boolean }> = []
      let lim: number | null = null

      const failed = () => failing.has(`${table}:${op}`) ? { message: `${table} ${op} failed` } : null
      const run = (): Row[] => {
        if (failed()) return []
        const rows = tables[table] ?? []
        const matched = rows.filter((row) => filters.every((f) => f(embed(table, cols, row))))
        if (op === 'delete') tables[table] = rows.filter((row) => !matched.includes(row))
        // thread_message_delete_handler.
        if (op === 'delete' && table === 'messages') {
          for (const m of matched) {
            const t = m.thread_id ? (tables.threads ?? []).find((r) => r.id === m.thread_id) : null
            if (t) t.message_count = Math.max(0, (t.message_count ?? 0) - 1)
          }
        }
        if (op === 'delete' && table === 'threads') {
          for (const t of matched) {
            if (Number((tables.channels ?? []).find((c) => c.id === t.channel_id)?.type) !== FORUM) continue
            tables.messages = (tables.messages ?? []).filter((m) => m.thread_id !== t.id && m.metadata?.thread_id !== t.id)
          }
        }
        if (op === 'update') matched.forEach((row) => Object.assign(row, patch))
        const sorted = [...matched].sort((a, b) => {
          for (const o of orders) {
            const x = read(a, o.col)
            const y = read(b, o.col)
            if (x !== y) return (x < y ? -1 : 1) * (o.ascending ? 1 : -1)
          }
          return 0
        })
        return (lim === null ? sorted : sorted.slice(0, lim)).map((row) => embed(table, cols, row))
      }

      const builder: any = {
        select(s?: string, opts?: { head?: boolean }) {
          if (op === 'select') cols = s ?? '*'
          head = opts?.head === true
          return builder
        },
        delete() { op = 'delete'; return builder },
        update(p: Row) { op = 'update'; patch = p; return builder },
        setHeader(name: string, value: string) {
          if (name === 'x-harmony-actor') actorHeaders.push({ table, actor: value })
          return builder
        },
        insert(row: Row) {
          // Stored when the request is sent, with the headers set on it by then.
          let actor: string | null = null
          let result: ReturnType<typeof stored> | null = null
          const send = () => (result ??= stored(table, row, actor))
          const pending: any = {
            setHeader(name: string, value: string) {
              if (name === 'x-harmony-actor') {
                actorHeaders.push({ table, actor: value })
                actor = value
              }
              return pending
            },
            select: () => ({
              single: () => {
                const r = send()
                return Promise.resolve({ data: r.row ?? null, error: r.error ?? (r.dropped ? { message: 'no rows' } : null) })
              },
              maybeSingle: () => {
                const r = send()
                return Promise.resolve({ data: r.row ?? null, error: r.error ?? null })
              },
              then: (resolve: any) => {
                const r = send()
                return resolve({ data: r.row ? [r.row] : [], error: r.error ?? null })
              },
            }),
            then: (resolve: any) => resolve({ data: null, error: send().error ?? null }),
          }
          return pending
        },
        upsert(row: Row) {
          stored(table, row)
          return Promise.resolve({ data: null, error: null })
        },
        eq(col: string, val: any) { filters.push((row) => read(row, col) === val); return builder },
        neq(col: string, val: any) { filters.push((row) => read(row, col) !== val); return builder },
        is(col: string, val: any) { filters.push((row) => (read(row, col) ?? null) === val); return builder },
        not(col: string, _is: string, val: any) { filters.push((row) => (read(row, col) ?? null) !== val); return builder },
        gt(col: string, val: any) { filters.push((row) => read(row, col) > val); return builder },
        lt(col: string, val: any) { filters.push((row) => read(row, col) < val); return builder },
        in(col: string, vals: any[]) { filters.push((row) => vals.includes(read(row, col))); return builder },
        // The sweep's cursor, created_at.gt."<at>",and(created_at.eq."<at>",id.gt.<id>), and
        // <col>.is.null,<col>.neq.<value>.
        or(expr: string) {
          const cursor = /^created_at\.gt\."([^"]+)",and\(created_at\.eq\."[^"]+",id\.gt\.([^)]+)\)$/.exec(expr)
          const distinct = /^(\w+)\.is\.null,\1\.neq\.(.+)$/.exec(expr)
          if (cursor) filters.push((row) => row.created_at > cursor[1] || (row.created_at === cursor[1] && row.id > cursor[2]))
          else if (distinct) filters.push((row) => (row[distinct[1]] ?? null) === null || row[distinct[1]] !== distinct[2])
          else throw new Error(`unsupported or(): ${expr}`)
          return builder
        },
        order(col: string, opts?: { ascending?: boolean }) { orders.push({ col, ascending: opts?.ascending !== false }); return builder },
        limit(n: number) { lim = n; return builder },
        overrideTypes() { return builder },
        maybeSingle() {
          const rows = run()
          return Promise.resolve({ data: rows[0] ?? null, error: failed() })
        },
        single() {
          const rows = run()
          return Promise.resolve(rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: failed() ?? { message: 'no rows' } })
        },
        then(resolve: any) {
          const rows = run()
          const error = failed()
          return resolve(head ? { data: null, count: rows.length, error } : { data: error ? null : rows, error })
        },
      }
      return builder
    },
  }
}

vi.mock('../config/supabase.js', () => ({ getSupabaseClient: () => fakeSupabase() }))

const { ActivityProcessor } = await import('../activitypub/ActivityProcessor.js')
const { processServerInboxActivity } = await import('../activitypub/ServerInboxHandler.js')
const { handleThreadActivity, threadToActivityPub, createThreadDeleteActivity } = await import('../activitypub/ThreadActivityHandler.js')
const { fetchStubThread, readPost, resetUnsettledPostSweep, stubName, sweepUnsettledPosts, UNSETTLED_POST_TTL_MS } = await import('../activitypub/threadStubs.js')
const { handleThreadJob } = await import('../queue/handlers/threadHandler.js')
const { SignatureService } = await import('../activitypub/SignatureService.js')
const { ServerDiscoveryService } = await import('../services/ServerDiscoveryService.js')
const { DeliveryQueue } = await import('../activitypub/DeliveryQueue.js')
const { relaysSettled } = await import('../activitypub/groupRelay.js')
const { logger } = await import('../utils/logger.js')
const P = ActivityProcessor as any

const NOW = () => new Date().toISOString()
const FUTURE = '2999-01-01T00:00:00.000Z'

const S = '00000000-0000-4000-8000-0000000000a1'   // hosted here
const R = '00000000-0000-4000-8000-0000000000a3'   // copy of remote.test's server
const C = '00000000-0000-4000-8000-0000000000c1'   // text channel of S
const F = '00000000-0000-4000-8000-0000000000c5'   // forum of S
const CR = '00000000-0000-4000-8000-0000000000c3'  // text channel of R
const FR = '00000000-0000-4000-8000-0000000000c6'  // forum of R
const TAG = '00000000-0000-4000-8000-0000000000b1'
const MOD_TAG = '00000000-0000-4000-8000-0000000000b2'
const TAG_R = '00000000-0000-4000-8000-0000000000b3'
const M1 = '00000000-0000-4000-8000-0000000000f1'  // message of eve in C
const POST = '00000000-0000-4000-8000-0000000000e5'
const THREAD = '00000000-0000-4000-8000-0000000000e1'

const GROUP_S = `https://harmony.test/servers/${S}`
const GROUP_R = `https://remote.test/servers/${R}`
const ALICE = 'https://harmony.test/users/alice'  // local, owner of S
const BOB = 'https://harmony.test/users/bob'      // local, member of S and of the copy R
const EVE = 'https://peer.test/users/eve'         // member of S, on another instance
const MOD = 'https://peer.test/users/mod'         // member of S holding MANAGE_THREADS
const HOSTU = 'https://remote.test/users/hostu'   // member of R, on R's host
const STRAY = 'https://third.test/users/stray'    // member of R, on a third instance
const DAN = 'https://peer.test/users/dan'         // member of S, on eve's instance
const TIA = 'https://third.test/users/tia'        // member of S, on a third instance

const MEMBER = ['VIEW_CHANNEL', 'SEND_MESSAGES', 'SEND_MESSAGES_IN_THREADS', 'CREATE_PUBLIC_THREADS']
const grant = (user: string, channel: string, perms: string[]) => { grants[`${user}:${channel}`] = new Set(perms) }
const thread = (id: string) => (tables.threads ?? []).find((t) => t.id === id)
const messagesOf = (threadId: string) => (tables.messages ?? []).filter((m) => m.thread_id === threadId)
const topLevel = (channelId: string) =>
  (tables.messages ?? []).filter((m) => m.channel_id === channelId && !m.thread_id && m.is_system !== true)
const notices = (channelId: string) =>
  (tables.messages ?? []).filter((m) => m.channel_id === channelId && m.is_system === true)

// A copy reads a stub's thread from its host once the message is stored; unanswered by default.
let threadFetch: ReturnType<typeof vi.spyOn>
let signingMember: ReturnType<typeof vi.spyOn>

afterEach(() => {
  threadFetch.mockRestore()
  signingMember.mockRestore()
})

beforeEach(() => {
  seq = 0
  actorHeaders = []
  beforeThreadInsert = null
  failing = new Set()
  resetUnsettledPostSweep()
  grants = {}
  readers = {}
  everStored = []
  vi.mocked(DeliveryQueue.enqueue).mockReset()
  vi.mocked(DeliveryQueue.pace).mockReset()
  vi.mocked(logger.error).mockClear()
  threadFetch = vi.spyOn(SignatureService, 'signedApFetch').mockImplementation(async () => new Response('', { status: 404 }))
  signingMember = vi.spyOn(ServerDiscoveryService, 'pickSigningMember').mockResolvedValue('bob')
  const fresh = NOW()
  tables = {
    profiles: [
      { id: 'alice', username: 'alice', federated_id: ALICE, is_local: true, updated_at: fresh },
      { id: 'bob', username: 'bob', federated_id: BOB, is_local: true, updated_at: fresh },
      { id: 'eve', username: 'eve', federated_id: EVE, is_local: false, updated_at: fresh },
      { id: 'mod', username: 'mod', federated_id: MOD, is_local: false, updated_at: fresh },
      { id: 'hostu', username: 'hostu', federated_id: HOSTU, is_local: false, updated_at: fresh },
      { id: 'stray', username: 'stray', federated_id: STRAY, is_local: false, updated_at: fresh },
      { id: 'dan', username: 'dan', federated_id: DAN, is_local: false, updated_at: fresh },
      { id: 'tia', username: 'tia', federated_id: TIA, is_local: false, updated_at: fresh },
    ],
    servers: [
      { id: S, name: 'Hosted', is_local_server: true, federation_enabled: true, owner: 'alice', ap_id: null, host_domain: null, federation_domain: null },
      { id: R, name: 'Copy', is_local_server: false, federation_enabled: true, owner: null, ap_id: GROUP_R, host_domain: 'remote.test', federation_domain: 'remote.test', federation_inbox_url: `${GROUP_R}/inbox` },
    ],
    channels: [
      { id: C, server_id: S, name: 'general', type: 0, ap_id: null },
      { id: F, server_id: S, name: 'help', type: FORUM, ap_id: null },
      { id: CR, server_id: R, name: 'mirror', type: 0, ap_id: `${GROUP_R}/channels/${CR}` },
      { id: FR, server_id: R, name: 'mirror-help', type: FORUM, ap_id: `${GROUP_R}/channels/${FR}` },
    ],
    user_servers: [
      { server_id: S, user_id: 'alice', status: 'accepted' },
      { server_id: S, user_id: 'bob', status: 'accepted' },
      { server_id: S, user_id: 'eve', status: 'accepted' },
      { server_id: S, user_id: 'mod', status: 'accepted' },
      { server_id: S, user_id: 'dan', status: 'accepted' },
      { server_id: S, user_id: 'tia', status: 'accepted' },
      { server_id: R, user_id: 'bob', status: 'accepted', created_at: fresh },
      { server_id: R, user_id: 'hostu', status: 'accepted', created_at: fresh },
      { server_id: R, user_id: 'stray', status: 'accepted', created_at: fresh },
    ],
    server_bans: [],
    server_member_timeouts: [],
    instance_server_blocks: [],
    forum_tags: [
      { id: TAG, channel_id: F, name: 'question', moderated: false },
      { id: MOD_TAG, channel_id: F, name: 'solved', moderated: true },
      { id: TAG_R, channel_id: FR, name: 'bug', moderated: false },
    ],
    forum_settings: [{ channel_id: F, require_tag: false }, { channel_id: FR, require_tag: false }],
    threads: [],
    thread_members: [],
    messages: [
      { id: M1, channel_id: C, user_id: 'eve', content: [{ type: 'text', text: 'parent' }], created_at: fresh, metadata: { ap_id: `https://peer.test/messages/${M1}` } },
    ],
    bots: [],
    ap_activities: [],
    federated_instances: [],
    federation_deleted_thread_messages: [],
    reactions: [],
    emojis: [],
    posts: [],
  }
  for (const user of ['eve', 'mod']) {
    grant(user, C, MEMBER)
    // A post opens with SEND_MESSAGES; neither thread permission is held in the forum.
    grant(user, F, ['VIEW_CHANNEL', 'SEND_MESSAGES'])
  }
  grant('mod', C, [...MEMBER, 'MANAGE_THREADS'])
  grant('mod', F, ['VIEW_CHANNEL', 'SEND_MESSAGES', 'MANAGE_THREADS'])
  for (const user of ['dan', 'tia']) grant(user, F, ['VIEW_CHANNEL', 'SEND_MESSAGES', 'SEND_MESSAGES_IN_THREADS'])
})

const groupOf = (serverId: string) => (serverId === S ? GROUP_S : GROUP_R)

const note = (actor: string, serverId: string, channelId: string, words: string, extra: Row = {}) => ({
  '@context': 'https://www.w3.org/ns/activitystreams',
  id: `${new URL(actor).origin}/activities/${uuid()}`,
  type: 'Create',
  actor,
  object: {
    type: 'Note',
    id: `${new URL(actor).origin}/messages/${uuid()}`,
    attributedTo: actor,
    content: `<p>${words}</p>`,
    'harmony:rawContent': [{ type: 'text', text: words }],
    context: `${groupOf(serverId)}/channels/${channelId}`,
    audience: groupOf(serverId),
    'harmony:serverId': serverId,
    to: ['https://www.w3.org/ns/activitystreams#Public'],
    ...extra,
  },
})

const chatThread = (type: 'Create' | 'Update' | 'Delete', actor: string, object: Row) => ({
  '@context': 'https://www.w3.org/ns/activitystreams',
  id: `${new URL(actor).origin}/activities/${uuid()}`,
  type,
  actor,
  published: NOW(),
  object: { type: 'ChatThread', published: NOW(), ...object },
} as any)

/** A forum post's ChatThread, as its creator's instance sends it. */
const postObject = (serverId: string, channelId: string, id: string, creator: string, extra: Row = {}) => ({
  id,
  name: 'How do I export?',
  context: `${groupOf(serverId)}/channels/${channelId}`,
  attributedTo: creator,
  'harmony:standalone': true,
  ...extra,
})

/** Both inboxes store an activity they verified before they process it. */
const received = <T extends Row>(activity: T): T => {
  tables.ap_activities.push({
    ap_id: activity.id, ap_type: activity.type, actor_ap_id: activity.actor, activity_data: activity, created_at: NOW(),
  })
  return activity
}

describe('a forum message naming a post not held here', () => {
  const postUrl = `https://remote.test/threads/${POST}`

  it('on a copy, is stored under a stub post, which the ChatThread then names', async () => {
    await P.processCreate(note(HOSTU, R, FR, 'Where is the export button?', { 'harmony:threadId': postUrl }))

    expect(topLevel(FR)).toEqual([])
    expect(thread(POST)).toMatchObject({
      channel_id: FR, ap_id: postUrl, federation_status: 'stub', created_by: 'hostu',
      name: 'Where is the export button?', message_count: 1,
    })
    expect(messagesOf(POST).map((m) => text(m.content))).toEqual(['Where is the export button?'])
    expect(notices(FR)).toHaveLength(1)
    expect(notices(FR)[0].id).toBe(thread(POST)!.parent_message_id)

    const claimed = await handleThreadActivity(chatThread('Create', HOSTU, postObject(R, FR, postUrl, HOSTU, {
      'harmony:appliedTags': [TAG_R], 'harmony:pinned': true,
    })))
    expect(claimed.success).toBe(true)
    expect(thread(POST)).toMatchObject({
      federation_status: 'synced', created_by: 'hostu', name: 'How do I export?', applied_tags: [TAG_R], pinned: true,
    })
    expect(messagesOf(POST)).toHaveLength(1)
    expect(notices(FR)).toHaveLength(1)
    expect(notices(FR)[0].metadata).toMatchObject({ thread_id: POST, thread_name: 'How do I export?', actor_id: 'hostu' })
  })

  it('relayed from a third instance before the Group relays its ChatThread, is stored and then claimed for its author', async () => {
    const thirdUrl = `https://third.test/threads/${POST}`
    const starter = note(STRAY, R, FR, 'Feature request', { 'harmony:threadId': thirdUrl })
    await P.processChannelMessage(starter, starter.object, { groupUrl: GROUP_R })

    expect(topLevel(FR)).toEqual([])
    expect(thread(POST)).toMatchObject({ federation_status: 'stub', created_by: 'stray', message_count: 1 })

    const relayed = await handleThreadActivity(chatThread('Create', GROUP_R, postObject(R, FR, thirdUrl, STRAY, {
      name: 'Dark mode', 'harmony:appliedTags': [TAG_R],
    })))
    expect(relayed.success).toBe(true)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'stray', name: 'Dark mode', applied_tags: [TAG_R] })
  })

  it('on the host, opens a post for a member holding SEND_MESSAGES alone, which its later ChatThread settles', async () => {
    const peerUrl = `https://peer.test/threads/${POST}`
    await processServerInboxActivity(S, note(EVE, S, F, 'Where is the export button?', { 'harmony:threadId': peerUrl }))

    expect(topLevel(F)).toEqual([])
    expect(thread(POST)).toMatchObject({
      channel_id: F, federation_status: 'stub', message_count: 1, name: 'Where is the export button?',
    })
    expect(thread(POST)!.created_by ?? null).toBeNull()
    // The title is judged as the author's rename.
    expect(actorHeaders).toContainEqual({ table: 'threads', actor: 'eve' })

    const claimed = await handleThreadActivity(chatThread('Create', EVE, postObject(S, F, peerUrl, EVE, {
      'harmony:appliedTags': [TAG],
    })), { serverId: S })
    expect(claimed.success).toBe(true)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve', name: 'How do I export?', applied_tags: [TAG] })
    expect(thread(POST)!.locked ?? false).toBe(false)
    expect(thread(POST)!.pinned ?? false).toBe(false)
  })

  it('a bot message of the Group opens a stub with no creator, named by its author', async () => {
    const webhook = { kind: 'webhook', id: 'w1', name: 'Deployer' }
    await P.processCreate(note(GROUP_R, R, FR, 'Build 41 passed', { 'harmony:author': webhook, 'harmony:threadId': postUrl }))

    expect(topLevel(FR)).toEqual([])
    expect(thread(POST)).toMatchObject({ federation_status: 'stub', message_count: 1 })
    expect(thread(POST)!.created_by ?? null).toBeNull()
    expect(messagesOf(POST)[0].metadata.remote_author).toMatchObject({ kind: 'webhook', name: 'Deployer' })
    expect(notices(FR)[0].metadata).toMatchObject({ thread_id: POST, actor_name: 'Deployer' })
  })

  it('on an instance that joined late, takes the post from the document at its id', async () => {
    // As GET /threads/<uuid> serves a post (threadRoutes.ts): its parent the host's notice, no
    // harmony:standalone.
    threadFetch.mockImplementation(async () => new Response(JSON.stringify({
      type: 'ChatThread', id: postUrl, name: 'An older post', context: `${GROUP_R}/channels/${FR}`, attributedTo: HOSTU,
      inReplyTo: 'https://remote.test/messages/00000000-0000-4000-8000-00000000f0f0',
      'harmony:serverId': R, 'harmony:channelId': FR, 'harmony:appliedTags': [TAG_R], 'harmony:pinned': false,
    }), { status: 200, headers: { 'Content-Type': 'application/activity+json' } }))

    await P.processCreate(note(HOSTU, R, FR, 'a late reply', { 'harmony:threadId': postUrl }))
    await vi.waitFor(() => expect(thread(POST)?.federation_status).toBe('synced'), { timeout: 5000 })

    expect(threadFetch).toHaveBeenCalledWith(postUrl, expect.objectContaining({ signAs: 'bob' }))
    expect(thread(POST)).toMatchObject({ name: 'An older post', created_by: 'hostu', applied_tags: [TAG_R] })
    expect(messagesOf(POST)).toHaveLength(1)
    expect(notices(FR).map((n) => n.metadata.thread_name)).toEqual(['An older post'])
  })

  it('a thread its Group names without an opener keeps the stub\'s', async () => {
    const webhook = { kind: 'webhook', id: 'w1', name: 'Deployer' }
    await P.processCreate(note(GROUP_R, R, FR, 'Build 41 passed', { 'harmony:author': webhook, 'harmony:threadId': postUrl }))
    // The document a host serves for a thread no account opened carries no attributedTo.
    threadFetch.mockImplementation(async () => new Response(JSON.stringify({
      type: 'ChatThread', id: postUrl, name: 'Builds', context: `${GROUP_R}/channels/${FR}`,
      inReplyTo: 'https://remote.test/messages/00000000-0000-4000-8000-00000000f0f1',
    }), { status: 200 }))
    expect(await fetchStubThread(fakeSupabase() as any, R, postUrl)).toBe(true)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', name: 'Builds' })
    expect(thread(POST)!.created_by ?? null).toBeNull()
    expect(notices(FR)[0].metadata).toMatchObject({ thread_name: 'Builds', actor_name: 'Deployer' })
  })

  it('reads no thread from a host other than the server\'s', async () => {
    expect(await fetchStubThread(fakeSupabase() as any, R, `https://third.test/threads/${POST}`)).toBe(false)
    expect(await fetchStubThread(fakeSupabase() as any, R, 'https://remote.test/api/admin')).toBe(false)
    expect(await fetchStubThread(fakeSupabase() as any, S, `https://harmony.test/threads/${POST}`)).toBe(false)
    expect(threadFetch).not.toHaveBeenCalled()
  })

  it('a stub a message named under another host is claimed by its Group, never by a member', async () => {
    // Harmony before 1.9.10 names a thread under the sending host: here the host's, for a
    // thread a third instance opened.
    tables.threads.push({
      id: POST, channel_id: FR, parent_message_id: 'n1', name: 'a reply', created_by: 'hostu',
      ap_id: postUrl, federation_status: 'stub', message_count: 1,
    })
    const realUrl = `https://third.test/threads/${POST}`

    const member = await handleThreadActivity(chatThread('Create', STRAY, postObject(R, FR, realUrl, STRAY, { name: 'taken' })))
    expect(member).toEqual({ success: false, error: 'Thread id belongs to another thread' })
    expect(thread(POST)).toMatchObject({ ap_id: postUrl, federation_status: 'stub', name: 'a reply' })

    const update = await handleThreadActivity(chatThread('Update', GROUP_R, postObject(R, FR, realUrl, STRAY, { name: 'Dark mode', locked: true })))
    expect(update.success).toBe(true)
    expect(thread(POST)).toMatchObject({ ap_id: realUrl, federation_status: 'synced', created_by: 'stray', name: 'Dark mode', locked: true })
  })

  it('a stub is named by its message\'s first text, cut to a name Postgres takes', () => {
    expect(stubName([{ type: 'file', url: 'x' }, { type: 'text', text: '  hello there  ' }])).toBe('hello there')
    expect(stubName([{ type: 'file', url: 'x' }])).toBe('Thread')
    expect(stubName('   ')).toBe('Thread')
    const cut = stubName(`${'a'.repeat(99)}😀`)
    expect(cut).toBe(`${'a'.repeat(99)}�`)
    expect(cut.isWellFormed()).toBe(true)
  })

  it('a text channel stores a thread message under a stub as well', async () => {
    const url = `https://peer.test/threads/${THREAD}`
    await processServerInboxActivity(S, note(EVE, S, C, 'first reply', {
      'harmony:threadId': url, 'harmony:parentMessageId': `https://peer.test/messages/${M1}`,
    }))
    expect(thread(THREAD)).toMatchObject({ federation_status: 'stub', parent_message_id: M1, message_count: 1 })
    expect(topLevel(C).map((m) => m.id)).toEqual([M1])
    expect(notices(C)).toEqual([])
  })

  it('a stub with no parent here posts a notice, which goes once the thread names its parent', async () => {
    const url = `https://peer.test/threads/${THREAD}`
    await processServerInboxActivity(S, note(EVE, S, C, 'first reply', { 'harmony:threadId': url }))
    expect(notices(C)).toHaveLength(1)

    const claimed = await handleThreadActivity(chatThread('Create', EVE, {
      id: url, name: 'About the parent', context: `${GROUP_S}/channels/${C}`, attributedTo: EVE,
      inReplyTo: `https://peer.test/messages/${M1}`,
    }), { serverId: S })
    expect(claimed.success).toBe(true)
    expect(thread(THREAD)).toMatchObject({ federation_status: 'synced', parent_message_id: M1, name: 'About the parent' })
    expect(notices(C)).toEqual([])
  })
})

describe('a forum post from another instance opens with its first message', () => {
  const postUrl = `https://peer.test/threads/${POST}`
  const create = (extra: Row = {}) => chatThread('Create', EVE, postObject(S, F, postUrl, EVE, { 'harmony:appliedTags': [TAG], ...extra }))
  const starter = (words = 'Where is the export button?') => note(EVE, S, F, words, { 'harmony:threadId': postUrl })

  it('the ChatThread alone opens nothing', async () => {
    const r = await handleThreadActivity(received(create()), { serverId: S })
    expect(r).toEqual({ success: true, pending: true })
    expect(tables.threads).toEqual([])
    expect(notices(F)).toEqual([])
  })

  it('the first message opens the post under the title and tags that waited', async () => {
    await handleThreadActivity(received(create()), { serverId: S })
    await processServerInboxActivity(S, starter())

    expect(thread(POST)).toMatchObject({
      channel_id: F, federation_status: 'synced', created_by: 'eve', name: 'How do I export?', applied_tags: [TAG],
      locked: false, pinned: false, message_count: 1,
    })
    expect(messagesOf(POST).map((m) => text(m.content))).toEqual(['Where is the export button?'])
    expect(notices(F)).toHaveLength(1)
    expect(notices(F)[0].metadata).toMatchObject({ thread_name: 'How do I export?', actor_id: 'eve' })
  })

  it('a first message AutoMod drops opens no post', async () => {
    await handleThreadActivity(received(create()), { serverId: S })
    await processServerInboxActivity(S, starter(`${AUTOMOD_BLOCKS} here`))

    expect(tables.threads).toEqual([])
    expect(tables.messages.filter((m) => m.channel_id === F)).toEqual([])
  })

  it('a first message AutoMod drops before its ChatThread leaves no stub, and its text was in no row', async () => {
    await processServerInboxActivity(S, starter(`${AUTOMOD_BLOCKS} here`))

    expect(tables.threads).toEqual([])
    expect(tables.messages.filter((m) => m.channel_id === F)).toEqual([])
    expect(everStored.some((row) => row.includes(AUTOMOD_BLOCKS))).toBe(false)
    expect(everStored.some((row) => row.includes(`"id":"${POST}"`) && row.includes('"name":"Thread"'))).toBe(true)
  })

  it('the starter needs SEND_MESSAGES alone; a reply needs SEND_MESSAGES_IN_THREADS', async () => {
    await handleThreadActivity(received(create()), { serverId: S })
    await processServerInboxActivity(S, starter())
    await processServerInboxActivity(S, starter('a reply'))
    expect(messagesOf(POST)).toHaveLength(1)

    grant('eve', F, ['VIEW_CHANNEL', 'SEND_MESSAGES', 'SEND_MESSAGES_IN_THREADS'])
    await processServerInboxActivity(S, starter('a reply'))
    expect(messagesOf(POST)).toHaveLength(2)
  })

  it('a member without SEND_MESSAGES opens none', async () => {
    grant('eve', F, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS', 'CREATE_PUBLIC_THREADS'])
    expect((await handleThreadActivity(received(create()), { serverId: S })).success).toBe(false)
    await processServerInboxActivity(S, starter())
    expect(tables.threads).toEqual([])
    expect(tables.messages.filter((m) => m.channel_id === F)).toEqual([])
  })

  it('the stored Create is applied as the message\'s signer, whatever actor its body names', async () => {
    const forged = create({ attributedTo: MOD, 'harmony:pinned': true })
    tables.ap_activities.push({
      ap_id: forged.id, ap_type: 'Create', actor_ap_id: EVE, activity_data: { ...forged, actor: MOD }, created_at: NOW(),
    })
    await processServerInboxActivity(S, starter())
    // Refused for its attributedTo, it opens no post.
    expect(tables.threads).toEqual([])
    expect(tables.messages.filter((m) => m.channel_id === F)).toEqual([])
  })
})

describe('what a remote actor changes of a thread hosted here', () => {
  const url = `https://peer.test/threads/${THREAD}`
  const seedThread = (extra: Row = {}) => tables.threads.push({
    id: THREAD, channel_id: C, parent_message_id: M1, name: 'eve thread', created_by: 'eve', ap_id: url,
    federation_status: 'synced', archived: false, locked: false, message_count: 0, member_count: 0, ...extra,
  })
  const update = (actor: string, object: Row) =>
    handleThreadActivity(chatThread('Update', actor, { id: url, ...object }), { serverId: S })

  it('the creator cannot undo a moderator\'s lock, in a text channel', async () => {
    seedThread({ locked: true })
    const r = await update(EVE, { name: 'reopened', locked: false, archived: false })
    expect(r.success).toBe(false)
    expect(thread(THREAD)).toMatchObject({ name: 'eve thread', locked: true })
  })

  it('the creator renames and closes an unlocked thread, and its lock stays as it is', async () => {
    seedThread()
    const r = await update(EVE, { name: 'renamed', archived: true, locked: true })
    expect(r.success).toBe(true)
    expect(thread(THREAD)).toMatchObject({ name: 'renamed', archived: true, locked: false })
  })

  it('a Create the creator sends again writes no lock either', async () => {
    seedThread({ locked: true })
    const r = await handleThreadActivity(chatThread('Create', EVE, {
      id: url, name: 'reopened', context: `${GROUP_S}/channels/${C}`, attributedTo: EVE,
      inReplyTo: `https://peer.test/messages/${M1}`, locked: false,
    }), { serverId: S })
    expect(r.success).toBe(false)
    expect(thread(THREAD)).toMatchObject({ name: 'eve thread', locked: true })
  })

  it('a new thread opens unlocked whatever its creator sends, and counts nothing the sender counted', async () => {
    const r = await handleThreadActivity(chatThread('Create', EVE, {
      id: url, name: 'born locked', context: `${GROUP_S}/channels/${C}`, attributedTo: EVE,
      inReplyTo: `https://peer.test/messages/${M1}`, locked: true, messageCount: 40, memberCount: 9,
    }), { serverId: S })
    expect(r.success).toBe(true)
    expect(thread(THREAD)).toMatchObject({ locked: false, message_count: 0, member_count: 0 })
  })

  it('a member holding MANAGE_THREADS locks, renames and closes someone else\'s thread', async () => {
    seedThread()
    const r = await update(MOD, { name: 'moderated', locked: true, archived: true })
    expect(r.success).toBe(true)
    expect(thread(THREAD)).toMatchObject({ name: 'moderated', locked: true, archived: true })
    expect(actorHeaders).toEqual([{ table: 'threads', actor: 'mod' }])
    expect((await update(MOD, { locked: false })).success).toBe(true)
    expect(thread(THREAD)!.locked).toBe(false)
  })

  it('any other member changes nothing of it', async () => {
    seedThread()
    grant('mod', C, MEMBER)
    const r = await update(MOD, { name: 'taken', locked: true })
    expect(r.success).toBe(false)
    expect(thread(THREAD)).toMatchObject({ name: 'eve thread', locked: false })
  })

  it('a moderator on another instance pins, tags and locks a post this instance opened', async () => {
    tables.threads.push({
      id: POST, channel_id: F, parent_message_id: 'n1', name: 'alice asks', created_by: 'alice', ap_id: null,
      federation_status: 'completed', applied_tags: [TAG], pinned: false, locked: false,
    })
    const r = await handleThreadActivity(chatThread('Update', MOD, {
      id: `https://harmony.test/threads/${POST}`, name: 'alice asks', locked: true,
      'harmony:pinned': true, 'harmony:appliedTags': [TAG, MOD_TAG],
    }), { serverId: S })
    expect(r.success).toBe(true)
    expect(thread(POST)).toMatchObject({ locked: true, pinned: true, applied_tags: [TAG, MOD_TAG] })

    grant('mod', F, ['VIEW_CHANNEL', 'SEND_MESSAGES'])
    const refused = await handleThreadActivity(chatThread('Update', MOD, {
      id: `https://harmony.test/threads/${POST}`, name: 'again', 'harmony:pinned': false,
    }), { serverId: S })
    expect(refused.success).toBe(false)
    expect(thread(POST)).toMatchObject({ name: 'alice asks', pinned: true })
  })

  it('a copy takes its Group\'s state as sent, and nothing from a blocked server', async () => {
    const copyUrl = `https://remote.test/threads/${THREAD}`
    tables.threads.push({
      id: THREAD, channel_id: CR, parent_message_id: 'p', name: 'mirror thread', created_by: 'hostu', ap_id: copyUrl,
      federation_status: 'synced', locked: true,
    })
    const unlock = chatThread('Update', GROUP_R, { id: copyUrl, name: 'unlocked by the host', locked: false, messageCount: 7 })
    expect((await handleThreadActivity(unlock)).success).toBe(true)
    expect(thread(THREAD)).toMatchObject({ name: 'unlocked by the host', locked: false, message_count: 7 })
    expect(actorHeaders).toEqual([])

    tables.instance_server_blocks.push({ server_id: R, blocked: true })
    const blocked = await handleThreadActivity(chatThread('Update', GROUP_R, { id: copyUrl, name: 'after the block' }))
    expect(blocked).toEqual({ success: false, error: 'server is blocked on this instance' })
    expect(thread(THREAD)!.name).toBe('unlocked by the host')
  })
})

describe('the name of a new thread from another instance', () => {
  const url = `https://peer.test/threads/${THREAD}`
  const create = (name: string, extra: Row = {}) => handleThreadActivity(chatThread('Create', EVE, {
    id: url, name, context: `${GROUP_S}/channels/${C}`, attributedTo: EVE, 'harmony:standalone': true, ...extra,
  }), { serverId: S })

  it('passes the server\'s AutoMod as its creator\'s: a blocked one refuses the thread, for good', async () => {
    const r = await create(`${AUTOMOD_BLOCKS} here`)
    expect(r).toEqual({ success: false, error: 'AUTOMOD_BLOCKED:keyword' })
    expect(actorHeaders).toEqual([{ table: 'threads', actor: 'eve' }])
    expect(tables.threads).toEqual([])
    expect(notices(C)).toEqual([])
  })

  it('an allowed one opens it', async () => {
    expect((await create('fine name')).success).toBe(true)
    expect(thread(THREAD)).toMatchObject({ name: 'fine name', created_by: 'eve' })
  })

  it('a copy takes its Group\'s thread unjudged: the host judged it', async () => {
    const copyUrl = `https://remote.test/threads/${THREAD}`
    const r = await handleThreadActivity(chatThread('Create', GROUP_R, {
      id: copyUrl, name: `${AUTOMOD_BLOCKS} there`, context: `${GROUP_R}/channels/${CR}`, attributedTo: HOSTU, 'harmony:standalone': true,
    }))
    expect(r.success).toBe(true)
    expect(actorHeaders).toEqual([])
    expect(thread(THREAD)).toMatchObject({ name: `${AUTOMOD_BLOCKS} there` })
  })
})

describe('the cause of a close', () => {
  const copyUrl = `https://remote.test/threads/${THREAD}`

  it('a copy stores an idle close and a person\'s close of it as its Group sends them', async () => {
    tables.threads.push({
      id: THREAD, channel_id: CR, parent_message_id: 'p', name: 'mirror thread', created_by: 'hostu', ap_id: copyUrl,
      federation_status: 'synced', archived: false, auto_archived: false,
    })
    const idle = chatThread('Update', GROUP_R, { id: copyUrl, archived: true, 'harmony:autoArchived': true })
    expect((await handleThreadActivity(idle)).success).toBe(true)
    expect(thread(THREAD)).toMatchObject({ archived: true, auto_archived: true })

    const closed = chatThread('Update', GROUP_R, { id: copyUrl, archived: true, 'harmony:autoArchived': false })
    expect((await handleThreadActivity(closed)).success).toBe(true)
    expect(thread(THREAD)).toMatchObject({ archived: true, auto_archived: false })
  })

  it('an open thread is never idle-closed, and a sender before 1.9.10 names no cause', async () => {
    tables.threads.push({
      id: THREAD, channel_id: CR, parent_message_id: 'p', name: 'mirror thread', created_by: 'hostu', ap_id: copyUrl,
      federation_status: 'synced', archived: true, auto_archived: true,
    })
    const reopened = chatThread('Update', GROUP_R, { id: copyUrl, archived: false, 'harmony:autoArchived': true })
    expect((await handleThreadActivity(reopened)).success).toBe(true)
    expect(thread(THREAD)).toMatchObject({ archived: false, auto_archived: false })

    const unnamed = chatThread('Update', GROUP_R, { id: copyUrl, archived: true })
    expect((await handleThreadActivity(unnamed)).success).toBe(true)
    expect(thread(THREAD)).toMatchObject({ archived: true, auto_archived: false })
  })

  it('leaves in the ChatThread of a closed thread only', () => {
    const row = { id: THREAD, name: 't', created_at: '2026-12-01T00:00:00Z', archived: true, auto_archived: true }
    const sent = threadToActivityPub(row, 'https://harmony.test/c', 'https://harmony.test/m', 'https://harmony.test/users/a') as Row
    expect(sent['harmony:autoArchived']).toBe(true)
    expect((threadToActivityPub({ ...row, auto_archived: false }, 'c', 'm', 'a') as Row)['harmony:autoArchived']).toBe(false)
    expect('harmony:autoArchived' in (threadToActivityPub({ ...row, archived: false }, 'c', 'm', 'a') as Row)).toBe(false)
  })
})

describe('lastMessageAt of a remote ChatThread', () => {
  const url = `https://peer.test/threads/${THREAD}`

  it('is never stored later than now', async () => {
    const before = Date.now()
    const r = await handleThreadActivity(chatThread('Create', EVE, {
      id: url, name: 'on top', context: `${GROUP_S}/channels/${C}`, attributedTo: EVE,
      inReplyTo: `https://peer.test/messages/${M1}`, lastMessageAt: FUTURE,
    }), { serverId: S })
    expect(r.success).toBe(true)
    const storedAt = Date.parse(thread(THREAD)!.last_message_at)
    expect(storedAt).toBeGreaterThanOrEqual(before)
    expect(storedAt).toBeLessThanOrEqual(Date.now())

    await handleThreadActivity(chatThread('Update', EVE, { id: url, name: 'on top', lastMessageAt: FUTURE }), { serverId: S })
    expect(Date.parse(thread(THREAD)!.last_message_at)).toBeLessThanOrEqual(Date.now())
  })

  it('does not move a thread whose messages are held here', async () => {
    tables.threads.push({
      id: THREAD, channel_id: C, parent_message_id: M1, name: 'eve thread', created_by: 'eve', ap_id: url,
      federation_status: 'synced', locked: false, message_count: 0,
    })
    const held = '2026-01-02T03:04:05.000Z'
    tables.messages.push(
      { id: 'older', channel_id: C, thread_id: THREAD, user_id: 'eve', content: [], created_at: '2026-01-01T00:00:00.000Z' },
      { id: 'newest', channel_id: C, thread_id: THREAD, user_id: 'eve', content: [], created_at: held },
    )
    for (const sent of [FUTURE, NOW(), '2020-01-01T00:00:00.000Z']) {
      const r = await handleThreadActivity(chatThread('Update', EVE, { id: url, name: 'bumped', lastMessageAt: sent }), { serverId: S })
      expect(r.success).toBe(true)
      expect(thread(THREAD)!.last_message_at).toBe(held)
    }
  })
})

describe('who signs a thread that leaves', () => {
  const calls = () => vi.mocked(DeliveryQueue.enqueue).mock.calls
  const seedNotice = (id: string, channelId: string, metadata: Row = {}) => tables.messages.push({
    id, channel_id: channelId, is_system: true, content: [{ type: 'text', text: 'started a thread' }],
    metadata: { type: 'thread_created', standalone: true, ...metadata }, created_at: NOW(),
  })

  beforeEach(() => {
    readers[F] = [{ instance: 'peer.test', member_ap_ids: [EVE], member_count: 1, shared_inbox: 'https://peer.test/inbox' }]
    readers[C] = readers[F]
  })

  it('a post no profile opened leaves the host as its Group\'s, naming the webhook', async () => {
    seedNotice('n1', F, { actor_name: 'Deployer', thread_id: POST })
    tables.bots.push({ id: 'bot1', username: 'hooks', display_name: 'Hooks' })
    tables.threads.push({ id: POST, channel_id: F, parent_message_id: 'n1', name: 'Build 41', created_by: null, ap_id: null, federation_status: 'queued', applied_tags: [TAG] })
    tables.messages.push({
      id: 'm-hook', channel_id: F, thread_id: POST, bot_id: 'bot1', content: [{ type: 'text', text: 'passed' }], created_at: NOW(),
      metadata: { webhook: { id: 'w1', name: 'Deployer', avatar_url: 'https://cdn.test/d.png' } },
    })

    await handleThreadJob({ type: 'create', thread_id: POST, channel_id: F, server_id: S })
    expect(calls()).toHaveLength(1)
    const [activity, inbox, signer] = calls()[0]
    expect(inbox).toBe('https://peer.test/inbox')
    expect(signer).toEqual({ serverId: S })
    expect(activity).toMatchObject({ type: 'Create', actor: GROUP_S })
    expect(activity.object).toMatchObject({
      type: 'ChatThread', id: `https://harmony.test/threads/${POST}`, attributedTo: GROUP_S, name: 'Build 41',
      'harmony:standalone': true, 'harmony:appliedTags': [TAG],
      'harmony:author': { kind: 'webhook', id: 'w1', name: 'Deployer', icon: 'https://cdn.test/d.png' },
    })
    expect(thread(POST)!.federation_status).toBe('completed')
    expect(logger.error).not.toHaveBeenCalled()

    vi.mocked(DeliveryQueue.enqueue).mockClear()
    await handleThreadJob({ type: 'update', thread_id: POST, channel_id: F, server_id: S })
    expect(calls()[0][0]).toMatchObject({ type: 'Update', actor: GROUP_S })
    expect(calls()[0][2]).toEqual({ serverId: S })
  })

  it('a bridged person\'s thread names that person', async () => {
    seedNotice('n1', F, { actor_bot_id: 'bridge', thread_id: POST, discord_user: { id: '42', username: 'dana', display_name: 'Dana' } })
    tables.bots.push({ id: 'bridge', username: 'bridge', display_name: 'Bridge' })
    tables.threads.push({ id: POST, channel_id: F, parent_message_id: 'n1', name: 'From Discord', created_by: null, ap_id: null, federation_status: 'queued' })

    await handleThreadJob({ type: 'create', thread_id: POST, channel_id: F, server_id: S })
    expect(calls()[0][0].object['harmony:author']).toEqual({ kind: 'bridge', id: 'discord:42', name: 'Dana', source: 'discord' })
  })

  it('a copy takes its Group\'s own thread with no creator, and the Group\'s change to it', async () => {
    const url = `https://remote.test/threads/${POST}`
    const r = await handleThreadActivity(chatThread('Create', GROUP_R, postObject(R, FR, url, GROUP_R, {
      name: 'Build 41', 'harmony:appliedTags': [TAG_R],
      'harmony:author': { kind: 'webhook', id: 'w1', name: 'Deployer' },
    })))
    expect(r.success).toBe(true)
    expect(thread(POST)).toMatchObject({ channel_id: FR, ap_id: url, name: 'Build 41', applied_tags: [TAG_R], federation_status: 'synced' })
    expect(thread(POST)!.created_by ?? null).toBeNull()
    expect(notices(FR)[0].metadata).toMatchObject({ thread_id: POST, actor_name: 'Deployer' })
    expect(tables.profiles.some((p) => p.federated_id === GROUP_R)).toBe(false)

    const locked = await handleThreadActivity(chatThread('Update', GROUP_R, { id: url, name: 'Build 41', locked: true, attributedTo: GROUP_R }))
    expect(locked.success).toBe(true)
    expect(thread(POST)!.locked).toBe(true)
  })

  it('a member\'s Create never opens a thread as the Group\'s own', async () => {
    const r = await handleThreadActivity(chatThread('Create', HOSTU, postObject(R, FR, `https://remote.test/threads/${POST}`, GROUP_R)))
    expect(r.success).toBe(false)
    expect(tables.threads).toEqual([])
  })

  it('on a copy, a thread no profile opened queues nothing to send and logs no error', async () => {
    seedNotice('n1', FR, { actor_name: 'Deployer', thread_id: POST })
    tables.threads.push({ id: POST, channel_id: FR, parent_message_id: 'n1', name: 'Build 41', created_by: null, ap_id: `https://remote.test/threads/${POST}`, federation_status: 'synced' })
    await handleThreadJob({ type: 'update', thread_id: POST, channel_id: FR, server_id: R })
    await handleThreadJob({ type: 'create', thread_id: POST, channel_id: FR, server_id: R })
    expect(calls()).toEqual([])
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('on a copy, a moderator\'s change of someone else\'s post leaves signed by the moderator', async () => {
    seedNotice('n1', FR, { actor_id: 'hostu', thread_id: POST })
    const url = `https://remote.test/threads/${POST}`
    tables.threads.push({ id: POST, channel_id: FR, parent_message_id: 'n1', name: 'host post', created_by: 'hostu', ap_id: url, federation_status: 'synced', pinned: true, applied_tags: [TAG_R] })

    await handleThreadJob({ type: 'update', thread_id: POST, channel_id: FR, server_id: R, actor: 'bob' })
    expect(calls()).toHaveLength(1)
    const [activity, inbox, signer] = calls()[0]
    expect(inbox).toBe(`${GROUP_R}/inbox`)
    expect(signer).toBe('bob')
    expect(activity).toMatchObject({ type: 'Update', actor: BOB })
    expect(activity.object).toMatchObject({ id: url, attributedTo: HOSTU, 'harmony:pinned': true, 'harmony:appliedTags': [TAG_R] })
    expect(thread(POST)!.federation_status).toBe('synced')
  })

  it('on a copy, a change nobody here made stays here; a remote account never signs', async () => {
    seedNotice('n1', FR, { actor_id: 'hostu', thread_id: POST })
    tables.threads.push({ id: POST, channel_id: FR, parent_message_id: 'n1', name: 'host post', created_by: 'hostu', ap_id: `https://remote.test/threads/${POST}`, federation_status: 'synced' })
    await handleThreadJob({ type: 'update', thread_id: POST, channel_id: FR, server_id: R })
    await handleThreadJob({ type: 'update', thread_id: POST, channel_id: FR, server_id: R, actor: null })
    await handleThreadJob({ type: 'update', thread_id: POST, channel_id: FR, server_id: R, actor: 'stray' })
    expect(calls()).toEqual([])
  })

  it('on a copy, the creator\'s own change of a thread opened here leaves signed by the creator', async () => {
    seedNotice('n1', FR, { actor_id: 'bob', thread_id: POST })
    tables.threads.push({ id: POST, channel_id: FR, parent_message_id: 'n1', name: 'bob post', created_by: 'bob', ap_id: null, federation_status: 'completed' })
    await handleThreadJob({ type: 'update', thread_id: POST, channel_id: FR, server_id: R, actor: 'bob' })
    await handleThreadJob({ type: 'update', thread_id: POST, channel_id: FR, server_id: R })
    expect(calls().map((c) => [c[0].actor, c[2]])).toEqual([[BOB, 'bob'], [BOB, 'bob']])
  })

  it('on the host, a creator who left or is banned no longer signs: the Group does', async () => {
    tables.threads.push({ id: THREAD, channel_id: C, parent_message_id: M1, name: 'bob thread', created_by: 'bob', ap_id: null, federation_status: 'completed', locked: true })
    const job = { type: 'update' as const, thread_id: THREAD, channel_id: C, server_id: S }

    await handleThreadJob(job)
    expect(calls()[0][0].actor).toBe(BOB)
    expect(calls()[0][2]).toBe('bob')

    vi.mocked(DeliveryQueue.enqueue).mockClear()
    tables.user_servers = tables.user_servers.filter((m) => !(m.server_id === S && m.user_id === 'bob'))
    await handleThreadJob(job)
    expect(calls()[0][0]).toMatchObject({ actor: GROUP_S, object: { attributedTo: BOB, locked: true } })
    expect(calls()[0][2]).toEqual({ serverId: S })

    vi.mocked(DeliveryQueue.enqueue).mockClear()
    tables.user_servers.push({ server_id: S, user_id: 'bob', status: 'accepted' })
    tables.server_bans.push({ id: 'ban', server_id: S, user_id: 'bob' })
    await handleThreadJob(job)
    expect(calls()[0][0].actor).toBe(GROUP_S)
  })
})

describe('a thread takes as parent no message of another thread', () => {
  // Alice's post P1 in the forum: its notice N1 and a reply. Alice's thread X on M1 in #general.
  const P1 = '00000000-0000-4000-8000-0000000000d1'
  const N1 = '00000000-0000-4000-8000-0000000000d2'
  const X = '00000000-0000-4000-8000-0000000000d3'
  const REPLY = '00000000-0000-4000-8000-0000000000d4'
  const MINE = `https://peer.test/threads/${POST}`
  const storedStub = () => everStored.map((r) => JSON.parse(r)).find((r) => r.id === POST && r.federation_status === 'stub')

  beforeEach(() => {
    tables.messages.push(
      { id: N1, channel_id: F, is_system: true, content: [], metadata: { type: 'thread_created', thread_id: P1, actor_id: 'alice' } },
      { id: REPLY, channel_id: F, thread_id: P1, user_id: 'alice', content: [{ type: 'text', text: 'details' }], metadata: {} },
    )
    tables.threads.push(
      { id: P1, channel_id: F, parent_message_id: N1, name: 'P1', created_by: 'alice', ap_id: null, federation_status: 'completed', message_count: 1 },
      { id: X, channel_id: C, parent_message_id: M1, name: 'X', created_by: 'alice', ap_id: null, federation_status: 'completed', message_count: 0 },
    )
  })

  it('a post opened by a message naming another post\'s notice takes its own notice, also when its message is refused', async () => {
    await processServerInboxActivity(S, note(EVE, S, F, `${AUTOMOD_BLOCKS} now`, {
      'harmony:threadId': MINE, 'harmony:parentMessageId': `https://peer.test/messages/${N1}`,
    }))
    expect(storedStub()).toBeTruthy()
    expect(storedStub()!.parent_message_id).not.toBe(N1)
    expect(thread(POST)).toBeUndefined()
    expect(thread(P1)).toMatchObject({ parent_message_id: N1 })
    expect(tables.messages.map((m) => m.id)).toEqual(expect.arrayContaining([N1, REPLY]))
    expect(notices(F).map((n) => n.id)).toEqual([N1])
  })

  it('so its creator\'s Delete removes its notice and leaves the other post', async () => {
    received(chatThread('Create', EVE, postObject(S, F, MINE, EVE)))
    await processServerInboxActivity(S, note(EVE, S, F, 'mine', {
      'harmony:threadId': MINE, 'harmony:parentMessageId': `https://harmony.test/messages/${N1}`,
    }))
    expect(thread(POST)).toBeTruthy()
    expect(thread(POST)!.parent_message_id).not.toBe(N1)
    expect(notices(F).find((n) => n.id === thread(POST)!.parent_message_id)?.metadata).toMatchObject({ thread_id: POST })

    expect((await handleThreadActivity(chatThread('Delete', EVE, { id: MINE }), { serverId: S })).success).toBe(true)
    expect(thread(POST)).toBeUndefined()
    expect(thread(P1)).toMatchObject({ parent_message_id: N1 })
  })

  it('in a forum, a stub takes no message other than its own notice', async () => {
    await processServerInboxActivity(S, note(EVE, S, F, 'mine', {
      'harmony:threadId': MINE, 'harmony:parentMessageId': `https://harmony.test/messages/${REPLY}`,
    }))
    expect(thread(POST)!.parent_message_id).not.toBe(REPLY)
  })

  it('in a text channel, a stub takes no message that parents another thread', async () => {
    const url = `https://peer.test/threads/${THREAD}`
    await processServerInboxActivity(S, note(EVE, S, C, 'first reply', {
      'harmony:threadId': url, 'harmony:parentMessageId': `https://peer.test/messages/${M1}`,
    }))
    expect(thread(THREAD)).toMatchObject({ federation_status: 'stub' })
    expect(thread(THREAD)!.parent_message_id).not.toBe(M1)
  })

  it('a ChatThread claiming a stub does not move it onto another thread\'s parent', async () => {
    await processServerInboxActivity(S, note(EVE, S, F, 'mine', { 'harmony:threadId': MINE }))
    const own = thread(POST)!.parent_message_id
    tables.threads.find((t) => t.id === POST)!.federation_status = 'stub'
    const claimed = await handleThreadActivity(chatThread('Create', EVE, postObject(S, F, MINE, EVE, {
      inReplyTo: `https://harmony.test/messages/${N1}`,
    })), { serverId: S })
    expect(claimed.success).toBe(true)
    expect(thread(POST)!.parent_message_id).toBe(own)
    expect(notices(F).map((n) => n.id).sort()).toEqual([N1, own].sort())
  })

  it('a new thread on a message that parents another is refused, and a standalone one posts its notice', async () => {
    const url = `https://peer.test/threads/${THREAD}`
    const create = (extra: Row = {}) => handleThreadActivity(chatThread('Create', EVE, {
      id: url, name: 'second', context: `${GROUP_S}/channels/${C}`, attributedTo: EVE,
      inReplyTo: `https://peer.test/messages/${M1}`, ...extra,
    }), { serverId: S })
    expect(await create()).toEqual({ success: false, error: 'Parent message not found' })
    expect(thread(THREAD)).toBeUndefined()
    expect((await create({ 'harmony:standalone': true })).success).toBe(true)
    expect(thread(THREAD)!.parent_message_id).not.toBe(M1)
  })
})

describe('a post of a forum hosted here settles with its first message', () => {
  const postUrl = `https://peer.test/threads/${POST}`
  const starter = (words = 'Where is the export button?') => note(EVE, S, F, words, { 'harmony:threadId': postUrl })
  const posts = () => (tables.threads ?? []).filter((t) => t.channel_id === F)
  const forumMessages = () => (tables.messages ?? []).filter((m) => m.channel_id === F)

  it('a post whose waiting Create is refused goes with its message', async () => {
    received(chatThread('Create', EVE, postObject(S, F, postUrl, EVE, { 'harmony:appliedTags': [MOD_TAG] })))
    await processServerInboxActivity(S, starter())
    expect(posts()).toEqual([])
    expect(forumMessages()).toEqual([])
  })

  it('a Create from Harmony before 1.9.10 (no tags) opens a post, and goes with its message where a tag is required', async () => {
    received(chatThread('Create', EVE, postObject(S, F, postUrl, EVE)))
    await processServerInboxActivity(S, starter())
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', name: 'How do I export?', message_count: 1 })

    tables.threads = []
    tables.messages = tables.messages.filter((m) => m.channel_id !== F)
    tables.forum_settings.find((f) => f.channel_id === F)!.require_tag = true
    await processServerInboxActivity(S, starter())
    expect(posts()).toEqual([])
    expect(forumMessages()).toEqual([])
  })

  it('without a Create where a tag is required, it settles under the ChatThread its creator\'s instance serves', async () => {
    tables.forum_settings.find((f) => f.channel_id === F)!.require_tag = true
    threadFetch.mockImplementation(async () => new Response(JSON.stringify(
      { type: 'ChatThread', ...postObject(S, F, postUrl, EVE, { 'harmony:appliedTags': [TAG] }) },
    ), { status: 200 }))
    await processServerInboxActivity(S, starter())
    expect(threadFetch).toHaveBeenCalledWith(postUrl, expect.objectContaining({ timeoutMs: 5000 }))
    // Signed as this instance's actor, not as a member.
    expect(threadFetch.mock.calls[0][1]).not.toHaveProperty('signAs')
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', name: 'How do I export?', applied_tags: [TAG], created_by: 'eve' })
    expect(messagesOf(POST)).toHaveLength(1)
  })

  it('a ChatThread its creator\'s instance serves without the required tag refuses the post before its message is relayed', async () => {
    tables.forum_settings.find((f) => f.channel_id === F)!.require_tag = true
    threadFetch.mockImplementation(async () => new Response(JSON.stringify(
      { type: 'ChatThread', ...postObject(S, F, postUrl, EVE) },
    ), { status: 200 }))
    await processServerInboxActivity(S, starter())
    expect(posts()).toEqual([])
    expect(forumMessages()).toEqual([])
  })

  it('a ChatThread served naming another account of its instance settles the post under that account', async () => {
    tables.forum_settings.find((f) => f.channel_id === F)!.require_tag = true
    // eve's message is a reply in mod's post.
    grant('eve', F, ['VIEW_CHANNEL', 'SEND_MESSAGES', 'SEND_MESSAGES_IN_THREADS'])
    threadFetch.mockImplementation(async () => new Response(JSON.stringify(
      { type: 'ChatThread', ...postObject(S, F, postUrl, MOD, { 'harmony:appliedTags': [TAG] }) },
    ), { status: 200 }))
    await processServerInboxActivity(S, starter())
    expect(thread(POST)).toMatchObject({
      federation_status: 'synced', created_by: 'mod', name: 'How do I export?', applied_tags: [TAG], message_count: 1,
    })
  })

  it('a ChatThread served for an account of another instance, or none, leaves the post unsettled with no creator; its Create settles it', async () => {
    tables.forum_settings.find((f) => f.channel_id === F)!.require_tag = true
    threadFetch.mockImplementation(async () => new Response(JSON.stringify(
      { type: 'ChatThread', ...postObject(S, F, postUrl, HOSTU, { 'harmony:appliedTags': [TAG] }) },
    ), { status: 200 }))
    await processServerInboxActivity(S, starter())
    expect(thread(POST)).toMatchObject({ federation_status: 'stub', name: 'Where is the export button?', message_count: 1 })
    expect(thread(POST)!.created_by ?? null).toBeNull()
    expect(actorHeaders).toEqual([{ table: 'threads', actor: 'eve' }])
    expect(messagesOf(POST)).toHaveLength(1)

    const r = await handleThreadActivity(chatThread('Create', EVE, postObject(S, F, postUrl, EVE, { 'harmony:appliedTags': [TAG] })), { serverId: S })
    expect(r.success).toBe(true)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', name: 'How do I export?', applied_tags: [TAG] })
  })

  it('an unsettled post whose creator\'s Create lacks the required tag goes, with the Group\'s Delete', async () => {
    tables.forum_settings.find((f) => f.channel_id === F)!.require_tag = true
    await processServerInboxActivity(S, starter())
    expect(thread(POST)).toMatchObject({ federation_status: 'stub' })

    // An account of another instance names no thread of eve's instance.
    const other = await handleThreadActivity(chatThread('Create', TIA, postObject(S, F, postUrl, TIA)), { serverId: S })
    expect(other).toEqual({ success: false, error: 'Thread id is not on the signer host' })
    expect(thread(POST)).toMatchObject({ federation_status: 'stub' })

    const r = await handleThreadActivity(chatThread('Create', EVE, postObject(S, F, postUrl, EVE)), { serverId: S })
    expect(r).toEqual({ success: false, error: 'this forum requires a tag' })
    expect(thread(POST)).toBeUndefined()
  })

  it('without a ChatThread, it waits unsettled under no creator, named by its message\'s text as AutoMod judges its author\'s rename', async () => {
    await processServerInboxActivity(S, starter())
    expect(thread(POST)).toMatchObject({ federation_status: 'stub', name: 'Where is the export button?' })
    expect(thread(POST)!.created_by ?? null).toBeNull()
    expect(actorHeaders).toEqual([{ table: 'threads', actor: 'eve' }])
    expect(messagesOf(POST)).toHaveLength(1)

    // A forum that requires no tag waits the same: the sweep settles it from its id.
    threadFetch.mockImplementation(async () => new Response(JSON.stringify(
      { type: 'ChatThread', ...postObject(S, F, postUrl, EVE) },
    ), { status: 200 }))
    thread(POST)!.created_at = new Date(Date.now() - 2 * 60_000).toISOString()
    await sweepUnsettledPosts(fakeSupabase() as any)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve', name: 'How do I export?', message_count: 1 })
  })

  it('without a ChatThread for 24 hours, it goes in a forum that requires no tag too', async () => {
    await processServerInboxActivity(S, starter())
    thread(POST)!.created_at = new Date(Date.now() - UNSETTLED_POST_TTL_MS - 1000).toISOString()
    await sweepUnsettledPosts(fakeSupabase() as any)
    expect(thread(POST)).toBeUndefined()
  })

  it('the shared inbox settles it the same way', async () => {
    tables.forum_settings.find((f) => f.channel_id === F)!.require_tag = true
    threadFetch.mockImplementation(async () => new Response(JSON.stringify(
      { type: 'ChatThread', ...postObject(S, F, postUrl, EVE) },
    ), { status: 200 }))
    const refused = starter()
    await P.processChannelMessage(refused, refused.object)
    expect(posts()).toEqual([])
    expect(forumMessages()).toEqual([])
  })
})

describe('a post another member\'s reply opens on the host, before its own first message', () => {
  const postUrl = `https://peer.test/threads/${POST}`
  const create = (extra: Row = {}) => chatThread('Create', EVE, postObject(S, F, postUrl, EVE, { 'harmony:appliedTags': [TAG], ...extra }))
  const reply = (actor = DAN, words = 'Try the menu') => note(actor, S, F, words, { 'harmony:threadId': postUrl })
  const first = () => note(EVE, S, F, 'Where is the export button?', { 'harmony:threadId': postUrl })
  const requireTag = () => { tables.forum_settings.find((f) => f.channel_id === F)!.require_tag = true }
  const authors = () => messagesOf(POST).map((m) => m.user_id)
  beforeEach(() => grant('eve', F, ['VIEW_CHANNEL', 'SEND_MESSAGES', 'SEND_MESSAGES_IN_THREADS']))

  it('settles under the creator\'s waiting Create, found by the thread\'s id', async () => {
    await handleThreadActivity(received(create()), { serverId: S })
    await processServerInboxActivity(S, reply())
    expect(thread(POST)).toMatchObject({
      federation_status: 'synced', created_by: 'eve', name: 'How do I export?', applied_tags: [TAG], message_count: 1,
    })
    expect(notices(F)[0].metadata).toMatchObject({ thread_name: 'How do I export?', actor_id: 'eve' })

    await processServerInboxActivity(S, first())
    expect(authors()).toEqual(['dan', 'eve'])
    expect(thread(POST)).toMatchObject({ created_by: 'eve', message_count: 2 })
  })

  it('where a tag is required, settles under the ChatThread read from the instance of its id', async () => {
    requireTag()
    threadFetch.mockImplementation(async () => new Response(JSON.stringify(
      { type: 'ChatThread', ...postObject(S, F, postUrl, EVE, { 'harmony:appliedTags': [TAG] }) },
    ), { status: 200 }))
    await processServerInboxActivity(S, reply())
    expect(threadFetch).toHaveBeenCalledWith(postUrl, expect.anything())
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve', applied_tags: [TAG] })
  })

  it('with no ChatThread had, waits with no creator: the reply\'s author can neither delete nor own it', async () => {
    requireTag()
    await processServerInboxActivity(S, reply())
    expect(thread(POST)).toMatchObject({ federation_status: 'stub', name: 'Try the menu', message_count: 1 })
    expect(thread(POST)!.created_by ?? null).toBeNull()
    expect(notices(F)[0].metadata.actor_id).toBeUndefined()

    expect((await handleThreadActivity(chatThread('Delete', DAN, { id: postUrl }), { serverId: S })).success).toBe(false)
    expect(thread(POST)).toBeTruthy()

    expect((await handleThreadActivity(received(create()), { serverId: S })).success).toBe(true)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve', name: 'How do I export?', applied_tags: [TAG] })
    await processServerInboxActivity(S, first())
    expect(authors()).toEqual(['dan', 'eve'])
  })

  it('a reply from an account of another instance never settles a post under its author', async () => {
    await processServerInboxActivity(S, reply(TIA))
    expect(thread(POST)).toMatchObject({ federation_status: 'stub', message_count: 1 })
    expect(thread(POST)!.created_by ?? null).toBeNull()

    threadFetch.mockImplementation(async () => new Response(JSON.stringify(
      { type: 'ChatThread', ...postObject(S, F, postUrl, EVE, { 'harmony:appliedTags': [TAG] }) },
    ), { status: 200 }))
    thread(POST)!.created_at = new Date(Date.now() - 2 * 60_000).toISOString()
    await sweepUnsettledPosts(fakeSupabase() as any)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve', name: 'How do I export?' })
  })

  it('a failed read or write while it settles refuses nothing: the post waits with its message', async () => {
    requireTag()
    failing.add('held_chat_thread_creates')
    received(create())
    await processServerInboxActivity(S, first())
    expect(thread(POST)).toMatchObject({ federation_status: 'stub', message_count: 1 })
    expect(messagesOf(POST)).toHaveLength(1)

    failing = new Set(['threads:update'])
    expect((await handleThreadActivity(create(), { serverId: S, keepRefusedPost: true }))).toMatchObject({ success: false, temporary: true })
    failing.clear()
    thread(POST)!.created_at = new Date(Date.now() - 2 * 60_000).toISOString()
    await sweepUnsettledPosts(fakeSupabase() as any)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve', applied_tags: [TAG] })
  })

  it('a creator\'s permission that cannot be read is no refusal either', async () => {
    received(create())
    failing.add('has_permission:eve')
    await processServerInboxActivity(S, reply())
    expect(thread(POST)).toMatchObject({ federation_status: 'stub', message_count: 1 })
    expect(authors()).toEqual(['dan'])
    failing.clear()
    thread(POST)!.created_at = new Date(Date.now() - 2 * 60_000).toISOString()
    await sweepUnsettledPosts(fakeSupabase() as any)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve' })
  })

  it('a reply arriving first from a member holding Send Messages in Threads alone is taken under the post read from its id', async () => {
    grant('dan', F, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'])
    requireTag()
    threadFetch.mockImplementation(async () => new Response(JSON.stringify(
      { type: 'ChatThread', ...postObject(S, F, postUrl, EVE, { 'harmony:appliedTags': [TAG] }) },
    ), { status: 200 }))
    await processServerInboxActivity(S, reply())
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve', message_count: 1 })
    expect(messagesOf(POST).filter((m) => m.is_deleted !== true).map((m) => m.user_id)).toEqual(['dan'])
  })

  it('with no ChatThread had, a member without Send Messages opens nothing: the message would open the post as its creator\'s', async () => {
    grant('dan', F, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'])
    const fresh = `https://peer.test/threads/00000000-0000-4000-8000-0000000000e9`
    await processServerInboxActivity(S, note(DAN, S, F, 'never settles', { 'harmony:threadId': fresh }))
    expect(thread('00000000-0000-4000-8000-0000000000e9')).toBeUndefined()
    expect(tables.threads).toEqual([])
    expect(tables.messages.filter((m) => m.channel_id === F)).toEqual([])
    expect(threadFetch).toHaveBeenCalledWith(fresh, expect.anything())
  })

  it('a post its instance answers 410 for opens nothing from a member without Send Messages', async () => {
    grant('dan', F, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'])
    threadFetch.mockImplementation(async () => new Response('', { status: 410 }))
    await processServerInboxActivity(S, reply())
    expect(thread(POST)).toBeUndefined()
    expect(tables.messages.filter((m) => m.channel_id === F)).toEqual([])
  })

  it('a reply arriving first from a member holding Send Messages in Threads alone is kept nowhere when the read fails; delivered again once the post settled, it is taken', async () => {
    grant('dan', F, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'])
    requireTag()
    readers[F] = [{ instance: 'third.test', member_count: 1, member_ap_ids: [TIA], shared_inbox: 'https://third.test/inbox' }]
    const failures: Array<() => Promise<Response>> = [
      async () => new Response('', { status: 503 }),
      async () => new Response('', { status: 500 }),
      async () => new Response('', { status: 403 }),
      async () => new Response('', { status: 429 }),
      async () => { throw new Error('safeFetch: timeout after 5000ms') },
    ]
    const again = reply()
    for (const failure of failures) {
      threadFetch.mockImplementation(failure)
      await expect(processServerInboxActivity(S, again)).rejects.toMatchObject({ statusCode: 503 })
      // No row at any time: an insert notifies the people it mentions, and bots read it.
      expect(everStored).toEqual([])
    }
    await relaysSettled()
    expect(DeliveryQueue.enqueue).not.toHaveBeenCalled()

    // The post's Create waits for a message; the reply, delivered again, opens it.
    expect((await handleThreadActivity(received(create()), { serverId: S })).pending).toBe(true)
    await processServerInboxActivity(S, again)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve', message_count: 1 })
    expect(authors()).toEqual(['dan'])
    await relaysSettled()
    expect(DeliveryQueue.enqueue).toHaveBeenCalled()
  })

  it('a 200 with any other document is no post: the reply of a member without Send Messages opens nothing, for good', async () => {
    grant('dan', F, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'])
    for (const body of ['{"type":"Note"}', '<!doctype html><title>Peer</title>', JSON.stringify({ type: 'ChatThread', ...postObject(S, F, postUrl, TIA) })]) {
      threadFetch.mockImplementation(async () => new Response(body, { status: 200 }))
      await processServerInboxActivity(S, reply())
      expect(everStored).toEqual([])
    }
    // A member who may open posts waits with it, as after a 404.
    await processServerInboxActivity(S, first())
    expect(thread(POST)).toMatchObject({ federation_status: 'stub', message_count: 1 })
  })

  it('one member without Send Messages after another: a post held here that no member with it wrote in is not read again, and takes neither', async () => {
    grant('dan', F, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'])
    grant('tia', F, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'])
    tables.threads.push({ id: POST, channel_id: F, ap_id: postUrl, federation_status: 'stub', created_by: null, message_count: 0 })
    for (const actor of [DAN, TIA]) {
      await expect(processServerInboxActivity(S, reply(actor))).rejects.toMatchObject({ statusCode: 503 })
    }
    expect(everStored).toEqual([])
    expect(threadFetch).not.toHaveBeenCalled()
  })

  it('a reply whose post another reply is opening at that moment is taken back and delivered again', async () => {
    grant('dan', F, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'])
    threadFetch.mockImplementation(async () => new Response(JSON.stringify({ type: 'ChatThread', ...postObject(S, F, postUrl, EVE) }), { status: 200 }))
    const raced = reply()
    beforeThreadInsert = () => {
      tables.threads.push({ id: POST, channel_id: F, ap_id: postUrl, federation_status: 'stub', created_by: null, message_count: 0 })
    }
    await expect(processServerInboxActivity(S, raced)).rejects.toMatchObject({ statusCode: 503 })
    expect(messagesOf(POST)).toEqual([])

    await processServerInboxActivity(S, raced)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve', message_count: 1 })
    expect(authors()).toEqual(['dan'])
  })

  it('a post that can be read is read once, also for a member without Send Messages', async () => {
    grant('dan', F, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'])
    threadFetch.mockImplementation(async () => new Response(JSON.stringify({ type: 'ChatThread', ...postObject(S, F, postUrl, EVE) }), { status: 200 }))
    await processServerInboxActivity(S, reply())
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve', message_count: 1 })
    expect(threadFetch).toHaveBeenCalledTimes(1)
  })

  it('a post a member with Send Messages wrote in waits with every reply when the read fails', async () => {
    grant('dan', F, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'])
    threadFetch.mockImplementation(async () => new Response('', { status: 503 }))
    await processServerInboxActivity(S, first())
    await processServerInboxActivity(S, reply())
    expect(thread(POST)).toMatchObject({ federation_status: 'stub', message_count: 2 })
    expect(authors()).toEqual(['eve', 'dan'])
  })

  it('the shared inbox keeps no such reply either', async () => {
    grant('dan', F, ['VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'])
    threadFetch.mockImplementation(async () => new Response('', { status: 503 }))
    const refused = reply()
    await expect(P.processChannelMessage(refused, refused.object)).rejects.toMatchObject({ statusCode: 503 })
    expect(everStored).toEqual([])
  })

  it('a member holding neither Send Messages nor Send Messages in Threads opens nothing', async () => {
    grant('dan', F, ['VIEW_CHANNEL'])
    await processServerInboxActivity(S, reply())
    expect(thread(POST)).toBeUndefined()
  })

  it('once the post settles, a message its author could not send there as creator or replier goes', async () => {
    grant('dan', F, ['VIEW_CHANNEL', 'SEND_MESSAGES'])
    grant('eve', F, ['VIEW_CHANNEL', 'SEND_MESSAGES'])
    requireTag()
    await processServerInboxActivity(S, reply())
    // The creator's first message reaches the post before its Create: its role is not known yet.
    await processServerInboxActivity(S, first())
    expect(messagesOf(POST)).toHaveLength(2)
    expect((await handleThreadActivity(received(create()), { serverId: S })).success).toBe(true)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve' })
    // dan's reply needs Send Messages in Threads; eve's first message Send Messages.
    expect(messagesOf(POST).filter((m) => m.is_deleted !== true).map((m) => m.user_id)).toEqual(['eve'])
    expect(messagesOf(POST).find((m) => m.user_id === 'dan')).toMatchObject({ is_deleted: true })
  })

  it('a reply its post\'s waiting Create settles at once goes unrelayed when its author could not send it there', async () => {
    grant('dan', F, ['VIEW_CHANNEL', 'SEND_MESSAGES'])
    await handleThreadActivity(received(create()), { serverId: S })
    await processServerInboxActivity(S, reply())
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve', message_count: 0 })
    expect(messagesOf(POST)).toEqual([])
    expect(tables.messages.some((m) => text(m.content) === 'Try the menu')).toBe(false)
  })

  it('the creator\'s first message after others\' replies needs Send Messages alone; its next one Send Messages in Threads', async () => {
    grant('eve', F, ['VIEW_CHANNEL', 'SEND_MESSAGES'])
    await handleThreadActivity(received(create()), { serverId: S })
    await processServerInboxActivity(S, reply())
    await processServerInboxActivity(S, first())
    expect(authors()).toEqual(['dan', 'eve'])
    await processServerInboxActivity(S, note(EVE, S, F, 'and another', { 'harmony:threadId': postUrl }))
    expect(authors()).toEqual(['dan', 'eve'])
  })

  it('a read of the post takes at most 5 seconds, its body included', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      threadFetch.mockImplementation(async (_url: string, opts: any) => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"type":"ChatThread",'))
          opts?.signal?.addEventListener('abort', () => controller.error(opts.signal.reason))
        },
      }), { status: 200 }))
      const read = readPost(S, postUrl)
      await vi.advanceTimersByTimeAsync(5000)
      expect(await read).toBe('unread')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('a ChatThread settles or claims a stub only for the channel it names under the stub\'s server', () => {
  // third.test hosts its own server, whose text channel #help holds tia's thread X.
  const T = '00000000-0000-4000-8000-0000000000a9'
  const H = '00000000-0000-4000-8000-0000000000c9'
  const X = '00000000-0000-4000-8000-0000000000e7'
  const xUrl = `https://third.test/threads/${X}`
  const tiaThread = (extra: Row = {}) => ({
    type: 'ChatThread', id: xUrl, name: 'Tia\'s own thread', attributedTo: TIA,
    context: `https://third.test/servers/${T}/channels/${H}`, inReplyTo: `https://third.test/messages/${uuid()}`,
    'harmony:serverId': T, 'harmony:channelId': H, 'harmony:channelName': 'help', ...extra,
  })
  const serve = (doc: Row) => threadFetch.mockImplementation(async () => new Response(JSON.stringify(doc), { status: 200 }))
  const dansNote = () => note(DAN, S, F, 'Dan writes here', { 'harmony:threadId': xUrl })

  it('a thread of another server whose channel shares the forum\'s name settles nothing, and is credited to no one', async () => {
    serve(tiaThread())
    await processServerInboxActivity(S, dansNote())
    expect(thread(X)).toBeUndefined()
    expect(tables.threads.filter((t) => t.created_by === 'tia')).toEqual([])
    expect(tables.messages.filter((m) => m.channel_id === F)).toEqual([])
    expect(notices(F)).toEqual([])
  })

  it('nor does one naming the forum by harmony:channelId under another server', async () => {
    serve(tiaThread({ 'harmony:channelId': F }))
    await processServerInboxActivity(S, dansNote())
    expect(thread(X)).toBeUndefined()
    expect(tables.messages.filter((m) => m.channel_id === F)).toEqual([])
  })

  it('a member\'s post in the forum, named by its context under the server\'s Group, settles under that member', async () => {
    serve(tiaThread({ context: `${GROUP_S}/channels/${F}`, 'harmony:serverId': S, 'harmony:channelId': F, 'harmony:standalone': true }))
    await processServerInboxActivity(S, dansNote())
    expect(thread(X)).toMatchObject({ federation_status: 'synced', created_by: 'tia', message_count: 1 })
  })

  it('by harmony:channelId beside the server\'s id, with a context elsewhere', async () => {
    serve(tiaThread({ context: `https://third.test/servers/${S}/channels/${F}`, 'harmony:serverId': S, 'harmony:channelId': F }))
    await processServerInboxActivity(S, dansNote())
    expect(thread(X)).toMatchObject({ federation_status: 'synced', created_by: 'tia' })
  })

  it('a context under the server\'s Group naming another of its channels claims no stub', async () => {
    serve(tiaThread({ context: `${GROUP_S}/channels/${C}`, 'harmony:serverId': S, 'harmony:channelId': F }))
    await processServerInboxActivity(S, dansNote())
    expect(thread(X)).toBeUndefined()
  })

  it('on a copy, the Group\'s ChatThread naming the stub\'s channel by name alone claims nothing', async () => {
    const url = `https://remote.test/threads/${THREAD}`
    tables.threads.push({ id: THREAD, channel_id: CR, parent_message_id: 'p', name: 'Thread', created_by: 'hostu', ap_id: url, federation_status: 'stub' })
    const r = await handleThreadActivity(chatThread('Create', GROUP_R, {
      id: url, name: 'Renamed', attributedTo: HOSTU, context: `https://elsewhere.test/servers/${R}/channels/${CR}`,
      'harmony:serverId': 'x', 'harmony:channelName': 'mirror',
    }))
    expect(r.success).toBe(false)
    expect(thread(THREAD)).toMatchObject({ federation_status: 'stub', name: 'Thread' })
    const ok = await handleThreadActivity(chatThread('Create', GROUP_R, { id: url, name: 'Renamed', attributedTo: HOSTU, context: `${GROUP_R}/channels/${CR}` }))
    expect(ok.success).toBe(true)
    expect(thread(THREAD)).toMatchObject({ federation_status: 'synced', name: 'Renamed' })
  })
})

describe('unsettled posts of forums hosted here, swept', () => {
  const postUrl = `https://peer.test/threads/${POST}`
  const MINUTE = 60_000
  const unsettled = (ageMs: number) => {
    tables.forum_settings.find((f) => f.channel_id === F)!.require_tag = true
    tables.threads.push({
      id: POST, channel_id: F, parent_message_id: 'n1', name: 'Where is the export button?', created_by: 'eve',
      ap_id: postUrl, federation_status: 'stub', message_count: 1, created_at: new Date(Date.now() - ageMs).toISOString(),
    })
    // A copy's stub and a text channel's stub are not the sweep's.
    tables.threads.push(
      { id: THREAD, channel_id: FR, ap_id: `https://remote.test/threads/${THREAD}`, federation_status: 'stub', message_count: 1, created_at: new Date(0).toISOString() },
      { id: M1, channel_id: C, ap_id: `https://peer.test/threads/${M1}`, created_by: 'eve', federation_status: 'stub', message_count: 1, created_at: new Date(0).toISOString() },
    )
  }
  const serve = (extra: Row) => threadFetch.mockImplementation(async () => new Response(JSON.stringify(
    { type: 'ChatThread', ...postObject(S, F, postUrl, EVE, extra) },
  ), { status: 200 }))

  it('reads the post from its creator\'s instance and settles it', async () => {
    unsettled(2 * MINUTE)
    serve({ 'harmony:appliedTags': [TAG] })
    await sweepUnsettledPosts(fakeSupabase() as any)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', applied_tags: [TAG] })
    expect(threadFetch).toHaveBeenCalledTimes(1)
    expect(thread(THREAD)).toMatchObject({ federation_status: 'stub' })
    expect(thread(M1)).toMatchObject({ federation_status: 'stub' })
  })

  it('removes it when that ChatThread is refused', async () => {
    unsettled(2 * MINUTE)
    serve({})
    await sweepUnsettledPosts(fakeSupabase() as any)
    expect(thread(POST)).toBeUndefined()
  })

  it('reads it each pass for its first 10 minutes, then once per half hour, and removes it after 24 hours unsettled', async () => {
    unsettled(3 * MINUTE)
    const now = Date.now()
    await sweepUnsettledPosts(fakeSupabase() as any, now)
    await sweepUnsettledPosts(fakeSupabase() as any, now + MINUTE)
    expect(threadFetch).toHaveBeenCalledTimes(2)
    await sweepUnsettledPosts(fakeSupabase() as any, now + 8 * MINUTE)
    await sweepUnsettledPosts(fakeSupabase() as any, now + 30 * MINUTE)
    expect(threadFetch).toHaveBeenCalledTimes(2)
    await sweepUnsettledPosts(fakeSupabase() as any, now + 31 * MINUTE)
    await sweepUnsettledPosts(fakeSupabase() as any, now + 40 * MINUTE)
    expect(threadFetch).toHaveBeenCalledTimes(3)
    expect(thread(POST)).toMatchObject({ federation_status: 'stub' })
    await sweepUnsettledPosts(fakeSupabase() as any, now + UNSETTLED_POST_TTL_MS)
    expect(thread(POST)).toBeUndefined()
    expect(thread(THREAD)).toBeTruthy()
    expect(thread(M1)).toBeTruthy()
  })

  it('a post first read past its first 10 minutes is read at once', async () => {
    unsettled(45 * MINUTE)
    await sweepUnsettledPosts(fakeSupabase() as any)
    expect(threadFetch).toHaveBeenCalledTimes(1)
  })

  it('each pass resumes after the last post the previous one read, so no post waits behind 20 older ones', async () => {
    tables.forum_settings.find((f) => f.channel_id === F)!.require_tag = true
    const base = Date.now() - 5 * MINUTE
    const ids = Array.from({ length: 25 }, (_, i) => `00000000-0000-4000-8000-00000000${String(100 + i).padStart(4, '0')}`)
    ids.forEach((id, i) => tables.threads.push({
      id, channel_id: F, parent_message_id: null, name: 'waits', created_by: null, ap_id: `https://peer.test/threads/${id}`,
      federation_status: 'stub', message_count: 1, created_at: new Date(base + i * 1000).toISOString(),
    }))
    const read = () => threadFetch.mock.calls.map((c: unknown[]) => String(c[0]).split('/').pop())
    const now = Date.now()
    await sweepUnsettledPosts(fakeSupabase() as any, now)
    expect(read()).toEqual(ids.slice(0, 20))
    threadFetch.mockClear()
    await sweepUnsettledPosts(fakeSupabase() as any, now + 1000)
    expect(read()).toEqual(ids.slice(20))
    threadFetch.mockClear()
    await sweepUnsettledPosts(fakeSupabase() as any, now + 2000)
    expect(read()).toEqual(ids.slice(0, 20))
  })

  it('a read that fails removes nothing', async () => {
    unsettled(2 * MINUTE)
    failing.add('held_chat_thread_creates')
    await sweepUnsettledPosts(fakeSupabase() as any)
    expect(thread(POST)).toMatchObject({ federation_status: 'stub' })
    failing.clear()
    received(chatThread('Create', EVE, postObject(S, F, postUrl, EVE, { 'harmony:appliedTags': [TAG] })))
    await sweepUnsettledPosts(fakeSupabase() as any, Date.now() + 60_000)
    expect(thread(POST)).toMatchObject({ federation_status: 'synced', created_by: 'eve', applied_tags: [TAG] })
  })
})

describe('stubs a Group names under another host', () => {
  const named = `https://remote.test/threads/${POST}`
  const real = `https://third.test/threads/${POST}`
  const stub = (extra: Row = {}) => ({
    id: POST, channel_id: FR, parent_message_id: 'n1', name: 'a reply', created_by: 'hostu', ap_id: named,
    federation_status: 'stub', message_count: 1, ...extra,
  })

  it('a stub stored while the Group\'s Create was inserting is claimed by it', async () => {
    beforeThreadInsert = () => { tables.threads.push(stub()) }
    const r = await handleThreadActivity(chatThread('Create', GROUP_R, postObject(R, FR, real, STRAY, { name: 'Dark mode' })))
    expect(r.success).toBe(true)
    expect(thread(POST)).toMatchObject({ ap_id: real, federation_status: 'synced', created_by: 'stray', name: 'Dark mode' })
  })

  it('the Group\'s Delete of the thread removes the stub', async () => {
    tables.threads.push(stub())
    tables.messages.push({ id: 'r1', channel_id: FR, thread_id: POST, user_id: 'hostu', content: [], metadata: {} })
    const r = await handleThreadActivity(chatThread('Delete', GROUP_R, { id: real }))
    expect(r.success).toBe(true)
    expect(thread(POST)).toBeUndefined()
  })
})

describe('a creator\'s tag change a moderated tag refuses', () => {
  it('changes no tag, as forum_post_tags_checked', async () => {
    const url = `https://peer.test/threads/${POST}`
    tables.threads.push({
      id: POST, channel_id: F, parent_message_id: 'n1', name: 'eve asks', created_by: 'eve', ap_id: url,
      federation_status: 'synced', applied_tags: [TAG], pinned: false, locked: false,
    })
    tables.forum_settings.find((f) => f.channel_id === F)!.require_tag = true
    const r = await handleThreadActivity(chatThread('Update', EVE, { id: url, name: 'eve asks again', 'harmony:appliedTags': [MOD_TAG] }), { serverId: S })
    expect(r.success).toBe(true)
    expect(thread(POST)).toMatchObject({ name: 'eve asks again', applied_tags: [TAG] })
  })
})

describe('a creator\'s Delete of a thread hosted here', () => {
  const url = `https://peer.test/threads/${THREAD}`
  const seed = (extra: Row = {}) => {
    tables.threads.push({
      id: THREAD, channel_id: C, parent_message_id: M1, name: 't', created_by: 'eve', ap_id: url, federation_status: 'synced',
      locked: false, ...extra,
    })
    tables.messages.push({ id: 'own1', channel_id: C, thread_id: THREAD, user_id: 'eve', content: [], metadata: {} })
  }
  const deleteAs = (actor: string) => handleThreadActivity(chatThread('Delete', actor, { id: url }), { serverId: S })

  it('removes a thread holding its creator\'s messages alone', async () => {
    seed()
    expect((await deleteAs(EVE)).success).toBe(true)
    expect(thread(THREAD)).toBeUndefined()
  })

  it('is refused for a thread holding another member\'s reply, as threads_delete_authorized', async () => {
    seed()
    tables.messages.push({ id: 'other1', channel_id: C, thread_id: THREAD, user_id: 'mod', content: [], metadata: {} })
    expect(await deleteAs(EVE)).toMatchObject({ success: false })
    expect(thread(THREAD)).toBeTruthy()
  })

  it('and for one holding a bot\'s message, or locked; a notice is no one\'s', async () => {
    seed()
    tables.messages.push({ id: 'notice1', channel_id: C, thread_id: THREAD, is_system: true, content: [], metadata: {} })
    tables.messages.push({ id: 'bot1', channel_id: C, thread_id: THREAD, user_id: null, content: [], metadata: {} })
    expect((await deleteAs(EVE)).success).toBe(false)
    tables.messages = tables.messages.filter((m) => m.id !== 'bot1')
    thread(THREAD)!.locked = true
    expect((await deleteAs(EVE)).success).toBe(false)
    thread(THREAD)!.locked = false
    expect((await deleteAs(EVE)).success).toBe(true)
  })

  it('a creator holding MANAGE_THREADS deletes it with others\' replies, locked or not', async () => {
    seed({ created_by: 'mod', locked: true })
    tables.messages.push({ id: 'other1', channel_id: C, thread_id: THREAD, user_id: 'eve', content: [], metadata: {} })
    expect((await deleteAs(MOD)).success).toBe(true)
    expect(thread(THREAD)).toBeUndefined()
  })
})

describe('a thread Delete on a copy', () => {
  const url = `https://remote.test/threads/${THREAD}`
  const seed = () => {
    tables.threads.push({ id: THREAD, channel_id: CR, parent_message_id: 'p', name: 't', created_by: 'hostu', ap_id: url, federation_status: 'synced' })
    tables.messages.push({ id: 'r1', channel_id: CR, thread_id: THREAD, user_id: 'hostu', content: [], metadata: {} })
  }

  it('keeps the messages in the channel when the Delete carries no harmony:withMessages (before 1.9.10), as the host does', async () => {
    seed()
    expect((await handleThreadActivity(chatThread('Delete', GROUP_R, { id: url }))).success).toBe(true)
    expect(thread(THREAD)).toBeUndefined()
    expect(tables.messages.find((m) => m.id === 'r1')).toMatchObject({ thread_id: null })
  })

  it('leaves them to the thread when the Delete carries harmony:withMessages', async () => {
    seed()
    expect((await handleThreadActivity(chatThread('Delete', GROUP_R, { id: url, 'harmony:withMessages': true }))).success).toBe(true)
    expect(thread(THREAD)).toBeUndefined()
    expect(tables.messages.find((m) => m.id === 'r1')).toMatchObject({ thread_id: THREAD })
  })

  it('keeps them in the channel when the Delete carries harmony:withMessages false', async () => {
    seed()
    expect((await handleThreadActivity(chatThread('Delete', GROUP_R, { id: url, 'harmony:withMessages': false }))).success).toBe(true)
    expect(thread(THREAD)).toBeUndefined()
    expect(tables.messages.find((m) => m.id === 'r1')).toMatchObject({ thread_id: null })
  })

  it('the host\'s thread Delete says whether its messages went with it', async () => {
    const activity = createThreadDeleteActivity(`https://harmony.test/threads/${THREAD}`, `${GROUP_S}/channels/${C}`, GROUP_S, S, C)
    expect(activity.object).toMatchObject({ type: 'ChatThread', 'harmony:withMessages': true })
    expect(JSON.stringify(activity['@context'])).toContain('"withMessages":"harmony:withMessages"')

    readers[C] = [{ instance: 'peer.test', member_ap_ids: [EVE], member_count: 1, shared_inbox: 'https://peer.test/inbox' }]
    const job = { type: 'delete' as const, thread_id: THREAD, ap_id: null, channel_id: C, server_id: S }
    await handleThreadJob({ ...job, keeps_messages: false })
    await handleThreadJob({ ...job, keeps_messages: true })
    // Queued before 1.9.10, whose host kept a deleted thread's messages.
    await handleThreadJob(job)
    const sent = vi.mocked(DeliveryQueue.enqueue).mock.calls.map((c) => (c[0] as any).object?.['harmony:withMessages'])
    expect(sent).toEqual([true, false, false])
  })

  it('an instance before 1.9.10 receives the Group\'s Delete of each message the thread took, then the ChatThread\'s, paced; a newer one the marker alone, at once', async () => {
    readers[C] = [
      { instance: 'peer.test', member_ap_ids: [EVE], member_count: 1, shared_inbox: 'https://peer.test/inbox' },
      { instance: 'new.test', member_ap_ids: ['https://new.test/users/nia'], member_count: 1, shared_inbox: 'https://new.test/inbox' },
    ]
    const checked = NOW()
    tables.federated_instances.push(
      { domain: 'peer.test', software: 'harmony', version: '1.9.9', metadata: { software_source: 'nodeinfo', nodeinfo_read_at: checked, software_checked_at: checked } },
      { domain: 'new.test', software: 'harmony', version: '1.9.10', metadata: { software_source: 'nodeinfo', nodeinfo_read_at: checked, software_checked_at: checked } },
    )
    tables.federation_deleted_thread_messages.push({
      thread_id: THREAD, created_at: NOW(),
      messages: [{ id: 'aaaaaaaa-0000-4000-8000-000000000001', ap_id: null }, { id: 'aaaaaaaa-0000-4000-8000-000000000002', ap_id: 'https://peer.test/messages/x2' }],
    })
    await handleThreadJob({ type: 'delete', thread_id: THREAD, ap_id: null, channel_id: C, server_id: S, keeps_messages: false })
    const sent = vi.mocked(DeliveryQueue.enqueue).mock.calls.map((c) => [c[1], (c[0] as any).actor, typeof (c[0] as any).object === 'string'
      ? (c[0] as any).object : `${(c[0] as any).object?.type}:${(c[0] as any).object?.['harmony:withMessages']}`])
    expect(sent).toEqual([
      ['https://new.test/inbox', GROUP_S, 'ChatThread:true'],
    ])
    const paced = vi.mocked(DeliveryQueue.pace).mock.calls.map((c) => [c[1], c[2], (c[0] as any[]).map((a) => [a.actor,
      typeof a.object === 'string' ? a.object : `${a.object?.type}:${a.object?.['harmony:withMessages']}`])])
    expect(paced).toEqual([
      ['https://peer.test/inbox', { serverId: S }, [
        [GROUP_S, 'https://harmony.test/messages/aaaaaaaa-0000-4000-8000-000000000001'],
        [GROUP_S, 'https://peer.test/messages/x2'],
        [GROUP_S, 'ChatThread:true'],
      ]],
    ])
    expect(tables.federation_deleted_thread_messages).toEqual([])
  })

  it('a thread whose messages stayed sends no Delete of them', async () => {
    readers[C] = [{ instance: 'peer.test', member_ap_ids: [EVE], member_count: 1, shared_inbox: 'https://peer.test/inbox' }]
    tables.federation_deleted_thread_messages.push({ thread_id: THREAD, created_at: NOW(), messages: [{ id: 'aaaaaaaa-0000-4000-8000-000000000001' }] })
    await handleThreadJob({ type: 'delete', thread_id: THREAD, ap_id: null, channel_id: C, server_id: S, keeps_messages: true })
    expect(vi.mocked(DeliveryQueue.enqueue).mock.calls.map((c) => typeof (c[0] as any).object)).toEqual(['object'])
  })

  it('a copy keeps a thread whose messages could not be moved to the channel, with its messages', async () => {
    seed()
    failing.add('messages:update')
    const r = await handleThreadActivity(chatThread('Delete', GROUP_R, { id: url }))
    expect(r).toMatchObject({ success: false, temporary: true })
    expect(thread(THREAD)).toBeTruthy()
    expect(tables.messages.find((m) => m.id === 'r1')).toMatchObject({ thread_id: THREAD })
  })
})
