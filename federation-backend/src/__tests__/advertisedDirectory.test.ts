import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import supertest from 'supertest'

// Servers advertised by the known instances, merged (routes/directory.ts GET /directory/servers,
// services/AdvertisedDirectoryService.ts): every known instance's listed Groups with the
// instance that hosts each, blocked instances never read, partial answers when one fails, kept
// fresh 15 minutes and served stale while read again, at most four instances read at once, each
// read aborted at its deadline, at most three of one instance's servers ahead of the others.

const cfg = vi.hoisted(() => ({ INSTANCE_DOMAIN: 'harmony.test', NODE_ENV: 'test', DIRECTORY_ALLOW_PORTS: false }))
vi.mock('../config/index.js', () => ({ default: cfg }))
vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('../middleware/errorHandler.js', () => ({
  asyncHandler: (fn: any) => (req: any, res: any, next: any) => fn(req, res, next).catch(next),
}))
vi.mock('../middleware/rateLimit.js', () => ({ discoveryLimiter: (_req: any, _res: any, next: any) => next() }))
vi.mock('../middleware/auth.js', () => ({
  localProfileIdFromBearer: async (header: string | undefined) => (header === 'Bearer member' ? 'profile-1' : null),
}))
vi.mock('../utils/urlUtils.js', () => ({ getFullServerIconUrl: () => null }))

const switches = vi.hoisted(() => ({ inbound: true, outbound: true }))
vi.mock('../services/FederationSwitches.js', () => ({ federationSwitches: async () => switches }))
vi.mock('../services/BlockedInstancesCache.js', () => ({ BlockedInstancesCache: { isBlocked: () => false } }))

// Entries expire by Date.now(), which the tests move.
const store = vi.hoisted(() => new Map<string, { value: unknown; until: number }>())
vi.mock('../utils/cache.js', () => ({
  cache: {
    getAsync: async (key: string) => {
      const hit = store.get(key)
      return hit && hit.until > Date.now() ? hit.value : undefined
    },
    set: (key: string, value: unknown, ttl = 300) => { store.set(key, { value, until: Date.now() + ttl * 1000 }); return true },
  },
}))

const safeFetch = vi.hoisted(() => vi.fn())
vi.mock('../utils/ssrfProtection.js', () => ({
  safeFetch: (...args: any[]) => safeFetch(...args),
  validateExternalHostname: () => {},
}))
const signedApFetch = vi.hoisted(() => vi.fn())
vi.mock('../activitypub/SignatureService.js', () => ({ SignatureService: { signedApFetch } }))

const tables = vi.hoisted(() => ({} as Record<string, any[]>))
const rpc = vi.hoisted(() => vi.fn(async () => ({ data: true, error: null })))
vi.mock('../config/supabase.js', () => ({
  getSupabaseClient: () => ({
    rpc,
    from: (table: string) => {
      let rows = [...(tables[table] ?? [])]
      const q: any = {
        // servers!inner(...) embeds the row server_id names and keeps rows that have one.
        select: (cols = '') => {
          if (cols.includes('servers!inner')) {
            rows = rows
              .map((r) => ({ ...r, servers: (tables.servers ?? []).find((s) => s.id === r.server_id) }))
              .filter((r) => r.servers)
          }
          return q
        },
        in: (col: string, values: unknown[]) => { rows = rows.filter((r) => values.includes(r[col])); return q },
        eq: (col: string, value: unknown) => {
          const [embed, field] = col.split('.')
          rows = rows.filter((r) => (field ? r[embed]?.[field] : r[col]) === value)
          return q
        },
        not: (col: string, op: string, value: unknown) => {
          if (col === 'metadata->>server_directory') rows = rows.filter((r) => r.metadata?.server_directory != null)
          else if (op === 'is') rows = rows.filter((r) => r[col] !== value)
          return q
        },
        or: () => { rows = rows.filter((r) => r.software === 'harmony' || r.metadata?.server_directory != null); return q },
        gte: () => q,
        order: () => q,
        limit: () => q,
        then: (resolve: any) => resolve({ data: rows, error: null }),
      }
      return q
    },
  }),
}))

