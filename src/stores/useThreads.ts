/**
 * Client-side thread index shared by the parent-message indicator, the
 * threads modal, the channel sidebar and the thread panel.
 *
 * Entries are updated in place, so a view holding an entry sees every later
 * upsert. Server rows arrive from channel and server fetches and from
 * `thread:*` server-structure broadcasts. Optimistic entries carry a
 * `temp-thread-` id until create_thread returns; a server row for the same
 * parent message absorbs the optimistic entry, whichever arrives first.
 */
import { defineStore } from 'pinia'
import type { Message } from '@/types'
import { threadService, type ThreadWithDetails } from '@/services/ThreadService'
import { findOptimisticMatchIndex, getRandomId, isOptimisticId } from '@/stores/shared/optimisticMessages'
import { insertMessageSorted, placeStoredRow } from '@/stores/shared/messageCacheUtils'
import { gapCursor, noteAnswered, noteDelivered } from '@/stores/shared/gapFill'
import { cursorOf } from '@/utils/messageWindow'
import { debug } from '@/utils/debug'
import { forgetJoinedThread, isJoinedThread } from '@/stores/shared/joinedThreads'
import { useProfileStore } from '@/stores/useProfile'

export const OPTIMISTIC_THREAD_PREFIX = 'temp-thread-'

export function isOptimisticThreadId(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(OPTIMISTIC_THREAD_PREFIX)
}

/** Client-only fields a server row never carries; kept across upserts. */
export interface ThreadClientFields {
  /** Local replies sent but not confirmed; holds message_count at its local value. */
  pending_replies?: number
}

/** threads columns the idle sweep reads and writes; absent on an instance before 1.9.10. */
export interface ThreadIdleFields {
  /** The idle sweep archived the thread (auto_archive_threads). */
  auto_archived?: boolean
  /** Last change of name, archive state, lock, pin or tags. */
  state_changed_at?: string | null
}

export type StoredThread = ThreadWithDetails & ThreadClientFields & ThreadIdleFields

export interface ThreadBroadcast {
  type?: string
  restricted?: boolean
  new?: Partial<ThreadWithDetails> & { id?: string }
  old?: Partial<ThreadWithDetails> & { id?: string }
}

export interface OptimisticThreadInput {
  parent: Message
  name: string
  channelId: string
  channelName?: string
  serverId?: string
  creatorId?: string
  autoArchiveDuration?: 60 | 1440 | 4320 | 10080
}

function timeOf(value: unknown): number {
  if (!value) return 0
  const t = new Date(value as string).getTime()
  return Number.isNaN(t) ? 0 : t
}

/** Most recent activity first; threads without replies sort by creation. */
function byActivity(a: StoredThread, b: StoredThread): number {
  const at = timeOf(a.last_message_at) || timeOf(a.created_at)
  const bt = timeOf(b.last_message_at) || timeOf(b.created_at)
  return bt - at
}

/**
 * Auto-archive expiry, evaluated client-side between server sweeps. As auto_archive_threads():
 * idle counts from the later of the last message and the last state change, so a reopened
 * thread gets a full window.
 */
export function isThreadExpired(thread: StoredThread, now = Date.now()): boolean {
  if (!thread.last_message_at || !thread.auto_archive_duration) return false
  const active = Math.max(timeOf(thread.last_message_at), timeOf(thread.state_changed_at))
  return active + thread.auto_archive_duration * 60_000 <= now
}

/**
 * Copies defined fields of `incoming` onto `target`. Undefined never erases:
 * list reads leave enrichment fields undefined.
 */
function assignDefined(target: StoredThread, incoming: Partial<StoredThread>): void {
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined) (target as any)[key] = value
  }
}

/**
 * Reconciles freshly fetched thread messages with the list on screen.
 * Kept from `local`: optimistic sends, rows delivered by realtime during the
 * fetch, and older pages outside a truncated fetch window. Everything else in
 * the fetch window is replaced by the fetch.
 */
export function mergeFreshThreadMessages(
  local: Message[],
  fresh: Message[],
  options: { freshHasMore: boolean; arrivedDuringFetch: ReadonlySet<string> },
): Message[] {
  const freshIds = new Set(fresh.map(m => m.id))
  const oldest = fresh.length ? timeOf(fresh[0].created_at) : Infinity
  const kept = local.filter(m => {
    if (freshIds.has(m.id)) return false
    if (isOptimisticId(m.id) || options.arrivedDuringFetch.has(m.id)) return true
    return options.freshHasMore && timeOf(m.created_at) < oldest
  })
  if (!kept.length) return fresh
  return [...fresh, ...kept].sort((a, b) => timeOf(a.created_at) - timeOf(b.created_at))
}

