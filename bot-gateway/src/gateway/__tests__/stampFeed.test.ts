import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn() }))

vi.mock('../../config/supabase.js', () => ({
  supabase: { rpc: mocks.rpc, from: mocks.from },
  config: {},
}))

import { StampFeed, microsTimestamp, timestampMicros, type FeedFailure } from '../stampFeed.js'
import { FakeDb } from '../../__tests__/fakeSupabase.js'

interface Item extends Record<string, unknown> { id: string; at: string }

const T0 = Date.parse('2026-12-03T10:00:00Z') * 1000
// A timestamptz as Postgres renders it, `micros` after T0.
const stamp = (micros: number) => microsTimestamp(T0 + micros).replace('Z', '+00:00')
const SECOND = 1_000_000
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`

let items: Item[]
// The database clock, microseconds after T0.
let clock: number
let reads: Array<{ p_after_at: string; p_after_id: string; p_limit: number }>
let failReads: (read: number) => boolean
// Transaction ids: the next one to be taken and those running.
let nextXid: number
let running: number[]
let snapshots: number
let failSnapshots: boolean
// bot_gateway_feeds (20261214100003).
let db: FakeDb
// Rows handed over once more for the connections opened since: id and that time, Date.now() ms.
let repeats: Array<[string, number]>

// feed_snapshot (20261214100003) over nextXid and running: the call takes an id and commits.
function feedSnapshot() {
  snapshots++
  if (failSnapshots) return { data: null, error: { message: 'connection reset' } }
  const xmin = running.length > 0 ? Math.min(...running) : nextXid
  return { data: { now: stamp(clock), xmin: String(xmin), next: String(nextXid++) }, error: null }
}

/** A transaction that writes `item` now, at `clock`, and commits it when the answer is called. */
function writer(item: { id: string }): () => void {
  const xid = nextXid++
  running.push(xid)
  const row: Item = { ...item, at: stamp(clock) }
  return () => {
    running = running.filter((x) => x !== xid)
    items.push(row)
  }
}

// item_changes over `items`, as thread_state_changes (20261203200001) over threads.
function itemChanges(args: { p_after_at: string; p_after_id: string; p_limit: number }) {
  reads.push(args)
  if (failReads(reads.length)) return { data: null, error: { message: 'connection reset' } }
  const after: [number, string] = [timestampMicros(args.p_after_at), args.p_after_id]
  const cmp = (a: [number, string], b: [number, string]) => (a[0] - b[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
  const key = (item: Item): [number, string] => [timestampMicros(item.at), item.id]
  const rows = items.filter((item) => cmp(key(item), after) > 0).sort((a, b) => cmp(key(a), key(b))).slice(0, args.p_limit)
  return { data: { now: stamp(clock), rows: rows.map((row) => ({ ...row })) }, error: null }
}

beforeEach(() => {
  items = []
  clock = 0
  reads = []
  failReads = () => false
  nextXid = 700
  running = []
  snapshots = 0
  failSnapshots = false
  repeats = []
  db = new FakeDb({ bot_gateway_feeds: [] })
  mocks.from.mockReset()
  mocks.from.mockImplementation((table: string) => db.from(table))
  mocks.rpc.mockReset()
  mocks.rpc.mockImplementation(async (fn: string, args: any) => {
    if (fn === 'feed_snapshot') return feedSnapshot()
    if (fn !== 'item_changes') throw new Error(`test called unmocked rpc: ${fn}`)
    return itemChanges(args)
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

function feed(options: { page?: number; pagesPerTick?: number; overlapMs?: number; attempts?: number } = {}) {
  const f = new StampFeed<Item>({ name: 'ITEM_UPDATE', rpc: 'item_changes', column: 'at', key: 'id', page: 2, ...options })
  f.start(stamp(0))
  return f
}

/** One poll; the ids handed over, repeats apart. `failing` ids are answered as not delivered. */
async function poll(f: StampFeed<Item>, failing: string[] = []): Promise<string[]> {
  const handed: string[] = []
  await f.poll(async (rows, since) => {
    for (const r of rows) {
      const after = since(r)
      if (after === undefined) handed.push(r.id)
      else repeats.push([r.id, after])
    }
    return rows.filter((r) => failing.includes(r.id)).map((row): FeedFailure<Item> => ({ row, error: new Error('lookup failed') }))
  })
  return handed
}

const logged = () => (console.error as any).mock.calls.map((call: unknown[]) => call.join(' '))

describe('microsTimestamp', () => {
  it('writes the six fractional digits timestampMicros reads', () => {
    expect(microsTimestamp(T0 + 123_456)).toBe('2026-12-03T10:00:00.123456Z')
    expect(timestampMicros(microsTimestamp(T0 + 7))).toBe(T0 + 7)
  })
})

describe('StampFeed', () => {
  it('hands over each row once, across full pages of one stamp, and nothing from before its start', async () => {
    items.push(
      { id: id(1), at: stamp(-SECOND) },
      { id: id(2), at: stamp(SECOND) },
      { id: id(3), at: stamp(SECOND) },
      { id: id(4), at: stamp(SECOND) },
      { id: id(5), at: stamp(2 * SECOND) },
    )
    clock = 3 * SECOND
    const f = feed()
    expect(await poll(f)).toEqual([id(2), id(3), id(4), id(5)])
    expect(await poll(f)).toEqual([])
  })

  it('hands a row over again when its stamp moves', async () => {
    items.push({ id: id(1), at: stamp(SECOND) })
    clock = 2 * SECOND
    const f = feed()
    expect(await poll(f)).toEqual([id(1)])
    items[0].at = stamp(5 * SECOND)
    clock = 6 * SECOND
    expect(await poll(f)).toEqual([id(1)])
  })

  it('reads nothing before it is started', async () => {
    items.push({ id: id(1), at: stamp(SECOND) })
    const f = new StampFeed<Item>({ name: 'ITEM_UPDATE', rpc: 'item_changes', column: 'at', key: 'id' })
    expect(f.started()).toBe(false)
    expect(await poll(f)).toEqual([])
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('drains a burst larger than one poll reads, each row once, then reads one page a poll', async () => {
    // 11 rows inside one overlap window, 7 of them under one stamp; a poll reads 2 pages of 2.
    for (let n = 1; n <= 11; n++) items.push({ id: id(n), at: stamp(n <= 7 ? SECOND : SECOND + n) })
    clock = 2 * SECOND
    const f = feed({ pagesPerTick: 2 })
    const handed: string[] = []
    for (let tick = 0; tick < 6; tick++) {
      handed.push(...await poll(f))
      clock += 2 * SECOND
    }
    expect(handed).toEqual(items.map((item) => item.id))

    // A pass that starts past the overlap leaves the burst behind its window: one read, no rows.
    clock += 60 * SECOND
    for (let tick = 0; tick < 3; tick++) expect(await poll(f)).toEqual([])
    const idle = reads.length
    expect(await poll(f)).toEqual([])
    expect(reads.length - idle).toBe(1)
    expect(reads[idle].p_after_at).toBe(microsTimestamp(T0 + clock - 30 * SECOND))
  })

  it('continues a pass cut short at its keyset position', async () => {
    for (let n = 1; n <= 6; n++) items.push({ id: id(n), at: stamp(SECOND) })
    clock = 2 * SECOND
    const f = feed({ pagesPerTick: 1 })
    expect(await poll(f)).toEqual([id(1), id(2)])
    expect(await poll(f)).toEqual([id(3), id(4)])
    expect(reads[1]).toMatchObject({ p_after_at: stamp(SECOND), p_after_id: id(2) })
    expect(await poll(f)).toEqual([id(5), id(6)])
  })

  it('starts the next pass the overlap behind the database clock of the pass before', async () => {
    items.push({ id: id(1), at: stamp(SECOND) })
    clock = 100 * SECOND
    const f = feed({ overlapMs: 30_000 })
    expect(await poll(f)).toEqual([id(1)])
    clock = 101 * SECOND
    expect(await poll(f)).toEqual([])
    expect(reads[1].p_after_at).toBe(microsTimestamp(T0 + 70 * SECOND))
  })

  it('delivers a row that commits behind the clock, inside the overlap', async () => {
    clock = 10 * SECOND
    const f = feed()
    expect(await poll(f)).toEqual([])
    // Stamped before that pass read, visible after it.
    items.push({ id: id(1), at: stamp(5 * SECOND) })
    clock = 12 * SECOND
    expect(await poll(f)).toEqual([id(1)])
    expect(await poll(f)).toEqual([])
  })

  it('does not hand a row over again when the window start falls inside its millisecond', async () => {
    const at = 5 * SECOND + 200
    items.push({ id: id(1), at: stamp(at) })
    // The next window starts 300 microseconds after the row, inside the same millisecond.
    clock = at + SECOND + 300
    const f = feed({ overlapMs: 1000 })
    expect(await poll(f)).toEqual([id(1)])
    expect(await poll(f)).toEqual([])
    expect(await poll(f)).toEqual([])
    expect(reads[1].p_after_at).toBe(microsTimestamp(T0 + at + 300))
  })

  it('hands a failed row over again on later polls and logs it once', async () => {
    items.push({ id: id(1), at: stamp(SECOND) }, { id: id(2), at: stamp(2 * SECOND) })
    clock = 3 * SECOND
    const f = feed()
    expect(await poll(f, [id(2)])).toEqual([id(1), id(2)])
    expect(await poll(f, [id(2)])).toEqual([id(2)])
    expect(await poll(f, [id(2)])).toEqual([id(2)])
    expect(await poll(f)).toEqual([id(2)])
    expect(await poll(f)).toEqual([])
    expect(logged()).toEqual([`ITEM_UPDATE ${id(2)} failed; retried on the next polls: lookup failed`])
  })

  it('fails every row of a page whose handler throws', async () => {
    items.push({ id: id(1), at: stamp(SECOND) }, { id: id(2), at: stamp(SECOND) })
    clock = 2 * SECOND
    const f = feed()
    await f.poll(async () => { throw new Error('forums unavailable') })
    expect(await poll(f)).toEqual([id(1), id(2)])
    expect(logged()).toEqual([
      `ITEM_UPDATE ${id(1)} failed; retried on the next polls: forums unavailable`,
      `ITEM_UPDATE ${id(2)} failed; retried on the next polls: forums unavailable`,
    ])
  })

  it('drops a row after its attempts and goes on', async () => {
    items.push({ id: id(1), at: stamp(SECOND) }, { id: id(2), at: stamp(2 * SECOND) }, { id: id(3), at: stamp(3 * SECOND) })
    clock = 4 * SECOND
    const f = feed({ attempts: 3 })
    // The row holds the pass at its page: the page after it waits.
    expect(await poll(f, [id(2)])).toEqual([id(1), id(2)])
    expect(await poll(f, [id(2)])).toEqual([id(2)])
    expect(await poll(f, [id(2)])).toEqual([id(2), id(3)])
    expect(await poll(f, [id(2)])).toEqual([])
    expect(logged()).toEqual([
      `ITEM_UPDATE ${id(2)} failed; retried on the next polls: lookup failed`,
      `ITEM_UPDATE ${id(2)} dropped after 3 attempts: lookup failed`,
    ])
  })

  it('delivers a row whose transaction commits a minute after its stamp', async () => {
    clock = 10 * SECOND
    const f = feed()
    expect(await poll(f)).toEqual([])
    clock = 15 * SECOND
    const commit = writer({ id: id(1) })
    // Passes every 20 s while the row is written and not yet visible.
    for (clock = 20 * SECOND; clock <= 80 * SECOND; clock += 20 * SECOND) expect(await poll(f)).toEqual([])
    clock = 90 * SECOND
    commit()
    expect(await poll(f)).toEqual([id(1)])
    expect(await poll(f)).toEqual([])
    // Every transaction ended: the window moves up behind the clock again.
    clock = 200 * SECOND
    expect(await poll(f)).toEqual([])
    expect(await poll(f)).toEqual([])
    expect(reads[reads.length - 1].p_after_at).toBe(microsTimestamp(T0 + 170 * SECOND))
  })

  it('moves past rows of other transactions while one is open, and holds behind it', async () => {
    clock = 10 * SECOND
    const f = feed({ overlapMs: 1000 })
    clock = 12 * SECOND
    const slow = writer({ id: id(1) })
    clock = 14 * SECOND
    writer({ id: id(2) })()
    expect(await poll(f)).toEqual([id(2)])
    clock = 40 * SECOND
    expect(await poll(f)).toEqual([])
    // The window starts at the start clock while the slow transaction runs.
    expect(reads[reads.length - 1].p_after_at).toBe(microsTimestamp(T0))
    slow()
    clock = 41 * SECOND
    expect(await poll(f)).toEqual([id(1)])
  })

  it('stops holding the window for a transaction open past ten minutes, and says so once', async () => {
    clock = 10 * SECOND
    const f = feed()
    expect(await poll(f)).toEqual([])
    clock = 15 * SECOND
    const stuck = writer({ id: id(1) })
    for (clock = 20 * SECOND; clock <= 700 * SECOND; clock += 20 * SECOND) await poll(f)
    expect(logged()).toEqual([
      `ITEM_UPDATE feed: a transaction open over 10 minutes; rows it commits stamped before ${microsTimestamp(T0 + 20 * SECOND)} are not sent`,
    ])
    // The last pass, at 700 s, starts 10 minutes and the overlap behind the pass before it.
    expect(reads[reads.length - 1].p_after_at).toBe(microsTimestamp(T0 + 50 * SECOND))
    stuck()
    expect(await poll(f)).toEqual([])
  })

  it('reads nothing when the snapshot cannot be taken, and starts the pass on the next poll', async () => {
    items.push({ id: id(1), at: stamp(SECOND) })
    clock = 2 * SECOND
    failSnapshots = true
    const f = feed()
    expect(await poll(f)).toEqual([])
    expect(reads).toEqual([])
    expect(logged()).toEqual(['ITEM_UPDATE feed: connection reset'])
    failSnapshots = false
    expect(await poll(f)).toEqual([id(1)])
  })

  it('takes one snapshot a pass, at its first read', async () => {
    for (let n = 1; n <= 6; n++) items.push({ id: id(n), at: stamp(SECOND) })
    clock = 2 * SECOND
    const f = feed({ pagesPerTick: 1 })
    for (let tick = 0; tick < 4; tick++) await poll(f)
    expect([reads.length, snapshots]).toEqual([4, 1])
    await poll(f)
    expect(snapshots).toBe(2)
  })

  it('keeps its position when a read fails', async () => {
    for (let n = 1; n <= 4; n++) items.push({ id: id(n), at: stamp(SECOND) })
    clock = 2 * SECOND
    failReads = (read) => read === 2
    const f = feed()
    expect(await poll(f)).toEqual([id(1), id(2)])
    expect(await poll(f)).toEqual([id(3), id(4)])
    expect(reads[2]).toMatchObject({ p_after_at: stamp(SECOND), p_after_id: id(2) })
    expect(logged()).toEqual(['ITEM_UPDATE feed: connection reset'])
  })
})

describe('StampFeed saved position', () => {
  // RESUME_GRACE_MS
  const GRACE = 75_000
  // Date.now() in ms.
  let wall: number

  beforeEach(() => {
    wall = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => wall)
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  const saved = (gateway = 'default') =>
    db.rows('bot_gateway_feeds').find((row) => row.gateway === gateway && row.feed === 'item_changes')
  const gatewayFeed = (gateway?: string, options: { attempts?: number } = {}) =>
    new StampFeed<Item>({ name: 'ITEM_UPDATE', rpc: 'item_changes', column: 'at', key: 'id', page: 2, gateway, ...options })

  it('starts at the database clock on its first start, and saves where it stopped', async () => {
    items.push({ id: id(1), at: stamp(-SECOND) }, { id: id(2), at: stamp(SECOND) })
    clock = 2 * SECOND
    const f = gatewayFeed()
    await f.resume(stamp(0))
    expect(await poll(f)).toEqual([id(2)])
    expect(saved()).toMatchObject({ gateway: 'default', feed: 'item_changes', position: microsTimestamp(T0 + 2 * SECOND) })
    expect(saved()!.state).toEqual({ floor: T0, seen: [[id(2), T0 + SECOND]], held: [] })
  })

  it('resumes where its gateway stopped once the grace is over: what changed meanwhile, once', async () => {
    items.push({ id: id(1), at: stamp(SECOND) })
    clock = 2 * SECOND
    const before = gatewayFeed()
    await before.resume(stamp(0))
    expect(await poll(before)).toEqual([id(1)])
    items.push({ id: id(2), at: stamp(3 * SECOND) })
    clock = 4 * SECOND
    expect(await poll(before)).toEqual([id(2)])
    await before.close()

    // While it is down: a new row, and a row handed over before whose stamp moves.
    items.push({ id: id(3), at: stamp(5 * SECOND) })
    items[0].at = stamp(6 * SECOND)
    clock = 10 * SECOND
    const after = gatewayFeed()
    await after.resume(stamp(10 * SECOND))
    const idle = reads.length
    expect(await poll(after)).toEqual([])
    // The hold reads from its start alone.
    expect(reads.slice(idle).map((read) => read.p_after_at)).toEqual([microsTimestamp(T0 + 10 * SECOND)])
    wall += GRACE
    expect(await poll(after)).toEqual([id(3), id(1)])
    expect(await poll(after)).toEqual([])
  })

  it('holds its first pass past the longest reconnect delay of a Discord bridge', async () => {
    items.push({ id: id(1), at: stamp(SECOND) })
    clock = 2 * SECOND
    const before = gatewayFeed()
    await before.resume(stamp(0))
    expect(await poll(before)).toEqual([id(1)])
    await before.close()
    items.push({ id: id(2), at: stamp(3 * SECOND) })
    clock = 4 * SECOND
    const after = gatewayFeed()
    await after.resume(stamp(4 * SECOND))
    // Bridge HarmonyClient reconnectBackoff: 60 s at most, +20% jitter.
    wall += 72_000
    expect(await poll(after)).toEqual([])
    wall += GRACE - 72_000
    expect(await poll(after)).toEqual([id(2)])
  })

  it('hands over what changes after its start at once while it holds the backlog, each row once', async () => {
    items.push({ id: id(1), at: stamp(SECOND) })
    clock = 2 * SECOND
    const before = gatewayFeed()
    await before.resume(stamp(0))
    expect(await poll(before)).toEqual([id(1)])
    await before.close()

    // While it is down: id(2) changes. After the restart at 10 s: id(3) changes, and id(1) again.
    items.push({ id: id(2), at: stamp(5 * SECOND) })
    clock = 10 * SECOND
    const after = gatewayFeed()
    await after.resume(stamp(10 * SECOND))
    expect(await poll(after)).toEqual([])
    items.push({ id: id(3), at: stamp(10 * SECOND) })
    items[0].at = stamp(11 * SECOND)
    clock = 12 * SECOND
    wall += 2_000
    expect(await poll(after)).toEqual([id(3), id(1)])
    expect(await poll(after)).toEqual([])
    // A row stamped after the start that commits late is read on the next poll of the hold.
    const late = writer({ id: id(4) })
    clock = 14 * SECOND
    wall += 2_000
    expect(await poll(after)).toEqual([])
    late()
    wall += 2_000
    expect(await poll(after)).toEqual([id(4)])
    expect(saved()!.position).toBe(microsTimestamp(T0 + 2 * SECOND))

    // The grace over: the backlog, and what went out during the hold once more, for the
    // connections opened since its handover.
    expect(repeats).toEqual([])
    wall += GRACE
    expect(await poll(after)).toEqual([id(2)])
    expect(repeats).toEqual([[id(3), 1_002_000], [id(1), 1_002_000], [id(4), 1_006_000]])
    expect(await poll(after)).toEqual([])
    expect(repeats).toHaveLength(3)

    // No hold runs any more: a row goes out once.
    items.push({ id: id(5), at: stamp(20 * SECOND) })
    clock = 21 * SECOND
    expect(await poll(after)).toEqual([id(5)])
    expect(await poll(after)).toEqual([])
    expect(repeats).toHaveLength(3)
  })

  describe('a row handed over during the hold', () => {
    /** A feed resumed at 10 s that handed id(1) over 2 s into its hold. */
    async function holding(options: { attempts?: number } = {}) {
      const before = gatewayFeed()
      await before.resume(stamp(0))
      clock = SECOND
      await poll(before)
      await before.close()
      clock = 10 * SECOND
      const f = gatewayFeed(undefined, options)
      await f.resume(stamp(10 * SECOND))
      items.push({ id: id(1), at: stamp(11 * SECOND) })
      clock = 12 * SECOND
      wall += 2_000
      expect(await poll(f)).toEqual([id(1)])
      return f
    }

    it('goes to everyone, not as a repeat, when its stamp moves before the pass after the hold', async () => {
      const f = await holding()
      items[0].at = stamp(80 * SECOND)
      clock = 90 * SECOND
      wall += GRACE
      expect(await poll(f)).toEqual([id(1)])
      expect(await poll(f)).toEqual([])
      expect(repeats).toEqual([])
    })

    it('is repeated until its handler delivers it, its attempts at most', async () => {
      const f = await holding({ attempts: 3 })
      wall += GRACE
      for (let tick = 0; tick < 2; tick++) expect(await poll(f, [id(1)])).toEqual([])
      expect(await poll(f)).toEqual([])
      expect(await poll(f)).toEqual([])
      expect(repeats).toEqual(Array(3).fill([id(1), 1_002_000]))
    })

    it('is repeated after the hold of another restart inside it', async () => {
      const f = await holding()
      await f.close()
      clock = 20 * SECOND
      wall += 10_000
      const after = gatewayFeed()
      await after.resume(stamp(20 * SECOND))
      expect(await poll(after)).toEqual([])
      expect(repeats).toEqual([])
      wall += GRACE
      expect(await poll(after)).toEqual([])
      expect(await poll(after)).toEqual([])
      expect(repeats).toEqual([[id(1), 1_002_000]])
      await after.close()

      // Repeated: a later restart has nothing of it left.
      clock = 100 * SECOND
      const last = gatewayFeed()
      await last.resume(stamp(100 * SECOND))
      wall += GRACE
      expect(await poll(last)).toEqual([])
      expect(repeats).toHaveLength(1)
    })
  })

  it('keeps the rows it handed over during the hold across another restart inside it', async () => {
    const before = gatewayFeed()
    await before.resume(stamp(0))
    clock = SECOND
    await poll(before)
    await before.close()

    items.push({ id: id(1), at: stamp(2 * SECOND) })
    clock = 4 * SECOND
    const held = gatewayFeed()
    await held.resume(stamp(3 * SECOND))
    items.push({ id: id(2), at: stamp(4 * SECOND) })
    clock = 5 * SECOND
    expect(await poll(held)).toEqual([id(2)])
    await held.close()

    clock = 6 * SECOND
    const after = gatewayFeed()
    await after.resume(stamp(6 * SECOND))
    wall += GRACE
    expect(await poll(after)).toEqual([id(1)])
  })

  it('counts the attempts of a held row on after a hold that hands other rows over', async () => {
    items.push({ id: id(1), at: stamp(SECOND) })
    clock = 2 * SECOND
    const before = gatewayFeed(undefined, { attempts: 3 })
    await before.resume(stamp(0))
    expect(await poll(before, [id(1)])).toEqual([id(1)])
    expect(await poll(before, [id(1)])).toEqual([id(1)])
    await before.close()

    const after = gatewayFeed(undefined, { attempts: 3 })
    await after.resume(stamp(3 * SECOND))
    items.push({ id: id(2), at: stamp(4 * SECOND) })
    clock = 5 * SECOND
    expect(await poll(after)).toEqual([id(2)])
    wall += GRACE
    expect(await poll(after, [id(1)])).toEqual([id(1)])
    expect(await poll(after)).toEqual([])
    expect(logged()).toContain(`ITEM_UPDATE ${id(1)} dropped after 3 attempts: lookup failed`)
  })

  it('starts afresh under another gateway name', async () => {
    items.push({ id: id(1), at: stamp(SECOND) })
    clock = 2 * SECOND
    const a = gatewayFeed('a')
    await a.resume(stamp(0))
    expect(await poll(a)).toEqual([id(1)])
    await a.close()
    const b = gatewayFeed('b')
    await b.resume(stamp(2 * SECOND))
    expect(await poll(b)).toEqual([])
    items.push({ id: id(2), at: stamp(3 * SECOND) })
    clock = 4 * SECOND
    expect(await poll(b)).toEqual([id(2)])
    expect(saved('a')!.position).toBe(microsTimestamp(T0 + 2 * SECOND))
  })

  it('saves the rows it holds, and counts their attempts on after a restart', async () => {
    items.push({ id: id(1), at: stamp(SECOND) })
    clock = 2 * SECOND
    const before = gatewayFeed(undefined, { attempts: 3 })
    await before.resume(stamp(0))
    expect(await poll(before, [id(1)])).toEqual([id(1)])
    expect(await poll(before, [id(1)])).toEqual([id(1)])
    await before.close()
    expect(saved()!.state.held).toEqual([[id(1), T0 + SECOND, 2]])

    const after = gatewayFeed(undefined, { attempts: 3 })
    await after.resume(stamp(3 * SECOND))
    wall += GRACE
    expect(await poll(after, [id(1)])).toEqual([id(1)])
    expect(await poll(after)).toEqual([])
    expect(logged()).toContain(`ITEM_UPDATE ${id(1)} dropped after 3 attempts: lookup failed`)
  })

  it('reads an unreadable saved position again on the next poll, and resumes from it', async () => {
    db.rows('bot_gateway_feeds').push({
      gateway: 'default', feed: 'item_changes', position: microsTimestamp(T0), state: { floor: T0, seen: [], held: [] },
    })
    db.failures.bot_gateway_feeds = { message: 'connection reset' }
    items.push({ id: id(1), at: stamp(SECOND) })
    clock = 2 * SECOND
    const f = gatewayFeed()
    await f.resume(stamp(2 * SECOND))
    expect(f.started()).toBe(false)
    expect(await poll(f)).toEqual([])
    delete db.failures.bot_gateway_feeds
    expect(await poll(f)).toEqual([])
    wall += GRACE
    expect(await poll(f)).toEqual([id(1)])
    expect(logged()).toEqual([
      'ITEM_UPDATE feed: saved position unreadable: connection reset',
      'ITEM_UPDATE feed: saved position unreadable: connection reset',
    ])
  })

  it('logs a failed save once and saves again on the next poll', async () => {
    const f = gatewayFeed()
    await f.resume(stamp(0))
    db.failures.bot_gateway_feeds = { message: 'connection reset' }
    items.push({ id: id(1), at: stamp(SECOND) })
    clock = 2 * SECOND
    expect(await poll(f)).toEqual([id(1)])
    items.push({ id: id(2), at: stamp(3 * SECOND) })
    clock = 4 * SECOND
    expect(await poll(f)).toEqual([id(2)])
    expect(logged()).toEqual(['ITEM_UPDATE feed: position not saved; saved again on the next poll: connection reset'])
    delete db.failures.bot_gateway_feeds
    wall += 1000
    expect(await poll(f)).toEqual([])
    expect(saved()!.state.seen).toEqual([[id(1), T0 + SECOND], [id(2), T0 + 3 * SECOND]])
  })

  it('saves an idle cursor at most once a minute, and at close', async () => {
    const writes = () => db.writesTo('bot_gateway_feeds').length
    const f = gatewayFeed()
    await f.resume(stamp(0))
    clock = SECOND
    await poll(f)
    expect(writes()).toBe(1)
    clock = 3 * SECOND
    wall += 2_000
    await poll(f)
    expect(writes()).toBe(1)
    clock = 63 * SECOND
    wall += 60_000
    await poll(f)
    expect([writes(), saved()!.position]).toEqual([2, microsTimestamp(T0 + 63 * SECOND)])
    clock = 65 * SECOND
    wall += 2_000
    await poll(f)
    expect(writes()).toBe(2)
    await f.close()
    expect([writes(), saved()!.position]).toEqual([3, microsTimestamp(T0 + 65 * SECOND)])
    items.push({ id: id(1), at: stamp(66 * SECOND) })
    clock = 67 * SECOND
    expect(await poll(f)).toEqual([])
  })
})
