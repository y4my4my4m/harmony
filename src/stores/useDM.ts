import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { supabase } from '@/supabase'
import { services } from '@/services'
import { coreMessageService } from '@/services/core/CoreMessageService'
import type { Message, MessagePart } from '@/types'
import { useServerUsersStore } from './useServerUsers'
import { seedNoReactions, useReactionsStore } from './useReactions'
import { usePinsStore } from './usePins'
import { userDataService } from '@/services/userDataService'
import { extractMentionsFromMessageParts } from '@/utils/unifiedContentProcessing'
import { ensureMessageEmbeds } from '@/utils/messageEmbedUtils'
import { processMessageDecryption } from '@/utils/messageDecryption'
import { debug } from '@/utils/debug'
import { realtimeConnectionManager, type ConnectionStatus } from '@/services/RealtimeConnectionManager'
import { userEventChannel } from '@/services/UserEventChannel'
import { fetchUnreadCounts, markConversationRead } from '@/services/readState'
import { getRandomId, createTempMessageId, findOptimisticMatchIndex } from '@/stores/shared/optimisticMessages'
import { routeMessageEvent } from '@/stores/shared/realtimeMessageEvent'
import { hasUndecrypted, withDecryptedRows } from '@/stores/shared/decryptedRows'
import { PREFETCH_CURRENT_MS, insertMessageSorted, evictOldestCacheEntry, expireCacheEntry, placeStoredRow, trimCachedMessages, waitForPendingReplyFetch, withPendingOf } from '@/stores/shared/messageCacheUtils'
import { inSendOrder, sendKeyForConversation, takeSendTurn, type SendTurn } from '@/stores/shared/sendOrder'
import { findStalledRowMessage, insertWithDeadline, isSendUnresolved, resendRow, type StalledSendHandlers } from '@/stores/shared/stalledSends'
import { keepPendingEdit, saveEditOptimistically } from '@/stores/shared/optimisticEdit'
import { forgetConversationEncryption } from '@/services/conversationEncryption'
import { isModerationRejectionCode, moderationRejectionFromError, notifyModerationRejection } from '@/services/AutoModService'
import { releaseFloatingVideo } from '@/composables/useFloatingVideo'
import { useMessagePollsStore } from '@/stores/useMessagePolls'
import { useProfileStore } from '@/stores/useProfile'
import { useToast } from 'vue-toastification'
import { i18n } from '@/i18n'
import { isMatrixMention } from '@/utils/matrixMentions'
import { NEWER_PAGE, acceptsLiveRow, appendNewer, cursorOf, isPendingRow, mergeTail, newestPersisted, rowTime } from '@/utils/messageWindow'
import { JUMP_HOLD_MS, LIST_START, gapCursor, joinUnderWay, leavesHole, noteAnswered, noteDelivered, pageCursor, pollIdsOf, rereadHeldRows, rowsBeforeGap } from '@/stores/shared/gapFill'

/** Rows a catch-up after the newest loaded message reads at once. */
const CATCH_UP_LIMIT = 50

/** Rows per page of a conversation held in messageCache only (loadCachedConversationPage). */
const CACHED_PAGE_LIMIT = 30

export interface DMUser {
  id: string
  username: string
  display_name?: string
  avatar_url?: string
  is_online?: boolean
  last_seen?: string
  domain?: string
  is_local?: boolean
  federated_id?: string
  handle?: string
  color?: string
  _isPlaceholder?: boolean
}

export interface DMConversation {
  id: string
  created_at: string
  last_activity?: string
  last_message?: Message
  unread_count?: number
  other_user?: DMUser // direct conversations only
  type?: string // 'direct' | 'group'
  participant_count?: number
  is_muted?: boolean
  
  name?: string // group conversations only
  icon_url?: string // group conversations only
  created_by?: string
  participants?: DMUser[] // group conversations only

  // Per-user dismissal: when set, the conversation is hidden from the list
  // unless its latest activity is newer than this timestamp.
  hidden_at?: string | null

  // The preview message was deleted and the newest row left is being read.
  preview_pending?: boolean
}

/**
 * A dismissed conversation stays hidden only while its most recent activity is
 * older than `hidden_at`. Newer activity restores it to the list.
 */
function isConversationHidden(hiddenAt: string | null | undefined, lastActivity: string | null | undefined): boolean {
  if (!hiddenAt) return false
  const lastTs = lastActivity ? new Date(lastActivity).getTime() : 0
  return lastTs <= new Date(hiddenAt).getTime()
}

export interface DMCache {
  messages: Message[]
  lastFetchedAt: Date
  oldestMessageId: string | null
  allMessagesLoaded: boolean
  lastModified: Date
}

