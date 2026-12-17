import { describe, it, expect, vi, beforeEach } from 'vitest'

// The Delete of a thread hosted here to member instances (queue/handlers/threadHandler.ts): an
// instance on 1.9.10 or later gets the ChatThread's Delete at once; one before 1.9.10 gets the
// Delete of each message the thread took, then the ChatThread's, paced per inbox in
// federation_delivery_queue (DeliveryQueue.pace). Which instance is before 1.9.10 is its
// NodeInfo, read again once an hour old (instanceSoftware.ts harmonyHostsSince).

vi.mock('../config/index.js', () => ({
  default: { INSTANCE_DOMAIN: 'harmony.test' },
  config: { INSTANCE_DOMAIN: 'harmony.test' },
}))
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../services/PerformanceMonitor.js', () => ({ performanceMonitor: { recordMetric: vi.fn() } }))
vi.mock('../services/BlockedInstancesCache.js', () => ({ BlockedInstancesCache: { isBlocked: vi.fn(() => false) } }))
vi.mock('../services/FederationSwitches.js', () => ({ outboundAllows: vi.fn(async () => true) }))
vi.mock('../activitypub/ServerActor.js', () => ({ signAsServer: vi.fn(async () => ({ headers: {} })) }))
const signedApFetch = vi.hoisted(() => vi.fn())
vi.mock('../activitypub/SignatureService.js', () => ({
  SignatureService: { signedApFetch, signRequest: vi.fn(async () => ({ headers: {} })), verifyActorMatch: vi.fn(() => false) },
}))
const safeFetch = vi.hoisted(() => vi.fn())
vi.mock('../utils/ssrfProtection.js', () => ({ safeFetch, validateExternalUrl: vi.fn() }))

type Row = Record<string, any>
let tables: Record<string, Row[]> = {}
let readers: Row[] = []

const read = (row: Row, col: string) => col.split('.').reduce((v: any, k) => v?.[k], row)

// record_instance_nodeinfo (20261027700001) on federated_instances.
function recordNodeinfo(args: Row): string | null {
  const domain = String(args.p_domain).toLowerCase()
  let row = tables.federated_instances.find((r) => r.domain === domain)
  if (!row && args.p_create) tables.federated_instances.push(row = { domain, software: null, version: null, metadata: {} })
  if (!row) return null
  const now = new Date().toISOString()
  const software = args.p_software ?? null
  if (software) Object.assign(row, { software, version: args.p_version })
  row.metadata = {
    ...row.metadata,
    software_checked_at: now,
    ...(software ? { nodeinfo_read_at: now, software_source: 'nodeinfo' } : {}),
  }
  return row.software ?? null
}

function fakeSupabase() {
  return {
    rpc(fn: string, args: Row) {
      if (fn === 'federation_channel_recipients') return Promise.resolve({ data: readers, error: null })
      if (fn === 'record_instance_nodeinfo') return Promise.resolve({ data: recordNodeinfo(args), error: null })
      return Promise.resolve({ data: null, error: null })
    },
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = []
      const orders: Array<{ col: string; ascending: boolean }> = []
      let op: 'select' | 'delete' = 'select'
      let lim: number | null = null
      const run = () => {
        const rows = tables[table] ?? []
        const matched = rows.filter((r) => filters.every((f) => f(r)))
        if (op === 'delete') tables[table] = rows.filter((r) => !matched.includes(r))
        const sorted = [...matched].sort((a, b) => {
          for (const o of orders) {
            const x = read(a, o.col)
            const y = read(b, o.col)
            if (x !== y) return (x < y ? -1 : 1) * (o.ascending ? 1 : -1)
          }
          return 0
        })
        return lim === null ? sorted : sorted.slice(0, lim)
      }
      const builder: any = {
        select() { return builder },
        delete() { op = 'delete'; return builder },
        update() { return builder },
        insert(rows: Row | Row[]) {
          ;(tables[table] ??= []).push(...(Array.isArray(rows) ? rows : [rows]))
          return Promise.resolve({ data: null, error: null })
        },
        eq(col: string, val: any) { filters.push((r) => read(r, col) === val); return builder },
        in(col: string, vals: any[]) { filters.push((r) => vals.includes(read(r, col))); return builder },
        lt(col: string, val: any) { filters.push((r) => read(r, col) < val); return builder },
        order(col: string, opts?: { ascending?: boolean }) { orders.push({ col, ascending: opts?.ascending !== false }); return builder },
        limit(n: number) { lim = n; return builder },
        maybeSingle() { return Promise.resolve({ data: run()[0] ?? null, error: null }) },
        single() { return Promise.resolve({ data: run()[0] ?? null, error: null }) },
        then(resolve: any) { return resolve({ data: run(), error: null }) },
      }
      return builder
    },
  }
}
vi.mock('../config/supabase.js', () => ({ getSupabaseClient: () => fakeSupabase() }))

