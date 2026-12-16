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
// feed_snapshot (20261214100003): { now, xmin, next }, xid8 as decimal text.
const SNAPSHOT_RPC = 'feed_snapshot'
const XID8 = /^\d{1,20}$/
// A transaction open longer than this behind the clock stops holding the window: rows it commits
// stamped before then are not handed over. Bounds each pass's re-read to this much of the feed.
const HOLD_MAX_MS = 10 * 60 * 1000
// bot_gateway_feeds (20261214100003): where each feed of each gateway stopped.
const POSITIONS = 'bot_gateway_feeds'
// A feed that resumes holds the rows stamped before its start this long, so bots reconnecting after
// the restart receive what changed meanwhile; rows stamped since go out at once. A Discord bridge
// retries 2, 4, 8, 16, 32, then 60 s apart, +-20%: 72 s at most (bridge HarmonyClient
// reconnectBackoff).
const RESUME_GRACE_MS = 75_000
// A feed that hands nothing over saves its cursor at most this often.
const SAVE_IDLE_MS = 60_000
// Keys saved as handed over, the newest. A restart hands the others over again.
const SEEN_SAVED_MAX = 10_000

/** The database clock, the oldest transaction id running at it, and an id taken after it. */
interface Snapshot {
  clockMicros: number
  xmin: bigint
  next: bigint
}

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
  /** Each pass starts this far behind the cursor. */
  overlapMs?: number
  /** Handovers of a row before it is dropped. */
  attempts?: number
  /** The gateway whose position the feed saves: a feed resumes where that gateway's stopped. */
  gateway?: string
}

/** A bot_gateway_feeds row's state: microseconds since the epoch. */
interface SavedState {
  floor?: number
  /** Key and stamp, and for a row of `early` its Date.now(). */
  seen?: Array<[string, number] | [string, number, number]>
  held?: Array<[string, number, number]>
}

/** For a row handed over again after the hold, Date.now() of its handover during it; else undefined. */
export type RepeatedSince<T> = (row: T) => number | undefined

type Handler<T> = (rows: T[], since: RepeatedSince<T>) => Promise<ReadonlyArray<FeedFailure<T>> | void>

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
 * short continues at its keyset position on the next poll. A row that fails holds the pass at its
 * page. As EventDispatcher.pollMessageChanges.
 *
 * Rows commit after their stamp. Each pass starts under a feed_snapshot: its clock, with the id
 * taken after it (next), becomes a checkpoint when the pass finishes. A pass whose snapshot's xmin
 * is at or past a checkpoint's next has read every row stamped up to that checkpoint's clock, and
 * the cursor moves there when it finishes. A long transaction holds the cursor, HOLD_MAX_MS at most.
 *
 * The cursor, the floor, the keys handed over in the window and the rows held are saved in
 * bot_gateway_feeds after a poll that handed rows over, SAVE_IDLE_MS apart otherwise, and on close.
 * A feed resumed from them hands over what changed after them; a crash between a handover and its
 * save hands those rows over again. For RESUME_GRACE_MS a resumed feed reads only the rows stamped
 * at or after its start, from that start on every pass, and leaves the cursor in place. The pass
 * after that hands these rows over once more, for the bots that connected since.
 */
export class StampFeed<T extends Record<string, unknown>> {
  private readonly page: number
  private readonly pagesPerTick: number
  private readonly overlapMicros: number
  private readonly attempts: number
  private readonly gateway: string
  /** Null until started. Stamps at or before the floor predate start. */
  private cursorMicros: number | null = null
  private floorMicros = 0
  /** The database clock a first start takes; null until resume(). */
  private firstStart: string | null = null
  /** Date.now() before which a resumed feed reads only the rows stamped at or after firstStart. */
  private holdUntil = 0
  /** The unfinished pass: the position its next read follows, and the snapshot it started under. */
  private pass: { at: string; id: string; snapshot: Snapshot } | null = null
  /** The unfinished pass over the rows stamped at or after firstStart, while the feed holds. */
  private livePass: { at: string; id: string } | null = null
  /** Clocks of finished passes whose transactions may still be running, oldest first. */
  private checkpoints: Array<{ clockMicros: number; next: bigint }> = []
  private holding = false
  /** key -> stamp handed over, for rows at or after the window start. */
  private readonly seen = new Map<string, number>()
  /** key -> Date.now() of the handover during the hold of the stamp in `seen`, until it is repeated. */
  private readonly early = new Map<string, number>()
  /** key -> failed handovers of that stamp, for the page the pass is held at. */
  private readonly failures = new Map<string, { micros: number; tries: number }>()
  /** Rows handed over or held since the last save. */
  private unsaved = false
  private savedCursor: number | null = null
  private savedAt = 0
  private saveFailed = false
  private closed = false
  private running: Promise<void> | null = null

