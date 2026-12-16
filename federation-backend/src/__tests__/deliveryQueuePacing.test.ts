import { describe, it, expect, vi, beforeEach } from 'vitest'
import { queueRpc } from './helpers/deliveryQueueRpc.js'

// Paced deliveries (DeliveryQueue.pace) and the retry worker's pass over them
// (DeliveryQueue.processQueue): live rows first, paced rows within each domain's budget.

vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../services/PerformanceMonitor.js', () => ({ performanceMonitor: { recordMetric: vi.fn() } }))
const isBlocked = vi.hoisted(() => vi.fn((_domain: string) => false))
vi.mock('../services/BlockedInstancesCache.js', () => ({ BlockedInstancesCache: { isBlocked } }))
vi.mock('../services/FederationSwitches.js', () => ({ outboundAllows: vi.fn(async () => true) }))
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
    rpc: (fn: string, args: Row) => Promise.resolve(queueRpc(() => queue, fn, args) ?? { data: null, error: null }),
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = []
      const orders: Array<{ col: string; ascending: boolean }> = []
      let lim: number | null = null
      let patch: Row | null = null
      let remove = false
      const rows = (): Row[] => (table === 'federation_delivery_queue' ? queue
        : table === 'federation_endpoint_health' ? dead.map((endpoint_url) => ({ endpoint_url, is_dead: true })) : [])
      const run = () => {
        const matched = rows().filter((r) => filters.every((f) => f(r)))
        if (patch) matched.forEach((r) => Object.assign(r, patch))
        if (remove) queue = queue.filter((r) => !matched.includes(r))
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
        delete() { remove = true; return builder },
        in(col: string, vals: any[]) { filters.push((r) => vals.includes(r[col])); return builder },
        insert(r: Row | Row[]) {
          for (const row of Array.isArray(r) ? r : [r]) queue.push({ id: `q${++seq}`, created_at: new Date(seq).toISOString(), ...row })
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

/** Each POST in order: the domain and the activity's id. */
let sent: Array<{ domain: string; id: string }> = []
let answer: (domain: string) => number = () => 202

beforeEach(() => {
  queue = []
  dead = []
  seq = 0
  sent = []
  answer = () => 202
  isBlocked.mockImplementation(() => false)
  safeFetch.mockReset()
  safeFetch.mockImplementation(async (url: string, init: { body: string }) => {
    const domain = new URL(url).hostname
    sent.push({ domain, id: JSON.parse(init.body).id })
    return new Response('', { status: answer(domain) })
  })
})

const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const activities = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ type: 'Delete', id: `${prefix}${i}` }))
const live = (domain: string, id: string, priority = 5, age = 60_000) => queue.push({
  id: `live-${id}`, created_at: ago(age), activity_data: { type: 'Create', id }, target_inbox_url: `https://${domain}/inbox`,
  target_domain: domain, sender_id: 'alice', status: 'pending', priority, attempts: 1, max_attempts: 17, next_attempt_at: ago(1000),
})
const due = (rows: Row[]) => rows.map((r) => Date.parse(r.next_attempt_at))

describe('DeliveryQueue.pace', () => {
  it('queues each activity without sending it, one due every 2 s from now', async () => {
    const before = Date.now()
    await DeliveryQueue.pace(activities('d', 120), 'https://one.test/inbox', { serverId: 'srv' })
    expect(safeFetch).not.toHaveBeenCalled()
    expect(queue).toHaveLength(120)
    expect(queue[0]).toMatchObject({
      target_inbox_url: 'https://one.test/inbox', target_domain: 'one.test', sender_server_id: 'srv',
      priority: PACED_PRIORITY, status: 'pending', attempts: 0, max_attempts: 17,
    })
    const times = due(queue)
    expect(times[0]).toBeGreaterThanOrEqual(before)
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBe(2000)
  })

  it('continues after the last paced delivery pending for the inbox; another inbox starts now', async () => {
    await DeliveryQueue.pace(activities('a', 50), 'https://one.test/inbox', { serverId: 'srv' })
    const lastOfFirst = Math.max(...due(queue))
    await DeliveryQueue.pace(activities('b', 10), 'https://one.test/inbox', { serverId: 'srv' })
    await DeliveryQueue.pace(activities('c', 10), 'https://two.test/inbox', { serverId: 'srv' })
    const second = due(queue.filter((r) => String(r.activity_data.id).startsWith('b')))
    expect(Math.min(...second)).toBe(lastOfFirst + 2000)
    expect(Math.min(...due(queue.filter((r) => r.target_domain === 'two.test')))).toBeLessThan(lastOfFirst - 50_000)
  })

  it('queues nothing to a blocked instance or a dead inbox', async () => {
    isBlocked.mockImplementation((domain: string) => domain === 'blocked.test')
    dead = ['https://dead.test/inbox']
    await DeliveryQueue.pace(activities('x', 5), 'https://blocked.test/inbox', { serverId: 'srv' })
    await DeliveryQueue.pace(activities('y', 5), 'https://dead.test/inbox', { serverId: 'srv' })
    expect(queue).toEqual([])
  })
})