/**
 * A reply delivered by realtime, by the channel list's rule: a row held by id stays, the
 * optimistic row of the same send (client_nonce, else author and content) gives way to it, any
 * other reply is added by created_at. False when `list` held it already.
 */
export function landThreadReply(list: Message[], reply: Message): boolean {
  noteDelivered([reply])
  if (list.some(m => m.id === reply.id)) return false
  const pending = findOptimisticMatchIndex(list, reply)
  if (pending !== -1) placeStoredRow(list, list[pending].id, reply)
  else insertMessageSorted(list, reply)
  return true
}

/**
 * noteAnswered for a reply its send answer places, unless realtime or a read placed it first: in
 * `shown`, the view's list of the thread (null while it shows another), or in the thread's message
 * cache. A delivered row noted as answered-only holds the gap cursor before it.
 */
export function noteAnsweredReply(threadId: string, id: string, shown: readonly Message[] | null): void {
  const delivered = !!shown?.some(m => m.id === id)
    || !!threadService.getCachedMessages(threadId, { allowStale: true })?.messages.some(m => m.id === id)
  if (!delivered) noteAnswered(id)
}

/** One page of a thread's replies (ThreadService.getThreadMessages). */
export type ThreadReplyRead = (options: { after?: string; force?: boolean }) =>
  Promise<{ messages: Message[]; has_more: boolean }>

/**
 * Replies a Realtime gap kept from a thread's list. `list` returns the list on screen, or null once
 * the view shows another thread. Replies newer than the newest delivered one (gapCursor), or than
 * `from`, land by landThreadReply, in place. A full page is the thread's newest page and may leave
 * missed replies behind it: it then replaces the stored rows and `hasMore` is set. Rows that arrive
 * during the read stay. Null when the view moved on.
 */
export async function fillThreadGap(
  list: () => Message[] | null,
  read: ThreadReplyRead,
  from?: Pick<Message, 'id' | 'created_at'>,
): Promise<{ messages: Message[]; added: Message[]; hasMore?: boolean } | null> {
  const held = list()
  if (!held) return null
  const heldIds = new Set(held.map(m => m.id))
  const after = cursorOf(from ?? gapCursor(held))
  const page = await read(after ? { after } : { force: true })
  noteDelivered(page.messages)
  const now = list()
  if (!now) return null
  if (!after || page.has_more) {
    const arrivedDuringFetch = new Set(now.filter(m => !heldIds.has(m.id)).map(m => m.id))
    return {
      messages: mergeFreshThreadMessages(now, page.messages, { freshHasMore: false, arrivedDuringFetch }),
      added: page.messages.filter(m => !heldIds.has(m.id)),
      hasMore: page.has_more,
    }
  }
  return { messages: now, added: page.messages.filter(reply => landThreadReply(now, reply)) }
}

const channelLoads = new Map<string, Promise<void>>()

/**
 * Window, in ms, of a thread's restricted reads: the first event reads at once, the events after
 * it within the window make one read at its end.
 */
export const RESTRICTED_READ_DELAY = 3000

// Open restricted-read windows by thread id. `trailing`: events arrived since the window's read
// started, after its snapshot or not; `insert`: an insert is among them.
const restrictedReads = new Map<string, { timer: ReturnType<typeof setTimeout>; trailing: boolean; insert: boolean }>()
// thread:delete count by thread id: a read that spans one drops what it read.
const threadDeletes = new Map<string, number>()
// Restricted threads a read returned as stubs: held nowhere, and read again on the update that
// settles them.
const restrictedStubs = new Set<string>()
// Channels whose thread list loadChannelThreads read.
const listedChannels = new Set<string>()

/** Page size of the channel read; a full page may be truncated. */
export const CHANNEL_THREAD_PAGE = 50

