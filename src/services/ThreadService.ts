import { useToast } from 'vue-toastification'
import { supabase } from '@/supabase'
import { i18n } from '@/i18n'
import { debug } from '@/utils/debug'
import type { Thread, ThreadMember, Message } from '@/types'
import { authContextService } from '@/services/AuthContextService'
import { ensureMessageEmbeds } from '@/utils/messageEmbedUtils'
import {
  channelEncryptionError,
  channelRequiresEncryption,
  encryptAfterPlaintextRefusal,
  encryptChannelContent,
  isChannelEncryptedRefusal,
  type EncryptedChannelPayload,
} from '@/services/core/channelMessageEncryption'
import { messageTextLength } from '@/utils/messageContentUtils'
import { messageLimits } from '@/services/core/messageLimits'
import { blockedMessageRejection, moderationRejectionFromError, notifyBlockedRename } from '@/services/AutoModService'
import { hasCapability } from '@/services/instanceCapabilities'
import { processMessageDecryption } from '@/utils/messageDecryption'
import { botAuthorId } from '@/utils/messageAuthor'
import { userDataService } from '@/services/userDataService'

/**
 * PostgREST filter of the threads a list shows. A stub (federation_status 'stub',
 * federation-backend threadStubs.ts) is a federated thread whose own activity has not arrived.
 */
const NOT_STUB_THREAD = 'federation_status.is.null,federation_status.neq.stub'

// Thread Types

export interface CreateThreadParams {
  message_id: string
  name: string
  auto_archive_duration?: 60 | 1440 | 4320 | 10080 // minutes
}

export interface UpdateThreadParams {
  name?: string
  archived?: boolean
  locked?: boolean
  auto_archive_duration?: 60 | 1440 | 4320 | 10080
}

export interface ThreadWithDetails extends Thread {
  channel_name?: string
  server_id?: string
  creator_username?: string
  creator_display_name?: string
  creator_avatar_url?: string
  recent_message_count?: number
  parent_message?: Message
  is_member?: boolean
  /** The account left it (thread_departures): off its sidebar until it joins or posts again. */
  left?: boolean
  muted?: boolean
  unread_count?: number
  last_message_preview?: string
  participants?: Array<{ id: string; display_name?: string }>
}

export interface ThreadMessagesResult {
  messages: Message[]
  has_more: boolean
  oldest_id?: string
}

// Thread Service Class

interface ThreadMessageCache {
  messages: Message[]
  lastFetchedAt: Date
  oldestMessageId?: string
  hasMore: boolean
}

class ThreadService {
  private threadCache = new Map<string, ThreadWithDetails>()
  private memberCache = new Map<string, ThreadMember[]>()
  
  // Professional message caching system (same pattern as useChat/useDM)
  private messageCache = new Map<string, ThreadMessageCache>()
  private cacheValidityDuration = 5 * 60 * 1000 // 5 minutes
  private maxCacheSize = 50 // Maximum number of threads to cache

  /**
   * Check if thread messages are cached and fresh (without fetching)
   * Used by UI to decide if loading indicator should be shown
   */
  hasValidMessageCache(threadId: string): boolean {
    const cached = this.messageCache.get(threadId)
    if (!cached) return false
    
    const cacheAge = Date.now() - cached.lastFetchedAt.getTime()
    return cacheAge < this.cacheValidityDuration
  }

  /**
   * Cached messages for instant rendering; null if absent. Stale entries are
   * returned only with `allowStale`, for callers that revalidate at once.
   */
  getCachedMessages(threadId: string, options: { allowStale?: boolean } = {}): ThreadMessagesResult | null {
    const cached = this.messageCache.get(threadId)
    if (!cached) return null

    const cacheAge = Date.now() - cached.lastFetchedAt.getTime()
    if (cacheAge >= this.cacheValidityDuration && !options.allowStale) return null
    
    return {
      messages: [...cached.messages],
      has_more: cached.hasMore,
      oldest_id: cached.oldestMessageId,
    }
  }

  // Thread CRUD Operations

  /**
   * Creates a thread from a message; resolves to the id create_thread
   * returns. No read follows: name, channel, parent and creator are known
   * before the call.
   */
  async createThread(params: CreateThreadParams): Promise<string> {
    const { data, error } = await supabase.rpc('create_thread', {
      p_message_id: params.message_id,
      p_name: params.name,
      p_auto_archive_duration: params.auto_archive_duration || 1440,
    })

    if (error || !data) {
      debug.error('Failed to create thread:', error)
      throw threadCreateError(error, 'create_thread returned no id')
    }
    return data as string
  }

