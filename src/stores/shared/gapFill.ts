// Reads of a message list after a Realtime gap: the cursor they start from and the held rows
// they read again.

import type { Message } from '@/types'
import { supabase } from '@/supabase'
import { realtimeConnectionManager } from '@/services/RealtimeConnectionManager'
import { isPendingRow, rowTime } from '@/utils/messageWindow'

type Row = Pick<Message, 'id' | 'created_at'> & { sending?: boolean }

/** Cursor of a list that holds its channel, conversation or thread from the start: every row is after it. */
export const LIST_START: Pick<Message, 'id' | 'created_at'> = { id: '', created_at: new Date(0) }

/**
 * Cursor of a gap read that follows a page read the topic joined during: the newest row of the page
 * (oldest first), or LIST_START for an empty page. A row realtime delivered after the join is newer
 * than rows committed between the page's snapshot and the join; as a cursor it skips them.
 */
export function pageCursor(page: readonly Pick<Message, 'id' | 'created_at'>[]): Pick<Message, 'id' | 'created_at'> {
  return page.at(-1) ?? LIST_START
}

/**
 * Ids of rows shown from this client's own insert answer that neither realtime nor a read has
 * delivered. A send answered while the transport is down is newer than the messages others sent
 * during the drop; as a cursor it skips them.
 */
const answeredOnly = new Set<string>()

export function noteAnswered(id: string): void {
  answeredOnly.add(id)
}

export function noteDelivered(rows: Iterable<{ id: string }>): void {
  for (const row of rows) answeredOnly.delete(row.id)
}

export function forgetAnswered(): void {
  answeredOnly.clear()
}

/**
 * The newest row realtime or a read delivered: the cursor of a gap-fill read. Pending and failed
 * rows carry the client clock; answered-only rows may postdate rows never delivered.
 */
export function gapCursor<T extends Row>(rows: readonly T[]): T | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]
    if (!isPendingRow(row) && !answeredOnly.has(row.id)) return row
  }
  return undefined
}

/**
 * A read of the rows after `cursor` that came back full without reaching back to it: rows between
 * the read and the list may be missing.
 */
export function leavesHole(page: readonly Row[], cursor: Row, limit: number): boolean {
  const at = rowTime(cursor)
  return page.length >= limit && !page.some((m) => rowTime(m) <= at)
}

/** Time, in ms, a jump to a row already in the list keeps that list from a catch-up's reload. */
export const JUMP_HOLD_MS = 10_000

/** A list cut back to `cursor`, where the gap after it starts. Pending rows stay. */
export function rowsBeforeGap<T extends Row>(rows: readonly T[], cursor: Row): T[] {
  return rows.filter((m) => isPendingRow(m) || rowTime(m) <= rowTime(cursor))
}

/** Held rows a gap re-reads, newest first. */
export const HELD_REREAD = 50

type HeldRow = Row & {
  updated_at?: unknown
  is_pinned?: boolean | null
  is_deleted?: boolean | null
  thread_id?: string | null
}

/** Columns the change check of rereadHeldRows compares. */
const CHANGE_COLUMNS = 'id, created_at, updated_at, is_pinned, is_deleted, thread_id'

/**
 * Changes a gap may have hidden on held rows: edits and soft deletes (updated_at), pins and
 * thread moves (no updated_at move, migration 20261009000001). A primary-key read of the change
 * columns of the newest HELD_REREAD server rows, then one of the full rows that differ.
 * `changed` holds those full rows; `gone` the ids a read no longer returns (deleted, or no longer
 * visible).
 */
export async function rereadHeldRows(
  rows: readonly HeldRow[],
): Promise<{ changed: Record<string, any>[]; gone: string[] }> {
  const held: HeldRow[] = []
  for (let i = rows.length - 1; i >= 0 && held.length < HELD_REREAD; i--) {
    if (!isPendingRow(rows[i])) held.push(rows[i])
  }
  if (!held.length) return { changed: [], gone: [] }
  const { data, error } = await supabase.from('messages').select(CHANGE_COLUMNS).in('id', held.map((m) => m.id))
  if (error) throw error
  const read = new Map((data ?? []).map((row: any) => [row.id as string, row]))
  const differ: string[] = []
  const gone: string[] = []
  for (const mine of held) {
    const theirs = read.get(mine.id)
    if (!theirs) {
      gone.push(mine.id)
      continue
    }
    const edited = rowTime({ created_at: theirs.updated_at ?? theirs.created_at })
      !== rowTime({ created_at: mine.updated_at ?? mine.created_at })
    if (
      edited
      || !!theirs.is_pinned !== !!mine.is_pinned
      || !!theirs.is_deleted !== !!mine.is_deleted
      || (theirs.thread_id ?? null) !== (mine.thread_id ?? null)
    ) differ.push(mine.id)
  }
  if (!differ.length) return { changed: [], gone }
  const full = await supabase.from('messages').select('*').in('id', differ)
  if (full.error) throw full.error
  const fullRows = new Map((full.data ?? []).map((row: any) => [row.id as string, row]))
  const changed: Record<string, any>[] = []
  for (const id of differ) {
    const row = fullRows.get(id)
    if (row) changed.push(row)
    else gone.push(id)
  }
  return { changed, gone }
}

/**
 * A join of `channelName` under way on an open socket. Its gap fill reads after the join; a
 * catch-up read sent before the join is answered from an earlier snapshot, and rows committed
 * between that snapshot and the join reach neither.
 */
export function joinUnderWay(channelName: string): boolean {
  const socket = (supabase as unknown as { realtime?: { isConnected?: () => boolean } }).realtime
  if (socket?.isConnected?.() !== true) return false
  const status = realtimeConnectionManager.getSubscriptionStatus(channelName)
  return status === 'connecting' || status === 'reconnecting'
}

/** Ids of the polls held rows show. */
export function pollIdsOf(rows: readonly Pick<Message, 'content'>[]): string[] {
  const ids = new Set<string>()
  for (const row of rows) {
    if (!Array.isArray(row.content)) continue
    for (const part of row.content as any[]) {
      if (part?.type === 'poll' && typeof part.pollId === 'string') ids.add(part.pollId)
    }
  }
  return [...ids]
}
