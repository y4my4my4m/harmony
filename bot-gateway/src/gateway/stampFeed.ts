import { supabase } from '../config/supabase.js'

/**
 * Microseconds since the epoch of a timestamptz as Postgres renders it in JSON
 * ("2026-10-08T12:00:00.123456+00:00"); Date.parse keeps milliseconds only.
 */
export function timestampMicros(ts: string): number {
  const m = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(.*)$/.exec(ts)
  if (!m) return Date.parse(ts) * 1000
  const fraction = Number((m[2] ?? '').padEnd(6, '0').slice(0, 6))
  return Date.parse(m[1] + (m[3] || 'Z')) * 1000 + fraction
}

/** Microseconds since the epoch as a timestamptz literal, all six fractional digits. */
export function microsTimestamp(micros: number): string {
  const ms = Math.floor(micros / 1000)
  return new Date(ms).toISOString().replace('Z', `${String(micros - ms * 1000).padStart(3, '0')}Z`)
}

const NIL_UUID = '00000000-0000-0000-0000-000000000000'
// Keys remembered as handed over. A pass over more rows than this hands the oldest over again.
const SEEN_MAX = 200_000

export interface StampFeedOptions {
  /** The event the feed's rows become; names them in logs. */
  name: string
  /**
   * RPC (p_after_at, p_after_id, p_limit) -> { now, rows }: the rows after that (stamp, key)
   * position in that order, and the database clock (thread_state_changes, 20261203200001).
   */
  rpc: string
  /** The timestamptz column the feed follows. */
  column: string
  /** The uuid column that tells rows apart (the primary key). */
  key: string
  page?: number
  pagesPerTick?: number
  /** Rows commit after their stamp: each pass starts this far behind the clock of the one before. */
  overlapMs?: number
  /** Handovers of a row before it is dropped. */
  attempts?: number
}

/** A row its handler did not deliver, and why. */
export interface FeedFailure<T> {
  row: T
  error: unknown
}

function reason(error: unknown): string {
  return String((error as { message?: unknown } | null)?.message ?? error)
}

/**
 * Rows of a table whose stamp column moved since the feed started, each (row, stamp) handed over
 * until its handler delivers it, `attempts` times at most. A pass reads (stamp, key) order from
 * `overlapMs` behind the cursor to the end of the feed, `pagesPerTick` pages a poll; a pass cut
 * short continues at its keyset position on the next poll. The cursor is the database clock at the
 * first read of the last finished pass: a row that commits later is stamped inside the overlap. A
 * row that fails holds the pass at its page. As EventDispatcher.pollMessageChanges.
 */
export class StampFeed<T extends Record<string, unknown>> {
  private readonly page: number
  private readonly pagesPerTick: number
  private readonly overlapMicros: number
  private readonly attempts: number
  /** Null until started. Stamps at or before the floor predate start. */
  private cursorMicros: number | null = null
  private floorMicros = 0
  /** The unfinished pass: the position its next read follows, and the clock of its first read. */
  private pass: { at: string; id: string; clockMicros: number | null } | null = null
  /** key -> stamp handed over, for rows at or after the window start. */
  private readonly seen = new Map<string, number>()
  /** key -> failed handovers of that stamp, for the page the pass is held at. */
  private readonly failures = new Map<string, { micros: number; tries: number }>()

  constructor(private readonly opts: StampFeedOptions) {
    this.page = opts.page ?? 200
    this.pagesPerTick = opts.pagesPerTick ?? 10
    this.overlapMicros = (opts.overlapMs ?? 30_000) * 1000
    this.attempts = opts.attempts ?? 10
  }

  /** Starts at the database clock `now`: nothing stamped earlier is handed over. */
  start(now: string) {
    this.cursorMicros = timestampMicros(now)
    this.floorMicros = this.cursorMicros
  }

  started(): boolean {
    return this.cursorMicros !== null
  }

  private windowStart(): number {
    return Math.max((this.cursorMicros ?? 0) - this.overlapMicros, this.floorMicros)
  }

  /**
   * Reads what moved and hands each page's undelivered rows to `handle`, in stamp order. `handle`
   * answers the rows it did not deliver; a throw fails the page.
   */
  async poll(handle: (rows: T[]) => Promise<ReadonlyArray<FeedFailure<T>> | void>): Promise<void> {
    if (this.cursorMicros === null) return
    const { name, rpc, column, key } = this.opts
    const pass = this.pass ??= { at: microsTimestamp(this.windowStart()), id: NIL_UUID, clockMicros: null }
    for (let page = 0; page < this.pagesPerTick; page++) {
      const { data, error } = await supabase
        .rpc(rpc, { p_after_at: pass.at, p_after_id: pass.id, p_limit: this.page })
        .then((answer) => answer, (thrown) => ({ data: null, error: { message: reason(thrown) } }))
      if (error || typeof data?.now !== 'string' || !Array.isArray(data.rows)) {
        console.error(`${name} feed:`, error?.message ?? 'malformed answer')
        return
      }
      pass.clockMicros ??= timestampMicros(data.now)
      const rows = data.rows as T[]
      const fresh = rows.filter((row) => {
        const micros = timestampMicros(String(row[column]))
        return micros > this.floorMicros && this.seen.get(String(row[key])) !== micros
      })
      if (fresh.length > 0 && (await this.handOver(fresh, handle)) > 0) return
      const last = rows[rows.length - 1]
      if (last) {
        pass.at = String(last[column])
        pass.id = String(last[key])
      }
      if (rows.length < this.page) {
        if (pass.clockMicros > this.cursorMicros) this.cursorMicros = pass.clockMicros
        this.pass = null
        this.prune()
        return
      }
    }
  }

  /** Marks the rows `handle` delivers or that used their attempts; the number left for the next poll. */
  private async handOver(
    fresh: T[],
    handle: (rows: T[]) => Promise<ReadonlyArray<FeedFailure<T>> | void>,
  ): Promise<number> {
    const { name, column, key } = this.opts
    let failed: ReadonlyArray<FeedFailure<T>>
    try {
      failed = (await handle(fresh)) ?? []
    } catch (error) {
      failed = fresh.map((row) => ({ row, error }))
    }
    const errors = new Map(failed.map((failure) => [failure.row, failure.error]))
    let held = 0
    for (const row of fresh) {
      const id = String(row[key])
      const micros = timestampMicros(String(row[column]))
      if (errors.has(row)) {
        const before = this.failures.get(id)
        const tries = (before?.micros === micros ? before.tries : 0) + 1
        if (tries < this.attempts) {
          if (tries === 1) console.error(`${name} ${id} failed; retried on the next polls:`, reason(errors.get(row)))
          this.failures.set(id, { micros, tries })
          held++
          continue
        }
        console.error(`${name} ${id} dropped after ${tries} attempts:`, reason(errors.get(row)))
      }
      this.seen.delete(id)
      this.seen.set(id, micros)
    }
    if (held === 0) this.failures.clear()
    return held
  }

  /** Drops the keys stamped before the window start, then the oldest beyond SEEN_MAX. */
  private prune() {
    const below = this.windowStart()
    for (const [id, micros] of this.seen) if (micros < below) this.seen.delete(id)
    for (const id of this.seen.keys()) {
      if (this.seen.size <= SEEN_MAX) break
      this.seen.delete(id)
    }
  }
}
