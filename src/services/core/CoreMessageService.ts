/** Local message CRUD, reactions, and loading. */
import { supabase } from '@/supabase'
import { apiUrl } from '@/services/instanceConfig';
import type { Message, MessagePart } from '@/types'
import { userDataService } from '@/services/userDataService'
import { authContextService } from '@/services/AuthContextService'
import { debug } from '@/utils/debug'
import { i18n } from '@/i18n'
import { discordCustomEmojiUrlFromIdentifier, isPurgedEmojiReaction, remoteReactionEmojiUrl } from '@/utils/emojiUtils'
import { messageTextLength } from '@/utils/messageContentUtils'
import { messageLimits, type MessageLimits } from '@/services/core/messageLimits'
import {
  channelEncryptionError,
  channelRequiresEncryption,
  encryptAfterPlaintextRefusal,
  encryptChannelContent,
  getEncryptionService,
  isChannelEncryptedRefusal,
  type EncryptedChannelPayload,
} from '@/services/core/channelMessageEncryption'
import {
  conversationEncryptionEnabled,
  fetchConversationEncryption,
  forgetConversationEncryption,
  isConversationEncryptedRefusal,
} from '@/services/conversationEncryption'
import { blockedMessageRejection, moderationRejectionFromError } from '@/services/AutoModService'
import { mediaRoom, messageMediaPathsIn } from '@/services/privateMedia'
import { noticeKeyShareFailures } from '@/services/encryption/keyShareNotice'
import { beginHistoryView, historyCutoff, historyViewBegun, recordHistoryCutoff } from '@/services/channelHistoryCutoff'

export interface SendMessageData {
  content: MessagePart[]
  reply_to?: string
  // For server messages
  channel_id?: string
  // For DMs  
  conversation_id?: string
}

export interface CoreMessageServiceError {
  code: string
  message: string
  details?: any
  /** ENCRYPTION_REQUIRED only: 'setup' | 'unlock' | 'failed' | 'unavailable'. */
  reason?: string
}

/**
 * Send-time encryption policy options.
 *
 * Default policy is fail closed: when a DM is configured for encryption and
 * encryption is unavailable or fails, the send is rejected with an
 * ENCRYPTION_* error code. The UI must surface that error and obtain explicit
 * consent before retrying with `allowPlaintextFallback`.
 */
export interface SendOptions {
  /**
   * Sends a DM as plaintext when encryption is unavailable or fails.
   * Requires a user-confirmed action. Channel sends ignore it: an encrypted
   * channel rejects plaintext.
   */
  allowPlaintextFallback?: boolean
}

export class CoreMessageService {
  private static instance: CoreMessageService
  /** Remote channels whose newest page the host was asked for this session. */
  private remoteRefreshed = new Set<string>()
  
  static getInstance(): CoreMessageService {
    if (!this.instance) {
      this.instance = new CoreMessageService()
    }
    return this.instance
  }

  // MESSAGE CREATION (PURE LOCAL)

  /**
   * Rejects payloads over the soft limits: combined text length over
   * `instance_config.max_message_length` (mirrors the check in `MessageInput.vue`), and more
   * file parts than `max_media_attachments_per_post`.
   *
   * Runs on plaintext content, before encryption, so a modified client cannot bypass it by
   * re-encrypting an over-limit payload. enforce_message_length applies the length limit to
   * plaintext rows at the storage boundary; the DB CHECK constraint bounds every path at
   * `MESSAGE_TEXT_HARD_CEILING`.
   */
  private assertWithinLimits(content: MessagePart[], limits: MessageLimits): void {
    const len = messageTextLength(content)
    if (len > limits.maxLength) {
      throw this.createError(
        'MESSAGE_TOO_LONG',
        `Message is too long (${len.toLocaleString()} / ${limits.maxLength.toLocaleString()} characters).`,
      )
    }
    const fileParts = content.filter((p: any) => p?.type === 'file')
    if (fileParts.length > limits.maxMedia) {
      throw this.createError('TOO_MANY_ATTACHMENTS', `Maximum ${limits.maxMedia} media attachments per message`)
    }
  }

  /**
   * Inserts a channel message locally. No federation side effects.
   *
   * The channel's effective encryption (effective_channel_encryption, as last read) decides
   * the payload: an encrypted channel gets ciphertext plus plaintext mention parts or the send
   * is rejected with ENCRYPTION_REQUIRED and a `reason` ('setup', 'unlock', 'failed',
   * 'unavailable'); any other channel gets plaintext. When the database refuses plaintext
   * (CHANNEL_ENCRYPTED: the channel was encrypted after the last read), the state is read
   * again and the message inserted once more, encrypted; a sender who cannot encrypt gets
   * 'changed'. `_options.allowPlaintextFallback` does not apply to channels.
   *
   * A warm send is one request: limits and channel state come from caches.
   */
  async sendChannelMessage(
    serverId: string,
    channelId: string,
    content: MessagePart[],
    replyTo?: string,
    extraMetadata?: Record<string, any>,
    _options?: SendOptions
  ): Promise<Message> {
    try {
      // Both reads start together; the limits are checked first, on plaintext, so an
      // over-limit message fails as such rather than as a ciphertext-size error.
      const requiresEncryption = channelRequiresEncryption(channelId)
      requiresEncryption.catch(() => {})
      this.assertWithinLimits(content, await messageLimits())

      const currentUser = userDataService.getCurrentUser()
      if (!currentUser?.id) {
        throw this.createError('AUTH_REQUIRED', 'User not authenticated')
      }

      const encryptionParams = { serverId, channelId, senderId: currentUser.id, content }
      const row = (payload: EncryptedChannelPayload | null) => ({
        user_id: currentUser.id,
        channel_id: channelId,
        content: payload ? payload.content : content,
        reply_to: replyTo || null,
        encrypted: !!payload,
        encryption_metadata: payload ? payload.encryption_metadata : null,
        ...(payload ? { media_paths: payload.media_paths } : {}),
        metadata: { created_via: 'harmony_client', ...extraMetadata }
      })

      const encrypt = await requiresEncryption
      let messageData = row(encrypt ? await encryptChannelContent(encryptionParams) : null)

      debug.log('Inserting message to database:', { ...messageData, content: messageData.encrypted ? '[encrypted]' : messageData.content })

      // Array response, not .single(): AutoMod drops a blocked row and the
      // statement returns zero rows. PostgREST rolls a zero-row singular
      // request back, which would discard the AutoMod event and timeout.
      const insert = () => supabase.from('messages').insert(messageData).select('*')
      let { data: rows, error } = await insert()

      if (error && !encrypt && isChannelEncryptedRefusal(error)) {
        messageData = row(await encryptAfterPlaintextRefusal(encryptionParams, error))
        ;({ data: rows, error } = await insert())
      }

      if (error) {
        debug.error('DATABASE INSERT FAILED:', error)
        if (isChannelEncryptedRefusal(error)) {
          throw channelEncryptionError('changed', error)
        }
        const rejection = moderationRejectionFromError(error)
        if (rejection) throw this.createError(rejection.code, rejection.message, rejection.details)
        throw this.createError('INSERT_FAILED', error.message, error)
      }

      const message = rows?.[0]
      if (!message) {
        const rejection = await blockedMessageRejection(channelId)
        throw this.createError(rejection.code, rejection.message, rejection.details)
      }

      debug.log('Message inserted to database successfully:', message.id)
      debug.log('Returned message:', message)
      return message
    } catch (error) {
      debug.error('Failed to send channel message:', error)
      throw error
    }
  }