  constructor(private readonly opts: StampFeedOptions) {
    this.page = opts.page ?? 200
    this.pagesPerTick = opts.pagesPerTick ?? 10
    this.overlapMicros = (opts.overlapMs ?? 30_000) * 1000
    this.attempts = opts.attempts ?? 10
    this.gateway = opts.gateway || 'default'
  }

  /** Starts at the database clock `now`: nothing stamped earlier is handed over. */
  start(now: string) {
    this.cursorMicros = timestampMicros(now)
    this.floorMicros = this.cursorMicros
  }

  started(): boolean {
    return this.cursorMicros !== null
  }

  /**
   * Starts where the gateway's feed stopped, RESUME_GRACE_MS from now, or at the database clock
   * `now` when it has no saved position. Polls read the position again until it is read.
   */
  async resume(now: string): Promise<void> {
    if (this.started()) return
    this.firstStart = now
    await this.restore()
  }

  /** The saved position, read; false, logged, when it cannot be read. */
  private async restore(): Promise<boolean> {
    const { name, rpc } = this.opts
    const { data, error } = await Promise.resolve(supabase
      .from(POSITIONS)
      .select('position, state')
      .eq('gateway', this.gateway)
      .eq('feed', rpc)
      .maybeSingle())
      .then((answer) => answer, (thrown) => ({ data: null, error: { message: reason(thrown) } }))
    if (error) {
      console.error(`${name} feed: saved position unreadable:`, error.message)
      return false
    }
    const position = typeof data?.position === 'string' ? timestampMicros(data.position) : NaN
    if (!Number.isFinite(position)) {
      this.start(this.firstStart!)
      return true
    }
    const state = (data!.state ?? {}) as SavedState
    this.cursorMicros = position
    this.floorMicros = Number.isFinite(state.floor) ? Math.min(state.floor!, position) : position
    for (const entry of Array.isArray(state.seen) ? state.seen : []) {
      if (typeof entry?.[0] !== 'string' || !Number.isFinite(entry[1])) continue
      this.seen.set(entry[0], entry[1])
      if (Number.isFinite(entry[2])) this.early.set(entry[0], entry[2]!)
    }
    for (const entry of Array.isArray(state.held) ? state.held : []) {
      if (typeof entry?.[0] === 'string' && Number.isFinite(entry[1]) && Number.isFinite(entry[2])) {
        this.failures.set(entry[0], { micros: entry[1], tries: entry[2] })
      }
    }
    this.savedCursor = position
    this.savedAt = Date.now()
    this.holdUntil = Date.now() + RESUME_GRACE_MS
    console.log(`${name} feed resumes after ${microsTimestamp(position)}`)
    return true
  }

  private windowStart(): number {
    return Math.max((this.cursorMicros ?? 0) - this.overlapMicros, this.floorMicros)
  }

  /**
   * Reads what moved and hands each page's undelivered rows to `handle`, in stamp order. `handle`
   * answers the rows it did not deliver; a throw fails the page.
   */
  poll(handle: Handler<T>): Promise<void> {
    if (this.closed) return Promise.resolve()
    const run = this.pollOnce(handle).finally(() => {
      if (this.running === run) this.running = null
    })
    this.running = run
    return run
  }

  /** Stops at the page in hand and saves where the feed stopped. */
  async close(): Promise<void> {
    this.closed = true
    await this.running?.catch(() => {})
    if (this.cursorMicros !== null && (this.unsaved || this.cursorMicros !== this.savedCursor)) await this.save()
  }

  private async pollOnce(handle: Handler<T>): Promise<void> {
    if (this.cursorMicros === null && (this.firstStart === null || !(await this.restore()))) return
    await this.read(handle, Date.now() < this.holdUntil)
    if (this.unsaved || (this.cursorMicros !== this.savedCursor && Date.now() - this.savedAt >= SAVE_IDLE_MS)) {
      await this.save()
    }
  }

  /** A pass's next pages. `live`: the hold's pass, which moves no cursor. */
  private async read(handle: Handler<T>, live: boolean): Promise<void> {
    const { name, rpc, column, key } = this.opts
    if (live) {
      this.livePass ??= { at: microsTimestamp(timestampMicros(this.firstStart!)), id: NIL_UUID }
    } else if (!this.pass) {
      const snapshot = await this.snapshot()
      if (!snapshot) return
      this.pass = { at: microsTimestamp(this.windowStart()), id: NIL_UUID, snapshot }
    }
    const pass = live ? this.livePass! : this.pass!
    for (let page = 0; page < this.pagesPerTick; page++) {
      if (this.closed) return
      const { data, error } = await supabase
        .rpc(rpc, { p_after_at: pass.at, p_after_id: pass.id, p_limit: this.page })
        .then((answer) => answer, (thrown) => ({ data: null, error: { message: reason(thrown) } }))
      if (error || typeof data?.now !== 'string' || !Array.isArray(data.rows)) {
        console.error(`${name} feed:`, error?.message ?? 'malformed answer')
        return
      }
      const rows = data.rows as T[]
      const fresh = rows.filter((row) => {
        const micros = timestampMicros(String(row[column]))
        const id = String(row[key])
        return micros > this.floorMicros && (this.seen.get(id) !== micros || (!live && this.early.has(id)))
      })
      if (fresh.length > 0 && (await this.handOver(fresh, handle, live)) > 0) return
      const last = rows[rows.length - 1]
      if (last) {
        pass.at = String(last[column])
        pass.id = String(last[key])
      }
      if (rows.length < this.page) {
        if (live) {
          this.livePass = null
          return
        }
        this.finish(this.pass!.snapshot)
        this.pass = null
        this.prune()
        return
      }
    }
  }

