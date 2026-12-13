import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Threads and forum posts across instances: a message that arrives before its thread, what a
// remote actor may change of a thread, who signs what leaves, and what a remote ChatThread may
// say of its last message (ThreadActivityHandler, threadStubs, queue/handlers/threadHandler).
//
// The store below runs the three rules of the schema these paths meet:
//   refuse_forum_top_level_message   a forum takes no message outside a post (20261203100002)
//   thread_message_handler           a thread counts its messages and takes the newest one's time
//   automod_message_guard            a blocked message is dropped: the insert returns no row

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
let tables: Record<string, Row[]> = {}
let grants: Record<string, Set<string>> = {}
let readers: Record<string, Row[]> = {}
// Every row an insert stored, as stored: a row removed since is still here.
let everStored: string[] = []
let seq = 0
// x-harmony-actor of each write: the profile automod_thread_name_guard judges a rename by.
let actorHeaders: Array<{ table: string; actor: string }> = []

const AUTOMOD_BLOCKS = 'buy cheap pills'
const FORUM = 15

const uuid = () => `00000000-0000-4000-9000-${String(++seq).padStart(12, '0')}`
const read = (row: Row, col: string) => col.split(/->>?/).reduce((value: any, key) => value?.[key], row)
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
function stored(table: string, row: Row): { row?: Row; error?: Row; dropped?: boolean } {
  const rows = (tables[table] ??= [])
  const next: Row = { id: uuid(), created_at: new Date().toISOString(), ...row }
  if (rows.some((r) => r.id === next.id)) return { error: { code: '23505', message: `duplicate key ${next.id}` } }
  if (table === 'threads' && next.ap_id && rows.some((r) => r.ap_id === next.ap_id)) {
    return { error: { code: '23505', message: `duplicate ap_id ${next.ap_id}` } }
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
      let order: { col: string; ascending: boolean } | null = null

      const run = (): Row[] => {
        const rows = tables[table] ?? []
        const matched = rows.filter((row) => filters.every((f) => f(row)))
        if (op === 'delete') tables[table] = rows.filter((row) => !matched.includes(row))
        if (op === 'update') matched.forEach((row) => Object.assign(row, patch))
        const sorted = order
          ? [...matched].sort((a, b) => (read(a, order!.col) < read(b, order!.col) ? -1 : 1) * (order!.ascending ? 1 : -1))
          : matched
        return sorted.map((row) => embed(table, cols, row))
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
          const result = stored(table, row)
          const one = { data: result.row ?? null, error: result.error ?? (result.dropped ? { message: 'no rows' } : null) }
          const many = { data: result.row ? [result.row] : [], error: result.error ?? null }
          return {
            select: () => ({
              single: () => Promise.resolve(one),
              maybeSingle: () => Promise.resolve({ data: result.row ?? null, error: result.error ?? null }),
              then: (resolve: any) => resolve(many),
            }),
            then: (resolve: any) => resolve({ data: null, error: result.error ?? null }),
          }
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
        in(col: string, vals: any[]) { filters.push((row) => vals.includes(read(row, col))); return builder },
        order(col: string, opts?: { ascending?: boolean }) { order = { col, ascending: opts?.ascending !== false }; return builder },
        limit() { return builder },
        overrideTypes() { return builder },
        maybeSingle() { return Promise.resolve({ data: run()[0] ?? null, error: null }) },
        single() {
          const rows = run()
          return Promise.resolve(rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { message: 'no rows' } })
        },
        then(resolve: any) {
          const rows = run()
          return resolve(head ? { data: null, count: rows.length, error: null } : { data: rows, error: null })
        },
      }
      return builder
    },
  }
}

vi.mock('../config/supabase.js', () => ({ getSupabaseClient: () => fakeSupabase() }))

const { ActivityProcessor } = await import('../activitypub/ActivityProcessor.js')
const { processServerInboxActivity } = await import('../activitypub/ServerInboxHandler.js')
const { handleThreadActivity, threadToActivityPub } = await import('../activitypub/ThreadActivityHandler.js')
const { fetchStubThread, stubName } = await import('../activitypub/threadStubs.js')
const { handleThreadJob } = await import('../queue/handlers/threadHandler.js')
const { SignatureService } = await import('../activitypub/SignatureService.js')
const { ServerDiscoveryService } = await import('../services/ServerDiscoveryService.js')
const { DeliveryQueue } = await import('../activitypub/DeliveryQueue.js')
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
  grants = {}
  readers = {}
  everStored = []
  vi.mocked(DeliveryQueue.enqueue).mockReset()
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

  it('on the host, opens the post for a member holding SEND_MESSAGES alone, and the ChatThread names it', async () => {
    const peerUrl = `https://peer.test/threads/${POST}`
    await processServerInboxActivity(S, note(EVE, S, F, 'Where is the export button?', { 'harmony:threadId': peerUrl }))

    expect(topLevel(F)).toEqual([])
    expect(thread(POST)).toMatchObject({ channel_id: F, federation_status: 'stub', created_by: 'eve', message_count: 1 })

    const claimed = await handleThreadActivity(chatThread('Create', EVE, postObject(S, F, peerUrl, EVE, {
      'harmony:appliedTags': [TAG],
    })), { serverId: S })
    expect(claimed.success).toBe(true)
    expect(thread(POST)).toMatchObject({
      federation_status: 'synced', created_by: 'eve', name: 'How do I export?', applied_tags: [TAG], locked: false, pinned: false,
    })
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
    expect(thread(POST)).toMatchObject({ federation_status: 'stub', created_by: 'eve' })
    expect(thread(POST)!.pinned ?? false).toBe(false)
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