const AP = 'application/activity+json'
const response = (body: unknown, status = 200, contentType = 'application/json', url = '') => ({
  ok: status >= 200 && status < 300,
  status,
  url,
  headers: new Headers({ 'content-type': contentType }),
  json: async () => body,
  body: { cancel: async () => {} },
})

interface Peer {
  name?: string
  icon?: string
  groups: Array<{ slug: string; name?: string; members?: number; discoverable?: boolean }>
  /** NodeInfo answers 503. */
  down?: boolean
  /** Awaited before the directory page answers. */
  gate?: () => Promise<void>
  /**
   * The directory page sends its headers, then no body: 'signal' ends the body read when the
   * request's signal aborts, 'deaf' never ends it.
   */
  stall?: 'signal' | 'deaf'
}
const peers: Record<string, Peer> = {}
const stalled: Array<{ domain: string; signal?: AbortSignal }> = []
let inFlight = 0
let maxInFlight = 0

const host = (url: string) => new URL(url).host
const dir = (domain: string) => `https://${domain}/servers/directory`

function installFetches() {
  safeFetch.mockImplementation(async (url: string) => {
    const peer = peers[host(url)]
    if (!peer || peer.down) return response({}, 503)
    return response({ links: [{ rel: 'http://nodeinfo.diaspora.software/ns/schema/2.1', href: `https://${host(url)}/nodeinfo/2.1` }] })
  })
  signedApFetch.mockImplementation(async (url: string, opts: { signal?: AbortSignal } = {}) => {
    const domain = host(url)
    const peer = peers[domain]
    if (!peer) return response({}, 404, 'text/html', url)
    if (url.endsWith('/nodeinfo/2.1')) {
      return response({ software: { name: 'harmony' }, metadata: { serverDirectory: dir(domain), nodeName: peer.name, icon: peer.icon } })
    }
    if (url === dir(domain) && peer.stall) {
      stalled.push({ domain, signal: opts.signal })
      const body = new Promise<never>((_, reject) => {
        if (peer.stall === 'signal') opts.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true })
      })
      return { ...response({}, 200, AP, url), json: () => body }
    }
    if (url === dir(domain)) {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        await peer.gate?.()
        return response({
          id: dir(domain), type: 'OrderedCollection',
          orderedItems: peer.groups.map((g) => ({
            id: `https://${domain}/servers/${g.slug}`, type: 'Group', preferredUsername: g.slug,
            name: g.name ?? `Server ${g.slug}`, summary: `About ${g.slug}`, discoverable: g.discoverable ?? true,
            'harmony:memberCount': g.members ?? 1,
          })),
        }, 200, AP, url)
      } finally {
        inFlight--
      }
    }
    return response({}, 404, 'text/html', url)
  })
}

function known(domain: string, extra: Record<string, unknown> = {}) {
  return {
    domain, software: 'harmony', is_blocked: false,
    metadata: { server_directory: dir(domain), directory_checked_at: new Date().toISOString() },
    ...extra,
  }
}

let app: express.Express

