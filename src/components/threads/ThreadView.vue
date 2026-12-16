<template>
  <Teleport :to="portalTarget">
    <Transition name="slide-panel">
      <div v-if="isVisible" class="thread-overlay" @click.self="close">
        <div
          ref="panelEl"
          class="thread-panel"
          role="dialog"
          aria-modal="true"
          :aria-labelledby="dialogTitleId"
          tabindex="-1"
        >
          <!-- Thread Header -->
          <div class="thread-header">
            <div class="header-left">
              <button
                type="button"
                class="back-btn"
                :title="t('chatNav.thread.closePanel')"
                :aria-label="t('chatNav.thread.closePanel')"
                @click="close"
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                  <path d="M19 12H5M12 19l-7-7 7-7"/>
                </svg>
              </button>
              <div class="thread-info">
                <h3 :id="dialogTitleId">{{ displayThreadName }}</h3>
                <p class="thread-channel">
                  <span class="hash" aria-hidden="true">#</span>{{ displayChannelName }}
                </p>
              </div>
            </div>
            <div class="header-actions">
              <button
                v-if="canOpenFullView"
                type="button"
                class="action-btn"
                data-testid="thread-open-full-view"
                :title="t('chatNav.thread.openFullView')"
                :aria-label="t('chatNav.thread.openFullView')"
                @click="openFullView"
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>
                </svg>
              </button>
              <button 
                ref="optionsButtonEl"
                type="button"
                class="action-btn"
                :title="t('chatNav.thread.options')"
                :aria-label="t('chatNav.thread.options')"
                aria-haspopup="menu"
                :aria-expanded="showOptions"
                :aria-controls="showOptions ? optionsMenu.menuId : undefined"
                @click.stop="showOptions = !showOptions"
                @keydown="optionsMenu.onTriggerKeydown"
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <circle cx="12" cy="5" r="2"/>
                  <circle cx="12" cy="12" r="2"/>
                  <circle cx="12" cy="19" r="2"/>
                </svg>
              </button>
            </div>
          </div>

          <!-- Thread Options Menu -->
          <div
            v-if="showOptions"
            :id="optionsMenu.menuId"
            ref="optionsMenuEl"
            class="options-menu"
            role="menu"
            :aria-label="t('chatNav.thread.options')"
            v-click-outside="() => showOptions = false"
          >
            <button type="button" role="menuitem" @click="goToStart" class="option-item" data-testid="thread-go-to-start">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 19V5M5 12l7-7 7 7"/>
              </svg>
              {{ t('chatNav.thread.goToStart') }}
            </button>
            <button
              v-if="canShowInChannel"
              type="button"
              role="menuitem"
              class="option-item"
              data-testid="thread-show-in-channel"
              @click="showInChannel"
            >
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
              </svg>
              {{ t('chatNav.thread.showInChannel') }}
            </button>

            <div class="options-divider" role="separator"></div>

            <!-- One element for join and leave: membership resolves after the panel opens,
                 and a swapped element would drop the focus a keyboard user holds on it. -->
            <button type="button" role="menuitem" @click="isMember ? leaveThread() : joinThread()" class="option-item">
              <svg v-if="!isMember" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
                <circle cx="8.5" cy="7" r="4"/>
                <line x1="20" y1="8" x2="20" y2="14"/>
                <line x1="23" y1="11" x2="17" y2="11"/>
              </svg>
              <svg v-else aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
                <polyline points="16 17 21 12 16 7"/>
                <line x1="21" y1="12" x2="9" y2="12"/>
              </svg>
              {{ isMember ? t('chatNav.thread.leave') : t('chatNav.thread.join') }}
            </button>

            <div class="options-divider" role="separator"></div>

            <button type="button" role="menuitem" v-if="canRename" @click="editThread" class="option-item">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
                <path fill="currentColor" d="M20.71,7.04C21.1,6.65 21.1,6 20.71,5.63L18.37,3.29C18,2.9 17.35,2.9 16.96,3.29L15.12,5.12L18.87,8.87M3,17.25V21H6.75L17.81,9.93L14.06,6.18L3,17.25Z"/>
              </svg>
              {{ t('chatNav.thread.edit') }}
            </button>

            <button
              v-if="canEditTags && postTagsRef?.hasTags"
              type="button"
              role="menuitem"
              class="option-item"
              data-testid="forum-post-edit-tags"
              @click="startTagEdit"
            >
              <Icon name="tag" :size="16" aria-hidden="true" />
              {{ t('forum.post.editTags') }}
            </button>

            <button
              v-if="canPin"
              type="button"
              role="menuitem"
              class="option-item"
              data-testid="forum-post-pin"
              @click="togglePinned"
            >
              <Icon :name="thread?.pinned ? 'pin-off' : 'pin'" :size="16" aria-hidden="true" />
              {{ thread?.pinned ? t('forum.post.unpin') : t('forum.post.pin') }}
            </button>

            <button type="button" role="menuitem" v-if="canClose && !thread?.archived" @click="closeThread" class="option-item">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <path d="M20.54 5.23l-1.39-1.68C18.88 3.21 18.47 3 18 3H6c-.47 0-.88.21-1.16.55L3.46 5.23C3.17 5.57 3 6.02 3 6.5V19c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V6.5c0-.48-.17-.93-.46-1.27zM12 17.5L6.5 12H10v-2h4v2h3.5L12 17.5zM5.12 5l.81-1h12l.94 1H5.12z"/>
              </svg>
              {{ t('chatNav.thread.close') }}
            </button>

            <button type="button" role="menuitem" v-if="canClose && thread?.archived" @click="reopenThread" class="option-item">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <path d="M20.54 5.23l-1.39-1.68C18.88 3.21 18.47 3 18 3H6c-.47 0-.88.21-1.16.55L3.46 5.23C3.17 5.57 3 6.02 3 6.5V19c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V6.5c0-.48-.17-.93-.46-1.27zM12 6.5L17.5 12H14v2h-4v-2H6.5L12 6.5zM5.12 5l.81-1h12l.94 1H5.12z"/>
              </svg>
              {{ t('chatNav.thread.reopen') }}
            </button>

            <button type="button" role="menuitem" v-if="canLock && !thread?.locked" @click="lockThread" class="option-item" data-testid="thread-lock">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2z"/>
              </svg>
              {{ t('chatNav.thread.lock') }}
            </button>

            <button type="button" role="menuitem" v-if="canLock && thread?.locked" @click="unlockThread" class="option-item" data-testid="thread-unlock">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <path d="M12 17c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm6-9h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6h1.9c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm0 12H6V10h12v10z"/>
              </svg>
              {{ t('chatNav.thread.unlock') }}
            </button>

            <button type="button" role="menuitem" v-if="canDelete" @click="deleteThread" class="option-item danger">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
                <path fill="currentColor" d="M19,4H15.5L14.5,3H9.5L8.5,4H5V6H19M6,19A2,2 0 0,0 8,21H16A2,2 0 0,0 18,19V7H6V19Z"/>
              </svg>
              {{ t('chatNav.thread.delete') }}
            </button>

            <div class="options-divider" role="separator"></div>

            <button type="button" role="menuitem" v-if="thread?.muted" @click="toggleMute" class="option-item">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/>
              </svg>
              {{ t('chatNav.thread.unmute') }}
            </button>
            <button type="button" role="menuitem" v-else @click="toggleMute" class="option-item">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/>
              </svg>
              {{ t('chatNav.thread.mute') }}
            </button>

            <div class="options-divider" role="separator"></div>

            <button type="button" role="menuitem" @click="copyThreadLink" class="option-item">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <path d="M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z"/>
              </svg>
              {{ t('message.copyLink') }}
            </button>

            <button type="button" role="menuitem" @click="copyThreadId" class="option-item">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/>
              </svg>
              {{ t('chatNav.thread.copyId') }}
            </button>
          </div>

          <!-- Forum post: its tags, and the tag editor -->
          <ForumPostTags
            v-if="isForumPost"
            ref="postTagsRef"
            :post="thread"
            :can-moderate="canManageThreads"
            @updated="onTagsUpdated"
          />

          <!-- Thread Messages - Reuse MessageDisplay component (DRY) -->
          <div class="thread-messages" ref="messagesContainer">
            <!-- Use the same MessageDisplay component as the main chat -->
            <MessageDisplay
              ref="threadMessageDisplayRef"
              :messages="messages"
              :current-user-id="currentUserId"
              :channel-id="thread?.channel_id"
              :thread-id="thread?.id"
              :is-loading="loading"
              :hide-thread-actions="true"
              :thread-has-older="hasMore"
              :enable-read-divider="false"
              @send-reaction="handleSendReaction"
              @toggle-emoji-list="handleToggleEmojiList"
              @replying-to="handleReplyingTo"
            >
              <template #list-start>
                <div
                  v-if="displayParentMessage"
                  ref="parentMessageEl"
                  class="parent-message"
                  :class="{ highlighted: parentHighlighted }"
                  tabindex="-1"
                  data-testid="thread-parent-message"
                >
                  <div class="message-avatar">
                    <Avatar
                      :src="parentForeignAuthor ? (parentForeignAuthor.avatar_url || '/default_avatar.webp') : getAuthorAvatar(displayParentMessage.user_id)"
                      :alt="parentForeignAuthor ? parentForeignAuthor.name : getAuthorName(displayParentMessage.user_id)"
                      size="sm"
                      :interactive="!parentForeignAuthor"
                    />
                  </div>
                  <div class="message-main">
                    <div class="message-meta">
                      <span v-if="parentForeignAuthor" class="username" :style="{ color: parentAuthor.usernameColor.value }"><DisplayName :fallback="parentForeignAuthor.name" /><BridgeSourceBadge v-if="getBridgeSource(displayParentMessage)" :source="getBridgeSource(displayParentMessage)!" /></span>
                      <span v-else class="username" :style="{ color: parentAuthor.usernameColor.value }">
                        <DisplayName :userId="displayParentMessage.user_id" />
                        <FederatedUserBadge :user-id="displayParentMessage.user_id" />
                      </span>
                      <span class="timestamp">{{ formatTimestamp(displayParentMessage.created_at) }}</span>
                    </div>
                    <div class="message-content">
                      <UnifiedMessageContent
                        :content="displayParentMessage.content"
                        :message-id="displayParentMessage.id"
                        :encrypted="displayParentMessage.encrypted || false"
                        :decrypted="displayParentMessage.decrypted || false"
                        :unrecoverable="displayParentMessage.decryption_unrecoverable || false"
                        :decryption-error="displayParentMessage.decryption_error"
                        :replayed="displayParentMessage.decryption_replayed || false"
                        :media-hidden="mediaHidden"
                        :cards="messageDrawsCards(displayParentMessage)"
                      />
                    </div>
                  </div>
                </div>

                <!-- Divider with count (only show when thread exists) -->
                <div class="thread-divider" v-if="!isDraftMode && !isForumPost">
                  <div class="divider-line"></div>
                  <span class="reply-count">{{ t('chatNav.thread.replies', { count: thread?.message_count || 0 }, thread?.message_count || 0) }}</span>
                  <div class="divider-line"></div>
                </div>

                <!-- Draft mode hint -->
                <div class="draft-hint" v-if="isDraftMode">
                  <div class="divider-line"></div>
                  <span class="hint-text">{{ t('chatNav.thread.draftHint') }}</span>
                  <div class="divider-line"></div>
                </div>


                <button
                  v-if="hasMore && !loading"
                  class="load-more-btn"
                  @click="loadMore"
                  :disabled="loadingMore"
                >
                  {{ loadingMore ? t('chatNav.thread.loadingOlder') : t('chatNav.thread.loadOlder') }}
                </button>
              </template>
            </MessageDisplay>
          </div>

          <!-- Message Input - Reuse MessageInput component (DRY) -->
          <MessageInput
            ref="messageInputRef"
            v-model="messageText"
            :reply-message-id="replyingToMessageId"
            :giphy-open="giphyOpen"
            :emoji-list-open="emojiListOpen"
            :thread-id="effectiveThreadIdForTyping"
            :thread-channel-id="threadChannelId"
            :thread-locked="!!thread?.locked"
            :media-room="threadMediaRoom"
            :draft-key="threadDraftKey"
            @send-message="handleSendMessage"
            @send-voice-message="handleSendVoiceMessage"
            @update:reply-message-id="handleCancelReply"
            @toggle-giphy="toggleGiphy"
            @toggle-emoji-list="toggleEmojiListForInput"
            @edit-last-message="threadMessageDisplayRef?.editLastOwnMessage()"
            @send-gif="handleSendGif"
          />
        </div>
      </div>
    </Transition>
    
    <!-- Emoji Popup for reactions -->
    <EmojiPopup
      v-if="reactionEmojiOpen"
      @click.stop
      @sendEmoji="handleSendEmoji"
      :closeEmojiList="closeReactionEmoji"
      :channelId="threadChannelId"
      :isEmojiBlocked="isReactionEmojiBlocked"
      :limitNotice="reactionLimitNotice"
      :emojiIconClicked="emojiIconClicked"
      :position="'left'"
      :triggerElement="(reactionTriggerElement as any) || undefined"
      @resetEmojiIconClicked="emojiIconClicked = false"
    />
    
    <!-- Media Picker (GIFs + Emoji) for message input -->
    <MediaPickerPopup
      v-if="mediaPickerOpen"
      @click.stop
      @sendGif="handleSendGif"
      @sendSticker="handleSendSticker"
      custom-stickers
      @sendEmoji="handleSendEmojiToInput"
      :closePopup="closeMediaPicker"
      :position="'above'"
      :triggerElement="mediaPickerTriggerElement || undefined"
      :composerElement="composerElement || undefined"
      :initialTab="mediaPickerInitialTab"
      :channelId="threadChannelId"
    />
  </Teleport>