  /** Upserts the cursor, the floor, the keys handed over and the rows held; logged once while it fails. */
  private async save(): Promise<void> {
    const { name, rpc } = this.opts
    const cursor = this.cursorMicros!
    const seen = [...this.seen].slice(-SEEN_SAVED_MAX)
      .map(([id, micros]) => (this.early.has(id) ? [id, micros, this.early.get(id)] : [id, micros]))
    const held = [...this.failures].map(([id, failure]) => [id, failure.micros, failure.tries])
    const { error } = await Promise.resolve(supabase
      .from(POSITIONS)
      .upsert({
        gateway: this.gateway,
        feed: rpc,
        position: microsTimestamp(cursor),
        state: { floor: this.floorMicros, seen, held },
        saved_at: new Date().toISOString(),
      }, { onConflict: 'gateway,feed' }))
      .then((answer) => answer, (thrown) => ({ error: { message: reason(thrown) } }))
    if (error) {
      if (!this.saveFailed) console.error(`${name} feed: position not saved; saved again on the next poll:`, error.message)
      this.saveFailed = true
      return
    }
    this.saveFailed = false
    this.unsaved = false
    this.savedCursor = cursor
    this.savedAt = Date.now()
  }

  /** feed_snapshot; null, logged, when it fails. */
  private async snapshot(): Promise<Snapshot | null> {
    const { data, error } = await supabase
      .rpc(SNAPSHOT_RPC)
      .then((answer) => answer, (thrown) => ({ data: null, error: { message: reason(thrown) } }))
    if (error || typeof data?.now !== 'string' || !XID8.test(String(data.xmin)) || !XID8.test(String(data.next))) {
      console.error(`${this.opts.name} feed:`, error?.message ?? 'malformed snapshot')
      return null
    }
    return { clockMicros: timestampMicros(data.now), xmin: BigInt(data.xmin), next: BigInt(data.next) }
  }

  /** Moves the cursor past the checkpoints the finished pass, read under `snapshot`, covered. */
  private finish(snapshot: Snapshot) {
    let cursor = this.cursorMicros!
    while (this.checkpoints.length > 0 && this.checkpoints[0].next <= snapshot.xmin) {
      cursor = Math.max(cursor, this.checkpoints.shift()!.clockMicros)
    }
    // Every transaction below next had ended: this pass saw every row stamped up to its own clock.
    if (snapshot.xmin >= snapshot.next) cursor = Math.max(cursor, snapshot.clockMicros)
    else this.checkpoints.push({ clockMicros: snapshot.clockMicros, next: snapshot.next })
    const held = this.checkpoints.length > 0 && snapshot.clockMicros - cursor > HOLD_MAX_MS * 1000
    if (held && !this.holding) {
      console.error(`${this.opts.name} feed: a transaction open over ${HOLD_MAX_MS / 60_000} minutes; rows it commits stamped before ${microsTimestamp(snapshot.clockMicros - HOLD_MAX_MS * 1000)} are not sent`)
    }
    this.holding = held
    while (this.checkpoints.length > 0 && snapshot.clockMicros - cursor > HOLD_MAX_MS * 1000) {
      cursor = Math.max(cursor, this.checkpoints.shift()!.clockMicros)
    }
    this.cursorMicros = cursor
  }

  /**
   * Marks the rows `handle` delivers or that used their attempts; the number left for the next poll.
   * A `live` page keeps the attempts of rows held for the pass that follows the hold.
   */
  private async handOver(
    fresh: T[],
    handle: Handler<T>,
    live: boolean,
  ): Promise<number> {
    const { name, column, key } = this.opts
    const now = Date.now()
    const since: RepeatedSince<T> = (row) => {
      const id = String(row[key])
      return this.seen.get(id) === timestampMicros(String(row[column])) ? this.early.get(id) : undefined
    }
    let failed: ReadonlyArray<FeedFailure<T>>
    try {
      failed = (await handle(fresh, since)) ?? []
    } catch (error) {
      failed = fresh.map((row) => ({ row, error }))
    }
    this.unsaved = true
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
      if (live) {
        this.early.set(id, now)
        this.failures.delete(id)
      } else {
        this.early.delete(id)
      }
    }
    if (held === 0 && !live) this.failures.clear()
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