/** Timeouts faked too, for the read deadline and WAIT_MS. */
function fakeTimeouts() {
  const now = Date.now()
  vi.useRealTimers()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now })
}
const get = (path: string, auth = 'Bearer member') => supertest(app).get(path).set('Authorization', auth)
const pageReads = (domain: string) => signedApFetch.mock.calls.filter(([url]) => url === dir(domain)).length

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-07T12:00:00Z'))
  vi.resetModules()
  store.clear()
  for (const k of Object.keys(tables)) delete tables[k]
  for (const k of Object.keys(peers)) delete peers[k]
  safeFetch.mockReset()
  signedApFetch.mockReset()
  installFetches()
  inFlight = 0
  maxInFlight = 0
  stalled.length = 0
  switches.inbound = true
  switches.outbound = true
  const { default: router } = await import('../routes/directory.js')
  app = express()
  app.use('/', router)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('GET /directory/servers', () => {
  it('merges the servers every known instance lists, most members first, each with its instance', async () => {
    peers['a.test'] = { name: 'Alpha <b>Hall</b>', icon: '/brand/icon.png', groups: [{ slug: 'a1', members: 5 }, { slug: 'a2', members: 50 }] }
    peers['b.test'] = { groups: [{ slug: 'b1', members: 20 }, { slug: 'b2', members: 99, discoverable: false }] }
    peers['c.test'] = { groups: [{ slug: 'c1', members: 1000 }] }
    peers['d.test'] = { groups: [{ slug: 'd1', members: 1000 }] }
    tables.federated_instances = [
      known('a.test'),
      known('b.test', { metadata: { ...known('b.test').metadata, icon_url: 'https://b.test/i.webp' } }),
      known('c.test', { is_blocked: true }),
      known('d.test'),
      known('harmony.test'),
    ]
    tables.blocked_instances = [{ domain: 'd.test' }]

    const res = await get('/directory/servers')
    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(res.body.items.map((i: any) => i.id)).toEqual([
      'https://a.test/servers/a2', 'https://b.test/servers/b1', 'https://a.test/servers/a1',
    ])
    expect(res.body.items[0]).toEqual({
      id: 'https://a.test/servers/a2', name: 'Server a2', summary: 'About a2', icon: null, memberCount: 50,
      handle: 'a2@a.test', category: null,
      instance: { domain: 'a.test', name: 'Alpha Hall', icon: 'https://a.test/brand/icon.png' },
    })
    expect(res.body.items[1].instance).toEqual({ domain: 'b.test', name: null, icon: 'https://b.test/i.webp' })
    expect(res.body).toMatchObject({ total: 3, nextOffset: null, instances: 2, pending: 0, failed: [], federationOff: false })
    for (const blocked of ['c.test', 'd.test', 'harmony.test']) {
      expect(signedApFetch.mock.calls.some(([url]) => host(url) === blocked)).toBe(false)
      expect(safeFetch.mock.calls.some(([url]) => host(url) === blocked)).toBe(false)
    }
  })

  it('filters by name, summary or instance and pages at most 60 at a time', async () => {
    peers['a.test'] = { name: 'Alpha', groups: Array.from({ length: 45 }, (_, i) => ({ slug: `a${i}`, members: 100 - i })) }
    peers['b.test'] = { name: 'Beta', groups: [
      ...Array.from({ length: 39 }, (_, i) => ({ slug: `b${i}`, members: 10 })),
      { slug: 'zebra', name: 'Ｚebra Crossing', members: 3 },
    ] }
    tables.federated_instances = [known('a.test'), known('b.test')]

    const first = await get('/directory/servers?limit=500')
    // 40 Groups kept from each instance's page.
    expect(first.body.total).toBe(80)
    expect(first.body.items).toHaveLength(60)
    expect(first.body.nextOffset).toBe(60)
    const rest = await get('/directory/servers?offset=60&limit=60')
    expect(rest.body.items).toHaveLength(20)
    expect(rest.body.nextOffset).toBeNull()
    expect(new Set([...first.body.items, ...rest.body.items].map((i: any) => i.id)).size).toBe(80)

    const zebra = await get(`/directory/servers?q=${encodeURIComponent('  zEBRA ')}`)
    expect(zebra.body.items.map((i: any) => i.handle)).toEqual(['zebra@b.test'])
    expect((await get('/directory/servers?q=beta')).body.total).toBe(40)
    expect((await get('/directory/servers?q=about%20a3')).body.items.map((i: any) => i.handle))
      .toEqual(['a3@a.test', 'a30@a.test', 'a31@a.test', 'a32@a.test', 'a33@a.test', 'a34@a.test', 'a35@a.test', 'a36@a.test', 'a37@a.test', 'a38@a.test', 'a39@a.test'])
    expect((await get('/directory/servers?q=nothing-matches')).body).toMatchObject({ items: [], total: 0, instances: 2 })
    // Filtering is served from the snapshots: each instance's page was read once.
    expect(pageReads('a.test')).toBe(1)
    expect(pageReads('b.test')).toBe(1)
  })

  it('answers with the instances that answered and names the one that failed', async () => {
    peers['a.test'] = { groups: [{ slug: 'a1' }] }
    peers['down.test'] = { down: true, groups: [{ slug: 'x' }] }
    tables.federated_instances = [known('a.test'), known('down.test')]

    const res = await get('/directory/servers')
    expect(res.status).toBe(200)
    expect(res.body.items.map((i: any) => i.id)).toEqual(['https://a.test/servers/a1'])
    expect(res.body).toMatchObject({ instances: 1, failed: ['down.test'], pending: 0 })

    const calls = safeFetch.mock.calls.length
    vi.setSystemTime(Date.now() + 60_000)
    await get('/directory/servers')
    expect(safeFetch.mock.calls.length).toBe(calls)
    vi.setSystemTime(Date.now() + 2 * 60_000)
    let open!: () => void
    peers['down.test'] = { groups: [{ slug: 'x' }], gate: () => new Promise<void>((resolve) => { open = resolve }) }
    store.clear()
    const again = await get('/directory/servers')
    expect(again.body.items.map((i: any) => i.id)).toEqual(['https://a.test/servers/a1'])
    expect(again.body).toMatchObject({ failed: ['down.test'], pending: 0 })
    await vi.waitFor(() => expect(pageReads('down.test')).toBe(1))
    open()
    await vi.waitFor(async () => {
      const back = await get('/directory/servers')
      expect(back.body.items.map((i: any) => i.id)).toEqual(['https://a.test/servers/a1', 'https://down.test/servers/x'])
      expect(back.body.failed).toEqual([])
    })
  })

  it('answers at once with the servers it holds while it reads an instance it holds nothing of', async () => {
    peers['a.test'] = { groups: [{ slug: 'a1' }] }
    tables.federated_instances = [known('a.test')]
    expect((await get('/directory/servers')).body.items.map((i: any) => i.handle)).toEqual(['a1@a.test'])

    let open!: () => void
    peers['new.test'] = { groups: [{ slug: 'n1', members: 9 }], gate: () => new Promise<void>((resolve) => { open = resolve }) }
    tables.federated_instances = [known('a.test'), known('new.test')]
    const started = performance.now()
    const res = await get('/directory/servers')
    expect(performance.now() - started).toBeLessThan(1_000)
    expect(res.body.items.map((i: any) => i.handle)).toEqual(['a1@a.test'])
    expect(res.body).toMatchObject({ instances: 1, pending: 1, failed: [] })

    await vi.waitFor(() => expect(pageReads('new.test')).toBe(1))
    open()
    await vi.waitFor(async () => {
      const later = await get('/directory/servers')
      expect(later.body.items.map((i: any) => i.handle)).toEqual(['n1@new.test', 'a1@a.test'])
      expect(later.body).toMatchObject({ instances: 2, pending: 0 })
    })
  })

  it('does not wait for an instance whose last read failed, and names it failed while reading it again', async () => {
    fakeTimeouts()
    const { advertisedServers, READ_DEADLINE_MS, RETRY_MS, WAIT_MS } = await import('../services/AdvertisedDirectoryService.js')
    peers['dead.test'] = { stall: 'signal', groups: [{ slug: 'x' }] }
    tables.federated_instances = [known('dead.test')]
    const opts = { query: '', offset: 0, limit: 30 }

    const first = advertisedServers(opts)
    await vi.advanceTimersByTimeAsync(WAIT_MS)
    expect(await first).toMatchObject({ items: [], pending: 1, failed: [] })
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS - WAIT_MS)
    expect(stalled[0]?.signal?.aborted).toBe(true)

    vi.setSystemTime(Date.now() + RETRY_MS)
    store.clear()
    let answered = false
    const again = advertisedServers(opts).then((page) => { answered = true; return page })
    await vi.advanceTimersByTimeAsync(100)
    expect(answered).toBe(true)
    expect(await again).toMatchObject({ items: [], pending: 0, failed: ['dead.test'] })
    await vi.waitFor(() => expect(stalled).toHaveLength(2))
  })

  it('keeps an instance\'s servers 15 minutes, then serves them while reading again, until 6 hours old', async () => {
    peers['a.test'] = { groups: [{ slug: 'old' }] }
    tables.federated_instances = [known('a.test')]
    expect((await get('/directory/servers')).body.items.map((i: any) => i.handle)).toEqual(['old@a.test'])
    expect(pageReads('a.test')).toBe(1)

    vi.setSystemTime(Date.now() + 10 * 60_000)
    await get('/directory/servers')
    expect(pageReads('a.test')).toBe(1)

    vi.setSystemTime(Date.now() + 6 * 60_000)
    let open!: () => void
    peers['a.test'] = { groups: [{ slug: 'new' }], gate: () => new Promise<void>((resolve) => { open = resolve }) }
    const stale = await get('/directory/servers')
    expect(stale.body.items.map((i: any) => i.handle)).toEqual(['old@a.test'])
    await vi.waitFor(() => expect(pageReads('a.test')).toBe(2))
    open()
    await vi.waitFor(async () => {
      expect((await get('/directory/servers')).body.items.map((i: any) => i.handle)).toEqual(['new@a.test'])
    })

    vi.setSystemTime(Date.now() + 7 * 3600_000)
    peers['a.test'] = { down: true, groups: [] }
    store.clear()
    const expired = await get('/directory/servers')
    expect(expired.body).toMatchObject({ items: [], failed: ['a.test'], instances: 0 })
  })

  it('reads at most four instances at once', async () => {
    const slow = () => new Promise<void>((resolve) => setTimeout(resolve, 20))
    for (let i = 0; i < 9; i++) peers[`p${i}.test`] = { groups: [{ slug: `s${i}` }], gate: slow }
    tables.federated_instances = Object.keys(peers).map((d) => known(d))

    const res = await get('/directory/servers')
    expect(res.body.items).toHaveLength(9)
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(4)
  })

  it('drops a Group this instance blocked after its instance was read', async () => {
    peers['a.test'] = { groups: [{ slug: 'a1', members: 2 }, { slug: 'a2', members: 1 }] }
    tables.federated_instances = [known('a.test')]
    expect((await get('/directory/servers')).body.items).toHaveLength(2)
    tables.servers = [{ id: 'copy-a1', ap_id: 'https://a.test/servers/a1', is_local_server: false }]
    tables.instance_server_blocks = [{ server_id: 'copy-a1', blocked: true }]
    expect((await get('/directory/servers')).body.items.map((i: any) => i.handle)).toEqual(['a2@a.test'])
  })

  it('frees the slot of an instance that stalls after its headers at the deadline, and reads the one queued behind', async () => {
    fakeTimeouts()
    const { advertisedServers, READ_DEADLINE_MS, WAIT_MS } = await import('../services/AdvertisedDirectoryService.js')
    for (const [i, stall] of (['signal', 'signal', 'deaf', 'deaf'] as const).entries()) {
      peers[`slow${i}.test`] = { stall, groups: [{ slug: `slow${i}` }] }
    }
    peers['late.test'] = { groups: [{ slug: 'late', members: 7 }] }
    tables.federated_instances = Object.keys(peers).map((d) => known(d))
    const opts = { query: '', offset: 0, limit: 30 }

    const waiting = advertisedServers(opts)
    await vi.advanceTimersByTimeAsync(WAIT_MS)
    expect(await waiting).toMatchObject({ items: [], pending: 5, failed: [] })
    expect(stalled.map((s) => s.domain)).toEqual(['slow0.test', 'slow1.test', 'slow2.test', 'slow3.test'])
    expect(pageReads('late.test')).toBe(0)

    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS - WAIT_MS)
    expect(pageReads('late.test')).toBe(1)
    expect(stalled.every((s) => s.signal?.aborted)).toBe(true)
    const after = await advertisedServers(opts)
    expect(after.items.map((i) => i.handle)).toEqual(['late@late.test'])
    expect(after).toMatchObject({ instances: 1, pending: 0 })
    expect([...after.failed].sort()).toEqual(['slow0.test', 'slow1.test', 'slow2.test', 'slow3.test'])
  })

  it('a timed-out read keeps the servers of the last good one', async () => {
    fakeTimeouts()
    const { advertisedServers, READ_DEADLINE_MS, FRESH_MS } = await import('../services/AdvertisedDirectoryService.js')
    peers['a.test'] = { groups: [{ slug: 'kept' }] }
    tables.federated_instances = [known('a.test')]
    const opts = { query: '', offset: 0, limit: 30 }
    expect((await advertisedServers(opts)).items.map((i) => i.handle)).toEqual(['kept@a.test'])

    vi.setSystemTime(Date.now() + FRESH_MS)
    store.clear()
    peers['a.test'].stall = 'signal'
    expect((await advertisedServers(opts)).items.map((i) => i.handle)).toEqual(['kept@a.test'])
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS)
    expect(stalled[0]?.signal?.aborted).toBe(true)
    expect((await advertisedServers(opts)).items.map((i) => i.handle)).toEqual(['kept@a.test'])
  })

  it('puts at most three of one instance\'s servers ahead of every other instance\'s first three', async () => {
    peers['loud.test'] = { groups: Array.from({ length: 6 }, (_, i) => ({ slug: `loud${i}`, members: 1_000_000_000 - i })) }
    peers['a.test'] = { groups: [{ slug: 'a1', members: 50 }, { slug: 'a2', members: 40 }] }
    peers['b.test'] = { groups: [{ slug: 'b1', members: 20 }] }
    tables.federated_instances = [known('loud.test'), known('a.test'), known('b.test')]

    const res = await get('/directory/servers')
    expect(res.body.items.map((i: any) => i.handle)).toEqual([
      'loud0@loud.test', 'loud1@loud.test', 'loud2@loud.test', 'a1@a.test', 'a2@a.test', 'b1@b.test',
      'loud3@loud.test', 'loud4@loud.test', 'loud5@loud.test',
    ])
    const filtered = await get('/directory/servers?q=loud')
    expect(filtered.body.items.map((i: any) => i.handle)).toEqual([
      'loud0@loud.test', 'loud1@loud.test', 'loud2@loud.test', 'loud3@loud.test', 'loud4@loud.test', 'loud5@loud.test',
    ])
  })

  it('counts and pages without the Groups blocked after their instance was read', async () => {
    peers['a.test'] = { groups: [5, 4, 3, 2, 1].map((members) => ({ slug: `a${members}`, members })) }
    tables.federated_instances = [known('a.test')]
    expect((await get('/directory/servers?limit=2')).body).toMatchObject({ total: 5, nextOffset: 2 })
    tables.servers = [
      { id: 'copy-a5', ap_id: 'https://a.test/servers/a5', is_local_server: false },
      { id: 'copy-a4', ap_id: 'https://a.test/servers/a4', is_local_server: false },
      { id: 'local-a3', ap_id: 'https://a.test/servers/a3', is_local_server: true },
    ]
    tables.instance_server_blocks = [
      { server_id: 'copy-a5', blocked: true },
      { server_id: 'copy-a4', blocked: true },
      { server_id: 'local-a3', blocked: true },
    ]

    const first = await get('/directory/servers?limit=2')
    expect(first.body.items.map((i: any) => i.handle)).toEqual(['a3@a.test', 'a2@a.test'])
    expect(first.body).toMatchObject({ total: 3, nextOffset: 2 })
    const rest = await get('/directory/servers?limit=2&offset=2')
    expect(rest.body.items.map((i: any) => i.handle)).toEqual(['a1@a.test'])
    expect(rest.body.nextOffset).toBeNull()
  })

  it('lists nothing and reads nothing while federation is off, and refuses without a session', async () => {
    peers['a.test'] = { groups: [{ slug: 'a1' }] }
    tables.federated_instances = [known('a.test')]
    switches.inbound = false
    expect((await get('/directory/servers')).body).toEqual({
      items: [], total: 0, nextOffset: null, instances: 0, pending: 0, failed: [], federationOff: true,
    })
    switches.inbound = true
    switches.outbound = false
    expect((await get('/directory/servers')).body.federationOff).toBe(true)
    switches.outbound = true
    expect((await get('/directory/servers', 'Bearer nobody')).status).toBe(401)
    expect(safeFetch).not.toHaveBeenCalled()
    expect(signedApFetch).not.toHaveBeenCalled()
  })
})