  /**
   * Starts a thread in a channel with no parent message; resolves to its id.
   * create_channel_thread posts the 'started a thread' notice as the parent.
   */
  async createChannelThread(channelId: string, name: string): Promise<string> {
    const { data, error } = await supabase.rpc('create_channel_thread', {
      p_channel_id: channelId,
      p_name: name,
    })

    if (error || !data) {
      debug.error('Failed to create channel thread:', error)
      throw threadCreateError(error, 'create_channel_thread returned no id')
    }
    return data as string
  }

  /** Seeds the metadata cache with a thread assembled on the client. */
  primeThread(thread: ThreadWithDetails): void {
    this.threadCache.set(thread.id, { ...thread })
  }

  /**
   * Get a single thread by ID. One read for the row, then the channel,
   * creator, parent message and membership reads in parallel.
   */
  async getThread(threadId: string, forceRefresh = false): Promise<ThreadWithDetails | null> {
    if (!forceRefresh && this.threadCache.has(threadId)) {
      return this.threadCache.get(threadId)!
    }

    try {
      // Simple query without FK hints - fetch thread data directly
      const { data, error } = await supabase
        .from('threads')
        .select('*')
        .eq('id', threadId)
        .single()

      if (error) throw error

      const channelRead = data.channel_id
        ? supabase.from('channels').select('name, server_id').eq('id', data.channel_id).single()
        : null
      const creatorRead = data.created_by
        ? supabase.from('profiles').select('username, display_name, avatar_url').eq('id', data.created_by).single()
        : null
      const parentRead = data.parent_message_id
        ? supabase.from('messages').select('id, channel_id, content, encrypted, encryption_metadata, is_pinned, user_id, bot_id, created_at, is_system, metadata').eq('id', data.parent_message_id).single()
        : null
      const membershipRead = (async () => {
        try {
          const profileId = await authContextService.getCurrentProfileId()
          const { data: membership } = await supabase
            .from('thread_members')
            .select('id')
            .eq('thread_id', threadId)
            .eq('user_id', profileId)
            .maybeSingle()
          return !!membership
        } catch {
          // User not authenticated or profile not found
          return false
        }
      })()

      const [channelRes, creatorRes, parentRes, isMember] = await Promise.all([
        channelRead, creatorRead, parentRead, membershipRead,
      ])
      const channelData = channelRes?.data ?? null
      const creatorData = creatorRes?.data ?? null
      const parentMessage = parentRes?.data
        ? await this.withBotAuthor((await this.readableMessages([parentRes.data as unknown as Message]))[0])
        : null

      const thread: ThreadWithDetails = {
        ...data,
        channel_name: channelData?.name,
        server_id: channelData?.server_id,
        creator_username: creatorData?.username,
        creator_display_name: creatorData?.display_name,
        creator_avatar_url: creatorData?.avatar_url,
        parent_message: parentMessage,
        is_member: isMember,
      }

      this.threadCache.set(threadId, thread)
      return thread
    } catch (error) {
      debug.error('Failed to fetch thread:', error)
      return null
    }
  }

  /**
   * The message with `bot` set from the user cache when a bot is its author (botAuthorId):
   * getForeignAuthor reads the name and avatar there. Unchanged when the bot cannot be read.
   */
  private async withBotAuthor(message: Message): Promise<Message> {
    const botId = botAuthorId(message)
    if (!botId) return message
    await userDataService.ensureBotsLoaded([botId])
    const bot = userDataService.getUser(botId)
    if (!bot) return message
    return {
      ...message,
      bot: { id: bot.id, username: bot.username, display_name: bot.displayName, avatar_url: bot.avatarUrl ?? null },
    } as Message
  }

  /**
   * Get threads for a channel
   */
  async getChannelThreads(
    channelId: string,
    options: {
      includeArchived?: boolean
      limit?: number
      offset?: number
      /** Threads whose name contains this text, in any letter case. */
      search?: string
    } = {}
  ): Promise<ThreadWithDetails[]> {
    const { includeArchived = false, limit = 50, offset = 0 } = options
    const search = options.search?.trim()

    try {
      const { columns, profileId } = await this.listColumns()
      let query = supabase
        .from('threads')
        .select(columns)
        .eq('channel_id', channelId)
        .or(NOT_STUB_THREAD)
        .order('last_message_at', { ascending: false, nullsFirst: false })
        .range(offset, offset + limit - 1)

      if (profileId) query = query.eq('thread_members.user_id', profileId)
      if (!includeArchived) {
        query = query.eq('archived', false)
      }
      // LIKE wildcards in the text match themselves.
      if (search) query = query.ilike('name', `%${search.replace(/[\\%_]/g, '\\$&')}%`)

      const { data, error } = await query

      if (error) throw error

      return (data || []).map((t: any) => ({
        ...this.withMembership(t),
        channel_name: undefined, // Will be fetched if needed
        server_id: undefined,
        creator_username: undefined,
        creator_display_name: undefined,
        creator_avatar_url: undefined,
      }))
    } catch (error) {
      debug.error('Failed to fetch channel threads:', error)
      return []
    }
  }