const { handleThreadJob } = await import('../queue/handlers/threadHandler.js')
const { forgetInstanceSoftware } = await import('../activitypub/instanceSoftware.js')

const S = '00000000-0000-4000-8000-0000000000a1'
const C = '00000000-0000-4000-8000-0000000000c1'
const THREAD = '00000000-0000-4000-8000-0000000000e1'
const GROUP = `https://harmony.test/servers/${S}`
const PEERS = ['one.test', 'two.test', 'three.test']

/** NodeInfo each peer answers; a peer named nowhere answers 404. */
let nodeinfo: Record<string, { name: string; version: string }> = {}
/** Every POST delivered: inbox and the object its Delete names. */
let posts: Array<{ inbox: string; object: string }> = []

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

beforeEach(() => {
  forgetInstanceSoftware()
  nodeinfo = {}
  posts = []
  readers = PEERS.map((instance) => ({
    instance, member_ap_ids: [`https://${instance}/users/m`], member_count: 1, shared_inbox: `https://${instance}/inbox`,
  }))
  tables = {
    servers: [{ id: S, federation_enabled: true, is_local_server: true }],
    channels: [{ id: C, server_id: S, ap_id: null }],
    federation_deleted_thread_messages: [],
    federated_instances: [],
    federation_delivery_queue: [],
    federation_endpoint_health: [],
    ap_actor_cache: [],
  }
  safeFetch.mockReset()
  safeFetch.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    const { host, pathname } = new URL(url)
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      posts.push({ inbox: url, object: typeof body.object === 'string' ? body.object : `${body.object?.type}` })
      return new Response('', { status: 202 })
    }
    if (pathname === '/.well-known/nodeinfo' && nodeinfo[host]) {
      return json({ links: [{ rel: 'http://nodeinfo.diaspora.software/ns/schema/2.1', href: `https://${host}/nodeinfo/2.1` }] })
    }
    return new Response('', { status: 404 })
  })
  signedApFetch.mockReset()
  signedApFetch.mockImplementation(async (url: string) => {
    const { host } = new URL(url)
    return nodeinfo[host] ? json({ software: nodeinfo[host] }) : new Response('', { status: 404 })
  })
})

const tookMessages = (n: number) => tables.federation_deleted_thread_messages.push({
  thread_id: THREAD, created_at: new Date().toISOString(),
  messages: Array.from({ length: n }, (_, i) => ({ id: `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`, ap_id: null })),
})
const deleteThread = () => handleThreadJob({ type: 'delete', thread_id: THREAD, ap_id: null, channel_id: C, server_id: S, keeps_messages: false })
const paced = (domain: string) => tables.federation_delivery_queue.filter((r) => r.target_domain === domain)
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString()

