import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { queueRpc } from './helpers/deliveryQueueRpc.js'

// The retry worker's pass (DeliveryQueue.processQueue) by instance: each instance's live and paced
// rows are read apart from every other's, a paced row that fails holds the rows of its batch
// behind its next attempt, and an instance that cannot be reached stops its lane for the pass.

vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../services/PerformanceMonitor.js', () => ({ performanceMonitor: { recordMetric: vi.fn() } }))
const isBlocked = vi.hoisted(() => vi.fn((_domain: string) => false))
vi.mock('../services/BlockedInstancesCache.js', () => ({ BlockedInstancesCache: { isBlocked } }))
const outboundAllows = vi.hoisted(() => vi.fn(async (_activity: unknown) => true))
vi.mock('../services/FederationSwitches.js', () => ({ outboundAllows }))
vi.mock('../activitypub/SignatureService.js', () => ({ SignatureService: { signRequest: vi.fn(async () => ({ headers: {} })) } }))
vi.mock('../activitypub/ServerActor.js', () => ({ signAsServer: vi.fn(async () => ({ headers: {} })) }))
const safeFetch = vi.hoisted(() => vi.fn())
vi.mock('../utils/ssrfProtection.js', () => ({ safeFetch, validateExternalUrl: vi.fn() }))

type Row = Record<string, any>
let queue: Row[] = []
let dead: string[] = []
let seq = 0

function fakeSupabase() {
  return {
    rpc(fn: string, args: Row) {
      return Promise.resolve(queueRpc(() => queue, fn, args) ?? { data: null, error: null })
    },
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = []
      const orders: Array<{ col: string; ascending: boolean }> = []
      let lim: number | null = null
      let patch: Row | null = null
      const rows = (): Row[] => (table === 'federation_delivery_queue' ? queue
        : table === 'federation_endpoint_health' ? dead.map((endpoint_url) => ({ endpoint_url, is_dead: true })) : [])
      const run = () => {
        const matched = rows().filter((r) => filters.every((f) => f(r)))
        if (patch) matched.forEach((r) => Object.assign(r, patch))
        const sorted = [...matched].sort((a, b) => {
          for (const o of orders) {
            if (a[o.col] !== b[o.col]) return (a[o.col] < b[o.col] ? -1 : 1) * (o.ascending ? 1 : -1)
          }
          return 0
        })
        return lim === null ? sorted : sorted.slice(0, lim)
      }
      const builder: any = {
        select() { return builder },
        update(p: Row) { patch = p; return builder },
        in(col: string, vals: any[]) { filters.push((r) => vals.includes(r[col])); return builder },
        insert(r: Row | Row[]) {
          for (const row of Array.isArray(r) ? r : [r]) queue.push({ id: `q${String(++seq).padStart(6, '0')}`, created_at: new Date().toISOString(), ...row })
          return Promise.resolve({ data: null, error: null })
        },
        eq(col: string, val: any) { filters.push((r) => r[col] === val); return builder },
        lt(col: string, val: any) { filters.push((r) => r[col] < val); return builder },
        lte(col: string, val: any) { filters.push((r) => r[col] <= val); return builder },
        order(col: string, opts?: { ascending?: boolean }) { orders.push({ col, ascending: opts?.ascending !== false }); return builder },
        limit(n: number) { lim = n; return builder },
        maybeSingle() { return Promise.resolve({ data: run()[0] ?? null, error: null }) },
        then(resolve: any) { return resolve({ data: run(), error: null }) },
      }
      return builder
    },
  }
}
vi.mock('../config/supabase.js', () => ({ getSupabaseClient: () => fakeSupabase() }))

const { DeliveryQueue, PACED_PRIORITY } = await import('../activitypub/DeliveryQueue.js')

/** Each POST in order: the instance and the activity's id. */
let sent: Array<{ host: string; id: string }> = []
/** The answer of an instance to a POST of an activity; a thrown error is a network failure. */
let answer: (host: string, id: string) => number | Error = () => 202

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-16T00:00:00Z'))
  queue = []
  dead = []
  seq = 0
  sent = []
  answer = () => 202
  isBlocked.mockImplementation(() => false)
  outboundAllows.mockImplementation(async () => true)
  safeFetch.mockReset()
  safeFetch.mockImplementation(async (url: string, init: { body: string }) => {
    const host = new URL(url).host
    const id = JSON.parse(init.body).id
    sent.push({ host, id })
    const status = answer(host, id)
    if (status instanceof Error) throw status
    return new Response('', { status })
  })
})
afterEach(() => vi.useRealTimers())