  /**
   * Alias for getChannelThreads for component compatibility
   */
  async getThreadsForChannel(channelId: string): Promise<ThreadWithDetails[]> {
    return this.getChannelThreads(channelId)
  }

  /**
   * Threads of a server, across its channels, most recently active first. `joined`: only the
   * threads this account is a member of, read through its memberships (none when signed out).
   */
  async getServerThreads(
    serverId: string,
    options: {
      archived?: boolean
      limit?: number
      joined?: boolean
    } = {}
  ): Promise<ThreadWithDetails[]> {
    const { archived = false, limit = 20, joined = false } = options

    try {
      // First get all channels for this server
      const { data: channels, error: channelsError } = await supabase
        .from('channels')
        .select('id, name')
        .eq('server_id', serverId)

      if (channelsError) throw channelsError
      if (!channels || channels.length === 0) return []

      const channelIds = channels.map(c => c.id)
      const channelMap = new Map(channels.map(c => [c.id, c.name]))

      const { columns, profileId } = await this.listColumns(joined)
      if (joined && !profileId) return []
      let query = supabase
        .from('threads')
        .select(columns)
        .in('channel_id', channelIds)
        .or(NOT_STUB_THREAD)
        .order('last_message_at', { ascending: false, nullsFirst: false })
        .limit(limit)

      if (profileId) query = query.eq('thread_members.user_id', profileId)
      if (!archived) {
        query = query.eq('archived', false)
      }

      const { data, error } = await query

      if (error) throw error

      return (data || []).map((t: any) => ({
        ...this.withMembership(t),
        channel_name: channelMap.get(t.channel_id),
        server_id: serverId,
      }))
    } catch (error) {
      debug.error('Failed to fetch server threads:', error)
      return []
    }
  }

  /**
   * Membership embeds in the list's own request: no list row waits on a second round trip.
   * `joinedOnly`: an inner embed, so the list holds this account's threads only.
   */
  private async listColumns(joinedOnly = false): Promise<{ columns: string; profileId: string | null }> {
    const profileId = await authContextService.getCurrentProfileId().catch(() => null)
    if (!profileId) return { columns: '*', profileId }
    if (joinedOnly) return { columns: '*, thread_members!inner(user_id)', profileId }
    const departures = hasCapability('thread-departures') ? ', thread_departures(user_id)' : ''
    return { columns: `*, thread_members(user_id)${departures}`, profileId }
  }

  /** `is_member` and `left` from the embeds. Signed out, the read has no embeds and both stay undefined. */
  private withMembership(row: any): ThreadWithDetails {
    const { thread_members: members, thread_departures: departures, ...thread } = row
    if (members === undefined) return thread
    return { ...thread, is_member: members.length > 0, left: (departures?.length ?? 0) > 0 }
  }

  /** The stored thread after this account joined, left or posted. Imported late: the store imports this service. */
  private markMembership(threadId: string, member: boolean): void {
    this.threadCache.delete(threadId)
    this.memberCache.delete(threadId)
    void import('@/stores/useThreads')
      .then(({ useThreadsStore }) => useThreadsStore().patch(threadId, { is_member: member, left: !member }))
      .catch((error) => debug.warn('Thread membership update failed:', error))
  }

  /**
   * Get threads the current user is a member of
   */
  async getUserThreads(serverId?: string): Promise<ThreadWithDetails[]> {
    try {
      const profileId = await authContextService.getCurrentProfileId()

      const { data, error } = await supabase
        .from('thread_members')
        .select(`
          thread:threads (
            *,
            channels!threads_channel_id_fkey (
              name,
              server_id
            ),
            profiles!threads_created_by_fkey (
              username,
              display_name,
              avatar_url
            )
          )
        `)
        .eq('user_id', profileId)

      if (error) throw error

      let threads: ThreadWithDetails[] = (data || [])
        .map((tm: any) => tm.thread)
        .filter((t: any): t is NonNullable<typeof t> => t !== null)
        .map((t: any) => ({
          ...t,
          channel_name: t.channels?.name,
          server_id: t.channels?.server_id,
          creator_username: t.profiles?.username,
          creator_display_name: t.profiles?.display_name,
          creator_avatar_url: t.profiles?.avatar_url,
          is_member: true,
        }))

      if (serverId) {
        threads = threads.filter(t => t.server_id === serverId)
      }

      threads.sort((a, b) => {
        const aTime = a.last_message_at ? new Date(a.last_message_at as any).getTime() : 0
        const bTime = b.last_message_at ? new Date(b.last_message_at as any).getTime() : 0
        return bTime - aTime
      })

      return threads
    } catch (error) {
      debug.error('Failed to fetch user threads:', error)
      return []
    }
  }