  /**
   * @param options.allowPlaintextFallback - sends plaintext when the
   *   conversation is marked encrypted but the sender cannot encrypt
   *   (locked, failed, or no keys). Requires explicit user confirmation.
   *   Default is fail closed: rejected with an ENCRYPTION_* error so the UI
   *   can prompt for consent.
   *
   * A conversation whose other participants have all deleted their accounts
   * rejects the send with RECIPIENT_DELETED (enforced by the database).
   */
  async sendDMMessage(
    conversationId: string,
    content: MessagePart[],
    replyTo?: string,
    options?: { allowPlaintextFallback?: boolean },
    extraMetadata?: Record<string, any>
  ): Promise<Message> {
    try {
      const allowFallback = options?.allowPlaintextFallback === true
      // Both reads start together; the limits are checked first.
      const encryptionEnabled = conversationEncryptionEnabled(conversationId)
      this.assertWithinLimits(content, await messageLimits())

      const currentUser = userDataService.getCurrentUser()
      if (!currentUser?.id) {
        throw this.createError('AUTH_REQUIRED', 'User not authenticated')
      }

      const conversationEncrypted = await encryptionEnabled
      debug.log(`Conversation encryption setting: ${conversationEncrypted ? 'enabled' : 'disabled'}`)

      const metadata: Record<string, any> = { ...extraMetadata }
      let payload = conversationEncrypted
        ? await this.dmPayload(conversationId, currentUser.id, content, allowFallback, metadata)
        : { content, encrypted: false, encryption_metadata: null, media_paths: null }

      const row = () => ({
        user_id: currentUser.id,
        conversation_id: conversationId,
        content: payload.content,
        reply_to: replyTo || null,
        encrypted: payload.encrypted,
        encryption_metadata: payload.encryption_metadata,
        ...(payload.media_paths ? { media_paths: payload.media_paths } : {}),
        metadata: { created_via: 'harmony_client', ...metadata }
      })
      const insert = () => supabase.from('messages').insert(row()).select('*').single()

      let { data: message, error } = await insert()

      // The conversation was encrypted after the last read of its setting: read it again and
      // send once more through the encryption policy.
      if (error && !conversationEncrypted && isConversationEncryptedRefusal(error)) {
        forgetConversationEncryption(conversationId)
        if (!(await fetchConversationEncryption(conversationId))) {
          throw this.createError('INSERT_FAILED', error.message, error)
        }
        payload = await this.dmPayload(conversationId, currentUser.id, content, allowFallback, metadata)
        ;({ data: message, error } = await insert())
      }

      if (error) {
        const rejection = moderationRejectionFromError(error)
        if (rejection) throw this.createError(rejection.code, rejection.message, rejection.details)
        if ((error.message || '').includes('RECIPIENT_DELETED')) {
          throw this.createError('RECIPIENT_DELETED', i18n.global.t('dm.recipientDeleted'), error)
        }
        throw this.createError('INSERT_FAILED', error.message, error)
      }

      debug.log('DM message sent successfully (local only)')
      return message
    } catch (error) {
      debug.error('Failed to send DM message:', error)
      throw error
    }
  }

  /**
   * The payload for an encrypted conversation: ciphertext, or plaintext with a
   * `plaintext_override` marker written into `metadata` when `allowFallback`. Without consent
   * a sender who cannot encrypt gets ENCRYPTION_LOCKED, ENCRYPTION_UNAVAILABLE or
   * ENCRYPTION_FAILED_NO_FALLBACK.
   */
  private async dmPayload(
    conversationId: string,
    senderId: string,
    content: MessagePart[],
    allowFallback: boolean,
    metadata: Record<string, any>,
  ): Promise<{ content: MessagePart[]; encrypted: boolean; encryption_metadata: any; media_paths: string[] | null }> {
    const plain = { content, encrypted: false, encryption_metadata: null, media_paths: null }
    const encryptionService = await getEncryptionService()
    if (!encryptionService || !encryptionService.isInitialized()) {
      if (!allowFallback) {
        throw this.createError('ENCRYPTION_UNAVAILABLE',
          'This conversation is encrypted but the encryption service is unavailable. Confirm an unencrypted send to continue.')
      }
      debug.warn('User-authorized plaintext fallback - DM encryption service unavailable')
      this.markPlaintextOverride(metadata, 'dm_service_unavailable')
      return plain
    }

    // Megolm encrypts to the current room membership; the read runs beside the key check.
    const participantsRead = Promise.resolve(supabase
      .from('conversation_participants')
      .select('user_id')
      .eq('conversation_id', conversationId)
      .is('left_at', null))
    participantsRead.catch(() => {})
    const hasRecoveryKey = await encryptionService.hasRecoveryKey()
    const isUnlocked = encryptionService.isUnlocked()

    if (hasRecoveryKey && isUnlocked) {
      try {
        debug.log('Megolm encryption active - encrypting DM')
        const { data: participants } = await participantsRead
        const recipientIds: string[] = participants?.map((p: { user_id: string }) => p.user_id) || []
        if (!recipientIds.includes(senderId)) recipientIds.push(senderId)

        // Megolm session key is conversation-wide; room id is the conversation id.
        const encryptedData = await encryptionService.encryptMessage(content, conversationId, recipientIds)
        noticeKeyShareFailures(encryptedData.key_share_failures)
        debug.log(`DM encrypted with Megolm (session: ${encryptedData.encryption_metadata.session_id?.substring(0, 8)}...)`)
        return {
          content: encryptedData.content,
          encrypted: true,
          encryption_metadata: encryptedData.encryption_metadata,
          media_paths: messageMediaPathsIn(content, mediaRoom({ conversationId })),
        }
      } catch (error) {
        debug.error('DM encryption failed:', error)
        if (!allowFallback) {
          window.dispatchEvent(new CustomEvent('encryption-fallback', {
            detail: { type: 'dm', conversationId, error: String(error), failClosed: true }
          }))
          throw this.createError('ENCRYPTION_FAILED_NO_FALLBACK',
            'DM encryption failed and plaintext fallback was not authorized', error)
        }
        debug.warn('User-authorized plaintext fallback - sending DM unencrypted')
        this.markPlaintextOverride(metadata, 'dm_encrypt_failed')
        return plain
      }
    }
    if (hasRecoveryKey) {
      if (!allowFallback) {
        throw this.createError('ENCRYPTION_LOCKED',
          'This conversation is encrypted but your keys are locked. Unlock encryption to send encrypted, or confirm an unencrypted send.')
      }
      debug.warn('User-authorized plaintext fallback - DM keys locked')
      this.markPlaintextOverride(metadata, 'dm_encryption_locked')
      return plain
    }
    if (!allowFallback) {
      throw this.createError('ENCRYPTION_UNAVAILABLE',
        'This conversation is encrypted but you have not set up a recovery key. Set up encryption to send encrypted, or confirm an unencrypted send.')
    }
    debug.warn('User-authorized plaintext fallback - DM no recovery key')
    this.markPlaintextOverride(metadata, 'dm_no_recovery_key')
    return plain
  }

