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

export interface StampFeedOptions {
  table: string
  /** The timestamptz column the feed follows. */
  column: string
  /** The column that tells rows apart (the primary key). */
  key: string
  /** Columns read; include `column` and `key`. */
  columns: string
  page?: number
  pagesPerTick?: number
  /** Rows commit after their stamp: each tick re-reads this far behind the newest stamp handled. */
  overlapMs?: number
}

/**
 * Rows of a table whose stamp column moved since the feed started, each (row, stamp) handed over
 * once. Reads (stamp, key) in order a page at a time from `overlapMs` behind the newest stamp
 * handled; a full page of one stamp is drained by key. As EventDispatcher's moderation feed.
 */
export class StampFeed<T extends Record<string, unknown>> {
  private readonly page: number
  private readonly pagesPerTick: number
  private readonly overlapMicros: number
  /** Newest stamp handled; null until started. Stamps at or before the floor predate start. */
  private cursorMicros: number | null = null
  private floorMicros = 0
  /** `${key}@${stamp}` -> stamp micros, for rows inside the overlap window. */
  private readonly seen = new Map<string, number>()

  constructor(private readonly opts: StampFeedOptions) {
    this.page = opts.page ?? 200
    this.pagesPerTick = opts.pagesPerTick ?? 10
    this.overlapMicros = (opts.overlapMs ?? 30_000) * 1000
  }

  /** Starts at the database clock `now`: nothing stamped earlier is handed over. */
  start(now: string) {
    this.cursorMicros = timestampMicros(now)
    this.floorMicros = this.cursorMicros
  }

  started(): boolean {
    return this.cursorMicros !== null
  }

  /** Reads what moved and hands each page's new rows to `handle`, in stamp order. */
  async poll(handle: (rows: T[]) => Promise<void>): Promise<void> {
    if (this.cursorMicros === null) return
    const { table, column, key, columns } = this.opts
    let from = new Date((this.cursorMicros - this.overlapMicros) / 1000).toISOString()
    let after: string | null = null
    let strict = false
    try {
      for (let page = 0; page < this.pagesPerTick; page++) {
        let query = supabase.from(table).select(columns)
        query = after !== null
          ? query.eq(column, from).gt(key, after).order(key, { ascending: true })
          : (strict ? query.gt(column, from) : query.gte(column, from))
              .order(column, { ascending: true }).order(key, { ascending: true })
        const { data, error } = await query.limit(this.page)
        if (error) {
          console.error(`${table}.${column} feed:`, error.message)
          return
        }
        const rows = (data ?? []) as unknown as T[]
        const fresh: T[] = []
        for (const row of rows) {
          const stamp = String(row[column])
          const micros = timestampMicros(stamp)
          const id = `${String(row[key])}@${stamp}`
          if (micros > this.cursorMicros) this.cursorMicros = micros
          if (micros <= this.floorMicros || this.seen.has(id)) continue
          this.seen.set(id, micros)
          fresh.push(row)
        }
        if (fresh.length > 0) await handle(fresh)
        const last = rows[rows.length - 1]
        if (after !== null) {
          if (rows.length < this.page || !last) {
            after = null
            strict = true
            continue
          }
          after = String(last[key])
          continue
        }
        if (rows.length < this.page || !last) return
        if (String(last[column]) === from) {
          after = String(last[key])
          continue
        }
        from = String(last[column])
        strict = false
      }
    } finally {
      const below = (this.cursorMicros ?? 0) - this.overlapMicros
      for (const [id, micros] of this.seen) if (micros < below) this.seen.delete(id)
    }
  }
}