  /**
   * Update a thread
   */
  async updateThread(threadId: string, params: UpdateThreadParams): Promise<Thread | null> {
    try {
      const updateData: any = { ...params }
      
      // If archiving, set archived_at
      if (params.archived === true) {
        updateData.archived_at = new Date().toISOString()
      } else if (params.archived === false) {
        updateData.archived_at = null
      }

      const { data, error } = await supabase
        .from('threads')
        .update(updateData)
        .eq('id', threadId)
        .select()
        .maybeSingle()

      if (error) throw error

      if (!data) {
        debug.error('Thread update returned no data - insufficient permissions or thread not found')
        return null
      }
      // AutoMod keeps the old name in place of a blocked one (automod_thread_name_guard). Any
      // other stored name is the asked one as sanitize_entity_name stores it.
      if (typeof params.name === 'string' && (data as Thread).name !== storedThreadName(params.name)) {
        await notifyBlockedRename((data as Thread).channel_id)
      }

      // Invalidate cache
      this.threadCache.delete(threadId)

      return data as Thread
    } catch (error) {
      debug.error('Failed to update thread:', error)
      return null
    }
  }

  /**
   * Deletes a thread: MANAGE_THREADS or the server's owner, or its author while it is unlocked
   * and holds no one else's message (threads_delete_authorized). Resolves true once the row is gone, also when it was
   * gone already. A refusal, which deletes no row, or a failure shows a toast and rejects: the
   * caller keeps the thread.
   */
  async deleteThread(threadId: string): Promise<boolean> {
    const { data, error } = await supabase
      .from('threads')
      .delete()
      .eq('id', threadId)
      .select('id')

    if (error) {
      debug.error('Failed to delete thread:', error)
      useToast().error(i18n.global.t('chatNav.thread.deleteFailed'))
      throw error
    }
    if (!data?.length) {
      const { data: held } = await supabase.from('threads').select('id').eq('id', threadId).maybeSingle()
      if (held) {
        const refusal = new Error(i18n.global.t('chatNav.thread.deleteRefused'))
        useToast().error(refusal.message)
        throw refusal
      }
    }

    this.threadCache.delete(threadId)
    this.memberCache.delete(threadId)
    return true
  }

  /**
   * Archive a thread
   */
  async archiveThread(threadId: string): Promise<boolean> {
    const result = await this.updateThread(threadId, { archived: true })
    return result !== null
  }

  /**
   * Unarchive a thread
   */
  async unarchiveThread(threadId: string): Promise<boolean> {
    const result = await this.updateThread(threadId, { archived: false })
    return result !== null
  }

  /**
   * Lock a thread (prevent unarchiving by non-moderators)
   */
  async lockThread(threadId: string): Promise<boolean> {
    const result = await this.updateThread(threadId, { locked: true, archived: true })
    return result !== null
  }

  /**
   * Unlock a thread
   */
  async unlockThread(threadId: string): Promise<boolean> {
    const result = await this.updateThread(threadId, { locked: false })
    return result !== null
  }

  // Thread Membership

  /** Whether this account is a member of the thread. */
  async isThreadMember(threadId: string): Promise<boolean> {
    const profileId = await authContextService.getCurrentProfileId()
    const { data, error } = await supabase
      .from('thread_members')
      .select('id')
      .eq('thread_id', threadId)
      .eq('user_id', profileId)
      .maybeSingle()
    if (error) throw error
    return !!data
  }

  /**
   * Join a thread
   */
  async joinThread(threadId: string): Promise<boolean> {
    try {
      const profileId = await authContextService.getCurrentProfileId()

      const { error } = await supabase
        .from('thread_members')
        .upsert({
          thread_id: threadId,
          user_id: profileId,
        }, {
          onConflict: 'thread_id,user_id',
        })

      if (error) throw error

      this.markMembership(threadId, true)
      return true
    } catch (error) {
      debug.error('Failed to join thread:', error)
      return false
    }
  }

  /**
   * Leave a thread
   */
  async leaveThread(threadId: string): Promise<boolean> {
    try {
      if (hasCapability('thread-departures')) {
        const { error } = await supabase.rpc('leave_thread', { p_thread_id: threadId })
        if (error) throw error
      } else {
        const profileId = await authContextService.getCurrentProfileId()
        const { error } = await supabase
          .from('thread_members')
          .delete()
          .eq('thread_id', threadId)
          .eq('user_id', profileId)
        if (error) throw error
      }

      this.markMembership(threadId, false)
      return true
    } catch (error) {
      debug.error('Failed to leave thread:', error)
      return false
    }
  }