  // MESSAGE EDITING (PURE LOCAL)

  async editMessage(messageId: string, newContent: MessagePart[]): Promise<Message> {
    try {
      // Edits are length-checked too; otherwise a short message could be
      // grown past the limit by successive edits.
      this.assertWithinLimits(newContent, await messageLimits())

      const currentUser = userDataService.getCurrentUser()
      if (!currentUser?.id) {
        throw this.createError('AUTH_REQUIRED', 'User not authenticated')
      }

      // The original row decides whether the edit must be re-encrypted.
      const { data: originalMessage, error: fetchError } = await supabase
        .from('messages')
        .select('*')
        .eq('id', messageId)
        .single()

      if (fetchError) throw this.createError('FETCH_FAILED', fetchError.message, fetchError)
      if (!originalMessage) throw this.createError('NOT_FOUND', 'Message not found')

      let finalContent = newContent
      let encrypted = false
      let encryptionMetadata = null
      let mediaPaths: string[] | null = null

      const wasEncrypted = !!(originalMessage.encrypted && originalMessage.encryption_metadata)

      if (originalMessage.channel_id) {
        // An edit in an encrypted channel is encrypted even when the original
        // predates the channel's encryption.
        if (wasEncrypted || await channelRequiresEncryption(originalMessage.channel_id, { fresh: true })) {
          const { data: channel } = await supabase
            .from('channels')
            .select('server_id')
            .eq('id', originalMessage.channel_id)
            .maybeSingle()
          const payload = await encryptChannelContent({
            serverId: channel?.server_id ?? null,
            channelId: originalMessage.channel_id,
            senderId: currentUser.id,
            content: newContent,
          })
          finalContent = payload.content
          encrypted = true
          encryptionMetadata = payload.encryption_metadata
          mediaPaths = payload.media_paths
        }
      } else if (wasEncrypted && originalMessage.conversation_id) {
        const encryptionService = await getEncryptionService()
        if (!encryptionService || !encryptionService.isInitialized() || !encryptionService.isUnlocked()) {
          throw this.createError('ENCRYPTION_SERVICE_UNAVAILABLE', 'Encryption not unlocked - enter recovery key')
        }
        try {
          // Megolm encrypts to the current room membership.
          const { data: participants } = await supabase
            .from('conversation_participants')
            .select('user_id')
            .eq('conversation_id', originalMessage.conversation_id)
            .is('left_at', null)
          const recipientIds: string[] = participants?.map(p => p.user_id) || []
          if (!recipientIds.includes(currentUser.id)) {
            recipientIds.push(currentUser.id)
          }

          const encryptedData = await encryptionService.encryptMessage(newContent, originalMessage.conversation_id, recipientIds)
          noticeKeyShareFailures(encryptedData.key_share_failures)
          finalContent = encryptedData.content
          encrypted = true
          encryptionMetadata = encryptedData.encryption_metadata
          mediaPaths = messageMediaPathsIn(newContent, mediaRoom({ conversationId: originalMessage.conversation_id }))
        } catch (error) {
          debug.error('Re-encryption failed:', error)
          throw this.createError('ENCRYPTION_FAILED', 'Failed to re-encrypt edited message', error)
        }
      }

      const { data: messages, error } = await supabase
        .from('messages')
        .update({ 
          content: finalContent,
          encrypted,
          encryption_metadata: encryptionMetadata,
          ...(mediaPaths ? { media_paths: mediaPaths } : {}),
          updated_at: new Date().toISOString(),
        })
        .eq('id', messageId)
        .select('*')

      if (error) {
        const rejection = moderationRejectionFromError(error)
        if (rejection) throw this.createError(rejection.code, rejection.message, rejection.details)
        throw this.createError('UPDATE_FAILED', error.message, error)
      }

      const message = messages?.[0]
      if (!message) {
        // The row was readable above, so zero rows from the update is AutoMod
        // dropping an edit in a server channel.
        if (originalMessage.channel_id) {
          const rejection = await blockedMessageRejection(originalMessage.channel_id)
          throw this.createError(rejection.code, rejection.message, rejection.details)
        }
        throw this.createError('UPDATE_FAILED', 'Message not found or you do not have permission to edit it')
      }

      debug.log('Message edited successfully (local only)')
      return message
    } catch (error) {
      debug.error('Failed to edit message:', error)
      throw error
    }
  }

  // Soft delete: row is kept, content replaced with [deleted].
  async deleteMessage(messageId: string): Promise<void> {
    try {
      const { error } = await supabase
        .from('messages')
        .update({ 
          content: [{ type: 'text', text: '[deleted]' }] as MessagePart[],
          is_deleted: true,
        })
        .eq('id', messageId)

      if (error) throw this.createError('DELETE_FAILED', error.message, error)

      debug.log('Message deleted successfully (local only)')
    } catch (error) {
      debug.error('Failed to delete message:', error)
      throw error
    }
  }

  // REACTION MANAGEMENT (PURE LOCAL)