export const useDMStore = defineStore('dm', () => {
  const conversations = ref<DMConversation[]>([])
  const currentConversationId = ref<string | null>(null)
  const currentDMMessages = ref<Message[]>([])
  
  const loadingConversations = ref(false)
  const loadingMessages = ref(false)
  const allMessagesLoaded = ref(false)
  const isInitializing = ref(false)
  
  const messageCache = ref<Map<string, DMCache>>(new Map())
  const cacheValidityDuration = 5 * 60 * 1000 // 5 minutes
  const maxCacheSize = 50

  /** The list ends before the conversation's newest message: a jump detached it from the present. */
  const hasNewerMessages = ref(false)
  const loadingNewerMessages = ref(false)
  /** Messages from others that arrived while the list is detached. */
  const unseenWhileDetached = ref(0)
  // Bumped by every load that replaces the list (jump, newest page); a load
  // started under an older value is discarded.
  let windowSeq = 0
  // The last jump that found its message in the list, which it left in place.
  let shownInPlace = { id: '', at: 0 }

  const resetDetached = () => {
    hasNewerMessages.value = false
    unseenWhileDetached.value = 0
  }
  
  const dmSubscriptions = ref<Map<string, any>>(new Map())
  const currentSubscription = ref<any | null>(null)
  
  // Global broadcast handlers persist across route changes; torn down on logout only.
  let _globalBroadcastUnsubs: (() => void)[] = []
  let _globalBroadcastRegistered = false
  
  const dmConnectionStatus = ref<import('@/services/RealtimeConnectionManager').ConnectionStatus>('disconnected')
  
  const replyMessageCache = ref<Map<string, Message>>(new Map())
  const fetchingReplyMessages = ref<Set<string>>(new Set())
  
  
  const pendingConversationListFetch = ref<Promise<void> | null>(null)
  // unread:change payloads received while a list read is out, latest per conversation. Applied
  // over the read's rows: they may postdate it. Null while no list read is out.
  let unreadDuringListFetch: Map<string, any> | null = null
  // Bumped by cleanup(true) (sign-out): a list or page read started under an older value stores
  // nothing.
  let sessionEpoch = 0
  
  const pendingConversationDetailsFetch = ref<Map<string, Promise<DMConversation | null>>>(new Map())
  
  const pendingMessagesFetch = ref<Map<string, Promise<void>>>(new Map())
  
  const pendingProfileFetches = ref<Map<string, Promise<any>>>(new Map())
  
  const getCurrentConversation = computed(() => {
    return conversations.value.find(c => c.id === currentConversationId.value)
  })
  
  const getSortedConversations = computed(() => {
    // Sort a copy. Sorting `conversations.value` in place mutates
    // store state from inside a getter, reordering the source array on every
    // read.
    return [...conversations.value].sort((a, b) => {
      const aTime = new Date(a.last_activity || a.created_at).getTime()
      const bTime = new Date(b.last_activity || b.created_at).getTime()
      return bTime - aTime
    })
  })

  /**
   * Total unread DM count across every conversation. Drives the unread badge on
   * the DM tab in the main navigation, which reads this getter through an `any`
   * cast - a missing getter silently evaluates to `undefined > 0 === false`.
   */
  const getTotalUnreadCount = computed(() => {
    let total = 0
    for (const c of conversations.value) {
      total += c.unread_count || 0
    }
    return total
  })

  const isUserOnline = async (userId: string): Promise<boolean> => {
    try {
      const { userDataService } = await import('@/services/userDataService')
      const userData = userDataService.getUser(userId)
      return userData?.isOnline || false
    } catch (error) {
      debug.error('Failed to check user online status:', error)
      return false
    }
  }

  const evictOldestCache = () => {
    evictOldestCacheEntry(messageCache.value, maxCacheSize)
  }

  const isCacheValid = (conversationId: string): boolean => {
    if (!messageCache.value.has(conversationId)) return false
    
    const cached = messageCache.value.get(conversationId)!
    const now = new Date()
    const cacheAge = now.getTime() - cached.lastFetchedAt.getTime()
    
    return cacheAge < cacheValidityDuration
  }

  const loadCachedMessages = (conversationId: string) => {
    const cached = messageCache.value.get(conversationId)
    if (cached) {
      debug.log(`Loading cached DM messages instantly: ${conversationId}`)
      currentDMMessages.value = [...cached.messages]
      allMessagesLoaded.value = cached.allMessagesLoaded
      resetDetached()
    }
  }

  /**
   * Catch up on DM messages that arrived while this conversation wasn't the
   * active realtime subscription. Mirrors useChat.revalidateRecentMessages.
   */
  const revalidateRecentDMMessages = async (conversationId: string) => {
    try {
      if (hasNewerMessages.value) return
      const newest = gapCursor(currentDMMessages.value)
      const afterTs = cursorOf(newest)
      if (!newest || !afterTs) return // empty conversation; realtime populates it

      const { messages: messagesData } = await services.messages.loadConversationMessages(conversationId, {
        limit: CATCH_UP_LIMIT,
        after: afterTs,
      })
      if (!messagesData || messagesData.length === 0) return
      noteDelivered(messagesData)
      // The conversation may have changed, or a jump detached the list, during the fetch.
      if (currentConversationId.value !== conversationId || hasNewerMessages.value) return
      // The page holds the newest rows after the cursor; a full one can leave
      // older missed rows between them and the list.
      if (leavesHole(messagesData, newest, CATCH_UP_LIMIT)) {
        await reloadNewestPage(conversationId, newest)
        return
      }

      const existingIds = new Set(currentDMMessages.value.map(m => m.id))
      const freshRaw = messagesData.filter(m => !existingIds.has(m.id))
      if (freshRaw.length === 0) return

      const userIds = [...new Set(freshRaw.map(m => m.user_id).filter(Boolean))] as string[]
      if (userIds.length > 0) {
        const serverUsersStore = useServerUsersStore()
        await serverUsersStore.fetchMultipleUserProfiles(userIds)
      }
      if (currentConversationId.value !== conversationId || hasNewerMessages.value) return

      // CoreMessageService already decrypted these. Preserve the flags and
      // normalize to the shape the initial load produces.
      const fresh: Message[] = (freshRaw.map(msg => ({
        ...msg,
        created_at: new Date(msg.created_at),
        updated_at: msg.updated_at ? new Date(msg.updated_at) : undefined,
        channel_id: '',
        conversation_id: conversationId,
        reactions: msg.reactions || [],
        metadata: msg.metadata || null,
        encrypted: msg.encrypted || false,
        decrypted: msg.decrypted || false,
      })) as unknown as Message[])

      try { ensureMessageEmbeds(fresh) } catch (e) { debug.warn('Failed to prepare embeds for caught-up DM messages:', e) }

      // The join's reconcile or realtime may have landed some of them during the awaits.
      const shown = new Set(currentDMMessages.value.map(m => m.id))
      const landing = fresh.filter(m => !shown.has(m.id))
      if (landing.length > 0) {
        const merged = [...currentDMMessages.value]
        for (const m of landing) insertMessageSorted(merged, m)
        currentDMMessages.value = merged
      }

      const cached = messageCache.value.get(conversationId)
      if (cached) {
        const kept = new Set(cached.messages.map(m => m.id))
        for (const m of fresh) if (!kept.has(m.id)) insertMessageSorted(cached.messages, m)
        cached.lastFetchedAt = new Date()
        cached.lastModified = new Date()
      }
      debug.log(`DM revalidate: merged ${landing.length} missed message(s) for ${conversationId}`)
    } catch (error) {
      debug.warn('Revalidate recent DM messages failed (non-fatal):', error)
    }
  }

  // Conversation whose catch-up read is its topic's join read (catchUpCached).
  let catchUpAtJoin: string | null = null
  // Conversation whose topic joined while its newest page was read: reconciled once it answers.
  let reconcileAfterPage: string | null = null
  // Conversation shown from its cache entry before its topic joined: the join re-reads the held
  // rows, as a rejoin does. Edits, deletes, pins, reactions and votes made while the conversation
  // was not joined reach no transport.
  let rereadAtJoin: string | null = null

  /**
   * The catch-up of a list shown from the cache. A join of the conversation's topic under way
   * reconciles a held list once joined; a read sent before the join misses rows committed
   * between its snapshot and the join.
   */
  const catchUpCached = (conversationId: string) => {
    const readAt = messageCache.value.get(conversationId)?.lastFetchedAt
    const justPrefetched = !!readAt && prefetchedAt.get(conversationId) === readAt && Date.now() - readAt.getTime() < PREFETCH_CURRENT_MS
    prefetchedAt.delete(conversationId)
    if (!justPrefetched && realtimeConnectionManager.getSubscriptionStatus(`dm-conversation-${conversationId}`) !== 'connected') {
      rereadAtJoin = conversationId
    }
    if (
      currentConversationId.value === conversationId
      && currentDMMessages.value.length > 0
      && joinUnderWay(`dm-conversation-${conversationId}`)
    ) {
      catchUpAtJoin = conversationId
      return
    }
    void revalidateRecentDMMessages(conversationId)
  }

  const addMessageToCache = (message: Message) => {
    try {
      ensureMessageEmbeds(message)
    } catch (error) {
      debug.warn('Failed to prepare DM message embeds:', error)
    }
    if (currentConversationId.value === message.conversation_id && !currentDMMessages.value.some(msg => msg.id === message.id)) {
      if (acceptsLiveRow(currentDMMessages.value, message, hasNewerMessages.value)) {
        insertMessageSorted(currentDMMessages.value, message)
      } else if (!message.is_system && message.user_id !== useProfileStore().profileId) {
        unseenWhileDetached.value++
      }
    }

    const cached = messageCache.value.get(message.conversation_id!)
    if (cached) {
      if (!cached.messages.some(msg => msg.id === message.id)) {
        insertMessageSorted(cached.messages, message)
        cached.lastModified = new Date()
      }
    } else {
      // New entry for a conversation not in cache; bound the map first.
      evictOldestCacheEntry(messageCache.value, maxCacheSize)
      messageCache.value.set(message.conversation_id!, {
        messages: [message],
        lastFetchedAt: new Date(),
        oldestMessageId: message.id,
        allMessagesLoaded: false,
        lastModified: new Date()
      })
    }

    updateConversationFromMessage(message)
  }

  const updateMessageInCache = (messageId: string, updatedMessage: Message) => {
    const currentIndex = currentDMMessages.value.findIndex(msg => msg.id === messageId)
    if (currentIndex !== -1) {
      currentDMMessages.value[currentIndex] = updatedMessage
    }

    messageCache.value.forEach((cache) => {
      const cacheIndex = cache.messages.findIndex(msg => msg.id === messageId)
      if (cacheIndex !== -1) {
        cache.messages[cacheIndex] = updatedMessage
        cache.lastModified = new Date()
      }
    })

    try {
      // `ensureMessageEmbeds` takes a single argument; the legacy
      // `{ force: true }` flag is not honoured.
      ensureMessageEmbeds(updatedMessage)
    } catch (error) {
      debug.warn('Failed to refresh DM embeds for updated message:', error)
    }
  }

  /** In place: the live list and cache entries share message objects. */
  const patchMessageFields = (messageId: string, fields: Partial<Message>) => {
    for (const msg of currentDMMessages.value) {
      if (msg.id === messageId) Object.assign(msg, fields)
    }
    messageCache.value.forEach((cache) => {
      for (const msg of cache.messages) {
        if (msg.id === messageId) Object.assign(msg, fields)
      }
    })
  }

  // roomId '*' (unlock, pairing) re-decrypts every loaded conversation.
  const reprocessEncryptedDMMessages = async (roomId?: string) => {
    try {
      const every = !roomId || roomId === '*'
      // Snapshots are copies: an edit replaces its row in the live array in place.
      if ((every || currentConversationId.value === roomId) && hasUndecrypted(currentDMMessages.value)) {
        const snapshot = [...currentDMMessages.value]
        const decrypted = await processMessageDecryption(snapshot)
        currentDMMessages.value = withDecryptedRows(currentDMMessages.value, snapshot, decrypted)
      }
      const rooms = every ? [...messageCache.value.keys()] : [roomId]
      for (const id of rooms) {
        const held = messageCache.value.get(id)?.messages
        if (!held?.length || !hasUndecrypted(held)) continue
        const snapshot = [...held]
        const decrypted = await processMessageDecryption(snapshot)
        const entry = messageCache.value.get(id)
        if (entry) entry.messages = withDecryptedRows(entry.messages, snapshot, decrypted)
      }
    } catch (error) {
      debug.warn('Failed to reprocess encrypted DM messages:', error)
    }
  }

  let _userUpdatedHandler: ((event: any) => void) | null = null
  let _userDataServiceRef: any = null
  // Held so cleanup() can remove it; an inline arrow cannot be unregistered.
  let _keyReceivedHandler: ((e: Event) => void) | null = null
  const setupEncryptionKeyListener = () => {
    if (_keyReceivedHandler) return
    _keyReceivedHandler = (e: Event) => {
      const detail = (e as CustomEvent).detail
      const roomId = detail?.roomId as string | undefined
      debug.log(`Key received${roomId ? ` for room ${roomId.substring(0, 8)}...` : ''} - re-decrypting DMs`)
      void reprocessEncryptedDMMessages(roomId)
    }
    window.addEventListener('megolm-key-received', _keyReceivedHandler)
  }

  const removeMessageFromCache = (messageId: string) => {
    releaseFloatingVideo(messageId)
    currentDMMessages.value = currentDMMessages.value.filter(msg => msg.id !== messageId)

    messageCache.value.forEach((cache) => {
      cache.messages = cache.messages.filter(msg => msg.id !== messageId)
      cache.lastModified = new Date()
    })

    // A dropped row stops being its conversation's preview; the newest row left takes its place.
    const conversation = conversations.value.find(c => c.last_message?.id === messageId)
    if (conversation) {
      const rest = messageCache.value.get(conversation.id)?.messages ?? []
      const newest = rest[rest.length - 1]
      conversation.last_message = newest
      if (newest) {
        conversation.last_activity = new Date(newest.created_at).toISOString()
      } else {
        conversation.preview_pending = true
        void refreshConversationPreview(conversation.id)
      }
    }
  }

  const editMessage = async (messageId: string, content: MessagePart[]) => {
    try {
      debug.log('Editing DM message via MessageService:', messageId)

      const currentMessage = currentDMMessages.value.find(msg => msg.id === messageId)
      if (!currentMessage) {
        debug.error('DM message not found in current messages:', messageId)
        return
      }

      // Shown at once and saved behind (optimisticEdit.ts); a refusal restores the row and throws.
      await saveEditOptimistically({
        message: currentMessage,
        content,
        patch: (fields) => {
          patchMessageFields(messageId, fields)
          try { ensureMessageEmbeds(currentMessage) } catch { /* embeds are best-effort */ }
        },
        save: () => services.messages.editMessage(messageId, content),
      })
      debug.log('DM message edited via service layer')
    } catch (error: any) {
      debug.error('Error editing DM message:', error)
      throw Object.assign(new Error(error.message || 'Failed to edit message'), { code: error?.code })
    }
  }

  const deleteMessage = async (messageId: string) => {
    try {
      debug.log('Deleting DM message via MessageService:', messageId)
      await services.messages.deleteMessage(messageId)
      removeMessageFromCache(messageId)
      debug.log('DM message deleted')
    } catch (error: any) {
      debug.error('Error deleting DM message:', error)
      throw new Error(error.message || 'Failed to delete message')
    }
  }

  const highlightedMessageId = ref<string | null>(null)

  /**
   * Shows a message. One outside the list replaces it with the rows around the
   * message, detached from the present when newer rows follow them. Mirrors
   * useChat.jumpToMessage.
   */
  const jumpToMessage = async (messageId: string): Promise<boolean> => {
    if (currentDMMessages.value.some(msg => msg.id === messageId)) {
      shownInPlace = { id: messageId, at: Date.now() }
      highlightedMessageId.value = messageId
      return true
    }

    const conversationId = currentConversationId.value
    if (!conversationId) return false

    const seq = ++windowSeq
    try {
      const window = await services.messages.loadMessageWindow({ conversationId }, messageId)
      if (seq !== windowSeq || currentConversationId.value !== conversationId) return false
      if (!window) {
        debug.warn('Jump target is not a visible message of the conversation:', messageId)
        return false
      }
      windowSeq++
      const rows = prepareRows(conversationId, window.messages)
      allMessagesLoaded.value = window.allOlderLoaded
      if (window.hasNewer) {
        currentDMMessages.value = rows
        hasNewerMessages.value = true
        unseenWhileDetached.value = 0
      } else {
        attachList(conversationId, rows)
      }
      setTimeout(() => {
        highlightedMessageId.value = messageId
      }, 100)
      return true
    } catch (error) {
      debug.error('Error jumping to DM message:', error)
      return false
    }
  }

  /**
   * Appends the next page toward the present to a detached list. A short page
   * reached the newest message and attaches the list again.
   */
  const fetchNewerMessages = async (conversationId: string): Promise<void> => {
    if (!hasNewerMessages.value || loadingNewerMessages.value || currentConversationId.value !== conversationId) return
    const cursorRow = newestPersisted(currentDMMessages.value)
    const from = cursorOf(cursorRow)
    if (!cursorRow || !from) return

    const seq = windowSeq
    loadingNewerMessages.value = true
    try {
      const { messages: page } = await services.messages.loadMessagesFrom({ conversationId }, { from, limit: NEWER_PAGE })
      if (seq !== windowSeq || currentConversationId.value !== conversationId || !hasNewerMessages.value) return
      if (newestPersisted(currentDMMessages.value)?.id !== cursorRow.id) return
      const next = appendNewer(currentDMMessages.value, prepareRows(conversationId, page), NEWER_PAGE)
      if (next.hasNewer) currentDMMessages.value = next.messages
      else attachList(conversationId, next.messages)
    } catch (error) {
      debug.error('Failed to load newer DM messages:', error)
    } finally {
      loadingNewerMessages.value = false
    }
  }

  /** Rows newer than any page loaded: the list itself, or the cache while detached. */
  const liveTail = (conversationId: string): Message[] => {
    if (!hasNewerMessages.value) return currentDMMessages.value
    return [...(messageCache.value.get(conversationId)?.messages ?? []), ...currentDMMessages.value.filter(isPendingRow)]
  }

  /**
   * Shows `rows`, which end at the conversation's newest message, followed by
   * what arrived while they loaded. The cache mirrors the attached list.
   */
  const attachList = (conversationId: string, rows: Message[]) => {
    const merged = mergeTail(rows, liveTail(conversationId))
    currentDMMessages.value = merged
    resetDetached()

    evictOldestCache()
    messageCache.value.set(conversationId, {
      messages: [...merged],
      lastFetchedAt: new Date(),
      oldestMessageId: merged[0]?.id || null,
      allMessagesLoaded: allMessagesLoaded.value,
      lastModified: new Date(),
    })
  }

  const prepareRows = (conversationId: string, rows: any[]): Message[] => {
    const formatted = toConversationMessages(conversationId, rows)
    const userIds = [...new Set(formatted.map(m => m.user_id).filter(Boolean))] as string[]
    if (userIds.length > 0) {
      void useServerUsersStore().fetchMultipleUserProfiles(userIds).catch(() => {})
    }
    return formatted
  }

  const fetchReplyMessage = async (messageId: string): Promise<Message | null> => {
    if (replyMessageCache.value.has(messageId)) {
      return replyMessageCache.value.get(messageId)!
    }

    if (fetchingReplyMessages.value.has(messageId)) {
      return waitForPendingReplyFetch(messageId, replyMessageCache.value, fetchingReplyMessages.value)
    }

    fetchingReplyMessages.value.add(messageId)

    try {
      const message = await _fetchSingleMessage(messageId)
      
      if (!message) {
        debug.error('DM reply message not found:', messageId)
        return null
      }

      replyMessageCache.value.set(messageId, message)
      return message
    } catch (error) {
      debug.error('Error fetching DM reply message:', error)
      return null
    } finally {
      fetchingReplyMessages.value.delete(messageId)
    }
  }

  const _fetchSingleMessage = async (messageId: string): Promise<Message | null> => {
    try {
      const { data: message, error } = await supabase
        .from('messages')
        .select('*')
        .eq('id', messageId)
        .single()

      if (error || !message) {
        return null
      }

      // Reactions load via the MessageService batch fetch, not per message here.

      // A message that stays encrypted after a decryption attempt keeps no ciphertext; reply
      // previews show the translated placeholder for it (isUndecrypted).
      let resolved: Message = message
      if (message.encrypted && message.encryption_metadata) {
        resolved = (await processMessageDecryption([message]))[0] ?? message
      }
      if (resolved.encrypted && !resolved.decrypted) {
        resolved = { ...resolved, content: [] }
      }

      try {
        ensureMessageEmbeds(resolved)
      } catch (fetchError) {
        debug.warn('Failed to prepare embeds for DM reply message:', fetchError)
      }

      return resolved
    } catch (error) {
      debug.error('Error in _fetchSingleMessage:', error)
      return null
    }
  }

  /**
   * Profile loading strategies:
   * - 'lazy': profiles load on hover; the list renders with placeholders.
   * - 'partial': profiles for the 20 most recent conversations load up front.
   * - 'immediate': all profiles load up front.
   */
  const initializeDMEnvironment = async (userId: string, forceRefresh = false, metadataOnly = false, loadStrategy: 'lazy' | 'partial' | 'immediate' = 'partial') => {
    debug.log('initializeDMEnvironment called:', { userId, forceRefresh, metadataOnly, loadStrategy, existingConversations: conversations.value.length })
    
    if (isInitializing.value && !forceRefresh) {
      debug.log('DM initialization already in progress, skipping duplicate')
      return
    }
    
    isInitializing.value = true
    
    try {
      // The open conversation's channel belongs to setCurrentConversation; a list
      // (re)load leaves it running, or a conversation opened meanwhile goes deaf.
      if (currentConversationId.value) setupConversationSubscription(currentConversationId.value)
      
      // Cold cache or explicit refresh: block on the fetch so the loader shows.
      // Warm cache: render the cached list and revalidate in the background
      // (stale-while-revalidate).
      const hasCache = conversations.value.length > 0
      const runFetch = () => metadataOnly
        ? fetchUserConversationsMetadata(userId, loadStrategy)
        : fetchUserConversations(userId)

      if (forceRefresh || !hasCache) {
        debug.log('Fetching conversations (blocking):', { metadataOnly, hasCache, forceRefresh })
        await runFetch()
        debug.log('After fetch, conversations count:', conversations.value.length)
      } else {
        debug.log('Warm cache - revalidating conversations in background')
        void runFetch().catch(err => debug.warn('Background conversation revalidation failed:', err))
      }
      
      await setupRealtimeSubscriptions(userId)
    } catch (error) {
      debug.error('Failed to initialize DM environment:', error)
    } finally {
      isInitializing.value = false
    }
  }

  // Keeps the open conversation in the list when a batched fetch replaces it.
  // A refresh landing on /dm/:id has fetchConversationDetails push that single
  // conversation first; the batched metadata query need not include it, and a
  // wholesale array replacement would drop it from the sidebar.
  const preserveCurrentConversation = (next: DMConversation[]): DMConversation[] => {
    const id = currentConversationId.value
    if (!id || next.some(c => c.id === id)) return next
    const existing = conversations.value.find(c => c.id === id)
    return existing ? [existing, ...next] : next
  }

  /** An unread:change payload on its conversation; true when the count rose (a new message). */
  const applyUnreadChange = (conv: DMConversation, payload: any): boolean => {
    const unread = typeof payload.unread_messages === 'number'
      ? payload.unread_messages
      : (conv.unread_count || 0)
    const isNewMessage = unread > (conv.unread_count || 0)
    conv.unread_count = unread
    if (isNewMessage) conv.last_activity = new Date().toISOString()
    return isNewMessage
  }

  /** The list a read returned, with the unread changes received while it was out. False when the read is stale. */
  const setListedConversations = (next: DMConversation[], epoch: number): boolean => {
    if (epoch !== sessionEpoch) return false
    conversations.value = preserveCurrentConversation(next)
    replayUnreadChanges()
    return true
  }

  const replayUnreadChanges = () => {
    unreadDuringListFetch?.forEach((payload, id) => {
      const conv = conversations.value.find(c => c.id === id)
      if (conv && applyUnreadChange(conv, payload) && id !== currentConversationId.value) {
        void refreshConversationPreview(id)
      }
    })
  }

  const fetchUserConversationsMetadata = async (userId: string, loadStrategy: 'lazy' | 'partial' | 'immediate' = 'partial') => {
    if (pendingConversationListFetch.value) {
      debug.log('Conversation metadata fetch already in progress, waiting...')
      await pendingConversationListFetch.value
      return
    }
    
    const epoch = sessionEpoch
    unreadDuringListFetch = new Map()
    const fetchPromise = (async () => {
    try {
      loadingConversations.value = true
      debug.log('fetchUserConversationsMetadata: Starting fetch for user:', userId)

      // Single-round-trip fast path: profiles, unread and mute come embedded,
      // so the follow-up queries and loadStrategy hydration below are skipped.
      // The legacy waterfall below is the fallback.
      const rpcConversations = await _fetchConversationsViaRpc()
      if (rpcConversations) {
        setListedConversations(rpcConversations, epoch)
        return
      }

      const { data: participations, error: participationError } = await supabase
        .from('conversation_participants')
        .select(`
          conversation_id,
          hidden_at,
          conversations!inner(
            id,
            created_at,
            type,
            name,
            updated_at,
            metadata
          )
        `)
        .eq('user_id', userId)
        .is('left_at', null)
        // Unbounded, matching the full-fetch path. A `.limit(50)` without an
        // order clause returns an arbitrary 50 rows, dropping recently-active
        // conversations from the sidebar. Ordering by joined_at is
        // deterministic; the list is re-sorted by last activity client-side in
        // `sortedConversations`.
        .order('joined_at', { ascending: false })

      debug.log('fetchUserConversationsMetadata: Query result:', { 
        participations: participations?.length || 0, 
        error: participationError?.message || 'none' 
      })

      if (participationError) {
        debug.error('Error fetching conversation metadata:', participationError)
        return
      }

      if (!participations || participations.length === 0) {
        debug.log('fetchUserConversationsMetadata: No conversations found for user')
        // An empty or raced batch result must not clobber a conversation
        // loaded directly via URL.
        setListedConversations([], epoch)
        return
      }

      const conversationIds = participations.map(p => {
        const conv = Array.isArray(p.conversations) ? p.conversations[0] : p.conversations
        return conv.id
      })

      const { data: participantData, error: participantError } = await supabase
        .from('conversation_participants')
        .select('conversation_id, user_id')
        .in('conversation_id', conversationIds)
        .neq('user_id', userId)
        .is('left_at', null)

      if (participantError) {
        debug.warn('Error fetching participant data:', participantError)
      }

      const participantsByConv = new Map<string, string[]>()
      if (participantData) {
        for (const participant of participantData) {
          const convId = participant.conversation_id
          if (!participantsByConv.has(convId)) {
            participantsByConv.set(convId, [])
          }
          participantsByConv.get(convId)!.push(participant.user_id)
        }
      }

      // Bound the scan to the most recent messages across all conversations,
      // same heuristic as the full-fetch path. The conversation count is
      // uncapped.
      const lastMessageScanLimit = Math.min(conversationIds.length * 5, 1000)
      const { data: lastMessages, error: messagesError } = await supabase
        .from('messages')
        .select('id, conversation_id, content, encrypted, created_at, user_id, is_system, metadata')
        .in('conversation_id', conversationIds)
        .or('is_deleted.is.null,is_deleted.eq.false')
        .order('created_at', { ascending: false })
        .limit(lastMessageScanLimit)

      if (messagesError) {
        debug.warn('Error fetching last messages for preview:', messagesError)
      }

      const lastMessagesByConv = new Map<string, any>()
      if (lastMessages) {
        for (const message of lastMessages) {
          if (!lastMessagesByConv.has(message.conversation_id)) {
            lastMessagesByConv.set(message.conversation_id, message)
          }
        }
      }

      const processedConversations: DMConversation[] = participations
        .map((participation): DMConversation | null => {
        const conversation = Array.isArray(participation.conversations) 
          ? participation.conversations[0] 
          : participation.conversations

        const otherParticipants = participantsByConv.get(conversation.id) || []
        const primaryOtherUserId = otherParticipants[0]
        const lastMessage = lastMessagesByConv.get(conversation.id)
        const lastActivity = lastMessage?.created_at || conversation.updated_at

        // Dismissed conversations are dropped unless activity is newer.
        const hiddenAt = (participation as any).hidden_at as string | null | undefined
        if (isConversationHidden(hiddenAt, lastActivity)) {
          return null
        }

        const metadata = conversation.metadata || {}
        const iconUrl = conversation.type === 'group' ? metadata.icon_url : undefined

        const dmConversation: DMConversation = {
          id: conversation.id,
          created_at: conversation.created_at,
          type: conversation.type || 'direct',
          name: conversation.name,
          icon_url: iconUrl, // group conversations only
          hidden_at: hiddenAt ?? null,
          last_activity: lastActivity,
          unread_count: 0, // filled in below from unread_counts
          participant_count: otherParticipants.length + 1, // +1 for current user
          last_message: lastMessage ? {
            id: lastMessage.id,
            content: lastMessage.content,
            is_system: lastMessage.is_system === true,
            metadata: lastMessage.metadata || {},
            encrypted: lastMessage.encrypted === true,
            created_at: lastMessage.created_at,
            user_id: lastMessage.user_id,
            conversation_id: lastMessage.conversation_id
          } : undefined,
          // Cast to `any`: `_isPlaceholder` is a runtime hint absent from `DMUser`.
          other_user: (primaryOtherUserId ? {
            id: primaryOtherUserId,
            username: '', // loaded on demand
            display_name: '', // loaded on demand
            avatar_url: null, // loaded on demand
            is_online: false, // loaded on demand
            _isPlaceholder: true,
          } : undefined) as any
        }

        return dmConversation
      })
        .filter((c): c is DMConversation => c !== null)

      // Conversations already carrying a non-placeholder profile survive the
      // merge; the metadata rows would downgrade them back to placeholders.
      const existingConversationsMap = new Map(
        conversations.value.map(c => [c.id, c])
      )
      
      const mergedConversations = processedConversations.map(newConv => {
        const existing = existingConversationsMap.get(newConv.id)
        if (existing && existing.other_user && !existing.other_user._isPlaceholder) {
          debug.log('Preserving full user data for conversation:', newConv.id)
          return existing
        }
        return newConv
      })
      
      if (!setListedConversations(mergedConversations, epoch)) return

      if (mergedConversations.length > 0) {
        const unreadData = await fetchUnreadCounts().catch((err) => {
          debug.warn('Failed to fetch DM unread counts:', err)
          return []
        })
        if (epoch !== sessionEpoch) return
        for (const row of unreadData) {
          const conv = row.conversation_id ? mergedConversations.find(c => c.id === row.conversation_id) : undefined
          if (conv) {
            conv.unread_count = row.unread_messages || 0
          }
        }
        replayUnreadChanges()
      }

      const needsProfileLoad = (conv: DMConversation) =>
        conv.type === 'direct' && (!conv.other_user || conv.other_user._isPlaceholder)

      if (loadStrategy === 'immediate') {
        const allDirectConversations = mergedConversations.filter(needsProfileLoad)
          
        if (allDirectConversations.length > 0) {
          debug.log('Immediate: Loading all', allDirectConversations.length, 'user profiles')
          await loadMultipleConversationUserProfiles(allDirectConversations.map(c => c.id))
        }
      } else if (loadStrategy === 'partial') {
         const immediateLoadConversations = mergedConversations
           .filter(needsProfileLoad)
           .sort((a, b) => new Date(b.last_activity || b.created_at).getTime() - new Date(a.last_activity || a.created_at).getTime())
           .slice(0, 20)
           
        if (immediateLoadConversations.length > 0) {
          debug.log('Partial: Loading first', immediateLoadConversations.length, 'user profiles')
          await loadMultipleConversationUserProfiles(immediateLoadConversations.map(c => c.id))
        }
      } else if (loadStrategy === 'lazy') {
        debug.log('Lazy: Profiles will load on hover')
      }
      
    } catch (error) {
      debug.error('Error fetching conversation metadata:', error)
    } finally {
      if (epoch === sessionEpoch) {
        loadingConversations.value = false
        unreadDuringListFetch = null
      }
    }
    })()
    
    pendingConversationListFetch.value = fetchPromise
    try {
      await fetchPromise
    } finally {
      if (pendingConversationListFetch.value === fetchPromise) pendingConversationListFetch.value = null
    }
  }

  const fetchConversationDetails = async (conversationId: string, currentUserId: string) => {
      const existingConv = conversations.value.find(c => c.id === conversationId)
      if (existingConv) {
        // The metadata loader skips group participants.
        const needsParticipants = existingConv.type === 'group' && (!existingConv.participants || existingConv.participants.length === 0)
        // Direct conversations need a non-placeholder other_user.
        const needsUserData = existingConv.type !== 'group' && existingConv.other_user?._isPlaceholder
        if (!needsParticipants && !needsUserData) {
          return existingConv
        }
      }

    const pendingFetch = pendingConversationDetailsFetch.value.get(conversationId)
    if (pendingFetch) {
      debug.log('Conversation details fetch already in progress for:', conversationId)
      return pendingFetch
    }
    
    const fetchPromise = (async () => {
    try {
      const { data: participation, error: participationError } = await supabase
        .from('conversation_participants')
        .select(`
          conversation_id,
          role,
          joined_at,
          conversations!inner(
            id,
            created_at,
            type,
            name,
            is_active,
            metadata
          )
        `)
        .eq('user_id', currentUserId)
        .eq('conversation_id', conversationId)
        .is('left_at', null)
        .maybeSingle() // zero rows yields null; single() returns 406

      if (participationError) {
        debug.error('Error fetching conversation:', participationError)
        return null
      }
      
      if (!participation) {
        debug.error('Conversation not found or user not participant')
        return null
      }

      const conversation = Array.isArray(participation.conversations) 
        ? participation.conversations[0] 
        : participation.conversations

      const { data: allParticipants, error: participantsError } = await supabase
        .from('conversation_participants')
        .select('user_id, role, joined_at')
        .eq('conversation_id', conversationId)
        .is('left_at', null)

      if (participantsError) {
        debug.error('Error fetching participants:', participantsError)
      }

      const otherParticipants = (allParticipants || []).filter(p => p.user_id !== currentUserId)
      const participantCount = allParticipants?.length ?? 2

      const convData = {
        conversation_id: conversation.id,
        conversation_name: conversation.name,
        conversation_type: conversation.type || 'direct',
        created_at: conversation.created_at,
        is_active: conversation.is_active,
        participant_count: participantCount,
        icon_url: conversation.metadata?.icon_url,
        other_participants: otherParticipants,
        user_role: participation.role,
        user_joined_at: participation.joined_at
      }

      const processedConv = await _processConversationData(convData, currentUserId)
      if (!processedConv) {
        debug.error('Failed to process conversation data')
        return null
      }

      const existingIdx = conversations.value.findIndex(c => c.id === conversationId)
      if (existingIdx >= 0) {
        conversations.value[existingIdx] = processedConv
      } else {
        conversations.value.push(processedConv)
      }

      return processedConv
    } catch (error) {
      debug.error('Failed to fetch conversation details:', error)
      return null
    }
    })()
    
    pendingConversationDetailsFetch.value.set(conversationId, fetchPromise)
    try {
      return await fetchPromise
    } finally {
      pendingConversationDetailsFetch.value.delete(conversationId)
    }
  }

  const _fetchSpecificConversation = async (conversationId: string) => {
    const { data: convData, error: convError } = await supabase
      .from('conversations')
      .select('id, created_at, type, name')
      .eq('id', conversationId)
      .single()

    if (convError || !convData) {
      debug.error('Error fetching conversation:', convError)
      return null
    }

    return convData
  }

  // The conversation the newest open or setCurrentConversation is for: an open whose read returns
  // after another conversation, or none, was chosen leaves the current conversation alone.
  let directAccessTarget: string | null = null

  /** Null when a later open, for another conversation, superseded this one during its read. */
  const initializeDMEnvironmentForDirectAccess = async (userId: string, conversationId?: string) => {
    // Skipping the loading state on a warm list avoids a sidebar flash when
    // switching conversations.
    const hadConversations = conversations.value.length > 0
    if (!hadConversations) {
      isInitializing.value = true
    }
    
    try {
      if (conversationId) {
        directAccessTarget = conversationId
        let conversation = conversations.value.find(c => c.id === conversationId)
        
        if (!conversation) {
          debug.log('Direct DM access: Fetching only target conversation:', conversationId)
          const fetchedConversation = await fetchConversationDetails(conversationId, userId)
          if (fetchedConversation) {
            conversation = fetchedConversation
          }
          if (directAccessTarget !== conversationId) return null
        }
        
        if (conversation) {
          setCurrentConversation(conversationId)
        }
        
        await setupRealtimeSubscriptions(userId)
        
        if (conversations.value.length <= 1) {
          setTimeout(async () => {
            // Re-check inside the timer: a realtime broadcast (unread:change,
            // conversation:new) can start a full list load during the 100ms
            // gap, making this fetch a redundant list+participants query.
            if (conversations.value.length > 1 || pendingConversationListFetch.value) {
              debug.log('Background: sidebar already populated/loading, skipping metadata fetch')
              return
            }
            debug.log('Background: Loading other conversations for sidebar')
            await fetchUserConversationsMetadata(userId, 'immediate')
          }, 100)
        }
        
        return conversation
      }
      
      await initializeDMEnvironment(userId, false)
      return null
    } catch (error) {
      debug.error('Failed to initialize DM environment for direct access:', error)
      return null
    } finally {
      if (!hadConversations) {
        isInitializing.value = false
      }
    }
  }

  const _normalizeProfileToDMUser = (profile: any): DMUser => {
    const isFederated = !profile.is_local && profile.domain
    return {
      ..._normalizeUserObject(profile),
      handle: isFederated ? `@${profile.username}@${profile.domain}` : `@${profile.username}`,
      is_online: false, // set by the global presence system in the UI
    }
  }

  // Fast path: conversations, participant profiles, last message, unread and
  // mute in one round trip via the get_user_conversations RPC. Returns null
  // when the RPC is absent (migration not applied on a self-hosted instance),
  // signalling callers to fall back to the legacy multi-query load.
  const _fetchConversationsViaRpc = async (): Promise<DMConversation[] | null> => {
    try {
      const { data, error } = await supabase.rpc('get_user_conversations')
      if (error) {
        debug.warn('get_user_conversations RPC unavailable, using legacy multi-query load:', error.message)
        return null
      }

      const rows: any[] = Array.isArray(data) ? data : []
      const processed: DMConversation[] = []

      for (const row of rows) {
        const lastMessage = row.last_message || undefined
        const lastActivity = lastMessage?.created_at || row.updated_at || row.created_at

        // Dismissed conversations are dropped unless activity is newer.
        if (isConversationHidden(row.hidden_at, lastActivity)) continue

        const type = row.type || 'direct'
        const others: any[] = Array.isArray(row.other_participants) ? row.other_participants : []
        const profiles = others.map(o => o?.profile).filter(Boolean)

        const conversation: DMConversation = {
          id: row.conversation_id,
          created_at: row.created_at,
          type,
          name: row.name || undefined,
          icon_url: type === 'group' ? row.metadata?.icon_url : undefined,
          created_by: row.created_by || undefined,
          hidden_at: row.hidden_at ?? null,
          last_activity: lastActivity,
          participant_count: others.length + 1, // +1 for current user
          unread_count: row.unread_messages || 0,
          is_muted: row.is_muted === true,
          last_message: lastMessage ? ({
            id: lastMessage.id,
            user_id: lastMessage.user_id,
            content: lastMessage.content,
            encrypted: lastMessage.encrypted === true,
            created_at: new Date(lastMessage.created_at),
            channel_id: '', // DMs have no channel
            conversation_id: row.conversation_id,
            reactions: [],
            metadata: lastMessage.metadata || {}
          } as unknown as Message) : undefined,
        }

        if (type === 'group') {
          conversation.participants = profiles.map(_normalizeProfileToDMUser)
        } else if (profiles[0]) {
          conversation.other_user = _normalizeProfileToDMUser(profiles[0])
        }

        processed.push(conversation)
      }

      debug.log(`Loaded ${processed.length} conversations via single-round-trip RPC`)
      return processed
    } catch (error) {
      debug.warn('get_user_conversations RPC failed, using legacy multi-query load:', error)
      return null
    }
  }

  const fetchUserConversations = async (userId: string) => {
    if (pendingConversationListFetch.value) {
      debug.log('Conversation list fetch already in progress, waiting...')
      await pendingConversationListFetch.value
      return
    }

    const epoch = sessionEpoch
    unreadDuringListFetch = new Map()
    const fetchPromise = (async () => {
    try {
      loadingConversations.value = true

      // Single-round-trip fast path; the legacy waterfall below is the fallback.
      const rpcConversations = await _fetchConversationsViaRpc()
      if (rpcConversations) {
        setListedConversations(rpcConversations, epoch)
        return
      }

      const rawConversations = await _fetchRawConversations(userId)
      if (!rawConversations || rawConversations.length === 0) {
        setListedConversations([], epoch)
        return
      }

      const convIds = rawConversations.map((c: any) => c.conversation_id)
      const [, batchLastMessages] = await Promise.all([
        _preloadUserProfiles(rawConversations),
        _fetchBatchLastMessages(convIds)
      ])

      const processedConversations: DMConversation[] = []
      
      for (const conv of rawConversations) {
        const lastMsg = batchLastMessages.get(conv.conversation_id)
        // Dismissed conversations are skipped unless activity is newer.
        if (isConversationHidden((conv as any).hidden_at, lastMsg?.created_at)) {
          continue
        }
        const processedConv = await _processConversationData(conv, userId, lastMsg)
        if (processedConv) {
          processedConv.hidden_at = (conv as any).hidden_at ?? null
          processedConversations.push(processedConv)
        }
      }

      try {
        const convIds = processedConversations.map(c => c.id)
        const { data: mutedChannels } = await supabase
          .from('notification_channels')
          .select('conversation_id')
          .eq('user_id', userId)
          .in('conversation_id', convIds)
          .is('channel_id', null)
          .eq('muted', true)

        if (mutedChannels) {
          const mutedSet = new Set(mutedChannels.map(m => m.conversation_id))
          for (const conv of processedConversations) {
            conv.is_muted = mutedSet.has(conv.id)
          }
        }
      } catch (e) {
        debug.error('Failed to batch-load mute states:', e)
      }
      
      setListedConversations(processedConversations, epoch)
      
    } catch (error) {
      debug.error('Failed to fetch conversations via service-like method:', error)
    } finally {
      if (epoch === sessionEpoch) {
        loadingConversations.value = false
        unreadDuringListFetch = null
      }
    }
    })()
    
    pendingConversationListFetch.value = fetchPromise
    try {
      await fetchPromise
    } finally {
      if (pendingConversationListFetch.value === fetchPromise) pendingConversationListFetch.value = null
    }
  }

  const _fetchRawConversations = async (userId: string) => {
    try {
      const { data: participations, error: participationError } = await supabase
        .from('conversation_participants')
        .select(`
          conversation_id,
          role,
          joined_at,
          hidden_at,
          conversations!inner(
            id,
            created_at,
            type,
            name,
            created_by,
            is_active,
            metadata
          )
        `)
        .eq('user_id', userId)
        .is('left_at', null)
        .order('joined_at', { ascending: false })

      if (participationError) {
        debug.error('Error fetching conversation participations:', participationError)
        return null
      }

      if (!participations || participations.length === 0) {
        return []
      }

      const conversationIds = participations.map(p => {
        const conv = Array.isArray(p.conversations) ? p.conversations[0] : p.conversations
        return conv.id
      })

      const { data: allParticipants, error: participantsError } = await supabase
        .from('conversation_participants')
        .select('conversation_id, user_id, role, joined_at')
        .in('conversation_id', conversationIds)
        .neq('user_id', userId)
        .is('left_at', null)

      if (participantsError) {
        debug.error('Error batch fetching participants:', participantsError)
      }

      const participantsByConversation = new Map<string, Array<{ user_id: string, role: string, joined_at: string }>>()
      if (allParticipants) {
        for (const participant of allParticipants) {
          const convId = participant.conversation_id
          if (!participantsByConversation.has(convId)) {
            participantsByConversation.set(convId, [])
          }
          participantsByConversation.get(convId)!.push({
            user_id: participant.user_id,
            role: participant.role,
            joined_at: participant.joined_at
          })
        }
      }

      const conversationsData = participations.map((participation) => {
        const conversation = Array.isArray(participation.conversations) 
          ? participation.conversations[0] 
          : participation.conversations

        const otherParticipants = participantsByConversation.get(conversation.id) || []
        const participantCount = otherParticipants.length + 1

        return {
          conversation_id: conversation.id,
          conversation_name: conversation.name,
          conversation_type: conversation.type || 'direct',
          created_by: conversation.created_by,
          created_at: conversation.created_at,
          is_active: conversation.is_active,
          participant_count: participantCount,
          icon_url: conversation.metadata?.icon_url, // icon lives in metadata
          other_participants: otherParticipants,
          user_role: participation.role,
          user_joined_at: participation.joined_at
        }
      })

      return conversationsData
    } catch (error) {
      debug.error('Error in _fetchRawConversations:', error)
      return null
    }
  }

  const _preloadUserProfiles = async (conversationsData: any[]) => {
    const allUserIds = new Set<string>()
    
    conversationsData.forEach(conv => {
      if (conv.other_participants && Array.isArray(conv.other_participants)) {
        conv.other_participants.forEach((participant: any) => {
          if (participant.user_id) {
            allUserIds.add(participant.user_id)
          }
        })
      }
    })

    const serverUsersStore = useServerUsersStore()
    await serverUsersStore.fetchUserProfiles(Array.from(allUserIds))
  }

  const _processConversationData = async (conv: any, userId: string, prefetchedLastMessage?: any): Promise<DMConversation | null> => {
    try {
      const conversationType = conv.conversation_type || 'direct'
      const participantCount = conv.participant_count || 0
      
      const lastMessageData = prefetchedLastMessage !== undefined ? prefetchedLastMessage : await _fetchLastMessage(conv.conversation_id)

      const baseConversation = {
        id: conv.conversation_id,
        created_at: conv.created_at,
        type: conversationType,
        participant_count: participantCount,
        name: conv.conversation_name,
        icon_url: conv.icon_url,
        created_by: conv.created_by,
        last_activity: lastMessageData?.created_at || conv.created_at,
        last_message: lastMessageData ? {
          id: lastMessageData.id,
          user_id: lastMessageData.user_id,
          content: lastMessageData.content,
          encrypted: lastMessageData.encrypted === true,
          created_at: new Date(lastMessageData.created_at),
          channel_id: '', // DMs have no channel
          conversation_id: conv.conversation_id,
          reactions: [],
          metadata: lastMessageData.metadata || {}
        } : undefined,
        unread_count: 0,
      }

      if (conversationType === 'group') {
        const participantProfiles: any[] = []
        if (conv.other_participants && Array.isArray(conv.other_participants)) {
          const serverUsersStoreLocal = useServerUsersStore()
          const results = await Promise.allSettled(
            conv.other_participants.map(async (participant: any) => {
              const cached = serverUsersStoreLocal.getUserProfile(participant.user_id)
              return cached || await _fetchUserProfile(participant.user_id)
            })
          )
          for (const r of results) {
            if (r.status === 'fulfilled' && r.value) {
              participantProfiles.push(_normalizeUserObject(r.value))
            }
          }
        }

        return {
          ...baseConversation,
          participants: participantProfiles,
          other_user: undefined
        }
      } else {
        let otherUserId: string | null = null
        
        if (conv.other_participants && Array.isArray(conv.other_participants) && conv.other_participants.length > 0) {
          otherUserId = conv.other_participants[0].user_id
        }

        if (!otherUserId) {
          debug.error('No other participant found for conversation:', conv.conversation_id)
          return null
        }
        
        const serverUsersStoreLocal = useServerUsersStore()
        const cachedProfile = serverUsersStoreLocal.getUserProfile(otherUserId)
        const profileData = cachedProfile || await _fetchUserProfile(otherUserId)
        if (!profileData) {
          debug.error('Failed to fetch profile for user:', otherUserId)
          return null
        }

        const isFederated = !profileData.is_local && profileData.domain

        return {
          ...baseConversation,
          other_user: {
            ..._normalizeUserObject(profileData),
            is_online: false, // set by the global presence system in the UI
            handle: isFederated ? `@${profileData.username}@${profileData.domain}` : `@${profileData.username}`
          }
        }
      }
    } catch (error) {
      debug.error('Error processing conversation data:', error)
      return null
    }
  }

  const _fetchUserProfile = async (userId: string) => {
    const pendingFetch = pendingProfileFetches.value.get(userId)
    if (pendingFetch) {
      debug.log('Profile fetch already in progress for:', userId)
      return pendingFetch
    }
    
    const fetchPromise = (async () => {
    const { data: profileData, error: profileError } = await supabase
      .from('profiles')
      .select('id, username, display_name, avatar_url, domain, is_local, federated_id')
      .eq('id', userId)
      .single()

    if (profileError) {
      debug.error('Error fetching profile:', profileError)
      return null
    }

    return profileData
    })()
    
    pendingProfileFetches.value.set(userId, fetchPromise)
    try {
      return await fetchPromise
    } finally {
      pendingProfileFetches.value.delete(userId)
    }
  }

  const _normalizeUserObject = (user: any): DMUser => {
    const userId = user.id || user.user_id
    if (!userId) {
      debug.error('User object missing both id and user_id fields:', user)
      throw new Error('Invalid user object: missing ID')
    }

    return {
      id: userId,
      username: user.username,
      display_name: user.display_name,
      avatar_url: user.avatar_url,
      domain: user.domain,
      is_local: user.is_local,
      federated_id: user.federated_id,
      handle: user.handle,
      is_online: false // set by the global presence system in the UI
    }
  }

  // maybeSingle(): an empty conversation yields null; single() returns 406.
  const _fetchLastMessage = async (conversationId: string) => {
    const { data: lastMessageData, error } = await supabase
      .from('messages')
      .select('id, user_id, content, encrypted, created_at, metadata')
      .eq('conversation_id', conversationId)
      .or('is_deleted.is.null,is_deleted.eq.false')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (error) {
      debug.warn('Error fetching last message for conversation:', conversationId, error)
      return null
    }

    return lastMessageData
  }

  // Supabase JS has no DISTINCT ON, so this fetches a bounded set of recent
  // messages and deduplicates client-side. Conversations outside the limit are
  // absent from the map: a missing key means "unknown", not "no messages", and
  // callers fall back to _fetchLastMessage.
  const _fetchBatchLastMessages = async (conversationIds: string[]): Promise<Map<string, any>> => {
    const result = new Map<string, any>()
    if (!conversationIds.length) return result

    try {
      const limit = Math.min(conversationIds.length * 5, 1000)
      const { data, error } = await supabase
        .from('messages')
        .select('id, user_id, content, created_at, metadata, conversation_id')
        .in('conversation_id', conversationIds)
        .or('is_deleted.is.null,is_deleted.eq.false')
        .order('created_at', { ascending: false })
        .limit(limit)

      if (error) {
        debug.warn('Batch last messages fetch error:', error)
        return result
      }

      if (data) {
        for (const msg of data) {
          if (!result.has(msg.conversation_id)) {
            result.set(msg.conversation_id, msg)
          }
        }
      }
    } catch (e) {
      debug.error('Failed to batch-fetch last messages:', e)
    }

    return result
  }

  /**
   * Rows from loadConversationMessages in the store's Message shape.
   * CoreMessageService returns decrypted messages; the flags carry over.
   * `user_id` is `string | undefined` on the source rows, so the mapped array
   * is cast to `Message[]` to bridge the optional/required mismatch.
   */
  const toConversationMessages = (conversationId: string, rows: any[]): Message[] => {
    const formatted = (rows.map(msg => ({
      ...msg,
      created_at: new Date(msg.created_at),
      updated_at: msg.updated_at ? new Date(msg.updated_at) : undefined,
      channel_id: '', // DMs have no channel
      conversation_id: conversationId,
      reactions: msg.reactions || [],
      metadata: msg.metadata || null,
      encrypted: msg.encrypted || false,
      decrypted: msg.decrypted || false
    })) as unknown as Message[])

    try {
      ensureMessageEmbeds(formatted)
    } catch (error) {
      debug.warn('Failed to prepare DM embeds:', error)
    }
    return formatted
  }

  // Newest-page loads started by prefetchConversationMessages, by conversation id.
  const pendingPrefetch = new Map<string, Promise<void>>()

  // Read time of each entry a prefetch made and no open has shown, by conversation id.
  const prefetchedAt = new Map<string, Date>()

  /**
   * Loads a conversation's newest page into messageCache without touching the
   * open conversation, so opening it takes the cache path.
   */
  const prefetchConversationMessages = (conversationId: string): Promise<void> => {
    if (!conversationId || conversationId === currentConversationId.value) return Promise.resolve()
    if (isCacheValid(conversationId)) return Promise.resolve()
    const inFlight = pendingPrefetch.get(conversationId)
    if (inFlight) return inFlight

    const epoch = sessionEpoch
    const work = (async () => {
      try {
        const { messages: rows, hasMore } = await services.messages.loadConversationMessages(conversationId, { limit: 20 })
        // Empty pages stay with the cold path; a fresher entry is kept.
        if (epoch !== sessionEpoch || !rows || rows.length === 0 || isCacheValid(conversationId)) return
        const formatted = toConversationMessages(conversationId, rows)

        const userIds = [...new Set(formatted.map(m => m.user_id).filter(Boolean))] as string[]
        if (userIds.length > 0) {
          void useServerUsersStore().fetchMultipleUserProfiles(userIds).catch(() => {})
        }

        const readAt = new Date()
        prefetchedAt.set(conversationId, readAt)
        const replaced = messageCache.value.get(conversationId)
        evictOldestCache()
        messageCache.value.set(conversationId, {
          messages: withPendingOf(formatted, replaced),
          lastFetchedAt: readAt,
          oldestMessageId: formatted[0]?.id || null,
          allMessagesLoaded: !hasMore,
          lastModified: new Date(),
        })
      } catch (error) {
        debug.warn('Conversation prefetch failed (non-fatal):', error)
      } finally {
        if (epoch === sessionEpoch) pendingPrefetch.delete(conversationId)
      }
    })()
    pendingPrefetch.set(conversationId, work)
    return work
  }

  /**
   * Pages of a conversation the routed view does not show, kept in its
   * messageCache entry, created when absent (an empty conversation included):
   * the newest page, or with `older` the page before the oldest held row. A
   * newest page that does not reach the held rows replaces them.
   */
  const loadCachedConversationPage = async (conversationId: string, older = false): Promise<void> => {
    const held = messageCache.value.get(conversationId)
    const oldest = held?.messages.find(m => !isPendingRow(m))
    if (older && (!held || !oldest || held.allMessagesLoaded)) return
    const before = older && oldest ? cursorOf(oldest) : undefined

    const epoch = sessionEpoch
    const { messages: rows, hasMore } = await services.messages.loadConversationMessages(conversationId, { limit: CACHED_PAGE_LIMIT, before })
    if (epoch !== sessionEpoch) return
    const formatted = toConversationMessages(conversationId, rows ?? [])
    const userIds = [...new Set(formatted.map(m => m.user_id).filter(Boolean))] as string[]
    if (userIds.length > 0) void useServerUsersStore().fetchMultipleUserProfiles(userIds).catch(() => {})

    let entry = messageCache.value.get(conversationId)
    if (!entry) {
      evictOldestCache()
      messageCache.value.set(conversationId, {
        messages: [],
        lastFetchedAt: new Date(),
        oldestMessageId: null,
        allMessagesLoaded: !hasMore,
        lastModified: new Date(),
      })
      entry = messageCache.value.get(conversationId)!
    } else if (!older && hasMore && formatted.length > 0) {
      const newestHeld = newestPersisted(entry.messages)
      const gap = !newestHeld || formatted[0].created_at.getTime() > new Date(newestHeld.created_at).getTime()
      if (gap) {
        entry.messages = entry.messages.filter(m => isPendingRow(m))
        entry.allMessagesLoaded = false
      }
    }
    for (const message of formatted) {
      if (!entry.messages.some(m => m.id === message.id)) insertMessageSorted(entry.messages, message)
    }
    if (older || entry.messages.length === formatted.length) entry.allMessagesLoaded = !hasMore
    entry.oldestMessageId = entry.messages[0]?.id ?? null
    entry.lastFetchedAt = new Date()
    entry.lastModified = new Date()
  }

  /** The messageCache entry of a conversation. */
  const cachedConversation = (conversationId: string) => messageCache.value.get(conversationId)

  const fetchConversationMessages = async (conversationId: string, beforeMessageId?: string, signal?: AbortSignal) => {
    if (loadingMessages.value && beforeMessageId !== undefined) return

    const fetchKey = beforeMessageId ? `${conversationId}:${beforeMessageId}` : conversationId
    const pendingFetch = pendingMessagesFetch.value.get(fetchKey)
    if (pendingFetch) {
      debug.log('Message fetch already in progress for:', fetchKey)
      await pendingFetch
      return
    }

    if (beforeMessageId === undefined) {
      if (isCacheValid(conversationId)) {
        debug.log(`Loading from DM cache instantly: ${conversationId}`)
        loadCachedMessages(conversationId)
        // Stale-while-revalidate: catch up on messages that arrived while this
        // conversation was not the active subscription. Mirrors the channel path.
        catchUpCached(conversationId)
        return
      }

      // A prefetch already requested this page; reuse it instead of a second load.
      const prefetch = pendingPrefetch.get(conversationId)
      if (prefetch) {
        await prefetch
        if (signal?.aborted) throw new Error('AbortError')
        if (currentConversationId.value !== conversationId) return
        if (isCacheValid(conversationId)) {
          loadCachedMessages(conversationId)
          catchUpCached(conversationId)
          return
        }
      }
    }

    loadingMessages.value = true
    // The reconcile a join during the read leaves to its answer starts here.
    let reconcileFrom: Pick<Message, 'id' | 'created_at'> | undefined

    const fetchPromise = (async () => {
    try {
      debug.log('Loading DM messages via MessageService:', { conversationId, beforeMessageId })
      
      let beforeTimestamp: string | undefined
      if (beforeMessageId) {
        const beforeMessage = currentDMMessages.value.find(m => m.id === beforeMessageId)
        if (beforeMessage) {
          beforeTimestamp = beforeMessage.created_at.toISOString()
        }
      }
      


      const { messages: messagesData, hasMore } = await services.messages.loadConversationMessages(
        conversationId,
        {
          limit: 20,
          before: beforeTimestamp
        }
      )

      // The stale-conversation guard covers pagination as well as
      // the initial load. Without it, switching DMs mid-fetch prepends
      // conversation A's history into conversation B's messages and cache.
      if (signal?.aborted) {
        throw new Error('Request aborted')
      }
      if (currentConversationId.value !== conversationId) {
        debug.log(`Discarding stale DM response for ${conversationId} (current: ${currentConversationId.value})`)
        return
      }
      // A list replaced during the fetch no longer starts with the row this
      // page precedes.
      if (beforeMessageId && currentDMMessages.value[0]?.id !== beforeMessageId) return

      if (!messagesData) return

      const userIds = new Set<string>();
      messagesData.forEach(message => {
        if (message?.user_id) {
          userIds.add(message.user_id);
        }
      });

      // Profile hydration runs unawaited: awaiting it puts a profiles
      // round-trip in front of the first paint on a cold DM open. Author names
      // are looked up reactively and fill in once profiles resolve. The
      // cache-hit path renders without this preload.
      if (userIds.size > 0) {
        const serverUsersStore = useServerUsersStore();
        void serverUsersStore.fetchMultipleUserProfiles(Array.from(userIds)).catch(() => {});
      }


      // loadConversationMessages returns oldest-first. Both the initial load and
      // the prepend-on-pagination path consume that order unchanged.
      const allLoaded = !hasMore
      const formattedMessages = toConversationMessages(conversationId, messagesData)

      const decryptedCount = formattedMessages.filter(m => m.decrypted).length
      const encryptedCount = formattedMessages.filter(m => m.encrypted).length
      if (decryptedCount > 0 || encryptedCount > 0) {
        debug.log(`DM messages: ${decryptedCount} decrypted, ${encryptedCount} still encrypted`)
      }

      if (beforeMessageId === undefined) {
        // Rows realtime delivered and sends made during the read follow the page. A detached
        // list holds history, not arrivals.
        const merged = withPendingOf(hasNewerMessages.value
          ? formattedMessages
          : mergeTail(formattedMessages, currentDMMessages.value.filter(m => m.conversation_id === conversationId)),
        messageCache.value.get(conversationId))
        reconcileFrom = pageCursor(formattedMessages)
        currentDMMessages.value = merged
        allMessagesLoaded.value = allLoaded
        resetDetached()

        evictOldestCache()
        messageCache.value.set(conversationId, {
          messages: [...merged],
          lastFetchedAt: new Date(),
          oldestMessageId: merged[0]?.id || null,
          allMessagesLoaded: allLoaded,
          lastModified: new Date(),
        })

        debug.log(`Cached DM messages for conversation: ${conversationId}`)
      } else {
        currentDMMessages.value = [...formattedMessages, ...currentDMMessages.value]
        allMessagesLoaded.value = allLoaded

        // The cache holds the newest rows; a detached list is not a prefix of them.
        const cached = hasNewerMessages.value ? undefined : messageCache.value.get(conversationId)
        if (cached) {
          cached.messages = [...formattedMessages, ...cached.messages]
          cached.oldestMessageId = formattedMessages[0]?.id || cached.oldestMessageId
          cached.allMessagesLoaded = allLoaded
          if (cached.lastFetchedAt.getTime()) cached.lastFetchedAt = new Date()
        }
      }
      
    } catch (error: any) {
      if (error.message === 'Request aborted') {
        throw new Error('AbortError')
      }
      debug.error('Failed to fetch DM messages:', error)
      throw error
    } finally {
      loadingMessages.value = false
    }
    })()
    
    pendingMessagesFetch.value.set(fetchKey, fetchPromise)
    try {
      await fetchPromise
    } finally {
      pendingMessagesFetch.value.delete(fetchKey)
      if (beforeMessageId === undefined && reconcileAfterPage === conversationId) {
        reconcileAfterPage = null
        if (currentConversationId.value === conversationId) void reconcileConversationMessages(conversationId, reconcileFrom)
      }
    }
  }

  /**
   * Replaces the list with the conversation's newest page and attaches it to
   * the present. Mirrors useChat.reloadNewestPage.
   */
  const reloadNewestPage = async (conversationId: string, gapAfter?: Pick<Message, 'id' | 'created_at'>) => {
    const seq = gapAfter ? windowSeq : ++windowSeq
    const { messages: rows, hasMore } = await services.messages.loadConversationMessages(conversationId, { limit: 20 })
    if (seq !== windowSeq || currentConversationId.value !== conversationId || !rows || rows.length === 0) return
    const kept = gapAfter && Date.now() - shownInPlace.at < JUMP_HOLD_MS ? rowsBeforeGap(currentDMMessages.value, gapAfter) : []
    if (kept.some(m => m.id === shownInPlace.id)) {
      currentDMMessages.value = kept
      hasNewerMessages.value = true
      return
    }
    allMessagesLoaded.value = !hasMore
    attachList(conversationId, toConversationMessages(conversationId, rows))
  }


  const createOrGetConversation = async (user1Id: string, user2Id: string): Promise<string | null> => {
    try {
      debug.log('Creating/getting conversation via service-like method:', { user1Id, user2Id })
      
      const conversationId = await _createOrFindConversation(user1Id, user2Id)
      
      if (conversationId) {
        debug.log('Conversation created/found:', conversationId)

        // Reopening un-dismisses the conversation so it stays in the list even
        // with no messages. The server-side clear runs unconditionally; it is a
        // no-op when the conversation is not hidden.
        const existing = conversations.value.find(c => c.id === conversationId)
        if (existing?.hidden_at) existing.hidden_at = null
        void setConversationHidden(conversationId, false).then(({ error }) => {
          if (error) debug.warn('Failed to clear hidden flag on reopen:', error)
        })

        if (!existing) {
          conversations.value.push({
            id: conversationId,
            created_at: new Date().toISOString(),
            type: 'direct',
            other_user: {
              id: user2Id,
              username: '',
              display_name: '',
              is_online: false,
              _isPlaceholder: true,
            },
          } as DMConversation)
        }

        fetchConversationDetails(conversationId, user1Id).catch(err => {
          debug.error('Background conversation detail fetch failed:', err)
        })
      }

      return conversationId
    } catch (error) {
      debug.error('Failed to create conversation via service-like method:', error)
      return null
    }
  }

  // set_conversation_hidden per conversation, in call order: an Undo sent while its
  // dismiss is in flight would otherwise reach the server first and be overwritten.
  const hiddenWrites = new Map<string, Promise<unknown>>()
  const setConversationHidden = (conversationId: string, hidden: boolean) => {
    const previous = hiddenWrites.get(conversationId) ?? Promise.resolve()
    const write = previous
      .catch(() => undefined)
      .then(() => supabase.rpc('set_conversation_hidden', { p_conversation_id: conversationId, p_hidden: hidden }))
    hiddenWrites.set(conversationId, write)
    const forget = () => {
      if (hiddenWrites.get(conversationId) === write) hiddenWrites.delete(conversationId)
    }
    write.then(forget, forget)
    return write
  }

  /**
   * Hides a conversation from the current user's DM list without deleting it or
   * leaving. It stays hidden until reopened or a newer message arrives. Removal
   * is optimistic, then persisted via RPC.
   */
  const hideConversation = async (conversationId: string): Promise<boolean> => {
    const idx = conversations.value.findIndex(c => c.id === conversationId)
    const removed = idx !== -1 ? conversations.value[idx] : null
    if (idx !== -1) {
      conversations.value.splice(idx, 1)
    }

    try {
      const { error } = await setConversationHidden(conversationId, true)
      if (error) throw error
      return true
    } catch (error) {
      debug.error('Failed to hide conversation:', error)
      // Roll back the optimistic removal.
      if (removed && !conversations.value.some(c => c.id === conversationId)) {
        conversations.value.splice(idx === -1 ? conversations.value.length : idx, 0, removed)
      }
      return false
    }
  }

  /**
   * Undoes hideConversation: the conversation returns to the list and its
   * hidden flag is cleared.
   */
  const restoreConversation = async (conversation: DMConversation): Promise<boolean> => {
    if (!conversations.value.some(c => c.id === conversation.id)) {
      conversations.value.push({ ...conversation, hidden_at: null })
    }
    try {
      const { error } = await setConversationHidden(conversation.id, false)
      if (error) throw error
      return true
    } catch (error) {
      debug.error('Failed to restore conversation:', error)
      return false
    }
  }

  const _createOrFindConversation = async (user1Id: string, user2Id: string): Promise<string | null> => {
    try {
      const { data: conversationId, error } = await supabase
        .rpc('create_or_get_direct_conversation', { 
          user1_uuid: user1Id, 
          user2_uuid: user2Id 
        })

      if (error) {
        debug.error('Error creating/finding conversation:', error)
        // The database refuses a block with dm_policy's words; the blocker knows its own blocks.
        // Imported here: useActivityPub's module graph starts the auth listener.
        const { useActivityPubStore } = await import('@/stores/useActivityPub')
        const blockedPeer = [user1Id, user2Id].find(id => useActivityPubStore().isBlocked(id))
        if (blockedPeer && moderationRejectionFromError(error)?.code === 'DM_NOT_ALLOWED') {
          const cached = userDataService.getUser(blockedPeer)
          const row = cached ? null : (await supabase.from('profiles').select('display_name, username')
            .eq('id', blockedPeer).maybeSingle()).data
          useToast().error(i18n.global.t('dm.blockedPeer.startRefused', {
            name: cached?.displayName || cached?.username || row?.display_name || row?.username || '',
          }))
        } else {
          notifyModerationRejection(error)
        }
        return null
      }

      return conversationId
    } catch (error) {
      debug.error('Error in _createOrFindConversation:', error)
      return null
    }
  }

  const sendDMMessage = async (
    conversationId: string,
    userId: string,
    content: MessagePart[],
    replyTo?: string,
    options?: {
      allowPlaintextFallback?: boolean
      /** Id of the optimistic row; the outbox passes the id of its pending row. */
      tempId?: string
      clientNonce?: string
      extraMetadata?: Record<string, unknown>
      /** The conversation's send turn, taken at Enter; a fresh one when absent. */
      turn?: SendTurn
    }
  ): Promise<boolean> => {
    // The temp ID carries a random suffix on top of the timestamp: two sends in
    // the same millisecond would otherwise collide, and the second optimistic
    // message would dedupe against the first and vanish until realtime arrived.
    const tempId = options?.tempId ?? createTempMessageId();
    // `client_nonce` is echoed back in the persisted row's metadata and on the
    // realtime INSERT. It reconciles the optimistic message when content
    // differs between optimistic (plaintext) and stored (ciphertext), which is
    // the encrypted-conversation case where realtime wins the race.
    const clientNonce = options?.clientNonce ?? getRandomId();
    const sendMetadata = { ...(options?.extraMetadata || {}), client_nonce: clientNonce };
    const optimisticMessage = {
      id: tempId,
      created_at: new Date(),
      conversation_id: conversationId,
      user_id: userId,
      content: content,
      reply_to: replyTo,
      metadata: { ...sendMetadata },
      sending: true
    };
    
    addMessageToCache(optimisticMessage as any);
    // The optimistic row shows at once; the insert waits for the conversation's earlier ones.
    const orderKey = sendKeyForConversation(conversationId)
    const turn = options?.turn ?? takeSendTurn(orderKey)
    const insert = () => insertWithDeadline(tempId, services.messages.sendDMMessage(
      conversationId,
      content,
      replyTo,
      options ? { allowPlaintextFallback: options.allowPlaintextFallback } : undefined,
      sendMetadata
    ), stalledSendHandlers(tempId, userId, conversationId, content))
    // A re-send of a row whose insert stalled finds the message stored meanwhile.
    const send = () => resendRow(tempId, () => services.messages.findSentMessage({ conversationId }, userId, clientNonce), insert)

    try {
      debug.log('Sending DM message via MessageService:', { conversationId, userId })

      const message = await turn.run(send)

      debug.log('DM message saved to database:', message.id)
      debug.log('DM message data from server:', message)

      _replaceDMTempWithReal(tempId, message, userId, conversationId, content)

      return true
    } catch (error: any) {
      debug.error('Failed to send DM message via service:', error)

      // No answer in time, or a failed lookup: the insert may be stored, so it is not sent
      // again here. The row fails and offers Retry and Delete.
      if (isSendUnresolved(error)) {
        _markDMMessageFailed(tempId)
        return false
      }

      // Encryption policy errors require user consent before retrying: no
      // auto-retry, no silent plaintext fallback. The optimistic message is
      // removed so a cancelled fallback prompt leaves no phantom "failed" row.
      // Accepting re-calls with `allowPlaintextFallback: true`, which creates a
      // fresh optimistic message.
      const code = [error?.code, error?.message].filter(Boolean).join(' ')
      const isEncryptionPolicyError =
        code.includes('ENCRYPTION_REQUIRED') ||
        code.includes('ENCRYPTION_LOCKED') ||
        code.includes('ENCRYPTION_UNAVAILABLE') ||
        code.includes('ENCRYPTION_FAILED_NO_FALLBACK')
      if (isEncryptionPolicyError) {
        removeMessageFromCache(tempId)
        throw error
      }

      // Anti-spam limits for new accounts answer the same way on every retry.
      if (isModerationRejectionCode(code)) {
        removeMessageFromCache(tempId)
        throw error
      }

      // Deleted recipients, length limits and structural validation errors are
      // not transient. Drop the optimistic message and surface the error
      // instead of retrying.
      const isPermanentValidationError =
        code.includes('RECIPIENT_DELETED') ||
        code.includes('MESSAGE_TOO_LONG') ||
        code.includes('TOO_MANY_ATTACHMENTS') ||
        code.includes('messages_text_length_check') ||
        (code.includes('check constraint') && code.includes('messages_'))
      if (isPermanentValidationError) {
        removeMessageFromCache(tempId)
        throw error
      }

      if (!navigator.onLine) {
        debug.log('Offline - marking DM as failed, will retry when user clicks Retry')
        _markDMMessageFailed(tempId)
        return false
      }

      for (let attempt = 1; attempt <= 2; attempt++) {
        const delay = Math.pow(2, attempt) * 1000
        debug.log(`Auto-retrying DM send in ${delay}ms (attempt ${attempt}/2)`)
        await new Promise(r => setTimeout(r, delay))

        if (!navigator.onLine) {
          debug.log('Went offline during retry - marking as failed')
          break
        }

        try {
          // A retry queues behind the sends made since; it lands at its new created_at.
          const retryResult = await inSendOrder(orderKey, send)
          _replaceDMTempWithReal(tempId, retryResult, userId, conversationId, content)
          return true
        } catch (retryError) {
          debug.warn(`DM retry attempt ${attempt} failed:`, retryError)
          if (isSendUnresolved(retryError)) break
        }
      }

      _markDMMessageFailed(tempId)
      return false
    }
  }

  const _markDMMessageFailed = (tempId: string) => {
    const idx = currentDMMessages.value.findIndex(m => m.id === tempId)
    if (idx !== -1) {
      currentDMMessages.value[idx] = { ...currentDMMessages.value[idx], sending: false, failed: true } as any
    }

    messageCache.value.forEach((cache) => {
      const cacheIdx = cache.messages.findIndex(m => m.id === tempId)
      if (cacheIdx !== -1) {
        cache.messages[cacheIdx] = { ...cache.messages[cacheIdx], sending: false, failed: true } as any
        cache.lastModified = new Date()
      }
    })
  }

  /**
   * `addIfAbsent`: a message whose row is held by neither copy is added as a stored row. A
   * stalled outbox send lands so: the outbox removed the store's row when the send failed.
   */
  const _replaceDMTempWithReal = (tempId: string, message: any, userId: string, conversationId: string, content: MessagePart[], addIfAbsent = false) => {
    seedNoReactions(message.id)
    // The live list and the cache are reconciled independently - realtime may
    // already have replaced the temp row in `currentDMMessages`. Bail only when
    // neither copy holds it, otherwise the cache keeps a `sending: true` temp
    // row that reappears on conversation re-entry.
    const tempIndex = currentDMMessages.value.findIndex(m => m.id === tempId)
    const cached = messageCache.value.get(conversationId)
    const cacheIndex = cached ? cached.messages.findIndex(m => m.id === tempId) : -1
    if (tempIndex === -1 && cacheIndex === -1 && !addIfAbsent) return

    const isOwnEncrypted = message.encrypted && message.user_id === userId
    const realMessage: Message = {
      ...message,
      content: isOwnEncrypted ? content : message.content,
      created_at: new Date(message.created_at),
      updated_at: message.updated_at ? new Date(message.updated_at) : undefined,
      channel_id: '',
      reactions: message.reactions || [],
      metadata: message.metadata || undefined,
      encrypted: message.encrypted || false,
      decrypted: isOwnEncrypted ? true : (message.decrypted || false)
    }

    try { ensureMessageEmbeds(realMessage) } catch { /* embeds are best-effort */ }
    noteAnswered(realMessage.id)

    if (tempIndex === -1 && cacheIndex === -1) {
      addMessageToCache(realMessage)
      return
    }

    // Placed by the server's created_at: the sender's list matches what everyone else reads.
    if (tempIndex !== -1) {
      placeStoredRow(currentDMMessages.value, tempId, realMessage)
    }
    debug.log('Replaced temp DM message with real message:', { tempId, realId: message.id })

    if (cached && cacheIndex !== -1) {
      placeStoredRow(cached.messages, tempId, realMessage)
      cached.lastModified = new Date()
    }
  }

  const retryDMMessage = async (tempId: string, conversationId: string, userId: string, content: MessagePart[], replyTo?: string) => {
    const idx = currentDMMessages.value.findIndex(m => m.id === tempId)
    if (idx === -1) return

    // The row's metadata carries its client_nonce; realtime reconciles by it. A copy:
    // CoreMessageService writes plaintext-override markers into the metadata it gets.
    const metadata = { ...currentDMMessages.value[idx].metadata }
    const clientNonce = typeof metadata.client_nonce === 'string' ? metadata.client_nonce : null
    currentDMMessages.value[idx] = { ...currentDMMessages.value[idx], sending: true, failed: false } as any

    try {
      // A row whose insert stalled may be stored already; it is looked up before sending again.
      const message = await inSendOrder(sendKeyForConversation(conversationId), async () =>
        (clientNonce
          ? await findStalledRowMessage(tempId, () => services.messages.findSentMessage({ conversationId }, userId, clientNonce))
          : null)
        ?? insertWithDeadline(tempId, services.messages.sendDMMessage(conversationId, content, replyTo, undefined, metadata),
          stalledSendHandlers(tempId, userId, conversationId, content)))
      _replaceDMTempWithReal(tempId, message, userId, conversationId, content)
    } catch (error) {
      debug.error('DM retry failed:', error)
      _markDMMessageFailed(tempId)
    }
  }

  const discardFailedDMMessage = (tempId: string) => {
    removeMessageFromCache(tempId);
  };

  /** A message stored after its row's insert stalled becomes the row; one the row does not keep is deleted. */
  const stalledSendHandlers = (tempId: string, userId: string, conversationId: string, content: MessagePart[]): StalledSendHandlers<Message> => ({
    landed: (message) => _replaceDMTempWithReal(tempId, message, userId, conversationId, content, true),
    unwanted: (message) => {
      deleteMessage(message.id).catch((error) => debug.warn('Deleting a second copy of a sent message failed:', error))
    },
  })

  // DM -> channel leaves the conversation without calling
  // setCurrentConversation, so the trim there never runs for that transition.
  const trimCachedConversation = () => {
    trimCachedMessages(messageCache.value, currentConversationId.value)
  }

  const setCurrentConversation = (conversationId: string | null) => {
    const previousConversationId = currentConversationId.value
    debug.log('Setting current conversation:', {
      from: previousConversationId,
      to: conversationId
    });
    
    currentConversationId.value = conversationId
    directAccessTarget = conversationId
    
    if (previousConversationId && previousConversationId !== conversationId) {
      debug.log('Cleaning up previous conversation subscription:', previousConversationId);
      cleanupConversationSubscription(previousConversationId)
      // Trim the conversation being left, never the one being entered.
      trimCachedMessages(messageCache.value, previousConversationId)
    }
    
    if (conversationId) {
      debug.log('Setting up new conversation subscription:', conversationId);
      setupConversationSubscription(conversationId)
      
      const conversation = conversations.value.find(c => c.id === conversationId)
      if (conversation) {
        // Write to the DB only when there is something to clear.
        // setCurrentConversation runs several times per load (route setup,
        // switchToConversation, watchers); each unguarded call would fire a
        // redundant mark_conversation_as_read for an already-read conversation.
        const hadUnread = (conversation.unread_count || 0) > 0
        conversation.unread_count = 0
        debug.log('Marked conversation as read:', conversationId);
        if (!hadUnread) return
        markConversationRead(conversationId)
          .catch((error) => debug.warn('Failed to reset DM unread count:', error))
      } else {
        debug.warn('Could not find conversation to mark as read:', conversationId);
      }
    } else {
      debug.log('No conversation ID provided, skipping subscription setup');
    }
  }

  const switchToConversation = async (conversationId: string) => {
    setCurrentConversation(conversationId)
    
    if (isCacheValid(conversationId)) {
      debug.log('Loading cached messages instantly for conversation:', conversationId)
      loadCachedMessages(conversationId)
      catchUpCached(conversationId)
      return true // cache hit
    } else {
      debug.log('No valid cache, will need to fetch messages for conversation:', conversationId)
      clearDMMessages()
      return false // cache miss; caller must fetch
    }
  }

  const clearDMMessages = () => {
    currentDMMessages.value = []
    allMessagesLoaded.value = false
    resetDetached()
  }

  const cleanupRealtimeSubscriptions = () => {
    debug.log('Cleaning up DM realtime subscriptions')
    
    if (currentSubscription.value) {
      if (typeof currentSubscription.value === 'function') {
        currentSubscription.value()
      } else {
        currentSubscription.value.unsubscribe?.()
      }
      currentSubscription.value = null
    }
    
    dmSubscriptions.value.forEach((subscription, channelName) => {
      debug.log(`Removing DM subscription: ${channelName}`)
      if (typeof subscription === 'function') {
        subscription() // unsubscribe fn from RealtimeConnectionManager
      } else {
      supabase.removeChannel(subscription)
      }
    })
    dmSubscriptions.value.clear()
  }
  
  const cleanupConversationSubscription = (conversationId: string) => {
    const channelName = `dm-conversation-${conversationId}`
    const subscription = dmSubscriptions.value.get(channelName)
    if (catchUpAtJoin === conversationId) catchUpAtJoin = null
    if (reconcileAfterPage === conversationId) reconcileAfterPage = null
    if (rereadAtJoin === conversationId) rereadAtJoin = null

    if (subscription) {
      debug.log(`Cleaning up conversation subscription: ${channelName}`)
      if (typeof subscription === 'function') {
        subscription()
      } else {
        supabase.removeChannel(subscription)
      }
      dmSubscriptions.value.delete(channelName)
    }
  }

  const setupRealtimeSubscriptions = async (userId: string) => {
    try {
      debug.log('Setting up DM realtime subscriptions for user:', userId)
      
      const { userDataService } = await import('@/services/userDataService')
      // other_user is a copy of the partner's profile; it follows the cache.
      const userUpdatedHandler = (event: any) => {
        const { userId: updatedUserId } = event.detail
        const cached = userDataService.getUser(updatedUserId)
        if (!cached) return
        conversations.value.forEach((conv, index) => {
          const other = conv.other_user
          if (!other || other.id !== updatedUserId || other._isPlaceholder) return
          // A cleared field is null in the cache and absent here.
          const next = {
            display_name: cached.displayName || undefined,
            avatar_url: cached.avatarUrl || undefined,
            username: cached.username || other.username,
            color: cached.color || undefined,
          }
          if (next.display_name === other.display_name && next.avatar_url === other.avatar_url
              && next.username === other.username && next.color === other.color) return
          conversations.value[index] = { ...conv, other_user: { ...other, ...next } }
        })
      }
      // Re-entrant: runs again on every conversation switch. Drop the previous
      // registration before overwriting the slot, or cleanup() cannot reach it.
      if (_userUpdatedHandler && _userDataServiceRef) {
        _userDataServiceRef.removeEventListener('user-updated', _userUpdatedHandler)
      }
      _userUpdatedHandler = userUpdatedHandler
      _userDataServiceRef = userDataService
      userDataService.addEventListener('user-updated', userUpdatedHandler)
      

      // conversation:new and conversation:updated are registered by
      // registerGlobalBroadcastHandlers(), called from BaseLayout, so they
      // persist across route changes.

    } catch (error) {
      debug.error('Error setting up DM realtime subscriptions:', error)
    }
  }

  // Pulls anything newer than the newest message held for `conversationId`.
  // `dm-conversation-{id}` postgres_changes can stop delivering while still
  // reporting SUBSCRIBED; `user:{profileId}` broadcast keeps working, so an
  // `unread:change` for the open conversation signals a missed row.
  // A request arriving while one runs for the same conversation reruns it once
  // after: its row may postdate the running query. `from` replaces the newest
  // delivered row as the cursor; a rerun takes the oldest one requested.
  let _reconcileInFlight: string | null = null
  let _reconcileRerun = false
  let _reconcileRerunFrom: Pick<Message, 'id' | 'created_at'> | undefined
  const reconcileConversationMessages = async (
    conversationId: string,
    from?: Pick<Message, 'id' | 'created_at'>,
  ): Promise<number> => {
    if (!conversationId) return 0
    if (_reconcileInFlight === conversationId) {
      _reconcileRerun = true
      if (from && (!_reconcileRerunFrom || rowTime(from) < rowTime(_reconcileRerunFrom))) _reconcileRerunFrom = from
      return 0
    }
    _reconcileInFlight = conversationId
    _reconcileRerun = false
    _reconcileRerunFrom = undefined
    let added = 0
    try {
      added = await reconcileOnce(conversationId, from)
    } finally {
      _reconcileInFlight = null
    }
    if (_reconcileRerun && currentConversationId.value === conversationId) {
      const rerunFrom = _reconcileRerunFrom
      _reconcileRerun = false
      _reconcileRerunFrom = undefined
      added += await reconcileConversationMessages(conversationId, rerunFrom)
    }
    return added
  }

  const reconcileOnce = async (conversationId: string, from?: Pick<Message, 'id' | 'created_at'>): Promise<number> => {
    // A detached list holds history; pages toward the present fill it. Live rows reach the entry
    // without the rows skipped here.
    if (hasNewerMessages.value) {
      expireCacheEntry(messageCache.value.get(conversationId))
      return 0
    }
    try {
      const cursor = from ?? gapCursor(currentDMMessages.value)
      const after = cursorOf(cursor)
      let query = supabase
        .from('messages')
        .select('*')
        .eq('conversation_id', conversationId)
        .or('is_deleted.is.null,is_deleted.eq.false')
        .order('created_at', { ascending: true })
        .limit(CATCH_UP_LIMIT)

      if (after) query = query.gt('created_at', after)

      const { data: recent, error } = await query
      if (error) throw error
      if (!recent?.length) return 0
      noteDelivered(recent)

      // The oldest rows after the cursor: a full page can leave newer missed rows after it.
      if (recent.length >= CATCH_UP_LIMIT) {
        expireCacheEntry(messageCache.value.get(conversationId))
        if (currentConversationId.value !== conversationId || hasNewerMessages.value) return 0
        await reloadNewestPage(conversationId, cursor ?? LIST_START)
        return recent.length
      }

      // A jump into the missed rows shows some of them; the entry lacks them all.
      const entryRows = messageCache.value.get(conversationId)?.messages
      const missing = recent.filter((msg: any) =>
        [currentDMMessages.value, entryRows].some(rows => rows && !rows.some(m => m.id === msg.id)),
      )
      if (!missing.length) return 0

      let formatted: Message[] = missing.map((msg: any) => ({
        ...msg,
        created_at: new Date(msg.created_at),
        updated_at: msg.updated_at ? new Date(msg.updated_at) : undefined,
        channel_id: '',
        reactions: msg.reactions || [],
        metadata: msg.metadata || null,
        encrypted: msg.encrypted || false,
      }))

      // Matches the realtime path; recovered rows stay ciphertext otherwise.
      try {
        ensureMessageEmbeds(formatted)
        if (formatted.some(m => m.encrypted)) {
          formatted = await processMessageDecryption(formatted)
        }
      } catch (err) {
        debug.warn('Failed to process reconciled DM messages:', err)
      }

      const cached = messageCache.value.get(conversationId)
      if (cached) {
        for (const msg of formatted) if (!cached.messages.some(m => m.id === msg.id)) insertMessageSorted(cached.messages, msg)
        cached.lastModified = new Date()
      }

      // The open conversation may have changed, or a jump detached the list, while awaiting fetch/decrypt.
      if (currentConversationId.value !== conversationId || hasNewerMessages.value) return 0

      let added = 0
      for (const msg of formatted) {
        if (!currentDMMessages.value.some(m => m.id === msg.id)) {
          insertMessageSorted(currentDMMessages.value, msg)
          added++
        }
      }
      if (added > 0) debug.log(`DM reconcile: recovered ${added} missed message(s)`)
      return added
    } catch (err) {
      debug.error('DM reconcile failed:', err)
      expireCacheEntry(messageCache.value.get(conversationId))
      return 0
    }
  }

  const setupConversationSubscription = (conversationId: string) => {
    const channelName = `dm-conversation-${conversationId}`

    // A channel counts as already subscribed only when registered AND connected
    // or mid-(re)connect. A registered-but-dead channel must be rebuilt:
    // returning to a conversation would otherwise reuse a stale socket and
    // receive no realtime messages until a page refresh. Long-lived sessions
    // that rarely refresh hit this most.
    const isLive = (name: string): boolean => {
      if (!realtimeConnectionManager.hasSubscription(name)) return false
      const status = realtimeConnectionManager.getSubscriptionStatus(name)
      return status === 'connected' || status === 'connecting' || status === 'reconnecting'
    }

    if (isLive(channelName)) {
      debug.log('Already subscribed to conversation (healthy):', channelName)
      return
    }

    // Tear down a stale or errored registration first; otherwise the
    // has-subscription guard below skips the rebuild.
    if (realtimeConnectionManager.hasSubscription(channelName) && !isLive(channelName)) {
      debug.warn('Rebuilding stale DM message subscription:', channelName)
      realtimeConnectionManager.unsubscribe(channelName)
      dmSubscriptions.value.delete(channelName)
    }
    
    if (currentConversationId.value && currentConversationId.value !== conversationId) {
      cleanupConversationSubscription(currentConversationId.value)
    }

    debug.log('Setting up conversation subscription for:', conversationId)

    setupEncryptionKeyListener()

    if (!realtimeConnectionManager.hasSubscription(channelName)) {
      const reactionsStore = useReactionsStore()
      const handleMessageInsert = async (payload: any) => {
        debug.log('New DM message received:', payload.new)
        
        const message = payload.new as any

        // Broadcast carries no server-side filter; postgres_changes had
        // `conversation_id=eq.${conversationId}`.
        if (message.conversation_id !== conversationId) return
        noteDelivered([message])

        if (currentDMMessages.value.findIndex(m => m.id === message.id) !== -1) {
          debug.log('Real message already exists, skipping real-time duplicate')
          return
        }
        
        // Reconcile against the optimistic row; covers realtime beating
        // `_replaceDMTempWithReal`.
        const tempMessageIndex = findOptimisticMatchIndex(currentDMMessages.value as any, message)
        
        if (tempMessageIndex !== -1) {
          debug.warn('Temp message still exists during real-time, replacing now')
          let resolvedMessage: Message = {
            ...message,
            created_at: new Date(message.created_at),
            updated_at: message.updated_at ? new Date(message.updated_at) : undefined,
            channel_id: '',
            reactions: message.reactions || [],
            metadata: message.metadata || null,
            encrypted: message.encrypted || false
          }
          
          try {
            ensureMessageEmbeds(resolvedMessage)
            if (resolvedMessage.encrypted) {
              const decrypted = await processMessageDecryption([resolvedMessage])
              resolvedMessage = decrypted[0]
            }
          } catch (error) {
            debug.warn('Failed to process DM message:', error)
          }
          
          // The send response or the other transport can land during the await:
          // the row is resolved again, and a real row already in place is kept.
          if (currentDMMessages.value.some(m => m.id === message.id)) return
          const targetIndex = findOptimisticMatchIndex(currentDMMessages.value as any, message)
          if (targetIndex === -1) {
            addMessageToCache(resolvedMessage)
            return
          }
          const replacedTempId = currentDMMessages.value[targetIndex].id
          placeStoredRow(currentDMMessages.value, replacedTempId, resolvedMessage)

          // Cache holds its own copy of the temp row; leaving it stale makes
          // the message render grayed out again on conversation re-entry.
          const tempCache = messageCache.value.get(message.conversation_id)
          if (tempCache && placeStoredRow(tempCache.messages, replacedTempId, resolvedMessage)) {
            tempCache.lastModified = new Date()
          }
          return
        }
        
        let formattedMessage: Message = {
          ...message,
          created_at: new Date(message.created_at),
          updated_at: message.updated_at ? new Date(message.updated_at) : undefined,
          channel_id: '',
          reactions: message.reactions || [],
          metadata: message.metadata || null,
          encrypted: message.encrypted || false
        }
        
        try {
          if (formattedMessage.encrypted) {
            const decrypted = await processMessageDecryption([formattedMessage])
            formattedMessage = decrypted[0]
          }
        } catch (error) {
          debug.warn('Failed to decrypt real-time DM message:', error)
        }
        
        addMessageToCache(formattedMessage)
      }
      

      const handleMessageUpdate = async (payload: any) => {
        debug.log('DM message updated:', payload.new)
        const message = payload.new as any

        // Before any await: the pin delta reads the message's prior state.
        const pinsStore = usePinsStore()
        pinsStore.applyRealtimeRow(message)
        
        if (message.is_deleted) {
          removeMessageFromCache(message.id)
          debug.log('DM message soft-deleted via real-time:', message.id)
          return
        }
        
        let formattedReactions: any[] = []
        if (message.reactions && message.reactions.length > 0) {
          try {
            const { data: reactions, error: reactionsError } = await supabase
              .rpc('get_message_reactions', { message_id: message.id })
            
            if (!reactionsError && reactions) {
              formattedReactions = reactions
            }
          } catch (error) {
            debug.error('Error fetching reactions for updated DM message:', error)
          }
        }
        
        let updatedMessage: Message = pinsStore.overlayPending({
          ...message,
          created_at: new Date(message.created_at),
          updated_at: message.updated_at ? new Date(message.updated_at) : undefined,
          channel_id: '',
          reactions: formattedReactions,
          metadata: message.metadata || null,
          encrypted: message.encrypted || false
        })
        
        try {
          if (updatedMessage.encrypted) {
            const decrypted = await processMessageDecryption([updatedMessage])
            updatedMessage = decrypted[0]
          }
        } catch (error) {
          debug.warn('Failed to decrypt updated DM message:', error)
        }
        
        updatedMessage = keepPendingEdit(currentDMMessages.value.find(m => m.id === message.id), updatedMessage)
        updateMessageInCache(message.id, updatedMessage)
      }
      

      const handleMessageDelete = (payload: any) => {
        debug.log('DM message deleted:', payload.old)
        const payloadOld = payload.old as any
        usePinsStore().applyRealtimeDelete(payloadOld)
        removeMessageFromCache(payloadOld.id)
      }
      

    const handleMessageEvent = (payload: any) => routeMessageEvent(payload, {
      onInsert: handleMessageInsert,
      onUpdate: handleMessageUpdate,
      onDelete: handleMessageDelete,
    })

      let joinedOnce = false

      const unsubscribe = realtimeConnectionManager.subscribeBroadcast({
        channelName,
        // Private: reaction broadcasts (realtime.send) land on this channel.
        private: true,
        broadcasts: [
          { event: 'reaction_event', handler: (payload) => void reactionsStore.handleRealtimeUpdate(payload) },
          { event: 'message_event', handler: handleMessageEvent },
          { event: 'poll_event', handler: (payload) => useMessagePollsStore().applyRealtime(payload) },
        ],

        // Every SUBSCRIBED, the first included, pulls rows newer than the
        // newest held: rows inserted between the page fetch and the join, or
        // during a drop, reach no transport. A newest page read at the join
        // was asked for before it: the pull follows its answer. An empty list
        // is the page fetch's to fill until a page answered; after an empty
        // page every row is newer.
        onStatusChange: (status, name) => {
          debug.log(`${name} status: ${status}`)
          dmConnectionStatus.value = status
          if (catchUpAtJoin === conversationId && status !== 'connecting' && status !== 'reconnecting') {
            catchUpAtJoin = null
            // The join failed before it subscribed: its catch-up read runs now.
            if (status !== 'connected') void revalidateRecentDMMessages(conversationId)
          }
          if (status !== 'connected') return
          const rejoin = joinedOnce
          joinedOnce = true
          const reread = rejoin || rereadAtJoin === conversationId
          if (rereadAtJoin === conversationId) rereadAtJoin = null
          // Edits, deletes, pins, reactions and votes sent during the gap, or while a list shown
          // from the cache was not joined, are not replayed either: held rows are read again, with
          // their reactions and polls.
          if (reread && currentConversationId.value === conversationId) {
            const held = currentDMMessages.value.filter(m => !isPendingRow(m))
            if (held.length) void reactionsStore.fetchMultipleMessageReactions(held.map(m => m.id), true).catch(() => {})
            const polls = useMessagePollsStore()
            for (const pollId of pollIdsOf(held)) polls.request(pollId, true)
            void rereadHeldRows(held).then(async ({ changed, gone }) => {
              for (const row of changed) await handleMessageUpdate({ new: row })
              for (const id of gone) handleMessageDelete({ old: { id, conversation_id: conversationId } })
            }).catch((error) => debug.warn('DM held-row re-read failed:', error))
          }
          if (currentConversationId.value !== conversationId) return
          if (pendingMessagesFetch.value.has(conversationId)) {
            reconcileAfterPage = conversationId
          } else if (currentDMMessages.value.length > 0 || allMessagesLoaded.value || (rejoin && !loadingMessages.value)) {
            void reconcileConversationMessages(conversationId)
          }
        },
      })

      currentSubscription.value = unsubscribe
      dmSubscriptions.value.set(channelName, unsubscribe)
    }

    debug.log(`Stored DM subscription for ${channelName}, total subscriptions: ${dmSubscriptions.value.size}`)
  }
  
  // eslint-disable-next-line unused-imports/no-unused-vars
  const connectionStatus = ref<ConnectionStatus>('disconnected')

  const updateConversationFromMessage = (message: any) => {
    const conversation = conversations.value.find(c => c.id === message.conversation_id)
    if (conversation) {
      conversation.last_activity = message.created_at
      conversation.last_message = {
        id: message.id,
        user_id: message.user_id,
        content: message.content,
        is_system: message.is_system === true,
        metadata: message.metadata || {},
        encrypted: message.encrypted === true,
        decrypted: message.decrypted === true,
        created_at: new Date(message.created_at),
        channel_id: '', // DMs have no channel
        conversation_id: message.conversation_id,
        reactions: []
      }
      
      // Authoritative unread count comes from the handle_new_dm_unread DB
      // trigger. The local bump is UI feedback for conversations not in view.
      const currentUser = userDataService.getCurrentUser()
      const currentUserId = currentUser?.id

      // handle_new_dm_unread counts no system row.
      if (!message.is_system && message.user_id !== currentUserId && currentConversationId.value !== message.conversation_id) {
        conversation.unread_count = (conversation.unread_count || 0) + 1
      }
      
      debug.log('Updated conversation from new message')
    }
  }

  const applyNewestRowAsPreview = async (conversationId: string): Promise<void> => {
    const { data, error } = await supabase
      .from('messages')
      .select('*')
      .eq('conversation_id', conversationId)
      .or('is_deleted.is.null,is_deleted.eq.false')
      .order('created_at', { ascending: false })
      .limit(1)
    if (error) return
    if (!data?.length) {
      const empty = conversations.value.find(c => c.id === conversationId)
      if (empty) empty.preview_pending = false
      return
    }

    let row: Message = {
      ...data[0],
      created_at: new Date(data[0].created_at),
      channel_id: '',
      reactions: [],
      metadata: data[0].metadata || null,
      encrypted: data[0].encrypted || false,
    }
    if (row.encrypted) {
      try {
        row = (await processMessageDecryption([row]))[0] ?? row
      } catch (err) {
        debug.warn('Preview decryption failed:', err)
      }
    }

    const conv = conversations.value.find(c => c.id === conversationId)
    if (!conv) return
    conv.preview_pending = false
    const shownAt = conv.last_message ? new Date(conv.last_message.created_at).getTime() : -Infinity
    if (row.created_at.getTime() >= shownAt) {
      conv.last_message = {
        id: row.id,
        user_id: row.user_id,
        content: row.content,
        is_system: row.is_system === true,
        encrypted: row.encrypted === true,
        decrypted: row.decrypted === true,
        created_at: row.created_at,
        channel_id: '',
        conversation_id: conversationId,
        reactions: [],
        metadata: row.metadata || {},
      } as unknown as Message
      conv.last_activity = row.created_at.toISOString()
    }
  }

  // Per conversation: a refresh in flight, and whether another was requested
  // while it ran.
  const _previewRefresh = new Map<string, boolean>()

  /** Sets `last_message` and `last_activity` from the conversation's newest row. */
  const refreshConversationPreview = async (conversationId: string): Promise<void> => {
    if (_previewRefresh.has(conversationId)) {
      _previewRefresh.set(conversationId, true)
      return
    }
    _previewRefresh.set(conversationId, false)
    try {
      do {
        _previewRefresh.set(conversationId, false)
        await applyNewestRowAsPreview(conversationId)
      } while (_previewRefresh.get(conversationId))
    } catch (err) {
      debug.warn('Conversation preview refresh failed:', err)
    } finally {
      _previewRefresh.delete(conversationId)
    }
  }

  /**
   * Called once from BaseLayout during app init. The handlers persist across
   * route changes and are torn down only by cleanup(true) (logout).
   */
  const registerGlobalBroadcastHandlers = async (userId: string) => {
    if (_globalBroadcastRegistered) return

    const { authContextService } = await import('@/services/AuthContextService')
    const ctx = await authContextService.getCurrentContext()
    if (!ctx.isAuthenticated) return

    userEventChannel.connect(ctx.profileId)

    const unsubNew = userEventChannel.on('conversation:new', (data) => {
      debug.log('Global: new conversation broadcast:', data.conversation_id)
      fetchUserConversations(userId)
    })

    const unsubUpdated = userEventChannel.on('conversation:updated', (data) => {
      debug.log('Global: conversation updated broadcast:', data.conversation_id, data.changes)
      const conv = conversations.value.find(c => c.id === data.conversation_id)
      if (conv && data.changes) {
        if ('name' in data.changes) {
          conv.name = data.changes.name || null
        }
        if (data.changes.metadata !== undefined) {
          conv.icon_url = data.changes.metadata?.icon_url
        }
      }
    })

    // The DB broadcasts `unread:change` on `user:{profileId}`
    // whenever an `unread_messages_view` row changes. The DM sidebar reads this
    // store, not `useUnreadCounts`, so it must listen here. Patching
    // `unread_count` and `last_activity` updates the sidebar and its sort order
    // without a refetch.
    const unsubUnread = userEventChannel.on('unread:change', (data: any) => {
      const payload = data?.count || data
      const conversationId = payload?.conversation_id
      if (!conversationId) return
      unreadDuringListFetch?.set(conversationId, payload)
      const conv = conversations.value.find(c => c.id === conversationId)
      if (!conv) {
        // Conversation absent locally; refetch the list. `conversation:new`
        // also refetches but fires only for newly created conversations, not
        // for the first message in an existing one. A list read already out
        // may predate the message: the list is read again when it lacks the
        // conversation.
        const pending = pendingConversationListFetch.value
        void (pending ?? Promise.resolve())
          .then(() => (conversations.value.some(c => c.id === conversationId) ? undefined : fetchUserConversations(userId)))
          .catch(err => debug.warn('unread:change refetch failed:', err))
        return
      }
      // Events arrive for new messages and for reads on any of the user's
      // devices. Only a rising count means a new message, so only then does
      // the sidebar's sort key move.
      const isNewMessage = applyUnreadChange(conv, payload)

      // The event carries no message. A conversation without an open
      // subscription gets its sidebar preview from the newest row.
      if (isNewMessage && conversationId !== currentConversationId.value) {
        void refreshConversationPreview(conversationId)
      }

      // Separate channel from the thread's postgres_changes stream; arrives
      // when that stream is silent. Reconcile rather than trust it.
      if (conversationId === currentConversationId.value) {
        void reconcileConversationMessages(conversationId)
      }
    })

    // The conversation list and unread counts go stale across a tab sleep or
    // network drop. Refetch on reconnect to resync the sidebar.
    const unsubReconnect = userEventChannel.on('_reconnected', () => {
      debug.log('UserEventChannel reconnected - resyncing conversation list')
      fetchUserConversations(userId).catch(err => debug.warn('reconnect refetch failed:', err))
      // Encryption notices sent while disconnected are lost.
      forgetConversationEncryption()
    })

    // A participant turned the conversation's encryption on or off. The window event updates
    // the send path's answer (conversationEncryption.ts) and the open headers.
    const unsubEncryption = userEventChannel.on('conversation:encryption', (data) => {
      if (typeof data?.conversation_id !== 'string') return
      window.dispatchEvent(new CustomEvent('dm-encryption-toggled', {
        detail: { conversationId: data.conversation_id, enabled: data.encryption_enabled === true },
      }))
    })

    // A delete in any of the user's conversations, open or not. The open one also receives the
    // row on dm-conversation-<id>; removal is idempotent.
    const unsubMessageDeleted = userEventChannel.on('conversation:message_deleted', (data) => {
      if (typeof data?.message_id !== 'string') return
      removeMessageFromCache(data.message_id)
    })

    _globalBroadcastUnsubs = [unsubNew, unsubUpdated, unsubUnread, unsubReconnect, unsubEncryption, unsubMessageDeleted]
    _globalBroadcastRegistered = true
    debug.log('Global conversation broadcast handlers registered')
  }

  /**
   * Tear down DM realtime/listeners.
   *
   * @param resetData true (logout) wipes the conversation list and caches.
   *   false (leaving the chat/DM layout) keeps them warm, so returning to DMs
   *   renders the cached list instead of a loading spinner.
   */
  const cleanup = (resetData = true) => {
    debug.log('Cleaning up DM store', { resetData })
    
    if (_userUpdatedHandler && _userDataServiceRef) {
      _userDataServiceRef.removeEventListener('user-updated', _userUpdatedHandler)
      _userUpdatedHandler = null
      _userDataServiceRef = null
    }

    // Logout only. cleanup(false) keeps messageCache warm across a layout
    // unmount, and those rows still need a key arriving from /settings.
    if (resetData && _keyReceivedHandler) {
      window.removeEventListener('megolm-key-received', _keyReceivedHandler)
      _keyReceivedHandler = null
    }

    cleanupRealtimeSubscriptions()

    // Global handlers are registered once per sign-in (BaseLayout) and feed the
    // DM list and unread badges outside the chat layout too. A layout unmount
    // (resetData false) keeps them; nothing re-registers them before logout.
    if (resetData) {
      _globalBroadcastUnsubs.forEach(unsub => unsub())
      _globalBroadcastUnsubs = []
      _globalBroadcastRegistered = false
    }
    
    // Active-conversation message state is always dropped; it is re-fetched on open.
    currentDMMessages.value = []
    resetDetached()
    currentConversationId.value = null
    catchUpAtJoin = null
    reconcileAfterPage = null
    rereadAtJoin = null
    replyMessageCache.value.clear()
    fetchingReplyMessages.value.clear()

    if (resetData) {
      conversations.value = []
      messageCache.value.clear()
      sessionEpoch++
      pendingConversationListFetch.value = null
      unreadDuringListFetch = null
      pendingPrefetch.clear()
      directAccessTarget = null
      loadingConversations.value = false
    }
    // Otherwise `conversations` and the message cache stay warm.
    
    debug.log('DM store cleaned up')
  }

  
  const processFederatedDM = async (activity: any, note: any) => {
    try {
      debug.log('Processing federated DM:', { activityId: activity.id, noteId: note.id })
      
      // ActivityStreams "direct" visibility requires every actor in 'to' to
      // also appear as a Mention in 'tag'.
      const toActors = Array.isArray(activity.to) ? activity.to : [activity.to]
      const mentions = note.tag?.filter((tag: any) => tag.type === 'Mention') || []
      const mentionedActors = mentions.map((mention: any) => mention.href)
      
      const allRecipientsAreMentioned = toActors.every((actor: string) => 
        mentionedActors.includes(actor) || actor === activity.actor
      )
      
      if (!allRecipientsAreMentioned) {
        debug.warn('Federated message does not follow direct message mention requirements, may not be a DM')
      }
      
      const senderUrl = activity.actor
      const senderDomain = new URL(senderUrl).hostname
      
      
      return {
        isDirectMessage: allRecipientsAreMentioned,
        senderUrl,
        senderDomain,
        mentions,
        toActors
      }
    } catch (error) {
      debug.error('Failed to process federated DM:', error)
      return null
    }
  }
  
  const validateMentionTag = (tag: any): boolean => {
    return (
      tag &&
      tag.type === 'Mention' &&
      typeof tag.href === 'string' &&
      typeof tag.name === 'string' &&
      tag.name.startsWith('@')
    )
  }
  

  
  const generateActivityPubMentionTags = (
    content: MessagePart[], 
    recipientUrls: string[], 
    instanceDomain: string
  ): any[] => {
    const mentionTags: any[] = []
    const processedUrls = new Set<string>()
    
    content.forEach(part => {
      if (part.type === 'mention' && part.username && !isMatrixMention(part)) {
        const domain = part.domain || instanceDomain
        // `url` is absent from the narrowed `MentionContent` type but attached
        // at runtime by legacy paths, so it is read through `any`.
        const url = (part as any).url || `https://${domain}/users/${part.username}`
        const name = domain === instanceDomain ? `@${part.username}` : `@${part.username}@${domain}`
        
        if (!processedUrls.has(url)) {
          mentionTags.push({
            type: 'Mention',
            href: url,
            name: name
          })
          processedUrls.add(url)
        }
      }
    })
    
    // "direct" visibility requires every recipient to carry a Mention tag.
    recipientUrls.forEach(recipientUrl => {
      if (!processedUrls.has(recipientUrl)) {
        try {
          const url = new URL(recipientUrl)
          const domain = url.hostname
          const pathParts = url.pathname.split('/')
          let username = ''
          
          if (pathParts[1] === 'users' && pathParts[2]) {
            username = pathParts[2]
          } else if (pathParts[1]?.startsWith('@')) {
            username = pathParts[1].substring(1)
          } else if (pathParts[1]) {
            username = pathParts[1]
          }
          
          if (username) {
            const name = domain === instanceDomain ? `@${username}` : `@${username}@${domain}`
            mentionTags.push({
              type: 'Mention',
              href: recipientUrl,
              name: name
            })
            processedUrls.add(recipientUrl)
          }
        } catch (error) {
          debug.warn('Failed to parse recipient URL for mention tag:', recipientUrl, error)
        }
      }
    })
    
    return mentionTags
  }

  const debugConversationQueries = async (userId?: string) => {
    const testUserId = userId || '2d06f6ba-4c21-4c84-a963-db65148ac543' // sampled from logs
    const testConversationId = '06008d5f-7491-47ed-a038-24c323c7d97e' // sampled from logs
    
    
    debug.log('\nTest 1: All participants in conversation')
    const { data: allParticipants, error: allError } = await supabase
      .from('conversation_participants')
      .select('*')
      .eq('conversation_id', testConversationId)
    
    debug.log('All participants:', allParticipants, 'Error:', allError)
    
    debug.log('\nTest 2: Other participants (excluding current user)')
    const { data: otherParticipants, error: otherError } = await supabase
      .from('conversation_participants')
      .select('user_id, role, joined_at')
      .eq('conversation_id', testConversationId)
      .neq('user_id', testUserId)
      .is('left_at', null)
    
    debug.log('Other participants:', otherParticipants, 'Error:', otherError)
    
    debug.log('\nTest 3: User participations')
    const { data: userConversations, error: userError } = await supabase
      .from('conversation_participants')
      .select(`
        conversation_id,
        role,
        joined_at,
        conversations!inner(
          id,
          created_at,
          type,
          name,
          is_active
        )
      `)
      .eq('user_id', testUserId)
      .is('left_at', null)
      .limit(3)
    
    debug.log('User conversations:', userConversations, 'Error:', userError)
    
    return {
      allParticipants,
      otherParticipants,
      userConversations
    }
  }

  const checkMigrationStatus = async () => {
    debug.log('Checking conversation migration status...')
    
    try {
      const { error: participantError } = await supabase
        .from('conversation_participants')
        .select('id')
        .limit(1)
      
      if (participantError) {
        debug.error('Migration 013 NOT APPLIED: conversation_participants table missing')
        debug.log('Apply migration: db_schema/migrations/013_multi_participant_conversations.sql')
        debug.log('   (psql or Supabase SQL editor)')
        return { migrationApplied: false, error: participantError }
      }
      
      const { error: convError } = await supabase
        .from('conversations')
        .select('id, type, created_by')
        .limit(1)
      
      if (convError) {
        debug.error('Migration 013 PARTIALLY APPLIED: conversations table missing new columns')
        debug.log('The migration needs to be re-run or completed')
        return { migrationApplied: false, error: convError }
      }
      
      const { count: participantCount } = await supabase
        .from('conversation_participants')
        .select('*', { count: 'exact', head: true })
      
      const { count: conversationCount } = await supabase
        .from('conversations')
        .select('*', { count: 'exact', head: true })
      
      debug.log('Migration status check:')
      debug.log(`   - conversation_participants table: EXISTS (${participantCount} records)`)
      debug.log(`   - conversations table: EXISTS (${conversationCount} records)`)
      debug.log(`   - Expected participants: ${(conversationCount || 0) * 2}`)
      
      if (participantCount === 0) {
        debug.warn('Migration tables exist but no participant data found')
        debug.log('Re-run the migration data population step if needed')
      }
      
      return {
        migrationApplied: true,
        participantCount,
        conversationCount,
        dataMigrated: (participantCount ?? 0) > 0
      }
      
    } catch (error) {
      debug.error('Error checking migration status:', error)
      return { migrationApplied: false, error }
    }
  }


  const createGroupConversation = async (options: {
    participantIds: string[]
    name?: string
    isPrivate?: boolean
  }): Promise<string | null> => {
    try {
      debug.log('Creating group conversation:', options)
      
      if (!options.participantIds || options.participantIds.length < 2) {
        debug.error('Need at least 2 participants for group conversation')
        return null
      }

      const currentUserData = userDataService.getCurrentUser()
      if (!currentUserData || !currentUserData.id) {
        debug.error('No current user found for conversation creation')
        return null
      }
      
      debug.log('Current user for conversation creation:', currentUserData.id)

      const { data: conversationId, error: createError } = await supabase.rpc('create_group_conversation', {
        p_creator_user_id: currentUserData.id,
        p_participant_ids: options.participantIds,
        p_conversation_name: options.name || null,
        p_is_private: options.isPrivate ?? true
      })

      if (moderationRejectionFromError(createError)) throw createError

      if (createError || !conversationId) {
        debug.error('Failed to create conversation:', createError)
        return null
      }

      debug.log('Created conversation:', conversationId)

      ;(async () => {
        const { error: noticeError } = await coreMessageService.postGroupConversationNotice(conversationId)
        if (noticeError) debug.warn('Failed to post group creation notice:', noticeError)
        await fetchUserConversations(currentUserData.id)
      })()

      return conversationId
      
    } catch (error) {
      debug.error('Failed to create group conversation:', error)
      if (moderationRejectionFromError(error)) throw error
      return null
    }
  }

  /**
   * Adding users to a direct conversation creates a new group conversation and
   * returns its ID; the original 1:1 is left intact. Adding to an existing
   * group returns true.
   */
  const addUsersToConversation = async (
    conversationId: string,
    userIds: string[],
    currentUserId: string
  ): Promise<boolean | string> => {
    try {
      debug.log('Adding users to conversation:', { conversationId, userIds })
      
      const { data: conversation, error: fetchError } = await supabase
        .from('conversations')
        .select('type, created_by')
        .eq('id', conversationId)
        .single()

      if (fetchError) {
        debug.error('Failed to fetch conversation:', fetchError)
        return false
      }

      if (conversation?.type === 'direct') {
        debug.log('Creating NEW group conversation (preserving original 1:1 chat)')
        
        const { data: currentParticipants, error: participantsError } = await supabase
          .from('conversation_participants')
          .select('user_id')
          .eq('conversation_id', conversationId)

        if (participantsError) {
          debug.error('Failed to fetch current participants:', participantsError)
          return false
        }

        if (!currentParticipants || currentParticipants.length === 0) {
          debug.error('No current participants found for conversation')
          return false
        }

        const allUserIds = [
          ...currentParticipants.filter(p => p.user_id).map(p => p.user_id),
          ...userIds.filter(id => id)
        ].filter((id, index, arr) => id && arr.indexOf(id) === index) // drop duplicates and undefined

        debug.log('All user IDs for new group:', allUserIds)

        const groupOptions = {
          participantIds: allUserIds,
          name: undefined, // name is generated server-side
          isPrivate: true
        }

        const newConversationId = await createGroupConversation(groupOptions)
        
        if (newConversationId) {
          debug.log('Created new group conversation:', newConversationId)
          return newConversationId
        } else {
          return false
        }
      } else {
        debug.log('Adding users to existing group conversation')
        
        for (const userId of userIds) {
          const { error: addError } = await supabase.rpc('add_user_to_conversation', {
            conversation_uuid: conversationId,
            user_uuid: userId,
            user_role: 'member'
          })

          if (addError) {
            debug.error('Failed to add participant:', addError)
            if (moderationRejectionFromError(addError)) throw addError
            return false
          }
        }

        const { error: noticeError } = await coreMessageService.postGroupConversationNotice(conversationId, userIds)
        if (noticeError) debug.warn('Failed to post members-added notice:', noticeError)

        await fetchUserConversations(currentUserId)

        debug.log('Successfully added users to group conversation')
        return true
      }
      
    } catch (error) {
      debug.error('Failed to add users to conversation:', error)
      if (moderationRejectionFromError(error)) throw error
      return false
    }
  }

  const getConversationParticipants = async (conversationId: string): Promise<DMUser[]> => {
    try {
      const { data, error } = await supabase
        .from('conversation_participants')
        .select(`
          user_id,
          role,
          joined_at,
          profiles!conversation_participants_user_id_fkey (
            id, username, display_name, avatar_url, domain, is_local, federated_id
          )
        `)
        .eq('conversation_id', conversationId)
        .is('left_at', null)

      if (error) throw error

      return (data || []).map((participant: any) => {
        const profile = participant.profiles
        return {
          id: profile.id,
          username: profile.username,
          display_name: profile.display_name,
          avatar_url: profile.avatar_url,
          domain: profile.domain,
          is_local: profile.is_local,
          federated_id: profile.federated_id,
          handle: profile.is_local ? `@${profile.username}` : `@${profile.username}@${profile.domain}`
        }
      })
    } catch (error) {
      debug.error('Failed to get conversation participants:', error)
      return []
    }
  }

  /**
   * Validation and logging only. Group DM federation runs in the
   * federation-backend, triggered by the message row insert:
   * DatabaseListener.handleNewDM() collects participants, filters to remote
   * users, builds directly addressed ActivityPub Notes with mention tags, and
   * delivers to each inbox via DeliveryQueue with retries.
   *
   * @see federation-backend/src/listeners/DatabaseListener.ts handleNewDM()
   */
  const federateGroupDMMessage = async (
    message: any,
    participants: DMUser[]
  ): Promise<boolean> => {
    try {
      debug.log('Group DM message ready for federation:', {
        messageId: message.id,
        participantCount: participants.length
      })
      
      const externalParticipants = participants.filter(p => !p.is_local && p.domain)
      
      if (externalParticipants.length === 0) {
        debug.log('All participants are local, no federation needed')
        return true
      }
      
      debug.log('Federation will be handled by backend for external participants:', 
        externalParticipants.map(p => `${p.username}@${p.domain}`)
      )
      
      return true
      
    } catch (error) {
      debug.error('Error in group DM federation check:', error)
      return false
    }
  }

  const loadConversationUserProfile = async (conversationId: string): Promise<boolean> => {
    try {
      const index = conversations.value.findIndex(c => c.id === conversationId)
      if (index === -1) return false
      
      const conversation = conversations.value[index]
      if (!conversation?.other_user?._isPlaceholder) {
        return true // already hydrated
      }

      const { userDataService } = await import('@/services/userDataService')
      
      const userProfile = await userDataService.fetchUserProfile(conversation.other_user.id)
      
      if (userProfile) {
        conversations.value[index] = {
          ...conversation,
          other_user: {
            id: userProfile.id,
            username: userProfile.username || userProfile.display_name || 'Unknown',
            display_name: userProfile.display_name,
            avatar_url: userProfile.avatar_url,
            is_online: false, // set by the global presence system in the UI
            domain: userProfile.domain,
            is_local: userProfile.is_local,
            federated_id: userProfile.federated_id,
            handle: userProfile.handle || `@${userProfile.username}${userProfile.domain ? '@' + userProfile.domain : ''}`,
            color: userProfile.color,
            _isPlaceholder: false
          }
        }
        
        return true
      }
      
      return false
    } catch (error) {
      debug.error('Failed to load user profile for conversation:', conversationId, error)
      return false
    }
  }

  const loadMultipleConversationUserProfiles = async (conversationIds: string[]): Promise<void> => {
    try {
      const conversationsToLoad = conversations.value.filter(c => 
        conversationIds.includes(c.id) && (!c.other_user || c.other_user._isPlaceholder)
      )
      
      if (conversationsToLoad.length === 0) return
      
      const userIds = conversationsToLoad
        .map(c => c.other_user?.id)
        .filter((id): id is string => !!id)
      
      if (userIds.length === 0) return
      
      debug.log('Loading user profiles for', userIds.length, 'conversations')
      
      const { userDataService } = await import('@/services/userDataService')
      
      const userProfilesMap = await userDataService.fetchMultipleUserProfiles(userIds)
      
      debug.log('Loaded profiles:', Object.keys(userProfilesMap).length)
      
      for (const conversation of conversationsToLoad) {
        const userProfile = conversation.other_user?.id ? userProfilesMap[conversation.other_user.id] : null
        
        if (userProfile && conversation.other_user) {
          const index = conversations.value.findIndex(c => c.id === conversation.id)
          if (index !== -1) {
            conversations.value[index] = {
              ...conversations.value[index],
              other_user: {
                id: userProfile.id,
                username: userProfile.username || userProfile.display_name || 'Unknown',
                display_name: userProfile.display_name,
                avatar_url: userProfile.avatar_url,
                is_online: false, // set by the global presence system in the UI
                domain: userProfile.domain,
                is_local: userProfile.is_local,
                federated_id: userProfile.federated_id,
                handle: userProfile.handle || `@${userProfile.username}${userProfile.domain ? '@' + userProfile.domain : ''}`,
                color: userProfile.color,
                _isPlaceholder: false
              }
            }
          }
        }
      }
      
      debug.log('Conversation profiles updated')
      
    } catch (error) {
      debug.error('Failed to batch load user profiles:', error)
    }
  }

  return {
    conversations,
    currentConversationId,
    currentDMMessages,
    loadingConversations,
    loadingMessages,
    allMessagesLoaded,
    isInitializing,
    dmConnectionStatus,
    
    getCurrentConversation,
    getSortedConversations,
    getTotalUnreadCount,
    
    isUserOnline,
    isCacheValid,
    loadCachedMessages,
    fetchReplyMessage,
    replyMessageCache,
    
    editMessage,
    deleteMessage,
    jumpToMessage,
    fetchNewerMessages,
    hasNewerMessages,
    loadingNewerMessages,
    unseenWhileDetached,
    reloadNewestPage,
    highlightedMessageId,
    initializeDMEnvironment,
    initializeDMEnvironmentForDirectAccess,
    registerGlobalBroadcastHandlers,
    fetchConversationDetails,
    fetchUserConversations,
    fetchUserConversationsMetadata,
    hideConversation,
    restoreConversation,
    fetchConversationMessages,
    prefetchConversationMessages,
    createOrGetConversation,
    sendDMMessage,
    retryDMMessage,
    discardFailedDMMessage,
    setCurrentConversation,
    trimCachedConversation,
    switchToConversation,
    clearDMMessages,
    setupConversationSubscription,
    cleanupConversationSubscription,
    cleanupRealtimeSubscriptions,
    cleanup,
    
    loadConversationUserProfile,
    loadMultipleConversationUserProfiles,
    
    createGroupConversation,
    addUsersToConversation,
    getConversationParticipants,
    federateGroupDMMessage,
    
    processFederatedDM,
    validateMentionTag,
    extractMentionsFromMessageParts,
    generateActivityPubMentionTags,
    debugConversationQueries,
    checkMigrationStatus,
    
    addMessageToCache,
    updateMessageInCache,
    removeMessageFromCache,
    patchMessageFields,
    loadCachedConversationPage,
    cachedConversation,
    reprocessEncryptedDMMessages,
    setupEncryptionKeyListener
  }
})