  /**
   * Get thread members
   */
  async getThreadMembers(threadId: string): Promise<ThreadMember[]> {
    if (this.memberCache.has(threadId)) {
      return this.memberCache.get(threadId)!
    }

    try {
      const { data, error } = await supabase
        .from('thread_members')
        .select(`
          *,
          profiles:user_id (
            id,
            username,
            display_name,
            avatar_url
          )
        `)
        .eq('thread_id', threadId)

      if (error) throw error

      const members = (data || []) as ThreadMember[]
      this.memberCache.set(threadId, members)
      return members
    } catch (error) {
      debug.error('Failed to fetch thread members:', error)
      return []
    }
  }

  /**
   * Update read position in thread
   */
  async markThreadAsRead(threadId: string, lastMessageId: string): Promise<boolean> {
    try {
      const profileId = await authContextService.getCurrentProfileId()

      const { error } = await supabase
        .from('thread_members')
        .update({
          last_read_message_id: lastMessageId,
          last_read_at: new Date().toISOString(),
        })
        .eq('thread_id', threadId)
        .eq('user_id', profileId)

      if (error) throw error

      this.memberCache.delete(threadId)
      return true
    } catch (error) {
      debug.error('Failed to mark thread as read:', error)
      return false
    }
  }

  /**
   * Mute/unmute thread notifications
   */
  async setThreadMuted(threadId: string, muted: boolean): Promise<boolean> {
    try {
      const profileId = await authContextService.getCurrentProfileId()

      const { error } = await supabase
        .from('thread_members')
        .update({ muted })
        .eq('thread_id', threadId)
        .eq('user_id', profileId)

      if (error) throw error

      this.memberCache.delete(threadId)
      return true
    } catch (error) {
      debug.error('Failed to update thread mute status:', error)
      return false
    }
  }

  // Thread Messages

  /**
   * Check if thread messages are cached and valid
   */
  private isCacheValid(threadId: string): boolean {
    if (!this.messageCache.has(threadId)) return false
    
    const cached = this.messageCache.get(threadId)!
    const now = new Date()
    const cacheAge = now.getTime() - cached.lastFetchedAt.getTime()
    
    return cacheAge < this.cacheValidityDuration
  }

  /**
   * Load messages from cache (instant loading)
   */
  private loadCachedMessages(threadId: string): ThreadMessagesResult | null {
    const cached = this.messageCache.get(threadId)
    if (cached && this.isCacheValid(threadId)) {
      debug.log(`Loading ${cached.messages.length} thread messages from cache: ${threadId}`)
      return {
        messages: [...cached.messages],
        has_more: cached.hasMore,
        oldest_id: cached.oldestMessageId,
      }
    }
    return null
  }

  /**
   * Evict oldest cache entries when limit is reached
   */
  private evictOldestCache(): void {
    if (this.messageCache.size <= this.maxCacheSize) return

    let oldestThreadId: string | null = null
    let oldestTime = new Date()

    this.messageCache.forEach((cache, threadId) => {
      if (cache.lastFetchedAt < oldestTime) {
        oldestTime = cache.lastFetchedAt
        oldestThreadId = threadId
      }
    })

    if (oldestThreadId) {
      this.messageCache.delete(oldestThreadId)
      debug.log(`Evicted thread message cache: ${oldestThreadId}`)
    }
  }

  /**
   * Add message to cache (for realtime updates)
   */
  addMessageToCache(threadId: string, message: Message): void {
    const cached = this.messageCache.get(threadId)
    if (cached) {
      if (!cached.messages.some(msg => msg.id === message.id)) {
        cached.messages.push(message)
        debug.log(`Added message to thread cache: ${message.id}`)
      }
    } else {
      this.evictOldestCache()
      this.messageCache.set(threadId, {
        messages: [message],
        lastFetchedAt: new Date(),
        hasMore: false,
      })
    }
  }

  /**
   * Update message in cache (for edits)
   */
  updateMessageInCache(threadId: string, messageId: string, updatedMessage: Message): void {
    const cached = this.messageCache.get(threadId)
    if (cached) {
      const index = cached.messages.findIndex(msg => msg.id === messageId)
      if (index !== -1) {
        cached.messages[index] = updatedMessage
        debug.log(`Updated message in thread cache: ${messageId}`)
      }
    }
  }