</template>

<script setup lang="ts">
import { draftThreadId } from '@/utils/draftThreadId'
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { supabase } from '@/supabase'
import { isModerationRejectionCode, moderationRejectionFromError } from '@/services/AutoModService'
import { threadService, isThreadNoticeParent } from '@/services/ThreadService'
import { useUserData } from '@/composables/useUserData'
import { useEncryptionFallbackPrompt } from '@/composables/useEncryptionFallbackPrompt'
import { useProfileStore } from '@/stores/useProfile'
import { format } from 'date-fns'
import Avatar from '@/components/common/Avatar.vue'
import { useMessageAuthorPresentation } from '@/composables/useMessageAuthorPresentation'
import DisplayName from '@/components/DisplayName.vue'
import FederatedUserBadge from '@/components/messages/FederatedUserBadge.vue'
import UnifiedMessageContent from '@/components/UnifiedMessageContent.vue'
import MessageInput from '@/components/MessageInput.vue'
import MessageDisplay from '@/components/MessageDisplay.vue'
import EmojiPopup from '@/components/EmojiPopup.vue'
import { useMessageReactionLimit } from '@/composables/useReactionLimits'
import MediaPickerPopup from '@/components/MediaPickerPopup.vue'
import { stickerMessageParts, type StickerPartSource } from '@/utils/stickerParts'
import { useChatStore } from '@/stores/useChat'
import { useDraftsStore } from '@/stores/drafts'
import { useThemeStore } from '@/stores/useTheme'
import { useServerChannelStore } from '@/stores/useServerChannel'
import { useThreadModeration } from '@/composables/useThreadModeration'
import Icon from '@/components/common/Icon.vue'
import ForumPostTags from '@/components/forum/ForumPostTags.vue'
import { useForumPostPin } from '@/composables/useForumPostPin'
import { useForumPostRead, newestStoredId } from '@/composables/useForumPostRead'
import { useServerMediaHidden } from '@/composables/useInstanceMediaHidden'
import { getEmojiShortcodeForInsert } from '@/services/emojiShortcodeResolver'
import { debug } from '@/utils/debug'
import { channelComposerParts } from '@/utils/channelComposerParts'
import { resolveHarmonyBaseUrl } from '@/utils/discordBridgeSetup'
import { isVideoMessageUrl } from '@/utils/klipyAttribution'
import { realtimeConnectionManager } from '@/services/RealtimeConnectionManager'
import { routeMessageEvent, type MessageEventHandlers } from '@/stores/shared/realtimeMessageEvent'
import {
  useThreadsStore,
  isOptimisticThreadId,
  mergeFreshThreadMessages,
  landThreadReply,
  fillThreadGap,
  noteAnsweredReply,
  type StoredThread,
} from '@/stores/useThreads'
import { rereadThreadReplies } from '@/stores/shared/threadReread'
import { getRandomId } from '@/stores/shared/optimisticMessages'
import { usePinsStore } from '@/stores/usePins'
import { useI18n } from 'vue-i18n'
import { useToast } from 'vue-toastification'
import { isChannelEncryptionError } from '@/services/core/channelMessageEncryption'
import type { Message, MessagePart, Emoji, Gif } from '@/types'
import type { ThreadWithDetails } from '@/services/ThreadService'
import type { FilePreviewData } from '@/components/FilePreview.vue'
import { attachmentParts, mediaRoom } from '@/services/privateMedia'
import { insertMessageSorted, placeStoredRow } from '@/stores/shared/messageCacheUtils'
import { joinUnderWay, noteDelivered, pageCursor } from '@/stores/shared/gapFill'
import { sendKeyForThread, takeSendTurn } from '@/stores/shared/sendOrder'
import { keepPendingEdit } from '@/stores/shared/optimisticEdit'
import { useConfirmDialog } from '@/composables/useConfirmDialog'
import { useOpenThreadGone } from '@/composables/useOpenThreadGone'
import { useThreadDraft } from '@/composables/useThreadDraft'
import { useThreadMessageDecryption } from '@/composables/useThreadMessageDecryption'
import { getForeignAuthor, getBridgeSource, messageDrawsCards } from '@/utils/messageAuthor'
import BridgeSourceBadge from '@/components/messages/BridgeSourceBadge.vue'
import { useDialog } from '@/composables/useDialog'
import { useMenu, useMenuButton } from '@/composables/useMenu'
import { usePortalTarget } from '@/composables/usePortalTarget'

