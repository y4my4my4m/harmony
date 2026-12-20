// Shared message-cache primitives used by both useChat (channels) and
// useDM (conversations). Both stores keep a Map<contextId, cache-entry>
// and a created_at-sorted message array; these helpers encode the rules
// once so the two sides can't drift.

import type { Message } from '@/types'
import { debug } from '@/utils/debug'

export interface MessageCacheEntry {
  messages: Message[]
  lastFetchedAt: Date
  oldestMessageId: string | null
  allMessagesLoaded: boolean
  lastModified?: Date
}

// Messages retained per backgrounded conversation. 4 pages at the 50-row
// fetch size.
export const MAX_CACHED_MESSAGES = 200

/** Age, in ms, below which the first open of a prefetched page re-reads none of its rows. */
export const PREFETCH_CURRENT_MS = 10_000

// Trims a backgrounded conversation to its newest MAX_CACHED_MESSAGES.
// Arrays are created_at-ascending; the drop is from the front.
// Not for the on-screen conversation: the store renders this array.
//
// Dropping messages reopens pagination: allMessagesLoaded is restored
// verbatim on cache re-entry and gates the scroll-up sentinel, so leaving it
// set strands the trimmed history behind a closed gate. oldestMessageId
// follows the new front of the array.
export function trimCachedMessages(
  cache: Map<string, Pick<MessageCacheEntry, 'messages' | 'allMessagesLoaded' | 'oldestMessageId'>>,
  conversationId: string | null | undefined
): void {
  const entry = conversationId ? cache.get(conversationId) : undefined
  if (!entry || entry.messages.length <= MAX_CACHED_MESSAGES) return
  entry.messages.splice(0, entry.messages.length - MAX_CACHED_MESSAGES)
  entry.allMessagesLoaded = false
  entry.oldestMessageId = entry.messages[0]?.id ?? null
}

// Sorted insert by created_at. Realtime messages are usually newest, so
// append is the O(1) fast path; out-of-order arrivals binary-insert.
export function insertMessageSorted(arr: Message[], msg: Message): void {
  const msgTime = new Date(msg.created_at).getTime()
  if (arr.length === 0 || new Date(arr[arr.length - 1].created_at).getTime() <= msgTime) {
    arr.push(msg)
    return
  }
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (new Date(arr[mid].created_at).getTime() <= msgTime) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  arr.splice(lo, 0, msg)
}

const isPending = (m: Message): boolean =>
  (typeof m.id === 'string' && m.id.startsWith('temp-')) || !!(m as { sending?: boolean }).sending

const timeOf = (m: Message): number => new Date(m.created_at).getTime()

/**
 * Replaces the pending row `pendingId` with the stored row `stored`, placed by its server
 * created_at. The row starts where the pending one was and moves past neighbouring server rows
 * on the wrong side of its timestamp. Pending and failed rows bound the move: they carry the
 * client clock, keep the typed order of the rows around them, and a failed row stays where it
 * is. A stored row `arr` already holds by id, delivered by realtime, stays as it is and the
 * pending row goes: an id appears once. False when `arr` holds no such pending row.
 */
export function placeStoredRow(arr: Message[], pendingId: string, stored: Message): boolean {
  let index = arr.findIndex((m) => m.id === pendingId)
  if (index === -1) return false
  arr.splice(index, 1)
  if (arr.some((m) => m.id === stored.id)) return true
  const at = timeOf(stored)
  while (index > 0 && !isPending(arr[index - 1]) && timeOf(arr[index - 1]) > at) index--
  while (index < arr.length && !isPending(arr[index]) && timeOf(arr[index]) <= at) index++
  arr.splice(index, 0, stored)
  return true
}

/**
 * A newest page followed by the pending and failed rows of the entry it replaces, which exist on this
 * client only. A row whose message the page holds (id, client_nonce) is dropped. At the end, whatever
 * their time: a first row older than the page would be the next older page's cursor.
 */
export function withPendingOf(page: Message[], replaced: Pick<MessageCacheEntry, 'messages'> | undefined): Message[] {
  const unsent = (replaced?.messages ?? []).filter((m) => {
    const nonce = m.metadata?.client_nonce
    return isPending(m) && !page.some((row) => row.id === m.id || (!!nonce && row.metadata?.client_nonce === nonce))
  })
  return [...page, ...unsent]
}

export function isCacheEntryFresh(
  entry: Pick<MessageCacheEntry, 'lastFetchedAt'> | undefined,
  validityMs: number
): boolean {
  if (!entry) return false
  return Date.now() - entry.lastFetchedAt.getTime() < validityMs
}

/**
 * Marks an entry that lacks rows of a Realtime gap: the next open reads the page. Live rows still
 * land in it, and an older page loaded into it leaves it expired.
 */
export function expireCacheEntry(entry: Pick<MessageCacheEntry, 'lastFetchedAt'> | undefined): void {
  if (entry) entry.lastFetchedAt = new Date(0)
}

// Drops the least-recently-fetched entry once the cache exceeds maxSize.
export function evictOldestCacheEntry(
  cache: Map<string, Pick<MessageCacheEntry, 'lastFetchedAt'>>,
  maxSize: number
): void {
  if (cache.size <= maxSize) return

  let oldestTime = new Date()
  let oldestKey = ''
  cache.forEach((entry, key) => {
    if (entry.lastFetchedAt < oldestTime) {
      oldestTime = entry.lastFetchedAt
      oldestKey = key
    }
  })

  if (oldestKey) {
    cache.delete(oldestKey)
    debug.log(`Evicted message cache entry: ${oldestKey}`)
  }
}

// Waits for a concurrent fetch of the same reply message to land in the
// cache (50ms poll), resolving null if the other fetch gave up.
export function waitForPendingReplyFetch(
  messageId: string,
  replyCache: Map<string, Message>,
  inFlight: Set<string>
): Promise<Message | null> {
  return new Promise((resolve) => {
    const checkCache = () => {
      if (replyCache.has(messageId)) {
        resolve(replyCache.get(messageId)!)
      } else if (!inFlight.has(messageId)) {
        resolve(null)
      } else {
        setTimeout(checkCache, 50)
      }
    }
    checkCache()
  })
}