  /**
   * Remove message from cache (for deletes)
   */
  removeMessageFromCache(threadId: string, messageId: string): void {
    const cached = this.messageCache.get(threadId)
    if (cached) {
      cached.messages = cached.messages.filter(msg => msg.id !== messageId)
      debug.log(`Removed message from thread cache: ${messageId}`)
    }
  }


  /**
   * Get messages in a thread (with intelligent caching). `force` skips the
   * cache read and refreshes it.
   */
  async getThreadMessages(
    threadId: string,
    options: {
      limit?: number
      before?: string
      after?: string
      force?: boolean
    } = {}
  ): Promise<ThreadMessagesResult> {
    const { limit = 50, before, after, force = false } = options

    // For initial load (no pagination), check cache first
    if (!before && !after && !force) {
      const cached = this.messageCache.get(threadId)
      if (cached) {
        const cacheAge = Date.now() - cached.lastFetchedAt.getTime()
        
        // If cache is fresh (less than 5 minutes old), return instantly
        if (cacheAge < this.cacheValidityDuration) {
          debug.log(`Loading ${cached.messages.length} thread messages from cache instantly (age: ${Math.round(cacheAge / 1000)}s)`)
          return {
            messages: [...cached.messages],
            has_more: cached.hasMore,
            oldest_id: cached.oldestMessageId,
          }
        } else {
          debug.log(`Thread cache is stale (${Math.round(cacheAge / 1000)}s old), fetching from database`)
        }
      } else {
        debug.log(`No cache found for thread ${threadId}, fetching from database`)
      }
    }

    try {
      let query = supabase
        .from('messages')
        .select(`
          *,
          user:profiles!messages_user_id_fkey (
            id,
            username,
            display_name,
            avatar_url,
            color
          ),
          reactions:reactions (
            id,
            emoji_id,
            user_id,
            emojis!reactions_emoji_id_fkey (
              id,
              name,
              url
            )
          )
        `)
        .eq('thread_id', threadId)
        .eq('is_deleted', false)
        .order('created_at', { ascending: false })
        .limit(limit + 1)

      if (before) {
        query = query.lt('created_at', before)
      }
      if (after) {
        query = query.gt('created_at', after)
      }

      const { data, error } = await query

      if (error) throw error

      const messages = data || []
      const hasMore = messages.length > limit
      const resultMessages = await this.readableMessages(messages.slice(0, limit).reverse() as Message[])
      
      try {
        ensureMessageEmbeds(resultMessages)
      } catch (error) {
        debug.warn('Failed to prepare thread message embeds:', error)
      }

      const result: ThreadMessagesResult = {
        messages: resultMessages,
        has_more: hasMore,
        oldest_id: messages.length > 0 ? messages[messages.length - 1].id : undefined,
      }

      if (!before && !after) {
        this.evictOldestCache()
        this.messageCache.set(threadId, {
          messages: [...resultMessages],
          lastFetchedAt: new Date(),
          oldestMessageId: result.oldest_id,
          hasMore: hasMore,
        })
        debug.log(`Cached ${resultMessages.length} thread messages: ${threadId}`)
      } else if (before) {
        // Loading older messages - prepend to cache
        const cached = this.messageCache.get(threadId)
        if (cached) {
          cached.messages = [...resultMessages, ...cached.messages]
          cached.oldestMessageId = result.oldest_id
          cached.hasMore = hasMore
          debug.log(`Updated cache with ${resultMessages.length} older messages: ${threadId}`)
        }
      }

      return result
    } catch (error) {
      debug.error('Failed to fetch thread messages:', error)
      return { messages: [], has_more: false }
    }
  }