const portalTarget = usePortalTarget()

interface Props {
  isVisible: boolean
  threadId?: string
  initialThread?: ThreadWithDetails
  draftParentMessage?: Message | null
  channelId?: string
}

const props = defineProps<Props>()
const { confirm, prompt } = useConfirmDialog()
const emit = defineEmits<{
  close: []
  'thread-updated': [thread: ThreadWithDetails]
  'thread-created': [thread: ThreadWithDetails, parentMessage: Message]
}>()

const { 
  getUserDisplayName: getDisplayName, 
  getUserAvatarUrl: getAvatarUrl 
} = useUserData()

const chatStore = useChatStore()
const threadsStore = useThreadsStore()
const pinsStore = usePinsStore()
const draftsStore = useDraftsStore()
const toast = useToast()

// Encryption failures are reported by the send wrapper (setup or unlock prompt).
const notifySendFailure = (error: unknown) => {
  if (isChannelEncryptionError(error)) return
  const e = error as { code?: string; message?: string } | null
  if (isModerationRejectionCode(e?.code) && e?.message) {
    toast.error(e.message)
    return
  }
  toast.error(t('chat.threadReplyFailed'))
}
const { t } = useI18n()
const themeStore = useThemeStore()
const serverChannelStore = useServerChannelStore()
const router = useRouter()
const mediaHidden = useServerMediaHidden(() => serverChannelStore.currentServerId)
const { runWithEncryptionFallback } = useEncryptionFallbackPrompt()


// Current user identity for MessageDisplay / reactions. App data keys on
// profiles.id (not the auth user id), so this must be the profile id.
const profileStore = useProfileStore()
const currentUserId = computed(() => profileStore.profileId)

// The sidebar lists the open thread whether or not the account joined it.
watch(
  () => (props.isVisible ? (props.threadId || props.initialThread?.id || null) : null),
  (id, previous) => {
    if (id && !isOptimisticThreadId(id)) threadsStore.panelThreadId = id
    else if (threadsStore.panelThreadId === previous) threadsStore.panelThreadId = null
  },
  { immediate: true },
)
onUnmounted(() => {
  const id = props.threadId || props.initialThread?.id
  if (id && threadsStore.panelThreadId === id) threadsStore.panelThreadId = null
})

/** Thread id for the composer; a draft thread's (draftThreadId) before its row exists. */
const effectiveThreadIdForTyping = computed(() => {
  if (props.threadId) return props.threadId
  if (props.initialThread?.id) return props.initialThread.id
  if (thread.value?.id && !isOptimisticThreadId(thread.value.id)) return thread.value.id
  if (props.draftParentMessage?.id) return draftThreadId(props.draftParentMessage.id)
  return undefined
})

// Reply state
const replyingToMessageId = ref<string>('')
const replyingToUserName = ref<string>('')
const replyingToUserId = ref<string>('')
const messageInputRef = ref<any>(null)
const threadMessageDisplayRef = ref<InstanceType<typeof MessageDisplay> | null>(null)

// Emoji popup state for reactions
const reactionEmojiOpen = ref(false)
const reactionTriggerElement = ref<HTMLElement | null>(null)
const selectedMessageId = ref<string>('')
const { isEmojiBlocked: isReactionEmojiBlocked, limitNotice: reactionLimitNotice } =
  useMessageReactionLimit(selectedMessageId)
const isPopupForReaction = ref(false)
const emojiIconClicked = ref(false)

// Media picker state (for GIFs + Emoji in message input)
const mediaPickerOpen = ref(false)
const mediaPickerInitialTab = ref<'gifs' | 'emoji'>('gifs')

// Computed values for MessageInput props
const giphyOpen = computed(() => mediaPickerOpen.value && mediaPickerInitialTab.value === 'gifs')
const emojiListOpen = computed(() => mediaPickerOpen.value && mediaPickerInitialTab.value === 'emoji')

const mediaPickerTriggerElement = computed(() => {
  return messageInputRef.value?.gifTriggerRef || messageInputRef.value?.emojiTriggerRef || null
})
const composerElement = computed(() => messageInputRef.value?.composerRef || null)

// State
const thread = ref<ThreadWithDetails | null>(null)
const { canManageThreads, isForumPost, canRename, canClose, canLock, canDelete, canPin, canEditTags } =
  useThreadModeration(() => thread.value, () => messages.value)

const postTagsRef = ref<InstanceType<typeof ForumPostTags> | null>(null)
const pinPost = useForumPostPin()

const startTagEdit = () => {
  showOptions.value = false
  postTagsRef.value?.startEdit()
}

const onTagsUpdated = (applied: string[]) => {
  if (!thread.value) return
  thread.value.applied_tags = applied
  emit('thread-updated', thread.value)
}

const togglePinned = async () => {
  showOptions.value = false
  if (thread.value && await pinPost(thread.value)) emit('thread-updated', thread.value)
}
// A deleted thread closes the panel, which leaves its channel in view; one opened from a link or
// notice after its deletion says so.
const { checkMissing: checkThreadMissing } = useOpenThreadGone(thread, (how) => {
  if (!props.isVisible) return false
  if (how === 'missing') toast.info(t('chatNav.thread.gone'))
  close()
})
const messages = ref<Message[]>([])
const { readableArrival, readableUpdate } = useThreadMessageDecryption(messages, () => thread.value)
useForumPostRead(
  () => (props.isVisible && isForumPost.value ? thread.value : null),
  () => newestStoredId(messages.value),
)
const loading = ref(false)
const loadingMore = ref(false)
const hasMore = ref(false)
const isMember = ref(true) // Default to true to allow sending
const joining = ref(false)
const showOptions = ref(false)

// Modal panel: focus moves in (the composer), Tab stays inside, Escape closes
// and focus returns to the control that opened it.
const panelEl = ref<HTMLElement | null>(null)
const { titleId: dialogTitleId } = useDialog({
  open: () => props.isVisible,
  element: panelEl,
  onClose: () => close(),
})

const optionsButtonEl = ref<HTMLElement | null>(null)
const optionsMenuEl = ref<HTMLElement | null>(null)
const optionsMenu = useMenuButton(showOptions)
// Outside clicks close through v-click-outside; the trigger toggles on its own.
useMenu(optionsMenuEl, {
  open: showOptions,
  onClose: () => { showOptions.value = false },
  trigger: optionsButtonEl,
  initialFocus: () => optionsMenu.initialFocus.value,
  closeOnOutsidePointer: false,
})
const { text: messageText, key: threadDraftKey } = useThreadDraft(() => ({
  threadId: props.threadId || props.initialThread?.id,
  parentMessageId: props.initialThread?.parent_message_id
    || thread.value?.parent_message_id
    || props.draftParentMessage?.id,
}))
const messagesContainer = ref<HTMLElement | null>(null)
const threadSubscription = ref<(() => void) | null>(null)

// Draft mode - thread not yet created. An optimistic thread ends it before
// the parent learns the server id.
const isDraftByProps = () => !props.threadId && !props.initialThread && !!props.draftParentMessage
const isDraftMode = computed(() => !thread.value && isDraftByProps())

// Parent message to display (from thread or draft)
const displayParentMessage = computed(() => {
  if (isDraftMode.value) {
    return props.draftParentMessage
  }
  const parent = thread.value?.parent_message
  return isThreadNoticeParent(parent) ? null : parent
})

// A starter written by a bridged person, a webhook or a bot has no profile to show.
const parentForeignAuthor = computed(() => getForeignAuthor(displayParentMessage.value as Message | null | undefined))
// Name colour of the parent's author: role, bot or bridge colour, as in the channel.
const parentAuthor = useMessageAuthorPresentation(
  computed(() => (displayParentMessage.value as Message | null | undefined) ?? null),
  { serverId: () => serverChannelStore.currentServerId },
)

