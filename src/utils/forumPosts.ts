/** State and order of a forum's posts, as list_forum_posts decides them. */

export interface ForumPostState {
  archived?: boolean | null
  /** The idle sweep archived the thread (threads.auto_archived). */
  auto_archived?: boolean | null
}

export interface ForumPostOrder {
  id: string
  pinned?: boolean | null
  created_at: string
  last_message_at?: string | null
}

export type ForumPostSort = 'activity' | 'creation'

function timeOf(value: string | null | undefined): number {
  if (!value) return 0
  const t = new Date(value).getTime()
  return Number.isNaN(t) ? 0 : t
}

/** Closed by a person. A post the idle sweep archived stays among the open ones. */
export function isPostClosed(post: ForumPostState): boolean {
  return !!post.archived && !post.auto_archived
}

/** A message later than the read marker. Without a marker nothing is unread. */
export function isPostUnread(lastMessageAt: string | null | undefined, readAt: string | null | undefined): boolean {
  const read = timeOf(readAt)
  return read > 0 && timeOf(lastMessageAt) > read
}

/** The later of two timestamps; null when neither is one. */
export function laterOf(a: string | null | undefined, b: string | null | undefined): string | null {
  const at = timeOf(a)
  const bt = timeOf(b)
  if (!at && !bt) return null
  return at >= bt ? a! : b!
}

/** Sort key of list_forum_posts: 'activity' is the later of the last message and the creation. */
export function postSortTime(post: ForumPostOrder, sort: ForumPostSort): number {
  const created = timeOf(post.created_at)
  return sort === 'creation' ? created : Math.max(timeOf(post.last_message_at), created)
}

/** Order of list_forum_posts: the pinned post first when `pinnedFirst`, then sort key and id, descending. */
export function comparePosts(sort: ForumPostSort, pinnedFirst: boolean) {
  return (a: ForumPostOrder, b: ForumPostOrder): number => {
    if (pinnedFirst && !!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1
    const byTime = postSortTime(b, sort) - postSortTime(a, sort)
    if (byTime !== 0) return byTime
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
  }
}

/**
 * The open and the closed list of a forum from every loaded row. The pinned post is in the open
 * list whatever its state.
 */
export function splitPosts<T extends ForumPostState & ForumPostOrder>(
  rows: T[],
  sort: ForumPostSort,
): { open: T[]; closed: T[] } {
  const seen = new Set<string>()
  const open: T[] = []
  const closed: T[] = []
  for (const row of rows) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    if (row.pinned || !isPostClosed(row)) open.push(row)
    else closed.push(row)
  }
  open.sort(comparePosts(sort, true))
  closed.sort(comparePosts(sort, false))
  return { open, closed }
}

/** Same keys holding the same values (===). */
export function sameFields(a: object, b: object): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key])
}

/**
 * A fresh first page merged into the loaded rows: known rows take the fresh copy in place, new
 * rows go in front. A row the fresh page bumped keeps its place: the next page's cursor is
 * pageCursor, not the last row.
 */
export function mergeFirstPage<T extends { id: string }>(loaded: T[], fresh: T[]): T[] {
  const byId = new Map(fresh.map((row) => [row.id, row]))
  const known = new Set(loaded.map((row) => row.id))
  return [
    ...fresh.filter((row) => !known.has(row.id)),
    ...loaded.map((row) => byId.get(row.id) ?? row),
  ]
}

/** Microseconds since the epoch: timestamptz carries microseconds, Date milliseconds. */
function micros(value: string): number {
  const ms = new Date(value).getTime()
  if (Number.isNaN(ms)) return 0
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? ''
  return ms * 1000 + Number(fraction.slice(3, 6).padEnd(3, '0'))
}

/**
 * Keyset cursor of the next page: the loaded row lowest in (sort_at, id), as list_forum_posts
 * orders. The pinned post is outside the keyset (its own arm of the first page). Null without an
 * unpinned row.
 */
export function pageCursor<T extends { id: string; sort_at: string; pinned?: boolean | null }>(rows: T[]): T | null {
  let oldest: T | null = null
  let oldestAt = 0
  for (const row of rows) {
    if (row.pinned) continue
    const at = micros(row.sort_at)
    if (!oldest || at < oldestAt || (at === oldestAt && row.id < oldest.id)) {
      oldest = row
      oldestAt = at
    }
  }
  return oldest
}

/**
 * Ids of `held` rows a fresh first page of the same list leaves out: deleted, or out of the
 * list's filters. A last page holds every row; another holds every row at or above its cursor
 * (pageCursor) in (sort_at, id), and says nothing of the rows below. The pinned post sorts by its
 * sort_at here: the first page holds it wherever it sorts.
 */
export function goneFromFirstPage<T extends { id: string; sort_at: string; pinned?: boolean | null }>(
  held: readonly T[],
  fresh: T[],
  freshHasMore: boolean,
): Set<string> {
  const shown = new Set(fresh.map((row) => row.id))
  const cursor = freshHasMore ? pageCursor(fresh) : null
  const gone = new Set<string>()
  if (freshHasMore && !cursor) return gone
  const cursorAt = cursor ? micros(cursor.sort_at) : 0
  for (const row of held) {
    if (shown.has(row.id)) continue
    if (cursor) {
      const at = micros(row.sort_at)
      if (at < cursorAt || (at === cursorAt && row.id < cursor.id)) continue
    }
    gone.add(row.id)
  }
  return gone
}

/** Fields of a post the threads store draws over its list row, in the groups one write changes together. */
const LIVE_POST_GROUPS = [
  ['name'],
  ['archived', 'auto_archived'],
  ['locked'],
  ['pinned'],
  ['applied_tags'],
  ['message_count', 'last_message_at'],
] as const

export type LivePostField = typeof LIVE_POST_GROUPS[number][number]
export type LivePostState = Partial<Record<LivePostField, unknown>>

/** Copy of the live fields of a post or a held thread entry. */
export function livePostState(entry: object): LivePostState {
  const state: LivePostState = {}
  for (const group of LIVE_POST_GROUPS) {
    for (const field of group) {
      const value = (entry as Record<string, unknown>)[field]
      state[field] = Array.isArray(value) ? [...value] : value
    }
  }
  return state
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => x === b[i])
  return a === b
}

/**
 * Live fields a list row gives the held entry of its post. `before` is the entry when the read
 * started, `held` the entry when it answered. A group no write changed in between takes the
 * row's values; a group written meanwhile, or an entry first held meanwhile, is newer than the
 * row and keeps its own.
 */
export function freshPostFields(row: LivePostState, held: LivePostState, before: LivePostState | undefined): LivePostState {
  const fresh: LivePostState = {}
  if (!before) return fresh
  for (const group of LIVE_POST_GROUPS) {
    if (group.some((field) => !sameValue(held[field], before[field]))) continue
    if (group.every((field) => row[field] === undefined || sameValue(held[field], row[field]))) continue
    for (const field of group) {
      const value = row[field]
      if (value !== undefined) fresh[field] = Array.isArray(value) ? [...value] : value
    }
  }
  return fresh
}