  /**
   * Send a message to a thread.
   *
   * Threads inherit their channel's encryption: the parent channel id is the
   * Megolm room and effective_channel_encryption, as last read, decides the
   * payload, as in CoreMessageService.sendChannelMessage, including the
   * encrypted second insert after a CHANNEL_ENCRYPTED refusal. A failure
   * inside an encrypted channel throws ENCRYPTION_REQUIRED with a `reason`;
   * `_options.allowPlaintextFallback` does not apply.
   *
   * Returns null when the thread cannot be loaded.
   */
  async sendThreadMessage(
    threadId: string,
    content: any[],
    replyTo?: string,
    extraMetadata?: Record<string, any>,
    _options?: { allowPlaintextFallback?: boolean }
  ): Promise<Message | null> {
    // Limits, identity and thread metadata are independent reads; a warm send has all three
    // cached. Limits are checked before encryption and the insert.
    const [limits, profileId, thread] = await Promise.all([
      messageLimits(),
      authContextService.getCurrentProfileId(),
      this.getThread(threadId),
    ])

    const textLen = messageTextLength(content as any)
    if (textLen > limits.maxLength) {
      const err: any = new Error(
        `Message is too long (${textLen.toLocaleString()} / ${limits.maxLength.toLocaleString()} characters).`,
      )
      err.code = 'MESSAGE_TOO_LONG'
      throw err
    }

    const fileParts = content.filter((p: any) => p?.type === 'file')
    if (fileParts.length > limits.maxMedia) {
      throw new Error(`Maximum ${limits.maxMedia} media attachments per message`)
    }

    if (!thread) return null

    // getThread carries the server id; the channel read covers entries cached without it.
    const serverIdOf = async (): Promise<string | null> => {
      const cached: string | null = (thread as any).server_id ?? null
      if (cached) return cached
      const { data: channelRow } = await supabase
        .from('channels')
        .select('server_id')
        .eq('id', thread.channel_id)
        .maybeSingle()
      return (channelRow as any)?.server_id ?? null
    }
    const encryptionParams = async () => ({
      serverId: await serverIdOf(),
      channelId: thread.channel_id,
      senderId: profileId,
      content,
    })

    const extra: Record<string, any> = { ...(extraMetadata || {}) }
    const row = (payload: EncryptedChannelPayload | null) => {
      const insertData: any = {
        thread_id: threadId,
        channel_id: thread.channel_id,
        user_id: profileId,
        content: payload ? payload.content : content,
        encrypted: !!payload,
        encryption_metadata: payload ? payload.encryption_metadata : null,
        ...(payload ? { media_paths: payload.media_paths } : {}),
      }
      if (replyTo) insertData.reply_to = replyTo
      insertData.metadata = { created_via: 'harmony_client', ...extra }
      return insertData
    }

    const encrypt = await channelRequiresEncryption(thread.channel_id)
    let insertData = row(encrypt ? await encryptChannelContent(await encryptionParams()) : null)

    // Array response: AutoMod drops a blocked row (zero rows), and PostgREST
    // rolls a zero-row .single() request back with the AutoMod event in it.
    const insert = () => supabase.from('messages').insert(insertData).select()
    let { data: rows, error } = await insert()

    // The channel was encrypted after the last read of its state.
    if (error && !encrypt && isChannelEncryptedRefusal(error)) {
      insertData = row(await encryptAfterPlaintextRefusal(await encryptionParams(), error))
      ;({ data: rows, error } = await insert())
    }

    if (error) {
      if (isChannelEncryptedRefusal(error)) {
        throw channelEncryptionError('changed', error)
      }
      const rejection = moderationRejectionFromError(error)
      if (rejection) throw Object.assign(new Error(rejection.message), { code: rejection.code, details: rejection.details })
      throw error
    }

    const data = rows?.[0]
    if (!data) {
      const rejection = await blockedMessageRejection(thread.channel_id)
      throw Object.assign(new Error(rejection.message), { code: rejection.code, details: rejection.details })
    }

    // Stats move in place. Dropping the entry would cost the next send a full
    // metadata read.
    const cachedThread = this.threadCache.get(threadId)
    if (cachedThread) {
      cachedThread.message_count = (cachedThread.message_count || 0) + 1
      cachedThread.last_message_id = (data as any).id
      cachedThread.last_message_at = (data as any).created_at
    }

    // The sender's own ciphertext shows the parts it was made from, as a sent channel message does.
    const message: Message = data.encrypted
      ? { ...(data as Message), content, decrypted: true }
      : data as Message

    try {
      ensureMessageEmbeds(message)
    } catch (embedError) {
      debug.warn('Failed to prepare embeds for sent thread message:', embedError)
    }

    this.markMembership(threadId, true)
    return message
  }

  /**
   * Thread rows with readable content. Replies and starters decrypt under the parent channel's
   * Megolm room; a row whose key is absent keeps its ciphertext, `encrypted` and not `decrypted`.
   */
  async readableMessages(rows: Message[]): Promise<Message[]> {
    try {
      return await processMessageDecryption(rows)
    } catch (error) {
      debug.warn('Failed to decrypt thread messages:', error)
      return rows
    }
  }

  /**
   * First message of each thread, as list_forum_posts reads a post's starter: the earliest by
   * (created_at, id) that is not the server's own, readable, with its bot author. One read of at
   * most `held` rows (the messages the threads hold together, 100 at most); a thread whose first
   * message lies past them is absent from the answer.
   */
  async firstMessages(threadIds: string[], held: number): Promise<Map<string, Message>> {
    const found = new Map<string, Message>()
    if (!threadIds.length) return found
    const { data, error } = await supabase
      .from('messages')
      .select('*')
      .in('thread_id', threadIds)
      .not('is_system', 'is', true)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(Math.min(Math.max(held, threadIds.length), 100))
    if (error) throw error
    const firsts: Message[] = []
    const seen = new Set<string>()
    for (const row of (data ?? []) as Message[]) {
      if (!row.thread_id || seen.has(row.thread_id)) continue
      seen.add(row.thread_id)
      firsts.push(row)
    }
    const readable = await this.readableMessages(firsts)
    for (const message of await Promise.all(readable.map((m) => this.withBotAuthor(m)))) {
      if (message.thread_id) found.set(message.thread_id, message)
    }
    return found
  }