  // Permissive: Supabase-generated UUIDs do not always satisfy RFC 4122
  // version/variant bits.
  private isValidUUID(str: string): boolean {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    return uuidRegex.test(str)
  }

  /**
   * Server emojis are keyed by `emoji_id` (UUID), native Unicode emojis by
   * `custom_emoji_content`.
   */
  async toggleReaction(
    messageId: string, 
    emojiId: string
  ): Promise<{ added: boolean; hadRaceCondition?: boolean }> {
    try {
      const profileId = await this.getCurrentUserProfileId()
      
      const isNativeEmoji = !this.isValidUUID(emojiId)
      
      debug.log(`Core: Toggling reaction: message=${messageId}, emoji=${emojiId}, native=${isNativeEmoji}, user=${profileId}`)

      let existingReactionQuery = supabase
        .from('reactions')
        .select('id')
        .eq('message_id', messageId)
        .eq('user_id', profileId)
      
      if (isNativeEmoji) {
        existingReactionQuery = existingReactionQuery.eq('custom_emoji_content', emojiId)
      } else {
        existingReactionQuery = existingReactionQuery.eq('emoji_id', emojiId)
      }

      const { data: existingReaction } = await existingReactionQuery.maybeSingle()

      if (existingReaction) {
        let deleteQuery = supabase
          .from('reactions')
          .delete()
          .eq('message_id', messageId)
          .eq('user_id', profileId)
        
        if (isNativeEmoji) {
          deleteQuery = deleteQuery.eq('custom_emoji_content', emojiId)
        } else {
          deleteQuery = deleteQuery.eq('emoji_id', emojiId)
        }

        const { error } = await deleteQuery

        if (error) throw this.createError('REMOVE_REACTION_FAILED', error.message, error)
        
        debug.log('Core: Reaction removed successfully')
        return { added: false }
      } else {
        const reactionData: any = {
          message_id: messageId,
          user_id: profileId,
        }
        
        if (isNativeEmoji) {
          reactionData.custom_emoji_content = emojiId
        } else {
          reactionData.emoji_id = emojiId
        }
        
        const { error } = await supabase
          .from('reactions')
          .insert([reactionData])

        if (error) {
          // 23505: unique violation from a concurrent insert of the same reaction.
          if (error.code === '23505') {
            debug.log('Core: Race condition detected in reaction toggle')
            
            // Re-read with the same predicate shape as the existence check above.
            let raceCheckQuery = supabase
              .from('reactions')
              .select('id')
              .eq('message_id', messageId)
              .eq('user_id', profileId)
            
            if (isNativeEmoji) {
              raceCheckQuery = raceCheckQuery.eq('custom_emoji_content', emojiId)
            } else {
              raceCheckQuery = raceCheckQuery.eq('emoji_id', emojiId)
            }
            
            const { data: nowExists } = await raceCheckQuery.maybeSingle()

            if (nowExists) {
              debug.log('Core: Reaction was added by another process, treating as success')
              return { added: true, hadRaceCondition: true }
            } else {
              throw this.createError('RACE_CONDITION_ERROR', 'Unexpected duplicate error state')
            }
          }
          
          // Reaction RLS is served by migration 007's SECURITY DEFINER functions.

          throw this.createError('ADD_REACTION_FAILED', error.message, error)
        }
        
        debug.log('Core: Reaction added successfully')
        return { added: true }
      }
    } catch (error) {
      debug.error('Core: Failed to toggle reaction:', error)
      throw error
    }
  }

  async getMessageReactions(messageId: string): Promise<any[]> {
    try {
      debug.log(`Core: Fetching reactions for message: ${messageId}`)
      
      const { data: reactions, error } = await supabase
        .rpc('get_message_reactions', { message_id: messageId })

      if (error) {
        debug.error('Core: Failed to fetch message reactions:', error)
        throw this.createError('FETCH_REACTIONS_FAILED', error.message, error)
      }

      const transformedReactions = reactions?.map((reaction: any) => {
        // A group without an emojis row (emoji.id is custom_emoji_content) carries
        // metadata.remote_emoji_url, kept on Discord's CDN with its png/gif extension;
        // a discord:name:id identifier rebuilds the .png for rows without one. Native
        // emoji have no image url.
        const url = this.isValidUUID(String(reaction.emoji?.id ?? ''))
          ? reaction.emoji?.url || discordCustomEmojiUrlFromIdentifier(reaction.emoji?.content) || ''
          : remoteReactionEmojiUrl(reaction.emoji?.content, reaction.emoji?.url) || ''
        const isNative = !url
        const removed = isPurgedEmojiReaction(reaction.emoji?.content, reaction.reactions)
        return {
          emoji_id: isNative ? null : reaction.emoji.id,
          emoji: {
            id: reaction.emoji.id,
            name: reaction.emoji.name,
            url,
            content: reaction.emoji.content,
            is_native: isNative,
            ...(removed ? { removed } : {})
          },
          count: reaction.count,
          current_user_reacted: reaction.current_user_reacted === true,
          reactions: Array.isArray(reaction.reactions) ? reaction.reactions : [],
          message_id_of_reactions: reaction.message_id_of_reactions
        }
      }) || []
      debug.log(`Core: Fetched ${transformedReactions.length} reaction groups for message: ${messageId}`)
      return transformedReactions
    } catch (error) {
      debug.error('Core: Error in getMessageReactions:', error)
      throw error
    }
  }

  // One RPC call for all message ids; avoids an N+1 query per message.
  async getBatchMessageReactions(messageIds: string[]): Promise<Record<string, any[]>> {
    try {
      if (messageIds.length === 0) {
        return {}
      }

      debug.log(`Core: Batch fetching reactions for ${messageIds.length} messages`)
      
      const { data: reactions, error } = await supabase
        .rpc('get_batch_message_reactions', { message_ids: messageIds })

      if (error) {
        debug.error('Core: Failed to batch fetch message reactions:', error)
        throw this.createError('BATCH_FETCH_REACTIONS_FAILED', error.message, error)
      }

      const groupedReactions = this.groupReactionRows(messageIds, reactions || [])

      debug.log(`Core: Batch fetched reactions for ${messageIds.length} messages (${reactions?.length || 0} reaction groups)`)
      return groupedReactions
    } catch (error) {
      debug.error('Core: Error in getBatchMessageReactions:', error)
      throw error
    }
  }