describe('a thread Delete to instances before 1.9.10', () => {
  it('sends nothing at once and queues the Delete of each message, then the ChatThread\'s, at most 30 a minute per inbox', async () => {
    tookMessages(1000)
    await deleteThread()

    expect(posts).toEqual([])
    for (const peer of PEERS) {
      const rows = [...paced(peer)].sort((a, b) => Date.parse(a.next_attempt_at) - Date.parse(b.next_attempt_at))
      expect(rows).toHaveLength(1001)
      for (const row of rows) {
        expect(row).toMatchObject({
          target_inbox_url: `https://${peer}/inbox`, sender_server_id: S, priority: 10, status: 'pending', attempts: 0,
          activity_data: { type: 'Delete', actor: GROUP },
        })
      }
      expect(new Set(rows.slice(0, 1000).map((r) => r.activity_data.object)).size).toBe(1000)
      expect(rows[1000].activity_data.object).toMatchObject({ type: 'ChatThread', 'harmony:withMessages': true })
      const due = rows.map((r) => Date.parse(r.next_attempt_at))
      expect(due[1000]).toBeGreaterThan(due[999])
      // No 31 of them fall due inside one minute.
      for (let i = 0; i + 30 < due.length; i++) expect(due[i + 30] - due[i]).toBeGreaterThanOrEqual(60_000)
    }
    expect(tables.federation_deleted_thread_messages).toEqual([])
  })

  it('an instance on 1.9.10 receives the ChatThread\'s Delete alone, at once', async () => {
    const now = new Date().toISOString()
    tables.federated_instances.push({
      domain: 'two.test', software: 'harmony', version: '1.9.10',
      metadata: { software_source: 'nodeinfo', nodeinfo_read_at: now, software_checked_at: now },
    })
    tookMessages(3)
    await deleteThread()
    expect(posts).toEqual([{ inbox: 'https://two.test/inbox', object: 'ChatThread' }])
    expect(paced('one.test')).toHaveLength(4)
    expect(paced('two.test')).toHaveLength(0)
    expect(paced('three.test')).toHaveLength(4)
  })

  it('a thread whose messages stayed leaves at once to every instance', async () => {
    tookMessages(3)
    await handleThreadJob({ type: 'delete', thread_id: THREAD, ap_id: null, channel_id: C, server_id: S, keeps_messages: true })
    expect(posts.map((p) => p.object)).toEqual(['ChatThread', 'ChatThread', 'ChatThread'])
    expect(tables.federation_delivery_queue).toEqual([])
  })
})

describe('the version of a Harmony instance, as the thread Delete reads it', () => {
  const recorded = (domain: string, version: string, at: string, checkedAt = at) => tables.federated_instances.push({
    domain, software: 'harmony', version,
    metadata: { software_source: 'nodeinfo', nodeinfo_read_at: at, software_checked_at: checkedAt },
  })

  it('is read again from NodeInfo once its last read is an hour old: a rollback to 1.9.9 is seen', async () => {
    for (const p of PEERS) recorded(p, '1.9.10', hoursAgo(2))
    nodeinfo = { 'one.test': { name: 'harmony', version: '1.9.9' }, 'two.test': { name: 'harmony', version: '1.9.10' } }
    tookMessages(2)
    await deleteThread()
    expect(tables.federated_instances.find((r) => r.domain === 'one.test')?.version).toBe('1.9.9')
    expect(paced('one.test')).toHaveLength(3)
    expect(paced('two.test')).toHaveLength(0)
    // three.test answered nothing: a failed read counts as older.
    expect(paced('three.test')).toHaveLength(3)
  })

  it('is not read again within the hour', async () => {
    for (const p of PEERS) recorded(p, '1.9.10', hoursAgo(0.5))
    tookMessages(2)
    await deleteThread()
    expect(signedApFetch).not.toHaveBeenCalled()
    expect(tables.federation_delivery_queue).toHaveLength(0)
  })

  it('a last read left unanswered counts as older, whatever version an earlier one stored', async () => {
    for (const p of PEERS) recorded(p, '1.9.10', hoursAgo(0.5), hoursAgo(0.2))
    tookMessages(1)
    await deleteThread()
    expect(PEERS.map((p) => paced(p).length)).toEqual([2, 2, 2])
  })
})