// Thread name (or generate from parent message in draft mode)
const displayThreadName = computed(() => {
  if (thread.value?.name) return thread.value.name
  if (isDraftMode.value && props.draftParentMessage) {
    // find() doesn't narrow the discriminated union, so cast to access .text safely.
    const text = Array.isArray(props.draftParentMessage.content)
      ? ((props.draftParentMessage.content.find(p => p.type === 'text') as any)?.text || t('message.thread'))
      : t('message.thread')
    return text.substring(0, 50) + (text.length > 50 ? '...' : '')
  }
  return t('message.thread')
})


// Thread replies name the thread's channel; so do their attachments.
const threadChannelId = computed(() =>
  thread.value?.channel_id || props.draftParentMessage?.channel_id || props.channelId)
const threadMediaRoom = computed(() => mediaRoom({ channelId: threadChannelId.value }))

// Drafts have no thread row; the channel list names the parent's channel.
const displayChannelName = computed(() => {
  if (thread.value?.channel_name) return thread.value.channel_name
  const channelId = thread.value?.channel_id || props.draftParentMessage?.channel_id || props.channelId
  return serverChannelStore.channels.find(c => c.id === channelId)?.name || 'channel'
})

// Realtime inserts that land while a refresh is in flight; the merge keeps them.
let loadSeq = 0
let refreshInFlight = false
let refreshingThreadId: string | null = null
const arrivedDuringFetch = new Set<string>()
// The topic joined while a refresh ran: replies committed between the refresh's read and the join
// reach neither, and are read once it answers.
let gapAfterRefresh = false
// A cached list's refresh left to its topic's join: read after the join, it covers the join.
let refreshAtJoin: { threadId: string; seq: number } | null = null

/**
 * Stale-while-revalidate. The store entry (or the opener's copy) and any
 * cached messages render first; metadata and messages then refresh in
 * parallel. A cached list whose topic is joining refreshes once joined. The
 * parent message comes from the channel list when loaded.
 */
const loadThread = async () => {
  // Draft mode: no load, parent message only.
  if (isDraftByProps()) {
    ++loadSeq
    refreshInFlight = false
    refreshingThreadId = null
    refreshAtJoin = null
    thread.value = null
    loading.value = false
    messages.value = []
    hasMore.value = false
    return
  }

  const threadId = props.threadId || props.initialThread?.id
  if (!threadId || isOptimisticThreadId(threadId)) return
  // One open changes both isVisible and threadId; the second watcher joins
  // the refresh the first started, or left to the join.
  if ((refreshInFlight && refreshingThreadId === threadId) || refreshAtJoin?.threadId === threadId) return
  const seq = ++loadSeq
  loadingMore.value = false
  gapAfterRefresh = false
  refreshAtJoin = null

  const seeded = threadsStore.byId[threadId] ?? props.initialThread ?? null
  thread.value = seeded
  if (seeded && !seeded.parent_message && seeded.parent_message_id) {
    const parent = chatStore.messages.find(m => m.id === seeded.parent_message_id)
    if (parent) seeded.parent_message = parent
  }
  isMember.value = seeded?.is_member ?? true

  const cached = threadService.getCachedMessages(threadId, { allowStale: true })
  if (cached) {
    messages.value = cached.messages
    hasMore.value = cached.has_more
    loading.value = false
    await nextTick()
    scrollToBottom()
  } else {
    messages.value = []
    loading.value = true
  }

  if (cached && seq === loadSeq && joinUnderWay(`thread-messages-${threadId}`)) {
    refreshAtJoin = { threadId, seq }
    await readThreadDetails(seq, threadId)
    return
  }
  await Promise.all([readThreadDetails(seq, threadId), refreshThreadMessages(seq, threadId, !!cached)])
}

const readThreadDetails = async (seq: number, threadId: string) => {
  try {
    const details = await threadService.getThread(threadId, true)
    if (seq !== loadSeq) return
    if (details) {
      thread.value = threadsStore.upsert(details)
      isMember.value = details.is_member ?? true
    } else {
      void checkThreadMissing(threadId)
    }
  } catch (error) {
    console.error('Failed to load thread:', error)
  }
}

/** The thread's newest page over the list shown: rows realtime delivers during the read stay. */
const refreshThreadMessages = async (seq: number, threadId: string, cachedShown: boolean) => {
  refreshInFlight = true
  refreshingThreadId = threadId
  arrivedDuringFetch.clear()
  let gapFrom: Pick<Message, 'id' | 'created_at'> | undefined
  try {
    const fresh = await threadService.getThreadMessages(threadId, { force: true })
    if (seq !== loadSeq) return
    gapFrom = pageCursor(fresh.messages)
    const before = messages.value.length
    messages.value = mergeFreshThreadMessages(messages.value, fresh.messages, {
      freshHasMore: fresh.has_more,
      arrivedDuringFetch,
    })
    hasMore.value = fresh.has_more
    if (!cachedShown || messages.value.length !== before) {
      await nextTick()
      scrollToBottom()
    }
  } catch (error) {
    console.error('Failed to load thread:', error)
  } finally {
    if (seq === loadSeq) {
      refreshInFlight = false
      refreshingThreadId = null
      loading.value = false
      if (gapAfterRefresh) {
        gapAfterRefresh = false
        void fillReplyGap(gapFrom)
      }
    }
  }
}

/** Runs the refresh left to the join of `threadId`'s topic, if the load that left it is current. */
const takeRefreshAtJoin = (threadId: string): boolean => {
  const pending = refreshAtJoin
  if (pending?.threadId !== threadId) return false
  refreshAtJoin = null
  if (pending.seq === loadSeq) void refreshThreadMessages(pending.seq, threadId, true)
  return true
}

interface DraftThreadStart {
  tempId: string
  entry: StoredThread
  created: Promise<StoredThread | null>
}

/**
 * Leaves draft mode at once with an optimistic thread: the parent message's
 * indicator and the channel's thread lists show it immediately. create_thread
 * runs behind it; `created` resolves to the entry bound to the server id, or
 * to null once the optimistic entry is rolled back.
 */
const startDraftThread = (): DraftThreadStart | null => {
  const parent = props.draftParentMessage
  const channelId = parent?.channel_id || props.channelId
  if (!parent || !channelId) return null

  const channel = serverChannelStore.channels.find(c => c.id === channelId)
  const optimistic = threadsStore.addOptimistic({
    parent,
    name: displayThreadName.value,
    channelId,
    channelName: channel?.name,
    serverId: channel?.server_id ?? serverChannelStore.currentServerId ?? undefined,
    creatorId: currentUserId.value ?? undefined,
  })
  const tempId = optimistic.id
  thread.value = optimistic
  isMember.value = true

  const created = threadService.createThread({ message_id: parent.id, name: optimistic.name })
    .then((serverId) => {
      const bound = threadsStore.reconcileOptimistic(tempId, serverId)
      if (!bound) return null
      threadService.primeThread(bound)
      if (thread.value === optimistic || thread.value?.id === serverId) thread.value = bound
      emit('thread-created', bound, parent)
      return bound
    })
    .catch((error) => {
      debug.error('Failed to create thread:', error)
      threadsStore.remove(tempId)
      if (thread.value === optimistic) {
        thread.value = null
        messages.value = []
      }
      // A timeout refuses the thread with MEMBER_TIMED_OUT; its notice names the end.
      toast.error(moderationRejectionFromError(error)?.message ?? t('chat.threadCreateFailed'))
      return null
    })

  const start = { tempId, entry: optimistic, created }
  pendingDraft = start
  void created.finally(() => { if (pendingDraft === start) pendingDraft = null })
  return start
}

/** The draft a send made while create_thread runs waits for, so it reaches the created thread. */
let pendingDraft: DraftThreadStart | null = null

/**
 * The draft a send attaches to: a new one in draft mode, else the one still being created while its
 * thread is the one shown.
 */
const draftForSend = (): DraftThreadStart | null => {
  if (isDraftMode.value) return startDraftThread()
  return pendingDraft && thread.value === pendingDraft.entry ? pendingDraft : null
}

/** Send order key of the thread: its parent message, the same before and after create_thread. */
const threadOrderKey = (): string =>
  sendKeyForThread(thread.value?.parent_message_id || props.draftParentMessage?.id || thread.value?.id || '')

/** Counts a local reply on the shown thread; the returned function settles it. */
const countLocalReply = (): ((delivered: boolean) => void) => {
  const target = thread.value as StoredThread | null
  if (!target) return () => {}
  const previousActivity = target.last_message_at
  const localActivity = new Date().toISOString()
  target.message_count = (target.message_count || 0) + 1
  target.last_message_at = localActivity
  target.pending_replies = (target.pending_replies ?? 0) + 1
  return (delivered: boolean) => {
    target.pending_replies = Math.max(0, (target.pending_replies ?? 1) - 1)
    if (delivered) return
    target.message_count = Math.max(0, (target.message_count || 1) - 1)
    // Reverts only if no later reply moved it.
    if (target.last_message_at === localActivity) target.last_message_at = previousActivity
  }
}