const activities = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ type: 'Delete', id: `${prefix}${i}` }))
const pace = (host: string, prefix: string, n: number) =>
  DeliveryQueue.pace(activities(prefix, n), `https://${host}/inbox`, { serverId: 'srv' })
const to = (host: string) => sent.filter((s) => s.host === host).map((s) => s.id)
const rowsOf = (host: string) => queue.filter((r) => r.target_domain === host)
const pass = async (afterMs = 30_000) => {
  vi.setSystemTime(new Date(Date.now() + afterMs))
  return DeliveryQueue.processQueue()
}
const live = (host: string, id: string, ageMs: number, priority = 5) => queue.push({
  id: `live-${id}`, created_at: new Date(Date.now() - ageMs).toISOString(), activity_data: { type: 'Create', id },
  target_inbox_url: `https://${host}/inbox`, target_domain: host, sender_id: 'alice', status: 'pending', priority,
  attempts: 1, max_attempts: 17, next_attempt_at: new Date(Date.now() - 1000).toISOString(),
})

describe('paced rows are read by instance', () => {
  it('an instance that answers 503 leaves every other instance its 15 a pass: 1,000 rows drain in 67 passes', async () => {
    await pace('a.test', 'a', 1000)
    await pace('b.test', 'b', 1000)
    answer = (host) => (host === 'a.test' ? 503 : 202)

    let passes = 0
    while (to('b.test').length < 1000 && passes < 3000) {
      await pass()
      passes++
    }
    expect(passes).toBe(67)
    expect(to('b.test')).toEqual(activities('b', 1000).map((a) => a.id))
    // a0 alone is tried: at 30 s, then 5 and 10 minutes after each failure.
    expect(to('a.test')).toEqual(['a0', 'a0', 'a0'])
    expect(rowsOf('a.test').filter((r) => r.attempts === 0 && r.status === 'pending')).toHaveLength(999)
  })

  it('a blocked instance\'s paced rows fail together on the pass that finds it, with nothing sent', async () => {
    await pace('a.test', 'a', 400)
    await pace('b.test', 'b', 400)
    isBlocked.mockImplementation((domain: string) => domain === 'a.test')
    await pass()
    expect(to('a.test')).toEqual([])
    expect(rowsOf('a.test').map((r) => `${r.status}:${r.error_message}`)).toEqual(Array(400).fill('failed:Instance is blocked'))
    expect(to('b.test')).toHaveLength(15)
  })

  it('an endpoint marked dead has its paced rows failed together', async () => {
    await pace('a.test', 'a', 40)
    dead = ['https://a.test/inbox']
    await pace('b.test', 'b', 40)
    await pass()
    expect(to('a.test')).toEqual([])
    expect(rowsOf('a.test').map((r) => `${r.status}:${r.error_message}`)).toEqual(Array(40).fill('failed:Endpoint marked as dead'))
    expect(to('b.test')).toHaveLength(15)
  })

  it('with outbound federation off, each inbox\'s paced rows are cancelled together', async () => {
    await pace('a.test', 'a', 40)
    await pace('b.test', 'b', 40)
    outboundAllows.mockImplementation(async () => false)
    await pass()
    expect(sent).toEqual([])
    expect(queue.map((r) => `${r.status}:${r.error_message}`)).toEqual(Array(80).fill('cancelled:Outbound federation is off'))
  })

  it('a live retry to a blocked instance fails alone', async () => {
    live('a.test', 'one', 60_000)
    await pace('a.test', 'a', 3)
    isBlocked.mockImplementation((domain: string) => domain === 'a.test')
    await pass()
    expect(queue.map((r) => r.status)).toEqual(['failed', 'failed', 'failed', 'failed'])
  })
})