describe('a pass of the retry worker over paced rows', () => {
  const pacedDue = async (domain: string, n: number) => {
    await DeliveryQueue.pace(activities(`${domain}-`, n), `https://${domain}/inbox`, { serverId: 'srv' })
    // Due now: the pass finds them as it would minutes later.
    for (const r of queue.filter((q) => q.target_domain === domain && q.priority === PACED_PRIORITY)) {
      r.next_attempt_at = ago(3_600_000 - Number(String(r.activity_data.id).split('-').pop()))
    }
  }

  it('delivers live rows first, then each instance\'s paced rows up to 15 less its live ones', async () => {
    live('a.test', 'a-live-1')
    live('a.test', 'a-live-2')
    live('a.test', 'a-voice', 9)
    live('b.test', 'b-live-1')
    await pacedDue('a.test', 40)
    await pacedDue('b.test', 40)

    const result = await DeliveryQueue.processQueue()
    const to = (domain: string) => sent.filter((s) => s.domain === domain).map((s) => s.id)
    expect(to('a.test').slice(0, 3)).toEqual(['a-live-1', 'a-live-2', 'a-voice'])
    expect(to('a.test').slice(3)).toEqual(activities('a.test-', 12).map((a) => a.id))
    expect(to('b.test')).toEqual(['b-live-1', ...activities('b.test-', 14).map((a) => a.id)])
    expect(result).toEqual({ processed: 30, succeeded: 30, failed: 0 })
    expect(queue.filter((r) => r.status === 'pending')).toHaveLength(54)
  })

  it('takes no paced row before it is due', async () => {
    await DeliveryQueue.pace(activities('later-', 10), 'https://c.test/inbox', { serverId: 'srv' })
    for (const r of queue) r.next_attempt_at = new Date(Date.now() + 60_000).toISOString()
    expect(await DeliveryQueue.processQueue()).toEqual({ processed: 0, succeeded: 0, failed: 0 })
    expect(sent).toEqual([])
  })

  it('stops a domain\'s paced rows at its first failed one; the rest wait for the next pass', async () => {
    answer = (domain) => (domain === 'busy.test' ? 429 : 202)
    await pacedDue('busy.test', 10)
    await pacedDue('ok.test', 10)
    await DeliveryQueue.processQueue()
    expect(sent.filter((s) => s.domain === 'busy.test')).toHaveLength(1)
    expect(sent.filter((s) => s.domain === 'ok.test')).toHaveLength(10)
    const busy = queue.filter((r) => r.target_domain === 'busy.test')
    expect(busy.filter((r) => r.attempts === 1)).toHaveLength(1)
    expect(Date.parse(busy.find((r) => r.attempts === 1)!.next_attempt_at)).toBeGreaterThan(Date.now() + 4 * 60_000)
    expect(busy.filter((r) => r.attempts === 0 && r.status === 'pending')).toHaveLength(9)
  })

  it('instances on one host name under other ports are budgeted and stopped apart', async () => {
    safeFetch.mockImplementation(async (url: string, init: { body: string }) => {
      sent.push({ domain: new URL(url).host, id: JSON.parse(init.body).id })
      return new Response('', { status: new URL(url).port === '8001' ? 503 : 202 })
    })
    await DeliveryQueue.pace(activities('down-', 5), 'https://shared.test:8001/inbox', { serverId: 'srv' })
    await DeliveryQueue.pace(activities('up-', 5), 'https://shared.test:8002/inbox', { serverId: 'srv' })
    for (const r of queue) r.next_attempt_at = ago(60_000 - Number(String(r.activity_data.id).split('-').pop()))
    await DeliveryQueue.processQueue()
    expect(sent.filter((s) => s.domain === 'shared.test:8001')).toHaveLength(1)
    expect(sent.filter((s) => s.domain === 'shared.test:8002').map((s) => s.id)).toEqual(activities('up-', 5).map((a) => a.id))
  })

  it('a pass started while one runs delivers nothing', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    safeFetch.mockImplementation(async (url: string, init: { body: string }) => {
      sent.push({ domain: new URL(url).hostname, id: JSON.parse(init.body).id })
      await gate
      return new Response('', { status: 202 })
    })
    live('a.test', 'only')
    const first = DeliveryQueue.processQueue()
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(await DeliveryQueue.processQueue()).toEqual({ processed: 0, succeeded: 0, failed: 0 })
    release()
    expect(await first).toEqual({ processed: 1, succeeded: 1, failed: 0 })
    expect(sent.map((s) => s.id)).toEqual(['only'])
  })
})

describe('finished deliveries', () => {
  const row = (status: string, ageDays: number) => queue.push({
    id: `q${++seq}`, status, created_at: ago(ageDays * 24 * 3600_000), target_inbox_url: 'https://a.test/inbox',
    target_domain: 'a.test', priority: 10, activity_data: {}, attempts: 1, max_attempts: 17, next_attempt_at: ago(0),
  })

  it('are deleted three days after they were queued, delivered or cancelled; pending and failed rows stay', async () => {
    row('delivered', 4)
    row('cancelled', 4)
    row('delivered', 2)
    row('pending', 4)
    row('failed', 4)
    expect(await DeliveryQueue.pruneFinished()).toBe(2)
    expect(queue.map((r) => `${r.status}:${Date.now() - Date.parse(r.created_at) > 3 * 24 * 3600_000}`).sort())
      .toEqual(['delivered:false', 'failed:true', 'pending:true'])
  })

  it('100 at a time, at most 5,000 a run', async () => {
    for (let i = 0; i < 5_050; i++) row('delivered', 4)
    expect(await DeliveryQueue.pruneFinished()).toBe(5_000)
    expect(queue).toHaveLength(50)
    expect(await DeliveryQueue.pruneFinished()).toBe(50)
    expect(queue).toEqual([])
  })
})