const removeMessageById = (id: string) => {
  const index = messages.value.findIndex(m => m.id === id)
  if (index !== -1) messages.value.splice(index, 1)
}

const setMessageThreadId = (id: string, threadId: string) => {
  const index = messages.value.findIndex(m => m.id === id)
  if (index !== -1) messages.value[index] = { ...messages.value[index], thread_id: threadId }
}

const loadMore = async () => {
  if (!thread.value || loadingMore.value) return
  
  const oldest = messages.value[0]
  if (!oldest) return
  
  // The page belongs to the list it was read for: another thread, or a reload, drops it.
  const seq = loadSeq
  const threadId = thread.value.id
  loadingMore.value = true
  try {
    const result = await threadService.getThreadMessages(threadId, {
      before: oldest.created_at.toString(),
    })
    if (seq !== loadSeq || thread.value?.id !== threadId) return
    messages.value = [...result.messages, ...messages.value]
    hasMore.value = result.has_more
  } catch (error) {
    console.error('Failed to load more messages:', error)
  } finally {
    if (seq === loadSeq) loadingMore.value = false
  }
}

const joinThread = async () => {
  if (!thread.value) return
  
  joining.value = true
  showOptions.value = false
  try {
    await threadService.joinThread(thread.value.id)
    isMember.value = true
    const refreshed = await threadService.getThread(thread.value.id, true)
    if (refreshed) thread.value = threadsStore.upsert(refreshed)
    emit('thread-updated', thread.value!)
  } catch (error) {
    console.error('Failed to join thread:', error)
  } finally {
    joining.value = false
  }
}

const leaveThread = async () => {
  if (!thread.value) return
  
  try {
    await threadService.leaveThread(thread.value.id)
    isMember.value = false
    showOptions.value = false
    close()
  } catch (error) {
    console.error('Failed to leave thread:', error)
  }
}

const toggleMute = async () => {
  if (!thread.value) return

  try {
    const { authContextService } = await import('@/services/AuthContextService')
    const profileId = await authContextService.getCurrentProfileId()
    const newMuted = !thread.value.muted

    const { error } = await supabase
      .from('thread_members')
      .update({ muted: newMuted })
      .eq('thread_id', thread.value.id)
      .eq('user_id', profileId)

    if (error) {
      console.error('Failed to toggle thread mute:', error)
    } else if (thread.value) {
      thread.value.muted = newMuted
    }
    showOptions.value = false
  } catch (error) {
    console.error('Failed to toggle mute:', error)
  }
}

const editThread = async () => {
  showOptions.value = false
  if (!thread.value) return
  const newName = (await prompt({ title: t('chatNav.thread.edit'), message: t('chatNav.thread.renameMessage'), label: t('threadCreate.nameLabel'), initialValue: thread.value.name, confirmButtonText: t('common.save') }))?.trim()
  if (newName && thread.value && newName !== thread.value.name) {
    threadService.updateThread(thread.value.id, { name: newName }).then((updated) => {
      if (updated && thread.value) {
        thread.value.name = updated.name
        emit('thread-updated', thread.value)
      }
    })
  }
}

const closeThread = async () => {
  showOptions.value = false
  if (!thread.value) return
  try {
    await threadService.archiveThread(thread.value.id)
    if (thread.value) {
      thread.value.archived = true
      emit('thread-updated', thread.value)
    }
  } catch (error) {
    debug.error('Failed to close thread:', error)
  }
}

const reopenThread = async () => {
  showOptions.value = false
  if (!thread.value) return
  try {
    await threadService.unarchiveThread(thread.value.id)
    if (thread.value) {
      thread.value.archived = false
      emit('thread-updated', thread.value)
    }
  } catch (error) {
    debug.error('Failed to reopen thread:', error)
  }
}

const lockThread = async () => {
  showOptions.value = false
  if (!thread.value) return
  try {
    await threadService.lockThread(thread.value.id)
    if (thread.value) {
      thread.value.locked = true
      thread.value.archived = true
      emit('thread-updated', thread.value)
    }
  } catch (error) {
    debug.error('Failed to lock thread:', error)
  }
}

const unlockThread = async () => {
  showOptions.value = false
  if (!thread.value) return
  try {
    await threadService.unlockThread(thread.value.id)
    if (thread.value) {
      thread.value.locked = false
      emit('thread-updated', thread.value)
    }
  } catch (error) {
    debug.error('Failed to unlock thread:', error)
  }
}

const deleteThread = async () => {
  showOptions.value = false
  if (!thread.value) return
  if (!(await confirm({ title: t('chatNav.thread.delete'), message: t('chatNav.thread.deleteConfirm', { name: thread.value.name }), confirmButtonText: t('common.delete'), dangerAction: true }))) return
  try {
    const deletedId = thread.value.id
    await threadService.deleteThread(deletedId)
    threadsStore.remove(deletedId)
    close()
  } catch (error) {
    debug.error('Failed to delete thread:', error)
  }
}

const copyThreadLink = async () => {
  showOptions.value = false
  if (!thread.value) return
  const serverId = serverChannelStore.currentServerId
  if (serverId) {
    const url = `${resolveHarmonyBaseUrl()}/chat/${serverId}/thread/${thread.value.id}`
    await navigator.clipboard.writeText(url)
  }
}

const copyThreadId = async () => {
  showOptions.value = false
  if (!thread.value) return
  await navigator.clipboard.writeText(thread.value.id)
}

// Same content parsing path as ChatComponent.
const parseMessageInput = (input: string): Promise<MessagePart[]> =>
  channelComposerParts(input, { serverId: serverChannelStore.currentServerId, channelId: threadChannelId.value })