export const useThreadsStore = defineStore('threads', {
  state: () => ({
    byId: {} as Record<string, StoredThread>,
    /** Parent message id -> thread id. */
    byParent: {} as Record<string, string>,
    /** The thread open in the side panel (ThreadView): the sidebar lists it while open. */
    panelThreadId: null as string | null,
  }),

  getters: {
    threadForMessage: (state) => (messageId: string): StoredThread | undefined => {
      const id = state.byParent[messageId]
      return id ? state.byId[id] : undefined
    },

    channelThreads: (state) => (channelId: string, options: { includeArchived?: boolean } = {}): StoredThread[] =>
      Object.values(state.byId)
        .filter(t => t.channel_id === channelId && (options.includeArchived || !t.archived))
        .sort(byActivity),

    /** Unarchived and not past auto-archive expiry. */
    activeChannelThreads: (state) => (channelId: string): StoredThread[] => {
      const now = Date.now()
      return Object.values(state.byId)
        .filter(t => t.channel_id === channelId && !t.archived && !isThreadExpired(t, now))
        .sort(byActivity)
    },
  },

  actions: {
    _index(thread: StoredThread): void {
      if (thread.parent_message_id) this.byParent[thread.parent_message_id] = thread.id
    },

    /**
     * Merges a row into the entry with the same id, in place. A server row
     * whose parent message holds an optimistic entry absorbs that entry.
     */
    upsert(incoming: Partial<StoredThread> & { id: string }): StoredThread {
      const existing = this.byId[incoming.id]
      if (existing) {
        const next = { ...incoming }
        if ((existing.pending_replies ?? 0) > 0 && next.message_count !== undefined) {
          next.message_count = Math.max(next.message_count, existing.message_count ?? 0)
        }
        assignDefined(existing, next)
        this._index(existing)
        return existing
      }

      const parentId = incoming.parent_message_id
      const optimisticId = parentId ? this.byParent[parentId] : undefined
      if (optimisticId && isOptimisticThreadId(optimisticId) && !isOptimisticThreadId(incoming.id)) {
        return this._absorb(optimisticId, incoming)
      }

      this.byId[incoming.id] = { ...incoming } as StoredThread
      const stored = this.byId[incoming.id]
      this._index(stored)
      return stored
    },

    /**
     * Re-keys an optimistic entry to its server id, keeping client fields.
     * The object keeps its identity, so a view holding it follows the re-key.
     */
    _absorb(optimisticId: string, incoming: Partial<StoredThread> & { id: string }): StoredThread {
      const optimistic = this.byId[optimisticId]
      delete this.byId[optimisticId]
      const existing = this.byId[incoming.id]
      if (existing) {
        for (const [key, value] of Object.entries(optimistic)) {
          if (key !== 'id' && (existing as any)[key] === undefined) (existing as any)[key] = value
        }
        assignDefined(existing, incoming)
        if ((optimistic.pending_replies ?? 0) > 0) {
          existing.message_count = Math.max(existing.message_count ?? 0, optimistic.message_count ?? 0)
        }
        this._index(existing)
        return existing
      }
      const next = { ...incoming }
      if ((optimistic.pending_replies ?? 0) > 0 && next.message_count !== undefined) {
        next.message_count = Math.max(next.message_count, optimistic.message_count ?? 0)
      }
      assignDefined(optimistic, next)
      optimistic.id = incoming.id
      this.byId[incoming.id] = optimistic
      const stored = this.byId[incoming.id]
      this._index(stored)
      return stored
    },

    remove(threadId: string): void {
      const thread = this.byId[threadId]
      if (!thread) return
      delete this.byId[threadId]
      const parentId = thread.parent_message_id
      if (parentId && this.byParent[parentId] === threadId) delete this.byParent[parentId]
    },

    removeByParent(messageId: string): void {
      const id = this.byParent[messageId]
      if (id) this.remove(id)
    },

    /**
     * Re-reads a thread after one of its messages, or its starter, was deleted: the deletion
     * that leaves a thread with no message deletes it (migration 20261106200001). An absent row
     * drops the entry and the thread's caches; a failed read leaves both.
     */
    async reconcileAfterMessageDelete(threadId: string): Promise<void> {
      if (isOptimisticThreadId(threadId)) return
      try {
        const row = await threadService.getThreadRow(threadId)
        if (row) {
          this.upsert(row)
          return
        }
        this.remove(threadId)
        threadService.clearThreadCache(threadId)
      } catch (error) {
        debug.warn('Thread re-read after a delete failed:', error)
      }
    },

    patch(threadId: string, fields: Partial<StoredThread>): void {
      const thread = this.byId[threadId]
      if (thread) Object.assign(thread, fields)
      if (fields.is_member === false) forgetJoinedThread(threadId)
    },

    /**
     * A complete read is authoritative for the channel: entries absent from
     * `rows` are dropped (unarchived ones only unless `includeArchived`).
     * Optimistic entries stay. A truncated read only adds and updates.
     */
    ingestChannel(
      channelId: string,
      rows: ThreadWithDetails[],
      options: { includeArchived?: boolean; complete?: boolean } = {},
    ): void {
      if (options.complete === false) {
        for (const row of rows) this.upsert(row)
        return
      }
      const returned = new Set(rows.map(r => r.id))
      for (const thread of Object.values(this.byId)) {
        if (thread.channel_id !== channelId || returned.has(thread.id)) continue
        if (isOptimisticThreadId(thread.id)) continue
        if (options.includeArchived || !thread.archived) this.remove(thread.id)
      }
      for (const row of rows) this.upsert(row)
    },

    loadChannelThreads(channelId: string, options: { includeArchived?: boolean } = {}): Promise<void> {
      const key = `${channelId}:${options.includeArchived ? 'all' : 'open'}`
      const inflight = channelLoads.get(key)
      if (inflight) return inflight
      const run = (async () => {
        const rows = await threadService.getChannelThreads(channelId, {
          includeArchived: options.includeArchived,
          limit: CHANNEL_THREAD_PAGE,
        })
        this.ingestChannel(channelId, rows, { ...options, complete: rows.length < CHANNEL_THREAD_PAGE })
        listedChannels.add(channelId)
      })().finally(() => channelLoads.delete(key))
      channelLoads.set(key, run)
      return run
    },

    /**
     * server-structure `thread:*` event. Restricted events carry ids and channel_id only; one
     * without channel_id is read. No event carries this account's membership. A thread
     * first seen here has none until thread:joined says so, except one an update reopens: the
     * sidebar's read holds unarchived threads only, so its membership is read. A restricted update
     * does not say whether it reopens, and is read too. A restricted event of a channel `canView`
     * refuses is dropped unread: threads RLS follows the channel's. A stub (federation_status
     * 'stub') is in no list (ThreadService NOT_STUB_THREAD); the update that settles it adds it.
     *
     * A restricted thread:update fires per reply. It is read for a thread held here or read as a
     * stub, of a channel whose threads a list here holds, or one this account is a member of (a
     * reply can reopen a thread no read holds; the sidebar reads unarchived threads only); an insert
     * is always read. A thread's first event reads at once; the events after it within
     * RESTRICTED_READ_DELAY make one read at the window's end.
     */
    async applyBroadcast(event: ThreadBroadcast, canView?: (channelId: string) => boolean): Promise<void> {
      const type = event?.type
      if (!type) return
      if (type === 'thread:delete') {
        const id = event.old?.id
        if (id) {
          const open = restrictedReads.get(id)
          if (open) clearTimeout(open.timer)
          restrictedReads.delete(id)
          threadDeletes.set(id, (threadDeletes.get(id) ?? 0) + 1)
          restrictedStubs.delete(id)
          this.remove(id)
        }
        return
      }
      const id = event.new?.id
      if (!id) return
      if (event.restricted) {
        const channelId = event.new?.channel_id
        if (channelId && canView && !canView(channelId)) return
        const insert = type === 'thread:insert'
        if (this._joinRestrictedWindow(id, insert)) return
        const read = insert || !!this.byId[id] || restrictedStubs.has(id) || !channelId || this._listsChannel(channelId)
        const member = !read && await this._joinedIn(channelId!, id)
        if (!read && !member) return
        // Events during the membership read join the window the first of them opens.
        if (!read && this._joinRestrictedWindow(id, insert)) return
        this._openRestrictedWindow(id)
        await this._readRestricted(id, insert, member)
        return
      }
      if (event.new?.federation_status === 'stub') return
      this.upsert(event.new as Partial<StoredThread> & { id: string })
      const thread = this.byId[id]
      if (!thread || thread.is_member !== undefined) return
      const reopened = type === 'thread:update' && event.old?.archived === true && event.new?.archived === false
      if (reopened) await this.readMembership(id)
      else thread.is_member = false
    },

    /** A thread list here holds the threads of `channelId`: the channel's own, or entries of it. */
    _listsChannel(channelId: string): boolean {
      return listedChannels.has(channelId) || Object.values(this.byId).some(t => t.channel_id === channelId)
    },

    /**
     * This account is a member of thread `id` of `channelId`, by one read of its memberships in the
     * channel per session (isJoinedThread). A failed read counts as none.
     */
    async _joinedIn(channelId: string, id: string): Promise<boolean> {
      const profileId = useProfileStore().profileId
      if (!profileId) return false
      try {
        return await isJoinedThread(profileId, channelId, id)
      } catch (error) {
        debug.warn('Joined thread read failed:', error)
        return false
      }
    },

    /** An event of a thread whose restricted-read window is open: the window's end reads it. */
    _joinRestrictedWindow(id: string, insert: boolean): boolean {
      const open = restrictedReads.get(id)
      if (!open) return false
      open.trailing = true
      open.insert ||= insert
      return true
    },

    _openRestrictedWindow(id: string): void {
      const timer = setTimeout(() => this._closeRestrictedWindow(id), RESTRICTED_READ_DELAY)
      restrictedReads.set(id, { timer, trailing: false, insert: false })
    },

    /** Events within the window make one read, which opens the next window. */
    _closeRestrictedWindow(id: string): void {
      const open = restrictedReads.get(id)
      if (!open) return
      restrictedReads.delete(id)
      if (!open.trailing) return
      this._openRestrictedWindow(id)
      void this._readRestricted(id, open.insert)
    },

    /**
     * One read of a restricted thread. A thread:delete during it drops what it read. `member`: the
     * membership read found this account a member.
     */
    async _readRestricted(id: string, insert: boolean, member = false): Promise<void> {
      const deletes = threadDeletes.get(id) ?? 0
      let row: Awaited<ReturnType<typeof threadService.getThreadRow>> = null
      let failed = false
      try {
        row = await threadService.getThreadRow(id)
      } catch (error) {
        failed = true
        debug.warn('Restricted thread refresh failed:', error)
      }
      if (failed || (threadDeletes.get(id) ?? 0) !== deletes) return
      if (row?.federation_status === 'stub') {
        restrictedStubs.add(id)
        return
      }
      restrictedStubs.delete(id)
      if (row) this.upsert(row)
      else this.remove(id)
      const thread = this.byId[id]
      if (!thread || thread.is_member !== undefined) return
      if (member) thread.is_member = true
      else if (insert) thread.is_member = false
      else await this.readMembership(id)
    },

    /** Reads this account's membership of a held thread whose membership is unknown. */
    async readMembership(threadId: string): Promise<void> {
      if (!this.byId[threadId] || this.byId[threadId].is_member !== undefined) return
      try {
        const member = await threadService.isThreadMember(threadId)
        const thread = this.byId[threadId]
        if (thread && thread.is_member === undefined) thread.is_member = member
      } catch (error) {
        debug.warn('Thread membership read failed:', error)
      }
    },

    /** thread:joined user event: this account joined the thread (a mention, another session). */
    async applyJoined(threadId: string): Promise<void> {
      const held = this.byId[threadId]
      if (held) {
        held.is_member = true
        held.left = false
        return
      }
      try {
        const thread = await threadService.getThread(threadId, true)
        if (thread) this.upsert({ ...thread, is_member: true, left: false })
      } catch (error) {
        debug.warn('Joined thread read failed:', error)
      }
    },

    addOptimistic(input: OptimisticThreadInput): StoredThread {
      const id = `${OPTIMISTIC_THREAD_PREFIX}${getRandomId()}`
      const parentAuthor = input.parent.user_id
      const memberCount = parentAuthor && parentAuthor !== input.creatorId ? 2 : 1
      return this.upsert({
        id,
        channel_id: input.channelId,
        parent_message_id: input.parent.id,
        name: input.name,
        created_by: input.creatorId ?? '',
        created_at: new Date().toISOString(),
        archived: false,
        locked: false,
        auto_archive_duration: input.autoArchiveDuration ?? 1440,
        message_count: 0,
        member_count: memberCount,
        channel_name: input.channelName,
        server_id: input.serverId,
        parent_message: input.parent,
        is_member: true,
        participants: input.creatorId ? [{ id: input.creatorId }] : undefined,
      })
    },

    /** Binds an optimistic entry to the id create_thread returned. */
    reconcileOptimistic(optimisticId: string, serverId: string): StoredThread | undefined {
      if (this.byId[optimisticId]) return this._absorb(optimisticId, { id: serverId })
      return this.byId[serverId]
    },
  },
})