describe('a paced row that fails', () => {
  it('holds the later rows of its batch behind its next attempt: the ChatThread Delete stays last', async () => {
    await DeliveryQueue.pace([...activities('m', 5), { type: 'Delete', id: 'thread' }], 'https://a.test/inbox', { serverId: 'srv' })
    let refused = false
    answer = (_host, id) => (id === 'm2' && !refused ? ((refused = true), 503) : 202)

    await pass()
    expect(to('a.test')).toEqual(['m0', 'm1', 'm2'])
    const byActivity = (id: string) => queue.find((r) => r.activity_data.id === id)!
    const retryAt = Date.parse(byActivity('m2').next_attempt_at)
    expect(retryAt).toBe(Date.now() + 5 * 60_000)
    expect(['m3', 'm4', 'thread'].map((id) => Date.parse(byActivity(id).next_attempt_at) - retryAt)).toEqual([2000, 4000, 6000])

    await pass()
    expect(to('a.test')).toEqual(['m0', 'm1', 'm2'])
    await pass(5 * 60_000)
    expect(to('a.test')).toEqual(['m0', 'm1', 'm2', 'm2', 'm3', 'm4', 'thread'])
    expect(queue.map((r) => r.status)).toEqual(Array(6).fill('delivered'))
  })

  it('a batch paced after it starts at once, not behind that retry', async () => {
    await DeliveryQueue.pace([...activities('m', 3), { type: 'Delete', id: 'thread-x' }], 'https://a.test/inbox', { serverId: 'srv' })
    answer = (_host, id) => (id === 'm1' ? 503 : 202)
    await pass()
    expect(to('a.test')).toEqual(['m0', 'm1'])

    vi.setSystemTime(new Date(Date.now() + 1000))
    await DeliveryQueue.pace([...activities('y', 2), { type: 'Delete', id: 'thread-y' }], 'https://a.test/inbox', { serverId: 'srv' })
    const y = queue.filter((r) => String(r.activity_data.id).match(/^(y|thread-y)/))
    expect(Date.parse(y[0].next_attempt_at)).toBe(Date.now())

    await pass()
    expect(to('a.test')).toEqual(['m0', 'm1', 'y0', 'y1', 'thread-y'])
  })

  it('for good (410) holds nothing: the rows after it go on the next pass', async () => {
    await DeliveryQueue.pace([...activities('m', 3), { type: 'Delete', id: 'thread' }], 'https://a.test/inbox', { serverId: 'srv' })
    const due = queue.map((r) => r.next_attempt_at)
    answer = (_host, id) => (id === 'm1' ? 410 : 202)
    await pass()
    expect(queue.map((r) => r.next_attempt_at).slice(2)).toEqual(due.slice(2))
    await pass()
    expect(to('a.test')).toEqual(['m0', 'm1', 'm2', 'thread'])
    expect(queue.map((r) => r.status)).toEqual(['delivered', 'failed', 'delivered', 'delivered'])
  })
})

describe('live rows', () => {
  it('a pass takes at most 15 of one instance: another instance\'s retries are read beside them', async () => {
    for (let i = 0; i < 60; i++) live('a.test', `a${i}`, 3_600_000 - i)
    for (let i = 0; i < 5; i++) live('b.test', `b${i}`, 60_000 - i)
    await pass(0)
    expect(to('a.test')).toEqual(Array.from({ length: 15 }, (_, i) => `a${i}`))
    expect(to('b.test')).toEqual(['b0', 'b1', 'b2', 'b3', 'b4'])
  })

  it('an instance that cannot be reached stops its lane at the first failure; one that answers 503 does not', async () => {
    for (let i = 0; i < 10; i++) live('c.test', `c${i}`, 60_000 - i)
    for (let i = 0; i < 3; i++) live('d.test', `d${i}`, 60_000 - i)
    await pace('c.test', 'cp', 5)
    answer = (host) => (host === 'c.test' ? new Error('safeFetch: timeout after 10000ms') : 503)
    await pass()
    expect(to('c.test')).toEqual(['c0'])
    expect(rowsOf('c.test').map((r) => r.attempts)).toEqual([2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0])
    expect(to('d.test')).toEqual(['d0', 'd1', 'd2'])
  })

  it('go first in an instance\'s lane and take from its 15 the paced rows fill', async () => {
    for (let i = 0; i < 4; i++) live('a.test', `l${i}`, 60_000 - i, i === 3 ? 9 : 5)
    await pace('a.test', 'p', 40)
    await pass()
    expect(to('a.test')).toEqual(['l0', 'l1', 'l2', 'l3', ...activities('p', 11).map((a) => a.id)])
    expect(queue.filter((r) => r.priority === PACED_PRIORITY && r.status === 'pending')).toHaveLength(29)
  })
})