const handleSendMessage = async (content: string, files: FilePreviewData[] = [], replyMessageId?: string) => {
  if (!content.trim() && files.length === 0) return
  if (isDraftMode.value && !props.draftParentMessage) return
  if (!isDraftMode.value && !thread.value) return
  
  // MessageInput emits only once every upload finished; an unfinished attachment
  // is refused here rather than left out of the message.
  if (files.some(file => file.uploadStatus !== 'completed')) {
    toast.error(t('message.upload.removeFailed'))
    return
  }

  // Taken before parsing: replies leave in the order they were typed.
  const turn = takeSendTurn(threadOrderKey())
  const savedContent = content
  const sentKey = threadDraftKey.value
  messageText.value = ''
  if (sentKey) draftsStore.clearDraft(sentKey)
  const savedReplyTo = replyMessageId || replyingToMessageId.value || undefined
  const replyTarget = {
    id: replyingToMessageId.value,
    name: replyingToUserName.value,
    userId: replyingToUserId.value,
  }
  replyingToMessageId.value = ''
  replyingToUserName.value = ''
  replyingToUserId.value = ''
  // The thread the send was made in, the created one once a draft's create answers. A draft whose
  // create failed shows again under the composer key the send started with.
  let sentIn: ThreadWithDetails | null = null
  // A closed panel on a thread with no starter message has no composer key.
  const shown = () => !unmounted && !!threadDraftKey.value
    && (thread.value === sentIn || (!thread.value && threadDraftKey.value === sentKey))
  // The text and the reply bar come back together onto an empty composer of the thread the send
  // was made in; a reply target picked meanwhile stays. While another thread or none is shown, the
  // text goes to the draft of the thread it was sent in, when that draft is empty.
  const restoreDraft = () => {
    if (!shown()) {
      const key = sentIn && !isOptimisticThreadId(sentIn.id) ? draftsStore.makeKey('thread', sentIn.id) : sentKey
      if (key && !draftsStore.getDraft(key)) draftsStore.saveDraft(key, savedContent)
      return
    }
    if (messageText.value) return
    messageText.value = savedContent
    if (!savedReplyTo || replyingToMessageId.value) return
    if (replyTarget.id === savedReplyTo) {
      replyingToMessageId.value = replyTarget.id
      replyingToUserName.value = replyTarget.name
      replyingToUserId.value = replyTarget.userId
    } else {
      handleReplyingTo(savedReplyTo)
    }
  }
  
  // Undoes the optimistic row and its count until the send is answered.
  let unsend: (() => void) | null = null
  let answered = false

  try {
    let targetThreadId = thread.value?.id
    const inDraftMode = isDraftMode.value
    // Draft mode: the thread is created optimistically alongside this send. A send made while
    // it is being created follows it.
    const draft = draftForSend()
    if (inDraftMode && !draft) throw new Error('Draft thread has no channel')
    if (draft) targetThreadId = draft.tempId
    sentIn = thread.value

    if (!targetThreadId) {
      throw new Error('No thread ID')
    }

    const messageParts: MessagePart[] = []
    const room = threadMediaRoom.value
    
    if (savedContent.trim()) {
      const parsedMessage = await parseMessageInput(savedContent)
      messageParts.push(...parsedMessage)
    }
    
    messageParts.push(...await attachmentParts(files, room))
    
    if (messageParts.length === 0) {
      if (draft) await draft.created
      return
    }

    // Optimistic: add a temporary message immediately
    const tempId = `temp-${crypto.randomUUID()}`
    // Echoed on the stored row and its realtime INSERT; the stored content differs (jsonb key
    // order, ciphertext).
    const sendMetadata = { client_nonce: getRandomId() }
    // reply_to is optional in the Message type; undefined instead of null.
    const optimisticMessage: Message = {
      id: tempId,
      created_at: new Date(),
      channel_id: thread.value?.channel_id || '',
      user_id: currentUserId.value ?? '',
      content: messageParts,
      thread_id: targetThreadId,
      reply_to: savedReplyTo || undefined,
      is_system: false,
      encrypted: false,
      reactions: [],
      metadata: sendMetadata,
    }
    messages.value.push(optimisticMessage)
    const settleReply = countLocalReply()
    unsend = () => {
      removeMessageById(tempId)
      settleReply(false)
    }

    await nextTick()
    scrollToBottom()

    if (draft) {
      const bound = await draft.created
      if (!bound) {
        unsend()
        restoreDraft()
        return
      }
      sentIn = bound
      targetThreadId = bound.id
      setMessageThreadId(tempId, bound.id)
    }

    const sendResult = await runWithEncryptionFallback(
      ({ allowPlaintextFallback }) =>
        turn.run(() => threadService.sendThreadMessage(targetThreadId!, messageParts, savedReplyTo, sendMetadata, {
          allowPlaintextFallback,
        })),
      { scope: 'thread' },
    )

    if (sendResult.status === 'ok' && sendResult.result) {
      answered = true
      const newMessage = sendResult.result
      noteAnsweredReply(targetThreadId, newMessage.id, thread.value?.id === targetThreadId ? messages.value : null)
      // The optimistic row gives way to the stored one, placed by the server's created_at.
      placeStoredRow(messages.value, tempId, newMessage)
      threadService.addMessageToCache(targetThreadId, newMessage)
      settleReply(true)
    } else {
      answered = true
      unsend()
      restoreDraft()
      // No row: the thread is gone or the send failed.
      if (sendResult.status !== 'declined') {
        debug.error('Failed to send thread message:', sendResult.error)
        notifySendFailure(sendResult.error)
      }
    }
  } catch (error) {
    debug.error('Failed to send message:', error)
    notifySendFailure(error)
    if (!answered) {
      unsend?.()
      restoreDraft()
    }
  } finally {
    turn.release()
  }
}

const scrollToBottom = () => {
  if (messagesContainer.value) {
    messagesContainer.value.scrollTop = messagesContainer.value.scrollHeight
  }
}

const getAuthorName = (userId?: string) => {
  if (!userId) return t('activitypub.unknown')
  return getDisplayName(userId).value
}

const getAuthorAvatar = (userId?: string) => {
  if (!userId) return '/default_avatar.webp'
  return getAvatarUrl(userId).value
}

const formatTimestamp = (date: Date | string) => {
  try {
    const d = typeof date === 'string' ? new Date(date) : date
    return format(d, 'MMM d, h:mm a')
  } catch {
    return ''
  }
}


const close = () => {
  cleanupSubscription() // Unsubscribe when closing
  emit('close')
}

// The server of the thread's channel; the current server when that channel is not loaded.
const threadServerId = computed(() => {
  const channelId = thread.value?.channel_id
  const channel = channelId ? serverChannelStore.channels.find(c => c.id === channelId) : undefined
  return channel?.server_id ?? serverChannelStore.currentServerId ?? null
})

const canOpenFullView = computed(() =>
  !!thread.value?.id && !isDraftMode.value && !isOptimisticThreadId(thread.value.id) && !!threadServerId.value,
)

const parentMessageEl = ref<HTMLElement | null>(null)
const parentHighlighted = ref(false)
let parentHighlightTimer: ReturnType<typeof setTimeout> | null = null

const goToStart = () => {
  showOptions.value = false
  threadMessageDisplayRef.value?.scrollToStart()
  const parent = parentMessageEl.value
  if (!parent) return
  parent.focus({ preventScroll: true })
  parentHighlighted.value = true
  if (parentHighlightTimer) clearTimeout(parentHighlightTimer)
  parentHighlightTimer = setTimeout(() => { parentHighlighted.value = false }, 1500)
}

const canShowInChannel = computed(() => !!displayParentMessage.value && !isDraftMode.value && !!thread.value?.channel_id && !!threadServerId.value)

const showInChannel = () => {
  const messageId = displayParentMessage.value?.id
  const channelId = thread.value?.channel_id
  const serverId = threadServerId.value
  if (!messageId || !channelId || !serverId) return
  showOptions.value = false
  close()
  void router.push({ name: 'ChatChannel', params: { serverId, channelId }, query: { messageId } })
}

const openFullView = () => {
  const threadId = thread.value?.id
  const serverId = threadServerId.value
  if (!threadId || !serverId) return
  close()
  void router.push({ name: 'ThreadView', params: { serverId, threadId } })
}

// MessageDisplay event handlers
const handleSendReaction = async (messageId: string, emoji: Emoji) => {
  if (!currentUserId.value) return
  try {
    themeStore.playAudio('reaction')
    const { useReactionsStore } = await import('@/stores/useReactions')
    const reactionsStore = useReactionsStore()
    await reactionsStore.toggleReaction(messageId, emoji.id, currentUserId.value, emoji)
  } catch (error) {
    console.error('Failed to toggle reaction:', error)
  }
}

const handleToggleEmojiList = (isReaction: boolean, message?: Message, triggerElement?: HTMLElement) => {
  if (isReaction) {
    // Reaction emoji - use separate popup positioned on the message
    if (message) selectedMessageId.value = message.id
    if (triggerElement) reactionTriggerElement.value = triggerElement
    isPopupForReaction.value = true
    reactionEmojiOpen.value = !reactionEmojiOpen.value
    if (reactionEmojiOpen.value) {
      emojiIconClicked.value = true
    }
  }
}

const handleSendEmoji = async (emoji: Emoji) => {
  if (isPopupForReaction.value && currentUserId.value) {
    themeStore.playAudio('reaction')
    await chatStore.addReaction(selectedMessageId.value, emoji.id, currentUserId.value, emoji)
  }
  closeReactionEmoji()
}

const closeReactionEmoji = () => {
  reactionEmojiOpen.value = false
  reactionTriggerElement.value = null
  emojiIconClicked.value = false
}

watch(reactionEmojiOpen, () => {
  if (!reactionEmojiOpen.value) {
    emojiIconClicked.value = false
    reactionTriggerElement.value = null
  }
})

// Media picker handlers (GIF + Emoji for message input)
const toggleGiphy = () => {
  mediaPickerInitialTab.value = 'gifs'
  mediaPickerOpen.value = !mediaPickerOpen.value
  if (mediaPickerOpen.value) {
    reactionEmojiOpen.value = false
  }
}

const toggleEmojiListForInput = (isReaction: boolean, _message?: Message) => {
  if (!isReaction) {
    // Regular emoji input - use unified media picker
    mediaPickerInitialTab.value = 'emoji'
    mediaPickerOpen.value = !mediaPickerOpen.value
    if (mediaPickerOpen.value) {
      reactionEmojiOpen.value = false
    }
  }
}

const closeMediaPicker = () => {
  mediaPickerOpen.value = false
}

watch(mediaPickerOpen, () => {
  if (!mediaPickerOpen.value) {
    emojiIconClicked.value = false
  }
})