  // Utility Methods

  /**
   * The thread row for a message, if one exists. One read; enrichment is
   * left to getThread.
   */
  async getThreadForMessage(messageId: string): Promise<ThreadWithDetails | null> {
    try {
      const { data, error } = await supabase
        .from('threads')
        .select('*')
        .eq('parent_message_id', messageId)
        .maybeSingle()

      if (error) {
        debug.warn('Error checking for thread:', error)
        return null
      }

      return (data as ThreadWithDetails) ?? null
    } catch (error) {
      debug.warn('Exception checking for thread:', error)
      return null
    }
  }

  /** The bare thread row, or null when absent or not visible to the caller. */
  async getThreadRow(threadId: string): Promise<Thread | null> {
    const { data, error } = await supabase
      .from('threads')
      .select('*')
      .eq('id', threadId)
      .maybeSingle()
    if (error) throw error
    return (data as Thread) ?? null
  }

  /**
   * Check if a message has a thread
   */
  async messageHasThread(messageId: string): Promise<boolean> {
    try {
      const { data, error } = await supabase
        .from('threads')
        .select('id')
        .eq('parent_message_id', messageId)
        .single()

      return !error && !!data
    } catch {
      return false
    }
  }

  /**
   * Get unread count for a thread
   */
  async getUnreadCount(threadId: string): Promise<number> {
    try {
      const profileId = await authContextService.getCurrentProfileId()

      const { data: membership } = await supabase
        .from('thread_members')
        .select('last_read_at')
        .eq('thread_id', threadId)
        .eq('user_id', profileId)
        .single()

      if (!membership?.last_read_at) {
        // Never read, return total message count
        const thread = await this.getThread(threadId)
        return thread?.message_count || 0
      }

      // Count messages after last read
      const { count, error } = await supabase
        .from('messages')
        .select('*', { count: 'exact', head: true })
        .eq('thread_id', threadId)
        .eq('is_deleted', false)
        .gt('created_at', membership.last_read_at)

      if (error) return 0
      return count || 0
    } catch (error) {
      debug.error('Failed to get unread count:', error)
      return 0
    }
  }

  /**
   * Clear cache
   */
  clearCache(): void {
    this.threadCache.clear()
    this.memberCache.clear()
  }

  /**
   * Clear cache for specific thread (clears thread, member, and message caches)
   */
  clearThreadCache(threadId: string): void {
    this.threadCache.delete(threadId)
    this.memberCache.delete(threadId)
    this.messageCache.delete(threadId)
    debug.log(`Cleared all caches for thread: ${threadId}`)
  }
}

// Export singleton instance
/** A standalone thread's parent: its own 'started a thread' notice, not a message to show. */
export function isThreadNoticeParent(message?: Pick<Message, 'is_system' | 'metadata'> | null): boolean {
  return !!message?.is_system && (message.metadata as { type?: string } | null | undefined)?.type === 'thread_created'
}

/**
 * A refused create_thread or create_channel_thread. The database error's message, details and
 * hint stay as raised: an AutoMod block carries the rule's notice in details and its block message
 * in hint (automod_thread_name_guard), which moderationRejectionFromError reads.
 */
function threadCreateError(
  error: { message?: string; details?: string | null; hint?: string | null } | null,
  fallback: string,
): Error {
  return Object.assign(new Error(error?.message || fallback), {
    code: 'THREAD_CREATE_FAILED',
    details: error?.details ?? null,
    hint: error?.hint ?? null,
  })
}

/** sanitize_entity_name('100', 'required') on threads.name. */
const THREAD_NAME_MAX = 100
// sanitize_profile_string's removal set without newlines kept.
// eslint-disable-next-line no-control-regex -- the set is control and format characters.
const NAME_STRIPPED = new RegExp('[\\u0001-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\ufeff]', 'g')

/**
 * A thread name as the database stores it (sanitize_profile_string): NFC, the removal set gone,
 * U+0020 trimmed at both ends (btrim), then cut to 100 code points (left).
 */
export function storedThreadName(name: string): string {
  const cleaned = name.normalize('NFC').replace(NAME_STRIPPED, '').replace(/^ +| +$/g, '')
  return [...cleaned].slice(0, THREAD_NAME_MAX).join('')
}

export const threadService = new ThreadService()

