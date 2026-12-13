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

/**
 * A fresh first page merged into the loaded rows: known rows take the fresh copy in place, new
 * rows go in front, so the last row stays the oldest loaded one (the next page's cursor).
 */
export function mergeFirstPage<T extends { id: string }>(loaded: T[], fresh: T[]): T[] {
  const byId = new Map(fresh.map((row) => [row.id, row]))
  const known = new Set(loaded.map((row) => row.id))
  return [
    ...fresh.filter((row) => !known.has(row.id)),
    ...loaded.map((row) => byId.get(row.id) ?? row),
  ]
}