const handleSendVoiceMessage = async (data: { url: string, path: string, duration: number, waveform: number[], mimeType: string }) => {
  if (!thread.value && !isDraftMode.value) return

  const turn = takeSendTurn(threadOrderKey())
  try {
    let targetThreadId = thread.value?.id
    const inDraftMode = isDraftMode.value
    const draft = draftForSend()
    if (inDraftMode && !draft) throw new Error('Draft thread has no channel')
    if (draft) targetThreadId = draft.tempId

    if (!targetThreadId) {
      throw new Error('No thread ID')
    }

    const messageParts: MessagePart[] = [{
      type: 'file',
      url: data.url,
      path: data.path,
      fileType: 'audio',
      fileName: 'Voice message',
    }]

    const voiceMetadata = {
      voice_message: {
        duration: data.duration,
        waveform: data.waveform,
      },
      client_nonce: getRandomId(),
    }

    const tempId = `temp-${crypto.randomUUID()}`
    const optimisticMessage: Message = {
      id: tempId,
      created_at: new Date(),
      channel_id: thread.value?.channel_id || '',
      user_id: currentUserId.value ?? '',
      content: messageParts,
      thread_id: targetThreadId,
      reply_to: undefined,
      is_system: false,
      encrypted: false,
      reactions: [],
      metadata: voiceMetadata,
    }
    messages.value.push(optimisticMessage)
    const settleReply = countLocalReply()

    await nextTick()
    scrollToBottom()

    if (draft) {
      const bound = await draft.created
      if (!bound) {
        removeMessageById(tempId)
        settleReply(false)
        return
      }
      targetThreadId = bound.id
      setMessageThreadId(tempId, bound.id)
    }

    const sendResult = await runWithEncryptionFallback(
      ({ allowPlaintextFallback }) =>
        turn.run(() => threadService.sendThreadMessage(targetThreadId!, messageParts, undefined, voiceMetadata, {
          allowPlaintextFallback,
        })),
      { scope: 'thread' },
    )

    if (sendResult.status === 'ok' && sendResult.result) {
      const newMessage = sendResult.result
      noteAnsweredReply(targetThreadId, newMessage.id, thread.value?.id === targetThreadId ? messages.value : null)
      placeStoredRow(messages.value, tempId, newMessage)
      threadService.addMessageToCache(targetThreadId, newMessage)
      settleReply(true)
    } else {
      removeMessageById(tempId)
      settleReply(false)
      if (sendResult.status === 'error') {
        debug.error('Error sending voice message in thread:', sendResult.error)
        notifySendFailure(sendResult.error)
      }
    }
  } catch (error) {
    debug.error('Error sending voice message in thread:', error)
    notifySendFailure(error)
  } finally {
    turn.release()
  }
}

const handleSendGif = (gif: Gif) => {
  const gifUrl = gif.media_formats.gif.url
  return sendPickedMedia([{ type: 'file', url: gifUrl, fileType: isVideoMessageUrl(gifUrl) ? 'video' : 'image' }])
}

const handleSendSticker = (sticker: StickerPartSource) => sendPickedMedia(stickerMessageParts(sticker))

/** A GIF or a sticker from the media picker, sent alone. */
const sendPickedMedia = async (messageParts: MessagePart[]) => {
  closeMediaPicker()
  
  if (!thread.value && !isDraftMode.value) return
  
  const turn = takeSendTurn(threadOrderKey())
  // Fixed at the pick: the reply target is a message of the thread shown then.
  const replyTo = replyingToMessageId.value || undefined
  try {
    let targetThreadId = thread.value?.id

    // Draft mode: the thread shows at once; the GIF follows the server id.
    const inDraftMode = isDraftMode.value
    const draft = draftForSend()
    if (inDraftMode && !draft) throw new Error('Draft thread has no channel')
    if (draft) {
      const bound = await draft.created
      if (!bound) return
      targetThreadId = bound.id
    }

    if (!targetThreadId) {
      throw new Error('No thread ID')
    }
    
    const sendResult = await runWithEncryptionFallback(
      ({ allowPlaintextFallback }) =>
        turn.run(() => threadService.sendThreadMessage(targetThreadId!, messageParts, replyTo, undefined, {
          allowPlaintextFallback,
        })),
      { scope: 'thread' },
    )

    if (sendResult.status === 'ok' && sendResult.result) {
      const newMessage = sendResult.result
      // The panel is reused across threads: after a switch the list on screen is another thread's.
      const shownList = thread.value?.id === targetThreadId ? messages.value : null
      noteAnsweredReply(targetThreadId, newMessage.id, shownList)
      threadService.addMessageToCache(targetThreadId, newMessage)
      if (!shownList) return
      if (!shownList.some(m => m.id === newMessage.id)) insertMessageSorted(shownList, newMessage)
      if (replyTo && replyingToMessageId.value === replyTo) {
        replyingToMessageId.value = ''
        replyingToUserName.value = ''
        replyingToUserId.value = ''
      }
      await nextTick()
      scrollToBottom()
    } else if (sendResult.status === 'error') {
      debug.error('Failed to send GIF:', sendResult.error)
      notifySendFailure(sendResult.error)
    }
  } catch (error) {
    debug.error('Failed to send GIF:', error)
    notifySendFailure(error)
  } finally {
    turn.release()
  }
}

const handleSendEmojiToInput = (emoji: Emoji) => {
  closeMediaPicker()
  // At the composer's caret, which then sits after the emoji.
  const shortcode = getEmojiShortcodeForInsert(emoji)
  if (!messageInputRef.value?.insertAtCaret(shortcode)) messageText.value += shortcode
}

const handleReplyingTo = (messageId: string, displayName?: string, userId?: string) => {
  replyingToMessageId.value = messageId
  replyingToUserId.value = userId || ''
  
  if (displayName) {
    replyingToUserName.value = displayName
  } else {
    // Fallback: find the message and get user display name
    const replyMessage = messages.value.find(m => m.id === messageId)
    if (replyMessage) {
      replyingToUserName.value = getDisplayName(replyMessage.user_id).value
      if (!replyingToUserId.value) replyingToUserId.value = replyMessage.user_id ?? ''
    }
  }
}

const handleCancelReply = (value: string) => {
  if (!value) {
    replyingToMessageId.value = ''
    replyingToUserName.value = ''
    replyingToUserId.value = ''
  }
}

// Clean up subscription helper (defined before use)
const cleanupSubscription = () => {
  if (threadSubscription.value) {
    threadSubscription.value()
    threadSubscription.value = null
    debug.log('Unsubscribed from thread messages')
  }
}

const setupRealtimeSubscription = () => {
  if (!thread.value?.id || isOptimisticThreadId(thread.value.id)) {
    cleanupSubscription()
    return
  }

  if (threadSubscription.value) {
    threadSubscription.value()
    threadSubscription.value = null
  }

  const channelName = `thread-messages-${thread.value.id}`
  
  const handlers: MessageEventHandlers = {
    onInsert: async (payload) => {
      const payloadNew = payload.new as any
      
      if (payloadNew.thread_id === thread.value?.id) {
        noteDelivered([payloadNew])
        // The send response may have placed it already.
        if (messages.value.some(m => m.id === payloadNew.id)) return
        const newMessage = await readableArrival({
          id: payloadNew.id,
          created_at: new Date(payloadNew.created_at),
          channel_id: payloadNew.channel_id,
          conversation_id: payloadNew.conversation_id,
          user_id: payloadNew.user_id,
          bot_id: payloadNew.bot_id,
          content: payloadNew.content,
          reactions: payloadNew.reactions,
          reply_to: payloadNew.reply_to,
          is_system: payloadNew.is_system,
          updated_at: payloadNew.updated_at ? new Date(payloadNew.updated_at) : undefined,
          metadata: payloadNew.metadata || null,
          encrypted: payloadNew.encrypted || false,
          encryption_metadata: payloadNew.encryption_metadata || null,
          thread_id: payloadNew.thread_id,
        })
        if (!newMessage) return
        
        // The optimistic row of the send may still be held, or the send response landed meanwhile.
        if (!landThreadReply(messages.value, newMessage)) return
        if (refreshInFlight) arrivedDuringFetch.add(newMessage.id)

        // message_count is absolute on the thread:update broadcast that
        // follows every insert; only the activity time moves here.
        if (thread.value) {
          thread.value.last_message_at = payloadNew.created_at
        }

        threadService.addMessageToCache(thread.value!.id, newMessage)
        await nextTick()
        scrollToBottom()
        debug.log('Thread message added via realtime:', newMessage.id)
      }
    },
    
    onUpdate: async (payload) => {
      const payloadNew = payload.new as any
      
      if (payloadNew.is_deleted) {
        const index = messages.value.findIndex(m => m.id === payloadNew.id)
        if (index !== -1) {
          messages.value.splice(index, 1)
          if (thread.value?.id) {
            threadService.removeMessageFromCache(thread.value.id, payloadNew.id)
          }
          debug.log('Thread message soft-deleted via realtime:', payloadNew.id)
        }
        return
      }
      
      if (messages.value.some(m => m.id === payloadNew.id)) {
        const fields = await readableUpdate(payloadNew)
        // The row may have gone, or a newer update of it landed, during the decryption.
        const index = fields ? messages.value.findIndex(m => m.id === payloadNew.id) : -1
        if (!fields || index === -1) return
        const updatedMessage: Message = {
          ...messages.value[index],
          ...fields,
          updated_at: payloadNew.updated_at ? new Date(payloadNew.updated_at) : undefined,
          metadata: payloadNew.metadata || null,
          is_pinned: pinsStore.pending[payloadNew.id]?.pinned ?? payloadNew.is_pinned,
        }
        messages.value[index] = keepPendingEdit(messages.value[index], updatedMessage)
        if (thread.value?.id) {
          threadService.updateMessageInCache(thread.value.id, payloadNew.id, updatedMessage)
        }
        debug.log('Thread message updated via realtime:', payloadNew.id)
      }
    },
    
    onDelete: (payload) => {
      const payloadOld = payload.old as any
      const index = messages.value.findIndex(m => m.id === payloadOld.id)
      if (index !== -1) {
        messages.value.splice(index, 1)
        if (thread.value?.id) {
          threadService.removeMessageFromCache(thread.value.id, payloadOld.id)
        }
        debug.log('Thread message deleted via realtime:', payloadOld.id)
      }
    },
  }

  const subscribedId = thread.value.id
  let joined = false
  // broadcast_message_event sends each reply to its thread's topic.
  threadSubscription.value = realtimeConnectionManager.subscribeBroadcast({
    channelName,
    broadcasts: [{ event: 'message_event', handler: (payload) => routeMessageEvent(payload, handlers) }],
    // Replies committed between the page read and the first join reach no transport.
    gapFillOnJoin: true,
    // Replies sent while the topic was down reach no transport, nor do edits, deletes and reactions
    // of the replies held.
    onReconnected: async () => {
      const rejoin = joined
      joined = true
      await fillReplyGap()
      if (rejoin && thread.value?.id === subscribedId) await rereadThreadReplies(messages.value, handlers, threadServerId.value)
    },
    // A join that failed before it subscribed leaves the refresh it was to make to a read now.
    onStatusChange: (status) => {
      if (status === 'error' || status === 'disconnected') takeRefreshAtJoin(subscribedId)
    },
  })

  debug.log(`Subscribed to thread messages: ${channelName}`)
}