  /**
   * Map raw reaction rows (shape of get_batch_message_reactions /
   * get_message_page.reactions) into per-message reaction groups.
   */
  private groupReactionRows(messageIds: string[], rows: any[]): Record<string, any[]> {
    const groupedReactions: Record<string, any[]> = {}

    messageIds.forEach(messageId => {
      groupedReactions[messageId] = []
    })

    rows.forEach((reaction: any) => {
      const messageId = reaction.message_id

      if (!groupedReactions[messageId]) {
        groupedReactions[messageId] = []
      }

      // Without an emoji_id the batch RPC's emoji_url is metadata.remote_emoji_url,
      // kept on Discord's CDN. Nativeness follows the url, not the presence of emoji_id.
      const url = reaction.emoji_id
        ? reaction.emoji_url || discordCustomEmojiUrlFromIdentifier(reaction.custom_emoji_content) || ''
        : remoteReactionEmojiUrl(reaction.custom_emoji_content, reaction.emoji_url) || ''
      const isNative = !url
      const removed = !reaction.emoji_id && isPurgedEmojiReaction(reaction.custom_emoji_content, reaction.users)
      groupedReactions[messageId].push({
        emoji_id: reaction.emoji_id || null,
        emoji: {
          id: reaction.emoji_id || reaction.custom_emoji_content,
          name: reaction.emoji_name || reaction.custom_emoji_content || 'unknown',
          url,
          content: reaction.custom_emoji_content,
          is_native: isNative,
          ...(removed ? { removed } : {})
        },
        count: reaction.reaction_count || 0,
        current_user_reacted: reaction.current_user_reacted === true,
        reactions: Array.isArray(reaction.users) ? reaction.users : []
      })
    })

    return groupedReactions
  }

  /**
   * Loads messages and reactions in one round trip via the get_message_page
   * RPC. Returns null when the RPC is unavailable (migration not applied on a
   * self-hosted instance) so callers fall back to the multi-query load.
   */
  private async tryLoadMessagePage(params: {
    channelId?: string
    conversationId?: string
    limit: number
    before?: string
  }): Promise<{ messages: any[]; reactionsByMessage: Record<string, any[]> } | null> {
    try {
      const fetchPage = () => supabase.rpc('get_message_page', {
        p_channel_id: params.channelId ?? null,
        p_conversation_id: params.conversationId ?? null,
        p_limit: params.limit,
        p_before: params.before ?? null
      })
      // The newest page of a channel that withholds READ_MESSAGE_HISTORY starts this session's
      // view first. A page reporting a cutoff the session has not started reads again after it.
      const channelId = !params.before ? params.channelId : undefined
      if (channelId && historyCutoff(channelId) && !historyViewBegun(channelId)) await beginHistoryView(channelId)
      let { data, error } = await fetchPage()
      if (!error && channelId && (data as { history_since?: unknown } | null)?.history_since && !historyViewBegun(channelId)) {
        if (await beginHistoryView(channelId)) ({ data, error } = await fetchPage())
      }

      if (error) {
        debug.warn('Core: get_message_page RPC unavailable, using legacy multi-query load:', error.message)
        return null
      }

      const messages: any[] = data?.messages || []
      const messageIds = messages.map((m: any) => m.id)
      const reactionsByMessage = this.groupReactionRows(messageIds, data?.reactions || [])
      if (params.channelId && data && typeof data === 'object') {
        recordHistoryCutoff(params.channelId, (data as { history_since?: unknown }).history_since)
      }
      return { messages, reactionsByMessage }
    } catch (error) {
      debug.warn('Core: get_message_page RPC failed, using legacy multi-query load:', error)
      return null
    }
  }

  // REACTIONS STORE INTEGRATION

  private async populateReactionsStoreCache(reactionsByMessage: Record<string, any[]>): Promise<void> {
    try {
      // Dynamic import breaks a circular dependency with the store.
      const { useReactionsStore } = await import('@/stores/useReactions')
      const reactionsStore = useReactionsStore()

      reactionsStore.bulkSetReactions(reactionsByMessage)
      
      debug.log(`Core: Synced ${Object.keys(reactionsByMessage).length} message reactions to store cache`)
    } catch (error) {
      debug.warn('Core: Failed to sync reactions to store cache:', error)
      // Cache population is non-fatal; callers already hold the reactions.
    }
  }

  // MESSAGE LOADING (PURE LOCAL)

  /**
   * Loads channel messages with pagination.
   * - Local channels: query the local database.
   * - Remote channels: fetch via the federation backend, which proxies to the
   *   origin server.
   *
   * NOTE: no query timeout. Connection management is left to the Supabase
   * client.
   */
  async loadChannelMessages(
    channelId: string,
    options: {
      limit?: number
      before?: string
      after?: string
      signal?: AbortSignal
      /**
       * Whether the channel is remote (federated). Passing it skips two
       * lookup round trips. When undefined, resolved from the DB.
       */
      isRemote?: boolean
    } = {}
  ): Promise<Message[]> {
    try {
      const { limit = 50, before, after, signal } = options

      debug.log(`Core: Loading messages for channel: ${channelId}`, { limit, before, after })

      let isRemoteChannel = options.isRemote

      if (isRemoteChannel === undefined) {
        const { data: channel } = await supabase
          .from('channels')
          .select('id, is_remote, server_id')
          .eq('id', channelId)
          .maybeSingle()

        // Remote when channels.is_remote is set, or the owning server row has
        // is_local_server = false.
        isRemoteChannel = channel?.is_remote === true

        if (!isRemoteChannel && channel?.server_id) {
          const { data: server } = await supabase
            .from('servers')
            .select('is_local_server')
            .eq('id', channel.server_id)
            .maybeSingle()

          isRemoteChannel = server?.is_local_server === false
        }
      }

      if (isRemoteChannel) {
        debug.log(`Channel ${channelId} is remote, fetching via federation backend`)
        return await this.loadRemoteChannelMessages(channelId, options)
      }

      if (signal?.aborted) {
        throw this.createError('ABORTED', 'Request was aborted')
      }

      // Single round trip for messages + reactions. The RPC has no `after`
      // param, so realtime catch-up calls take the multi-query path.
      if (!after) {
        const page = await this.tryLoadMessagePage({ channelId, limit, before })
        if (page) {
          const orderedMessages = page.messages
          if (orderedMessages.length > 0) {
            orderedMessages.forEach((message: any) => {
              message.reactions = page.reactionsByMessage[message.id] || []
            })
            await this.populateReactionsStoreCache(page.reactionsByMessage)
          }

          debug.log(`Core: Loaded ${orderedMessages.length} messages with reactions (single round trip) for channel: ${channelId}`)

          const { processMessageDecryption } = await import('@/utils/messageDecryption')
          return await processMessageDecryption(orderedMessages)
        }
      }

      // thread_id IS NULL: thread replies render only in thread view.
      let query = supabase
        .from('messages')
        .select('*')
        .eq('channel_id', channelId)
        .is('thread_id', null)
        .or('is_deleted.is.null,is_deleted.eq.false')
        .order('created_at', { ascending: false })
        .limit(limit)

      if (before) {
        query = query.lt('created_at', before)
      }
      if (after) {
        query = query.gt('created_at', after)
      }

      if (signal?.aborted) {
        throw this.createError('ABORTED', 'Request was aborted')
      }

      debug.log('Executing message load query...')
      const { data: messages, error } = await query

      if (error) {
        debug.error('Failed to load messages:', error)
        throw this.createError('LOAD_MESSAGES_FAILED', error.message, error)
      }

      const messageList = messages || []
      debug.log(`Loaded ${messageList.length} messages from database for channel ${channelId}`)
      
      // Query is newest-first; display order is oldest-first.
      const orderedMessages = messageList.reverse()

      if (orderedMessages.length > 0) {
        const messageIds = orderedMessages.map(m => m.id)
        const reactionsByMessage = await this.getBatchMessageReactions(messageIds)

        orderedMessages.forEach(message => {
          message.reactions = reactionsByMessage[message.id] || []
        })

        // Feeds reactionsStore so getMessageReactions() works unchanged.
        await this.populateReactionsStoreCache(reactionsByMessage)
      }

      debug.log(`Core: Loaded ${orderedMessages.length} messages with reactions for channel: ${channelId}`)
      
      const { processMessageDecryption } = await import('@/utils/messageDecryption')
      const decryptedMessages = await processMessageDecryption(orderedMessages)
      
      return decryptedMessages
    } catch (error) {
      debug.error('Core: Failed to load channel messages:', error)
      throw error
    }
  }

