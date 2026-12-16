// The federation_delivery_queue functions of migration 20261217100006_federation_delivery_lanes.sql
// over rows held in memory: federation_due_deliveries, federation_paced_hold and
// federation_paced_after. pgTAP 456 holds the SQL to the same rules.

import { createHash } from 'node:crypto'

type Row = Record<string, any>

const PACED = 10

/** Epoch ms of a timestamp; a missing one sorts last, as NULL does in an ascending ORDER BY. */
const at = (value: unknown) => {
  const ms = Date.parse(String(value ?? ''))
  return Number.isNaN(ms) ? Infinity : ms
}
const byId = (a: Row, b: Row) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
const order = (x: number, y: number) => (x === y ? 0 : x < y ? -1 : 1)

/** Lowercased host[:port] of an inbox URL, as the migration's pattern reads it. */
export function instanceOf(url: unknown): string | null {
  const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]+)/.exec(String(url ?? ''))
  return m ? m[1].toLowerCase() : null
}

/** Each row with `n`, its number within its instance, up to `perInstance`. */
function firstPerInstance(rows: Row[], perInstance: number): Array<{ n: number; r: Row }> {
  const seen = new Map<string | null, number>()
  return rows.map((r) => {
    const key = instanceOf(r.target_inbox_url)
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    return { n, r }
  }).filter(({ n }) => n <= perInstance)
}

export function dueDeliveries(queue: Row[], args: Row): Row[] {
  const now = at(args.p_now)
  const due = queue.filter((r) => r.status === 'pending' && at(r.next_attempt_at) <= now)
  const byAge = (a: Row, b: Row) => order(a.priority, b.priority) || order(at(a.created_at), at(b.created_at)) || byId(a, b)
  const turn = (r: Row) => createHash('md5').update(`${instanceOf(r.target_inbox_url) ?? ''}${args.p_now}`).digest('hex')
  const numbered = firstPerInstance(due.filter((r) => r.priority < PACED).sort(byAge), args.p_instance_rows)
  const instances = new Set(numbered.filter((p) => p.n === 1)
    .map(({ r }) => ({ r, turn: turn(r) }))
    .sort((a, b) => order(a.r.priority, b.r.priority) || (a.turn < b.turn ? -1 : 1))
    .slice(0, Math.floor(args.p_live_rows / args.p_instance_rows))
    .map(({ r }) => instanceOf(r.target_inbox_url)))
  const live = numbered.map((p) => p.r).filter((r) => instances.has(instanceOf(r.target_inbox_url))).sort(byAge)
  const paced = firstPerInstance(due.filter((r) => r.priority === PACED)
    .sort((a, b) => order(at(a.next_attempt_at), at(b.next_attempt_at)) || byId(a, b)), args.p_instance_rows)
    .slice(0, args.p_paced_rows)
    .map((p) => p.r)
  return [...live, ...paced].map((r) => ({ ...r }))
}

export function pacedHold(queue: Row[], args: Row): number {
  const failed = queue.find((r) => r.id === args.p_id && r.status === 'pending' && r.priority === PACED)
  if (!failed) return 0
  const later = queue
    .filter((r) => r !== failed && r.status === 'pending' && r.priority === PACED && r.attempts === 0
      && r.target_inbox_url === failed.target_inbox_url && at(r.created_at) === at(failed.created_at))
    .sort((a, b) => order(at(a.next_attempt_at), at(b.next_attempt_at)) || byId(a, b))
  let moved = 0
  later.forEach((r, i) => {
    const slot = at(failed.next_attempt_at) + (i + 1) * args.p_step_ms
    if (at(r.next_attempt_at) < slot) {
      r.next_attempt_at = new Date(slot).toISOString()
      moved++
    }
  })
  return moved
}

export function pacedAfter(queue: Row[], args: Row): string | null {
  const pending = queue.filter((r) => r.target_inbox_url === args.p_inbox && r.status === 'pending' && r.priority === PACED)
  const held = new Set(pending.filter((r) => r.attempts > 0).map((r) => at(r.created_at)))
  const last = pending
    .filter((r) => r.attempts === 0 && !held.has(at(r.created_at)))
    .sort((a, b) => order(at(b.next_attempt_at), at(a.next_attempt_at)))[0]
  return last?.next_attempt_at ?? null
}

/** supabase.rpc over `queue()` for the three functions; null for any other. */
export function queueRpc(queue: () => Row[], fn: string, args: Row): { data: unknown; error: null } | null {
  if (fn === 'federation_due_deliveries') return { data: dueDeliveries(queue(), args), error: null }
  if (fn === 'federation_paced_hold') return { data: pacedHold(queue(), args), error: null }
  if (fn === 'federation_paced_after') return { data: pacedAfter(queue(), args), error: null }
  return null
}