/**
 * Lands the replies a Realtime gap kept from the list, once a refresh in flight answers. `from`:
 * the cursor after a refresh the topic joined during (pageCursor).
 */
const fillReplyGap = async (from?: Pick<Message, 'id' | 'created_at'>) => {
  const threadId = thread.value?.id
  if (!threadId || isOptimisticThreadId(threadId)) return
  // The refresh left to this join reads after it.
  if (takeRefreshAtJoin(threadId)) return
  if (refreshInFlight) {
    gapAfterRefresh = true
    return
  }
  try {
    const gap = await fillThreadGap(
      () => (thread.value?.id === threadId ? messages.value : null),
      (options) => threadService.getThreadMessages(threadId, options),
      from,
    )
    if (!gap) return
    messages.value = gap.messages
    if (gap.hasMore !== undefined) hasMore.value = gap.hasMore
    for (const reply of gap.added) threadService.addMessageToCache(threadId, reply)
    if (gap.added.length) {
      await nextTick()
      scrollToBottom()
    }
  } catch (error) {
    debug.warn('Thread gap fill failed:', error)
  }
}

// Watch for visibility changes
watch(() => props.isVisible, (visible) => {
  if (visible) {
    loadThread()
  } else {
    // When thread becomes invisible, cleanup subscription immediately
    cleanupSubscription()
  }
})

watch(() => props.threadId, (threadId) => {
  if (!props.isVisible) return
  // Already shown: the thread was created in this panel and just bound.
  if (threadId && thread.value?.id === threadId) return
  loadThread()
})

watch(() => [thread.value?.id, props.isVisible] as const, ([threadId, isVisible]) => {
  if (threadId && isVisible) {
    setupRealtimeSubscription()
  } else {
    cleanupSubscription()
  }
}, { immediate: true })

// Also watch isVisible separately to unsubscribe immediately when closed
watch(() => props.isVisible, (isVisible) => {
  if (!isVisible) {
    cleanupSubscription()
  } else if (thread.value?.id) {
    // If becoming visible and thread is loaded, subscribe
    setupRealtimeSubscription()
  }
})

onMounted(() => {
  if (props.isVisible) {
    loadThread()
  }
})

let unmounted = false
onUnmounted(() => {
  unmounted = true
  cleanupSubscription()
})
</script>

<style scoped>
.thread-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.5);
  z-index: 1000;
  display: flex;
  justify-content: flex-end;
}

.thread-panel {
  width: 100%;
  max-width: 520px;
  height: 100%;
  background: var(--background-primary);
  display: flex;
  flex-direction: column;
  box-shadow: var(--shadow-large);
}

.thread-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-color);
  background: var(--background-secondary);
  min-height: 48px;
}

.header-left {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 12px;
}

.thread-info {
  min-width: 0;
}

.back-btn {
  background: none;
  border: none;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 6px;
  border-radius: 4px;
  display: flex;
  transition: all 0.2s;
}

.back-btn:hover {
  background: var(--background-tertiary);
  color: var(--text-primary);
}

.thread-info h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.thread-channel {
  margin: 2px 0 0 0;
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.thread-channel .hash {
  color: var(--text-muted);
}

.header-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.action-btn {
  background: none;
  border: none;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 6px;
  border-radius: 4px;
  transition: all 0.2s;
}

.action-btn:hover {
  background: var(--background-tertiary);
  color: var(--text-primary);
}

.options-menu {
  position: absolute;
  top: 56px;
  right: 16px;
  background: var(--background-floating);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  padding: 6px;
  z-index: 10;
  box-shadow: var(--shadow-medium);
  min-width: 160px;
}

.option-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 12px;
  background: none;
  border: none;
  border-radius: 4px;
  color: var(--text-primary);
  font-size: 14px;
  cursor: pointer;
  text-align: left;
  transition: background 0.15s;
}

.option-item:hover,
.option-item:focus-visible {
  background: var(--background-modifier-hover);
  outline: none;
}

.option-item:focus-visible {
  box-shadow: inset 0 0 0 2px var(--border-focus, var(--harmony-primary));
}

.option-item.danger {
  color: var(--text-danger);
}

.option-item.danger:hover,
.option-item.danger:focus-visible {
  background: color-mix(in srgb, var(--error) 10%, transparent);
}

.options-divider {
  height: 1px;
  background: var(--border-color);
  margin: 4px 8px;
}

/* Parent Message - styled like regular chat */
.parent-message {
  display: flex;
  gap: 16px;
  padding: 16px 16px 8px;
  outline: none;
  transition: background-color 0.3s ease;
}

.parent-message.highlighted {
  background: var(--background-modifier-hover, rgba(255, 255, 255, 0.04));
}

.parent-message .message-avatar {
  flex-shrink: 0;
}

.parent-message .message-main {
  flex: 1;
  min-width: 0;
}

.parent-message .message-meta {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 4px;
}

.parent-message .username {
  font-weight: 600;
  font-size: 15px;
  cursor: pointer;
}

.parent-message .username:hover {
  text-decoration: underline;
}

.parent-message .timestamp {
  font-size: 12px;
  color: var(--text-muted);
}

.parent-message .message-content {
  color: var(--text-primary);
  font-size: 15px;
  line-height: 1.375;
}

/* Divider */
.thread-divider {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 4px 16px 8px;
}

.divider-line {
  flex: 1;
  height: 1px;
  background: var(--border-color);
}

.reply-count {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
}

/* Draft Hint */
.draft-hint {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 16px;
}

.hint-text {
  font-size: 13px;
  color: var(--text-muted);
  font-style: italic;
  white-space: nowrap;
}

/* Thread Messages - styled exactly like main chat. MessageDisplay is the scroller. */
.thread-messages {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-height: 0;
}

.loading-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 48px;
  color: var(--text-secondary);
}

.load-more-btn {
  display: block;
  margin: 0 auto 16px;
  background: var(--background-secondary);
  border: 1px solid var(--border-color);
  color: var(--text-secondary);
  padding: 8px 16px;
  border-radius: 4px;
  font-size: 13px;
  cursor: pointer;
  transition: all 0.2s;
}

.load-more-btn:hover:not(:disabled) {
  background: var(--background-tertiary);
  color: var(--text-primary);
}

.load-more-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

/* Slide panel transition */
.slide-panel-enter-active,
.slide-panel-leave-active {
  transition: all 0.3s ease;
}

.slide-panel-enter-from .thread-panel,
.slide-panel-leave-to .thread-panel {
  transform: translateX(100%);
}

.slide-panel-enter-from,
.slide-panel-leave-to {
  opacity: 0;
}

/* Mobile */
@media (max-width: 768px) {
  .thread-panel {
    max-width: 100%;
  }
}
</style>