  /**
   * Rows of a channel (thread replies excluded) or a conversation from `from` on,
   * oldest first: created_at >= from when `inclusive`, > from otherwise. Read
   * through RLS, which applies the READ_MESSAGE_HISTORY cutoff; a remote channel
   * reads the rows federation stored locally.
   */
  async loadMessagesFrom(
    scope: { channelId: string } | { conversationId: string },
    options: { from: string; inclusive?: boolean; limit?: number; signal?: AbortSignal }
  ): Promise<Message[]> {
    const { from, inclusive = false, limit = 50, signal } = options
    let query = supabase
      .from('messages')
      .select('*')
      .or('is_deleted.is.null,is_deleted.eq.false')
      .order('created_at', { ascending: true })
      .limit(limit)
    query = 'channelId' in scope
      ? query.eq('channel_id', scope.channelId).is('thread_id', null)
      : query.eq('conversation_id', scope.conversationId)
    query = inclusive ? query.gte('created_at', from) : query.gt('created_at', from)

    if (signal?.aborted) throw this.createError('ABORTED', 'Request was aborted')
    const { data, error } = await query
    if (error) throw this.createError('LOAD_MESSAGES_FAILED', error.message, error)

    const rows = data || []
    if (rows.length > 0) {
      const reactionsByMessage = await this.getBatchMessageReactions(rows.map(m => m.id))
      rows.forEach(message => {
        message.reactions = reactionsByMessage[message.id] || []
      })
      await this.populateReactionsStoreCache(reactionsByMessage)
    }

    const { processMessageDecryption } = await import('@/utils/messageDecryption')
    return await processMessageDecryption(rows)
  }

  private async loadRemoteChannelMessages(
    channelId: string,
    options: {
      limit?: number
      before?: string
      after?: string
      signal?: AbortSignal
    } = {}
  ): Promise<Message[]> {
    const { limit = 50, before, after } = options

    // Local DB first: rows cached by delivery and by earlier reads of the host.
    // The host is read here only when the cache has nothing; otherwise
    // refreshRemoteChannel asks it once per session. The host answers its
    // newest page whatever the cursor: a catch-up (`after`) reads the cache only.
    const localMessages = await this.loadCachedRemoteMessages(channelId, options)
    if (localMessages.length > 0 || after) {
      debug.log(`Using ${localMessages.length} locally-synced messages for remote channel (AP federation)`)

      const messageIds = localMessages.map(m => m.id).filter(Boolean)
      if (messageIds.length > 0) {
        const reactionsByMessage = await this.getBatchMessageReactions(messageIds)
        localMessages.forEach(message => {
          message.reactions = reactionsByMessage[message.id] || []
        })
        await this.populateReactionsStoreCache(reactionsByMessage)
      }

      return localMessages
    }

    try {
      const data = await this.fetchRemoteChannelPage(channelId, { limit, before, signal: options.signal })
      if (!data) return []
      if (!before) this.remoteRefreshed.add(channelId)
      const remoteMessages = data.messages || []

      debug.log(`Fetched ${remoteMessages.length} messages from remote channel (source: ${data.source})`)

      // A system notice has no author; metadata names its people as local profiles.
      const messages = remoteMessages.map((msg: any) => ({
        id: msg.id,
        channel_id: channelId,
        user_id: msg.is_system ? null : msg.author?.id,
        is_system: msg.is_system === true,
        content: this.parseRemoteContent(msg.content),
        created_at: msg.created_at,
        updated_at: msg.updated_at,
        metadata: msg.metadata || {},
        author: msg.author,
        reactions: msg.reactions || [],
      }))

      // Remote API returns newest-first; display order is oldest-first.
      const orderedMessages = messages.reverse()

      // Reactions come from the response when present, else from the local DB.
      const messageIds = orderedMessages.map((m: Message) => m.id).filter((id: string) => id)
      
      if (messageIds.length > 0) {
        const hasReactionsFromResponse = orderedMessages.some((m: Message) => m.reactions && m.reactions.length > 0)
        
        if (hasReactionsFromResponse) {
          const reactionsByMessage: Record<string, any[]> = {}
          orderedMessages.forEach((m: Message) => {
            if (m.reactions && m.reactions.length > 0) {
              reactionsByMessage[m.id] = m.reactions.map((r: any) => ({
                emoji_id: r.emoji?.id || r.emoji_id,
                emoji: {
                  id: r.emoji?.id || r.emoji_id,
                  name: r.emoji?.name || r.emoji_name,
                  url: r.emoji?.url,
                  is_native: r.emoji?.is_native ?? !r.emoji?.url,
                },
                count: r.count || 1,
                reactions: r.reactions || [],
                message_id_of_reactions: m.id,
              }))
            }
          })
          await this.populateReactionsStoreCache(reactionsByMessage)
        } else {
          const reactionsByMessage = await this.getBatchMessageReactions(messageIds)
          orderedMessages.forEach((message: Message) => {
            message.reactions = reactionsByMessage[message.id] || []
          })
          await this.populateReactionsStoreCache(reactionsByMessage)
        }
      }

      return orderedMessages
    } catch (error) {
      debug.error('Failed to fetch remote channel messages:', error)
      return []
    }
  }

  /**
   * The host's newest page of a remote channel through the federation backend, which caches
   * its rows here. Null without a session or on failure.
   */
  private async fetchRemoteChannelPage(
    channelId: string,
    options: { limit?: number; before?: string; signal?: AbortSignal } = {}
  ): Promise<{ messages?: any[]; source?: string; changed?: number } | null> {
    const params = new URLSearchParams()
    params.append('limit', String(options.limit ?? 50))
    if (options.before) params.append('before', options.before)

    // The federation backend proxies to the remote instance, so latency is
    // unbounded; 10s cap keeps a dead remote from hanging the channel.
    // AbortSignal.any is absent from the TS lib in use, hence the cast and
    // feature test.
    const timeoutSignal = AbortSignal.timeout(10000)
    const abortSignalAny: ((signals: AbortSignal[]) => AbortSignal) | undefined = (AbortSignal as any).any
    const signal = options.signal && abortSignalAny
      ? abortSignalAny([options.signal, timeoutSignal])
      : timeoutSignal

    // The backend signs the remote fetch as the requesting member; it
    // answers 401 without a session.
    const { data: { session } } = await supabase.auth.getSession()
    if (!session?.access_token) return null

    const response = await fetch(apiUrl(`/api/federation/channels/${channelId}/messages?${params}`), {
      headers: {
        'Accept': 'application/json',
        'Authorization': `Bearer ${session.access_token}`,
      },
      signal,
    })
    if (!response.ok) {
      debug.warn(`Failed to fetch remote messages: ${response.status}`)
      return null
    }
    return await response.json()
  }

  /**
   * Asks the host for a remote channel's newest page once per session, after the cached rows
   * are shown. The backend inserts rows the cache lacks and completes rows cached without
   * their files (hosts before 1.8.12 served text only). True when any row changed.
   */
  async refreshRemoteChannel(channelId: string): Promise<boolean> {
    if (this.remoteRefreshed.has(channelId)) return false
    this.remoteRefreshed.add(channelId)
    try {
      const data = await this.fetchRemoteChannelPage(channelId)
      // No answer from the host: the next open asks again.
      if (data?.source !== 'remote') this.remoteRefreshed.delete(channelId)
      return data?.source === 'remote' && (data.changed ?? 0) > 0
    } catch (error) {
      debug.warn('Remote channel refresh failed:', error)
      this.remoteRefreshed.delete(channelId)
      return false
    }
  }

  private async loadCachedRemoteMessages(
    channelId: string,
    options: { limit?: number; before?: string; after?: string } = {}
  ): Promise<Message[]> {
    const { limit = 50, before, after } = options

    // Same filter as the local channel load: thread replies stay out of the feed.
    let query = supabase
      .from('messages')
      .select('*')
      .eq('channel_id', channelId)
      .is('thread_id', null)
      .or('is_deleted.is.null,is_deleted.eq.false')
      .order('created_at', { ascending: false })
      .limit(limit)

    if (before) {
      query = query.lt('created_at', before)
    }
    if (after) {
      query = query.gt('created_at', after)
    }

    const { data: messages } = await query
    debug.log(`Loaded ${(messages || []).length} cached messages for remote channel (non-thread only)`)
    
    return (messages || []).reverse()
  }

  /**
   * ActivityPub HTML to MessagePart[]. Custom emojis become emoji parts;
   * remaining markup is flattened to text.
   */
  private parseRemoteContent(content: string | any[]): any[] {
    if (Array.isArray(content)) {
      return content
    }

    if (!content) {
      debug.log('parseRemoteContent received null/undefined content')
      return [{ type: 'text', text: '' }]
    }

    if (typeof content === 'string') {
      if (content.includes('<img') || content.includes('emoji')) {
        debug.log('parseRemoteContent input (first 300 chars):', content.substring(0, 300))
      }
      const result: any[] = []
      
      let processedContent = content
      
      processedContent = processedContent.replace(/<br\s*\/?>/gi, '\n')

      // Paragraph break is two newlines; a lone <p> or </p> is dropped.
      processedContent = processedContent.replace(/<\/p>\s*<p>/gi, '\n\n')
      processedContent = processedContent.replace(/<\/?p>/gi, '')

      // Emoji img forms seen in the wild:
      // - <img class="emoji" src="..." alt=":name:" />
      // - <img src="..." title=":name:" />
      // - <img alt=":name:" src="..." />
      // - <img data-emoji="name" src="..." />
      const imgRegex = /<img\s+([^>]*)>/gi
      
      processedContent = processedContent.replace(imgRegex, (match, attrs) => {
        const srcMatch = attrs.match(/src=["']([^"']+)["']/i)
        if (!srcMatch) return match

        const src = srcMatch[1]

        // Emoji heuristic: emoji class, emoji in the url path, or a
        // colon-wrapped alt shortcode.
        const isEmoji = /class=["'][^"']*emoji/i.test(attrs) ||
                       /emoji|custom[-_]?emoji/i.test(src) ||
                       /\/emojis?\//i.test(src) ||
                       /alt=["']:?[a-zA-Z0-9_-]+:?["']/i.test(attrs)
        
        if (!isEmoji) return match
        
        const altMatch = attrs.match(/alt=["']:?([^"':]+):?["']/i)
        const titleMatch = attrs.match(/title=["']:?([^"':]+):?["']/i)
        const dataMatch = attrs.match(/data-(?:emoji|shortcode)=["']([^"']+)["']/i)
        
        const emojiName = (altMatch?.[1] || titleMatch?.[1] || dataMatch?.[1] || 'emoji').trim()
        
        return `[REMOTE_EMOJI:${emojiName}:${src}]`
      })
      
      // Misskey/Mastodon form: <span class="emoji">:name:</span>. The
      // :name: text is kept verbatim.
      processedContent = processedContent.replace(/<span[^>]*class="[^"]*emoji[^"]*"[^>]*>([^<]+)<\/span>/gi, (match, emojiCode) => {
        return emojiCode
      })

      const text = processedContent.replace(/<[^>]*>/g, '').trim()
      
      if (text.includes('[REMOTE_EMOJI:')) {
        // Capture group keeps the delimiter in the split result.
        const parts = text.split(/(\[REMOTE_EMOJI:[^\]]+\])/g)
        for (const part of parts) {
          // Placeholder form: [REMOTE_EMOJI:name:url]
          const emojiMatch = part.match(/\[REMOTE_EMOJI:([^:]+):(.+)\]/)
          if (emojiMatch) {
            const emojiName = emojiMatch[1].replace(/:/g, '').trim()
            const emojiUrl = emojiMatch[2].trim()
            
            result.push({
              type: 'emoji',
              emoji: {
                id: `remote:${emojiName}`,
                name: emojiName,
                url: emojiUrl,
              }
            })
          } else if (part.trim()) {
            result.push({ type: 'text', text: part })
          }
        }
      } else if (text) {
        result.push({ type: 'text', text })
      }
      
      return result.length > 0 ? result : [{ type: 'text', text: '' }]
    }

    return [{ type: 'text', text: '' }]
  }

  /**
   * NOTE: no query timeout. Connection management is left to the Supabase
   * client.
   */
  async loadConversationMessages(
    conversationId: string,
    options: {
      limit?: number
      before?: string
      after?: string
      signal?: AbortSignal
    } = {}
  ): Promise<Message[]> {
    try {
      const { limit = 50, before, after, signal } = options

      debug.log(`Core: Loading messages for conversation: ${conversationId}`)

      if (signal?.aborted) {
        throw this.createError('ABORTED', 'Request was aborted')
      }

      // Single round trip for messages + reactions, as in
      // loadChannelMessages. `after` (realtime catch-up) takes the
      // multi-query path.
      if (!after) {
        const page = await this.tryLoadMessagePage({ conversationId, limit, before })
        if (page) {
          const orderedMessages = page.messages
          if (orderedMessages.length > 0) {
            orderedMessages.forEach((message: any) => {
              message.reactions = page.reactionsByMessage[message.id] || []
            })
            await this.populateReactionsStoreCache(page.reactionsByMessage)
          }

          debug.log(`Core: Loaded ${orderedMessages.length} messages with reactions (single round trip) for conversation: ${conversationId}`)

          const { processMessageDecryption } = await import('@/utils/messageDecryption')
          return await processMessageDecryption(orderedMessages)
        }
      }

      let query = supabase
        .from('messages')
        .select('*')
        .eq('conversation_id', conversationId)
        .or('is_deleted.is.null,is_deleted.eq.false')
        .order('created_at', { ascending: false })
        .limit(limit)

      if (before) {
        query = query.lt('created_at', before)
      }
      if (after) {
        query = query.gt('created_at', after)
      }

      if (signal?.aborted) {
        throw this.createError('ABORTED', 'Request was aborted')
      }

      const { data: messages, error } = await query

      if (error) {
        throw this.createError('LOAD_MESSAGES_FAILED', error.message, error)
      }

      const messageList = messages || []
      
      // Query is newest-first; display order is oldest-first.
      const orderedMessages = messageList.reverse()

      if (orderedMessages.length > 0) {
        const messageIds = orderedMessages.map(m => m.id)
        const reactionsByMessage = await this.getBatchMessageReactions(messageIds)

        orderedMessages.forEach(message => {
          message.reactions = reactionsByMessage[message.id] || []
        })

        // Feeds reactionsStore so getMessageReactions() works unchanged.
        await this.populateReactionsStoreCache(reactionsByMessage)
      }

      debug.log(`Core: Loaded ${orderedMessages.length} messages with reactions for conversation: ${conversationId}`)
      
      const { processMessageDecryption } = await import('@/utils/messageDecryption')
      const decryptedMessages = await processMessageDecryption(orderedMessages)
      
      return decryptedMessages
    } catch (error) {
      debug.error('Core: Failed to load conversation messages:', error)
      throw error
    }
  }

  // Returns null on PGRST116 (no rows).
  async loadMessage(messageId: string): Promise<Message | null> {
    try {
      debug.log(`Core: Loading message: ${messageId}`)

      const { data: message, error } = await supabase
        .from('messages')
        .select('*')
        .eq('id', messageId)
        .single()

      if (error) {
        if (error.code === 'PGRST116') {
          debug.log(`ℹCore: Message not found: ${messageId}`)
          return null
        }
        throw this.createError('LOAD_MESSAGE_FAILED', error.message, error)
      }

      debug.log(`Core: Loaded message: ${messageId}`)
      return message
    } catch (error) {
      debug.error('Core: Failed to load message:', error)
      throw error
    }
  }

  // HELPER METHODS (PURE LOCAL)

  // Auth lookups are centralized in AuthContextService.
  private async getCurrentUserProfileId(): Promise<string> {
    try {
      return await authContextService.getCurrentProfileId()
    } catch (error) {
      debug.error('Core: Failed to get current user profile ID:', error)
      throw this.createError('AUTH_REQUIRED', 'User not authenticated')
    }
  }

  /**
   * Posts the 'started a thread' notice for a thread the caller created.
   * The database builds the notice and posts it once per thread.
   */
  async postThreadCreatedNotice(threadId: string): Promise<{ error: string | null }> {
    const { error } = await supabase.rpc('post_thread_created_notice', { p_thread_id: threadId })
    if (error) {
      debug.error('Failed to post thread notice:', error)
      return { error: error.message }
    }
    return { error: null }
  }

  /**
   * Posts a group conversation notice. Without `addedUserIds` it announces the
   * conversation (creator only, once); with them it names the listed users who
   * joined within the last ten minutes. The database builds the text.
   */
  async postGroupConversationNotice(
    conversationId: string,
    addedUserIds?: string[]
  ): Promise<{ error: string | null }> {
    const { error } = await supabase.rpc('post_group_conversation_notice', {
      p_conversation_id: conversationId,
      p_added_user_ids: addedUserIds && addedUserIds.length > 0 ? addedUserIds : null,
    })
    if (error) {
      debug.error('Failed to post group conversation notice:', error)
      return { error: error.message }
    }
    return { error: null }
  }

  private createError(code: string, message: string, details?: any): CoreMessageServiceError {
    return { code, message, details }
  }

  /**
   * Records an explicit plaintext send into an encryption-intended room at
   * `messages.metadata.plaintext_override`, read by moderation, audit, and
   * UI badges.
   */
  private markPlaintextOverride(meta: Record<string, any>, reason: string): void {
    meta.plaintext_override = {
      authorized: true,
      reason,
      at: new Date().toISOString(),
    }
  }
}

export const coreMessageService = CoreMessageService.getInstance()