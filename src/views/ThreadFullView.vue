<template>
  <div class="thread-full-view">
    <!-- Thread Header -->
    <div class="thread-header">
      <button class="back-btn" @click="goBack" :title="t('chatNav.thread.backToChannel')">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M19 12H5M12 19l-7-7 7-7"/>
        </svg>
      </button>
      <div class="header-info">
        <h2 class="thread-title">{{ thread?.name || t('systemEvents.threadFallbackName') }}</h2>
        <span class="thread-channel" @click="goToChannel">
          <span class="hash">#</span>{{ thread?.channel_name || t('chatNav.thread.channelFallback') }}
        </span>
      </div>
      <div class="header-actions">
        <span class="member-count" v-if="thread?.member_count">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
            <path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/>
          </svg>
          {{ thread?.member_count }}
        </span>
        <button class="options-btn" @click.stop="showOptions = !showOptions" :title="t('chatNav.thread.options')">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="12" cy="5" r="2"/>
            <circle cx="12" cy="12" r="2"/>
            <circle cx="12" cy="19" r="2"/>
          </svg>
        </button>
      </div>
    </div>

    <!-- Options Dropdown -->
    <div v-if="showOptions" class="options-dropdown" v-click-outside="() => showOptions = false">
      <button @click="goToStart" class="option-item" data-testid="thread-go-to-start">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 19V5M5 12l7-7 7 7"/>
        </svg>
        {{ $t('chatNav.thread.goToStart') }}
      </button>
      <button v-if="canShowInChannel" @click="showInChannel" class="option-item" data-testid="thread-show-in-channel">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
        </svg>
        {{ $t('chatNav.thread.showInChannel') }}
      </button>

      <div class="options-divider"></div>

      <button v-if="!isMember" @click="joinThread" class="option-item">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
          <circle cx="8.5" cy="7" r="4"/>
          <line x1="20" y1="8" x2="20" y2="14"/>
          <line x1="23" y1="11" x2="17" y2="11"/>
        </svg>
        {{ t('chatNav.thread.join') }}
      </button>
      <button v-if="isMember" @click="leaveThread" class="option-item">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
          <polyline points="16 17 21 12 16 7"/>
          <line x1="21" y1="12" x2="9" y2="12"/>
        </svg>
        {{ t('chatNav.thread.leave') }}
      </button>

      <div class="options-divider"></div>

      <button v-if="canRename" @click="editThread" class="option-item">
        <svg width="16" height="16" viewBox="0 0 24 24">
          <path fill="currentColor" d="M20.71,7.04C21.1,6.65 21.1,6 20.71,5.63L18.37,3.29C18,2.9 17.35,2.9 16.96,3.29L15.12,5.12L18.87,8.87M3,17.25V21H6.75L17.81,9.93L14.06,6.18L3,17.25Z"/>
        </svg>
        {{ t('chatNav.thread.edit') }}
      </button>

      <button v-if="canEditTags && postTagsRef?.hasTags" @click="startTagEdit" class="option-item" data-testid="forum-post-edit-tags">
        <Icon name="tag" :size="16" aria-hidden="true" />
        {{ t('forum.post.editTags') }}
      </button>

      <button v-if="canPin" @click="togglePinned" class="option-item" data-testid="forum-post-pin">
        <Icon :name="thread?.pinned ? 'pin-off' : 'pin'" :size="16" aria-hidden="true" />
        {{ thread?.pinned ? t('forum.post.unpin') : t('forum.post.pin') }}
      </button>

      <button v-if="canClose && !thread?.archived" @click="closeThread" class="option-item">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <path d="M20.54 5.23l-1.39-1.68C18.88 3.21 18.47 3 18 3H6c-.47 0-.88.21-1.16.55L3.46 5.23C3.17 5.57 3 6.02 3 6.5V19c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V6.5c0-.48-.17-.93-.46-1.27zM12 17.5L6.5 12H10v-2h4v2h3.5L12 17.5zM5.12 5l.81-1h12l.94 1H5.12z"/>
        </svg>
        {{ t('chatNav.thread.close') }}
      </button>

      <button v-if="canClose && thread?.archived" @click="reopenThread" class="option-item">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <path d="M20.54 5.23l-1.39-1.68C18.88 3.21 18.47 3 18 3H6c-.47 0-.88.21-1.16.55L3.46 5.23C3.17 5.57 3 6.02 3 6.5V19c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V6.5c0-.48-.17-.93-.46-1.27zM12 6.5L17.5 12H14v2h-4v-2H6.5L12 6.5zM5.12 5l.81-1h12l.94 1H5.12z"/>
        </svg>
        {{ t('chatNav.thread.reopen') }}
      </button>

      <button v-if="canLock && !thread?.locked" @click="lockThread" class="option-item">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2z"/>
        </svg>
        {{ t('chatNav.thread.lock') }}
      </button>

      <button v-if="canLock && thread?.locked" @click="unlockThread" class="option-item">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <path d="M12 17c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm6-9h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6h1.9c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm0 12H6V10h12v10z"/>
        </svg>
        {{ t('chatNav.thread.unlock') }}
      </button>

      <button v-if="canDelete" @click="deleteThread" class="option-item danger">
        <svg width="16" height="16" viewBox="0 0 24 24">
          <path fill="currentColor" d="M19,4H15.5L14.5,3H9.5L8.5,4H5V6H19M6,19A2,2 0 0,0 8,21H16A2,2 0 0,0 18,19V7H6V19Z"/>
        </svg>
        {{ t('chatNav.thread.delete') }}
      </button>

      <div class="options-divider"></div>

      <button @click="toggleNotifications" class="option-item">
        <svg v-if="isMuted" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/>
        </svg>
        <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/>
        </svg>
        {{ isMuted ? t('chatNav.thread.unmute') : t('chatNav.thread.mute') }}
      </button>

      <div class="options-divider"></div>

      <button @click="copyThreadLink" class="option-item">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <path d="M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z"/>
        </svg>
        {{ t('message.copyLink') }}
      </button>

      <button @click="copyThreadId" class="option-item">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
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
      @updated="(applied: string[]) => { if (thread) thread.applied_tags = applied }"
    />

    <!-- Thread Messages - Reuse MessageDisplay component (DRY) -->
    <div class="messages-section" ref="messagesContainer">
      <!-- Use the same MessageDisplay component as the main chat -->
      <MessageDisplay
        ref="threadMessageDisplayRef"
        :messages="messages"
        :current-user-id="currentUserId"
        :channel-id="thread?.channel_id"
        :thread-id="props.threadId"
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
                    v-if="thread?.parent_message && !isThreadNoticeParent(thread.parent_message)"
                    :id="`message-${thread.parent_message.id}`"
                    ref="parentMessageEl"
                    class="parent-message"
                    tabindex="-1"
                    data-testid="thread-parent-message"
                  >
              <Avatar
                :src="parentForeignAuthor ? (parentForeignAuthor.avatar_url || '/default_avatar.webp') : getAvatarUrl(getHarmonyProfileUserId(thread.parent_message)).value"
                :alt="parentForeignAuthor ? parentForeignAuthor.name : getDisplayName(getHarmonyProfileUserId(thread.parent_message)).value"
                size="md"
                :interactive="!parentForeignAuthor"
              />
              <div class="message-content">
                <div class="message-header">
                  <span v-if="parentForeignAuthor" class="username" :style="{ color: parentAuthor.usernameColor.value }">
                    <DisplayName :fallback="parentForeignAuthor.name" />
                    <BridgeSourceBadge v-if="getBridgeSource(thread.parent_message)" :source="getBridgeSource(thread.parent_message)!" />
                  </span>
                  <span v-else class="username" :style="{ color: parentAuthor.usernameColor.value }">
                    <DisplayName :userId="getHarmonyProfileUserId(thread.parent_message)" />
                    <FederatedUserBadge :user-id="getHarmonyProfileUserId(thread.parent_message)" />
                  </span>
                  <span class="timestamp">{{ formatDate(thread.parent_message.created_at) }}</span>
                </div>
                <div class="message-body">
                  <UnifiedMessageContent
                    :content="thread.parent_message.content"
                    :message-id="thread.parent_message.id"
                    :encrypted="thread.parent_message.encrypted || false"
                    :decrypted="thread.parent_message.decrypted || false"
                    :unrecoverable="thread.parent_message.decryption_unrecoverable || false"
                    :decryption-error="thread.parent_message.decryption_error"
                    :replayed="thread.parent_message.decryption_replayed || false"
                    :media-hidden="mediaHidden"
                    :cards="!!thread.parent_message.bot_id"
                  />
                </div>
              </div>
            </div>

          <div v-if="!isForumPost" class="thread-divider">
            <div class="divider-line"></div>
            <span class="reply-count">{{ $t('chatNav.thread.replies', { count: thread?.message_count || 0 }, thread?.message_count || 0) }}</span>
            <div class="divider-line"></div>
          </div>

          <button v-if="hasMore && !loading" class="load-more-btn" @click="loadMore">
            {{ t('chatNav.thread.loadOlder') }}
          </button>

          <EmptyState
            v-if="!loading && messages.length === 0"
            icon="message-circle"
            :title="$t('empty.threadMessages.title')"
            :description="$t('empty.threadMessages.description')"
          />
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
      :thread-id="props.threadId"
      :thread-channel-id="thread?.channel_id"
      :thread-locked="!!thread?.locked"
      :media-room="threadMediaRoom"
      :draft-key="threadDraftKey"
      @send-message="handleSendMessage"
      @send-voice-message="handleSendVoiceMessage"
      @update:reply-message-id="handleCancelReply"
      @toggle-giphy="toggleGiphy"
      @toggle-emoji-list="toggleEmojiListForInput"
      @edit-last-message="threadMessageDisplayRef?.editLastOwnMessage()"
    />
    
    <!-- Emoji Popup for reactions -->
    <EmojiPopup
      v-if="reactionEmojiOpen"
      @click.stop
      @sendEmoji="handleSendEmoji"
      :closeEmojiList="closeReactionEmoji"
      :channelId="thread?.channel_id ?? null"
      :isEmojiBlocked="isReactionEmojiBlocked"
      :limitNotice="reactionLimitNotice"
      :emojiIconClicked="emojiIconClicked"
      :position="'left'"
      :triggerElement="(reactionTriggerElement as unknown as HTMLElement | null) || undefined"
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
      :channelId="thread?.channel_id ?? null"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { takeJumpTarget } from '@/utils/messageJumpQuery'
import { useI18n } from 'vue-i18n'
import { useToast } from 'vue-toastification'
import { threadService, isThreadNoticeParent } from '@/services/ThreadService'
import { isModerationRejectionCode } from '@/services/AutoModService'
import { isChannelEncryptionError } from '@/services/core/channelMessageEncryption'
import { supabase } from '@/supabase'
import { useUserData } from '@/composables/useUserData'
import { useEncryptionFallbackPrompt } from '@/composables/useEncryptionFallbackPrompt'
import { useProfileStore } from '@/stores/useProfile'
import Avatar from '@/components/common/Avatar.vue'
import DisplayName from '@/components/DisplayName.vue'
import { useMessageAuthorPresentation } from '@/composables/useMessageAuthorPresentation'
import FederatedUserBadge from '@/components/messages/FederatedUserBadge.vue'
import { getHarmonyProfileUserId, getForeignAuthor, getBridgeSource } from '@/utils/messageAuthor'
import BridgeSourceBadge from '@/components/messages/BridgeSourceBadge.vue'
import EmptyState from '@/components/common/EmptyState.vue'
import UnifiedMessageContent from '@/components/UnifiedMessageContent.vue'
import MessageInput from '@/components/MessageInput.vue'
import MessageDisplay from '@/components/MessageDisplay.vue'
import EmojiPopup from '@/components/EmojiPopup.vue'
import { useMessageReactionLimit } from '@/composables/useReactionLimits'
import MediaPickerPopup from '@/components/MediaPickerPopup.vue'
import { stickerMessageParts, type StickerPartSource } from '@/utils/stickerParts'
import { useChatStore } from '@/stores/useChat'
import { useReactionsStore } from '@/stores/useReactions'
import { useThreadModeration } from '@/composables/useThreadModeration'
import { useForumPostPin } from '@/composables/useForumPostPin'
import { useForumPostRead, newestStoredId } from '@/composables/useForumPostRead'
import ForumPostTags from '@/components/forum/ForumPostTags.vue'
import Icon from '@/components/common/Icon.vue'
import { useServerMediaHidden } from '@/composables/useInstanceMediaHidden'
import { getEmojiShortcodeForInsert } from '@/services/emojiShortcodeResolver'
import { debug } from '@/utils/debug'
import { channelComposerParts } from '@/utils/channelComposerParts'
import { resolveHarmonyBaseUrl } from '@/utils/discordBridgeSetup'
import { isVideoMessageUrl } from '@/utils/klipyAttribution'
import { realtimeConnectionManager } from '@/services/RealtimeConnectionManager'
import { routeMessageEvent, type MessageEventHandlers } from '@/stores/shared/realtimeMessageEvent'
import { useThreadsStore, mergeFreshThreadMessages, landThreadReply, fillThreadGap, noteAnsweredReply } from '@/stores/useThreads'
import { rereadThreadReplies } from '@/stores/shared/threadReread'
import { usePinsStore } from '@/stores/usePins'
import type { Message, MessagePart, Emoji, Gif } from '@/types'
import type { ThreadWithDetails } from '@/services/ThreadService'
import type { FilePreviewData } from '@/components/FilePreview.vue'
import { attachmentParts, mediaRoom } from '@/services/privateMedia'
import { insertMessageSorted } from '@/stores/shared/messageCacheUtils'
import { joinUnderWay, noteDelivered, pageCursor } from '@/stores/shared/gapFill'
import { holdReactionTopic } from '@/stores/shared/reactionTopic'
import { sendKeyForThread, takeSendTurn } from '@/stores/shared/sendOrder'
import { useConfirmDialog } from '@/composables/useConfirmDialog'
import { useOpenThreadGone } from '@/composables/useOpenThreadGone'
import { useThreadDraft } from '@/composables/useThreadDraft'
import { useDraftsStore } from '@/stores/drafts'
import { useThreadMessageDecryption } from '@/composables/useThreadMessageDecryption'
import { keepPendingEdit } from '@/stores/shared/optimisticEdit'

// Props
interface Props {
  serverId: string
  threadId: string
}

const props = defineProps<Props>()
const { confirm, prompt } = useConfirmDialog()
const route = useRoute()
const router = useRouter()

const { 
  getUserDisplayName: getDisplayName, 
  getUserAvatarUrl: getAvatarUrl 
} = useUserData()

const chatStore = useChatStore()
const reactionsStore = useReactionsStore()
const threadsStore = useThreadsStore()
const pinsStore = usePinsStore()
const mediaHidden = useServerMediaHidden(() => props.serverId)
const { runWithEncryptionFallback } = useEncryptionFallbackPrompt()
const toast = useToast()
const { t, locale } = useI18n()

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


// Current user identity for MessageDisplay / reactions. App data keys on
// profiles.id (not the auth user id), so this must be the profile id.
const profileStore = useProfileStore()
const currentUserId = computed(() => profileStore.profileId)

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

const togglePinned = async () => {
  showOptions.value = false
  if (thread.value) await pinPost(thread.value)
}
const parentForeignAuthor = computed(() => getForeignAuthor(thread.value?.parent_message))
// Name colour of the parent's author: role, bot or bridge colour, as in the channel.
const parentAuthor = useMessageAuthorPresentation(
  computed(() => (thread.value?.parent_message as Message | null | undefined) ?? null),
  { serverId: () => thread.value?.server_id ?? null },
)
// A deleted thread returns the view to its channel; one opened from a link or notice after its
// deletion says so.
const { checkMissing: checkThreadMissing } = useOpenThreadGone(thread, (how) => {
  if (how === 'missing') toast.info(t('chatNav.thread.gone'))
  if (thread.value?.channel_id) goBack()
  else router.push({ name: 'Chat' })
})
// Thread replies name the thread's channel; so do their attachments.
const threadMediaRoom = computed(() => mediaRoom({ channelId: thread.value?.channel_id }))
const messages = ref<Message[]>([])
const { readableArrival, readableUpdate } = useThreadMessageDecryption(messages, () => thread.value)
useForumPostRead(
  () => (isForumPost.value ? thread.value : null),
  () => newestStoredId(messages.value),
)
const loading = ref(true)
const loadingMore = ref(false)
const hasMore = ref(false)
const isMember = ref(true)
const isMuted = ref(false)
const showOptions = ref(false)
const draftsStore = useDraftsStore()
const { text: messageText, key: threadDraftKey } = useThreadDraft(() => ({
  threadId: props.threadId,
  parentMessageId: thread.value?.parent_message_id,
}))
const messagesContainer = ref<HTMLElement | null>(null)
const threadSubscription = ref<(() => void) | null>(null)
const reactionsSubscription = ref<(() => void) | null>(null)

const formatDate = (date: string | Date) => {
  return new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(date))
}



// Realtime inserts that land while a refresh is in flight; the merge keeps them.
let loadSeq = 0
let refreshInFlight = false
const arrivedDuringFetch = new Set<string>()
// The topic joined while a refresh ran: replies committed between the refresh's read and the join
// reach neither, and are read once it answers.
let gapAfterRefresh = false
// A cached list's refresh left to its topic's join: read after the join, it covers the join.
let refreshAtJoin: { threadId: string; seq: number } | null = null

/**
 * Stale-while-revalidate. The store entry and any cached messages render
 * first; metadata and messages then refresh in parallel. A cached list whose
 * topic is joining refreshes once joined.
 */
const loadThread = async () => {
  const seq = ++loadSeq
  const threadId = props.threadId
  loadingMore.value = false
  gapAfterRefresh = false
  refreshAtJoin = null

  const seeded = threadsStore.byId[threadId] ?? null
  thread.value = seeded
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
    console.error('Failed to load more:', error)
  } finally {
    if (seq === loadSeq) loadingMore.value = false
  }
}

// Actions
const goBack = () => {
  if (thread.value?.channel_id) {
    router.push({
      name: 'ChatChannel',
      params: {
        serverId: props.serverId,
        channelId: thread.value.channel_id
      }
    })
  } else {
    router.back()
  }
}

const parentMessageEl = ref<HTMLElement | null>(null)

const goToStart = () => {
  showOptions.value = false
  threadMessageDisplayRef.value?.scrollToStart()
  const parent = parentMessageEl.value
  if (!parent) return
  parent.focus({ preventScroll: true })
  parent.classList.add('highlighted')
  setTimeout(() => parent.classList.remove('highlighted'), 1500)
}

const canShowInChannel = computed(() => {
  const parent = thread.value?.parent_message
  return !!parent && !isThreadNoticeParent(parent) && !!thread.value?.channel_id
})

const showInChannel = () => {
  const messageId = thread.value?.parent_message?.id
  const channelId = thread.value?.channel_id
  if (!messageId || !channelId) return
  showOptions.value = false
  void router.push({ name: 'ChatChannel', params: { serverId: props.serverId, channelId }, query: { messageId } })
}

const goToChannel = () => {
  if (thread.value?.channel_id) {
    router.push({
      name: 'ChatChannel',
      params: {
        serverId: props.serverId,
        channelId: thread.value.channel_id
      }
    })
  }
}

const joinThread = async () => {
  if (!thread.value) return
  try {
    await threadService.joinThread(thread.value.id)
    isMember.value = true
    showOptions.value = false
  } catch (error) {
    console.error('Failed to join thread:', error)
  }
}

const leaveThread = async () => {
  if (!thread.value) return
  try {
    await threadService.leaveThread(thread.value.id)
    goBack()
  } catch (error) {
    console.error('Failed to leave thread:', error)
  }
}

const toggleNotifications = async () => {
  if (!thread.value) return
  const newMuted = !isMuted.value
  isMuted.value = newMuted
  showOptions.value = false

  try {
    const { authContextService } = await import('@/services/AuthContextService')
    const profileId = await authContextService.getCurrentProfileId()

    const { error } = await supabase
      .from('thread_members')
      .update({ muted: newMuted })
      .eq('thread_id', thread.value.id)
      .eq('user_id', profileId)

    if (error) {
      isMuted.value = !newMuted
      console.error('Failed to toggle thread mute:', error)
    }
  } catch (error) {
    isMuted.value = !newMuted
    console.error('Failed to toggle thread mute:', error)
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
      }
    })
  }
}

const closeThread = async () => {
  showOptions.value = false
  if (!thread.value) return
  try {
    await threadService.archiveThread(thread.value.id)
    if (thread.value) thread.value.archived = true
  } catch (error) {
    debug.error('Failed to close thread:', error)
  }
}

const reopenThread = async () => {
  showOptions.value = false
  if (!thread.value) return
  try {
    await threadService.unarchiveThread(thread.value.id)
    if (thread.value) thread.value.archived = false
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
    if (thread.value) thread.value.locked = false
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
    goBack()
  } catch (error) {
    debug.error('Failed to delete thread:', error)
  }
}

const copyThreadLink = async () => {
  showOptions.value = false
  if (!thread.value) return
  const url = `${resolveHarmonyBaseUrl()}/chat/${props.serverId}/thread/${thread.value.id}`
  await navigator.clipboard.writeText(url)
}

const copyThreadId = async () => {
  showOptions.value = false
  if (!thread.value) return
  await navigator.clipboard.writeText(thread.value.id)
}

const handleSendMessage = async (content: string, files: FilePreviewData[] = [], replyMessageId?: string) => {
  // Fixed at Enter: the reply lands in this thread, under this channel, whatever the view shows by
  // the time it is sent.
  const target = thread.value
  // Allow sending if we have content OR files
  if ((!content.trim() && files.length === 0) || !target) return
  
  // MessageInput emits only once every upload finished; an unfinished attachment
  // is refused here rather than left out of the message.
  if (files.some(file => file.uploadStatus !== 'completed')) {
    toast.error(t('message.upload.removeFailed'))
    return
  }
  
  // Taken before parsing: replies leave in the order they were typed.
  const turn = takeSendTurn(threadOrderKey())
  const targetThreadId = target.id
  const channelId = target.channel_id
  const serverId = props.serverId
  const replyTo = replyMessageId || replyingToMessageId.value || undefined
  const replyTarget = {
    id: replyingToMessageId.value,
    name: replyingToUserName.value,
    userId: replyingToUserId.value,
  }
  const room = mediaRoom({ channelId })
  // MessageInput cleared the text on Enter; the reply bar clears with it.
  clearReplyTarget()
  const shown = () => !unmounted && thread.value?.id === targetThreadId
  // The text and the reply bar come back together onto an empty composer; a reply target picked
  // meanwhile stays. While another thread or none is shown, the text goes to the draft of the thread
  // it was sent in when that draft is empty.
  const restoreDraft = () => {
    if (!shown()) {
      const key = draftsStore.makeKey('thread', targetThreadId)
      if (content && !draftsStore.getDraft(key)) draftsStore.saveDraft(key, content)
      return
    }
    if (messageText.value.trim()) return
    if (content) messageText.value = content
    if (!replyTo || replyingToMessageId.value) return
    if (replyTarget.id === replyTo) {
      replyingToMessageId.value = replyTarget.id
      replyingToUserName.value = replyTarget.name
      replyingToUserId.value = replyTarget.userId
    } else {
      handleReplyingTo(replyTo)
    }
  }
  
  try {
    const messageParts: MessagePart[] = []
    
    // Mentions, emojis, URLs/embeds: the channel composer's parsing.
    if (content.trim()) {
      messageParts.push(...await channelComposerParts(content, { serverId, channelId }))
    }
    
    messageParts.push(...await attachmentParts(files, room))
    
    // Only send if we have message parts
    if (messageParts.length > 0) {
      const sendResult = await runWithEncryptionFallback(
        ({ allowPlaintextFallback }) =>
          turn.run(() => threadService.sendThreadMessage(
            targetThreadId,
            messageParts,
            replyTo,
            undefined,
            { allowPlaintextFallback },
          )),
        { scope: 'thread', contextKey: `thread:${targetThreadId}` },
      )

      if (sendResult.status === 'ok' && sendResult.result) {
        const newMessage = sendResult.result
        noteAnsweredReply(targetThreadId, newMessage.id, thread.value?.id === targetThreadId ? messages.value : null)
        threadService.addMessageToCache(targetThreadId, newMessage)
        // The view is reused across threads: the list on screen is another thread's when the user
        // switched during the send.
        if (shown()) {
          addSentReply(newMessage)
          await nextTick()
          scrollToBottom()
        }
      } else if (sendResult.status === 'declined') {
        restoreDraft()
      } else {
        // No row: the thread is gone or the send failed.
        debug.error('Failed to send thread message:', sendResult.error)
        notifySendFailure(sendResult.error)
        restoreDraft()
      }
    }
  } catch (error) {
    debug.error('Failed to send message:', error)
    notifySendFailure(error)
    restoreDraft()
  } finally {
    turn.release()
  }
}

const clearReplyTarget = () => {
  replyingToMessageId.value = ''
  replyingToUserName.value = ''
  replyingToUserId.value = ''
}

/** Send order key of the thread: its parent message, as in ThreadView. */
const threadOrderKey = (): string =>
  sendKeyForThread(thread.value?.parent_message_id || thread.value?.id || '')

/** A reply this client sent, by the server's created_at; realtime may have added it already. */
const addSentReply = (message: Message) => {
  if (!messages.value.some(m => m.id === message.id)) insertMessageSorted(messages.value, message)
}

const scrollToBottom = () => {
  if (messagesContainer.value) {
    messagesContainer.value.scrollTop = messagesContainer.value.scrollHeight
  }
}

// MessageDisplay event handlers
const handleSendReaction = async (messageId: string, emoji: Emoji) => {
  if (!currentUserId.value) return
  try {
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
  if (!thread.value) return

  const turn = takeSendTurn(threadOrderKey())
  try {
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
    }

    const targetThreadId = thread.value.id
    const sendResult = await runWithEncryptionFallback(
      ({ allowPlaintextFallback }) =>
        turn.run(() => threadService.sendThreadMessage(targetThreadId, messageParts, undefined, voiceMetadata, {
          allowPlaintextFallback,
        })),
      { scope: 'thread', contextKey: `thread:${targetThreadId}` },
    )

    if (sendResult.status === 'ok' && sendResult.result) {
      const newMessage = sendResult.result
      noteAnsweredReply(targetThreadId, newMessage.id, thread.value?.id === targetThreadId ? messages.value : null)
      threadService.addMessageToCache(targetThreadId, newMessage)
      if (thread.value?.id === targetThreadId) {
        addSentReply(newMessage)
        await nextTick()
        scrollToBottom()
      }
    } else if (sendResult.status !== 'declined') {
      debug.error('Error sending voice message in thread:', sendResult.error)
      notifySendFailure(sendResult.error)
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
  
  if (!thread.value) return
  
  const turn = takeSendTurn(threadOrderKey())
  const targetThreadId = thread.value.id
  const replyTo = replyingToMessageId.value || undefined
  clearReplyTarget()
  try {
    const sendResult = await runWithEncryptionFallback(
      ({ allowPlaintextFallback }) =>
        turn.run(() => threadService.sendThreadMessage(targetThreadId, messageParts, replyTo, undefined, {
          allowPlaintextFallback,
        })),
      { scope: 'thread', contextKey: `thread:${targetThreadId}` },
    )

    if (sendResult.status === 'ok' && sendResult.result) {
      const newMessage = sendResult.result
      noteAnsweredReply(targetThreadId, newMessage.id, thread.value?.id === targetThreadId ? messages.value : null)
      threadService.addMessageToCache(targetThreadId, newMessage)
      if (thread.value?.id === targetThreadId) {
        addSentReply(newMessage)
        await nextTick()
        scrollToBottom()
      }
    } else if (sendResult.status !== 'declined') {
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
      replyingToUserName.value = getDisplayName(replyMessage.user_id ?? '').value
      if (!replyingToUserId.value && replyMessage.user_id) replyingToUserId.value = replyMessage.user_id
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

const setupRealtimeSubscription = () => {
  if (!thread.value?.id) return

  if (threadSubscription.value) {
    threadSubscription.value()
    threadSubscription.value = null
  }

  const channelName = `thread-messages-${thread.value.id}`
  
  const handlers: MessageEventHandlers = {
    onInsert: async (payload) => {
      const payloadNew = payload.new as any
      
      // Only add if it's for this thread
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
      if (rejoin && thread.value?.id === subscribedId) await rereadThreadReplies(messages.value, handlers, props.serverId)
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
  if (!threadId) return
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

const cleanupReactionsSubscription = () => {
  if (reactionsSubscription.value) {
    reactionsSubscription.value()
    reactionsSubscription.value = null
  }
}

/** The full thread route runs no chat store subscription: the replies' reactions and poll votes come on the channel's topic. */
const setupReactionsSubscription = () => {
  cleanupReactionsSubscription()
  if (thread.value?.channel_id) reactionsSubscription.value = holdReactionTopic(thread.value.channel_id)
}

async function scrollToThreadMessage(messageId: string) {
  await nextTick()
  await new Promise(resolve => setTimeout(resolve, 300))

  const highlight = (el: HTMLElement) => {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    el.classList.add('highlighted')
    setTimeout(() => el.classList.remove('highlighted'), 3000)
  }

  let el = document.getElementById(`message-${messageId}`)
  if (el) {
    highlight(el)
    return
  }

  let attempts = 0
  while (!el && hasMore.value && attempts < 10) {
    await loadMore()
    await nextTick()
    await new Promise(resolve => setTimeout(resolve, 200))
    el = document.getElementById(`message-${messageId}`)
    attempts++
  }

  if (el) highlight(el)
}

watch(() => route.query.messageId, async () => {
  const target = takeJumpTarget(route, router)
  if (!target) return
  if (loading.value) {
    await new Promise<void>((resolve) => {
      const stop = watch(loading, (isLoading) => {
        if (!isLoading) {
          stop()
          resolve()
        }
      })
    })
  }
  await scrollToThreadMessage(target.messageId)
}, { immediate: true })

// Watch for threadId changes
watch(() => props.threadId, (threadId, previous) => {
  // A reply target is a message of the thread it was picked in.
  if (previous !== undefined) clearReplyTarget()
  if (threadId) {
    loadThread()
  }
}, { immediate: true })

// Immediate: a thread the store already holds is set during the threadId watcher above, so its
// id never changes after this watcher starts.
watch(() => thread.value?.id, (threadId) => {
  if (threadId) {
    setupRealtimeSubscription()
    setupReactionsSubscription()
  } else {
    if (threadSubscription.value) {
      threadSubscription.value()
      threadSubscription.value = null
    }
    cleanupReactionsSubscription()
  }
}, { immediate: true })

onMounted(() => {
  // Focus will be handled by MessageInput component
})

let unmounted = false
onUnmounted(() => {
  unmounted = true
  if (threadSubscription.value) {
    threadSubscription.value()
    threadSubscription.value = null
  }
  cleanupReactionsSubscription()
})
</script>

<style scoped>
.thread-full-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--background-primary);
}

/* Header */
.thread-header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 16px 20px;
  background: var(--background-secondary);
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
}

.back-btn {
  background: none;
  border: none;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 8px;
  border-radius: 4px;
  display: flex;
  transition: all 0.2s;
}

.back-btn:hover {
  background: var(--background-modifier-hover);
  color: var(--text-primary);
}

.header-info {
  flex: 1;
  min-width: 0;
}

.thread-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.thread-channel {
  font-size: 13px;
  color: var(--text-muted);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.thread-channel:hover {
  color: var(--text-link);
  text-decoration: underline;
}

.thread-channel .hash {
  opacity: 0.7;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.member-count {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 13px;
  color: var(--text-muted);
}

.member-count svg {
  opacity: 0.7;
}

.options-btn {
  background: none;
  border: none;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 8px;
  border-radius: 4px;
  display: flex;
  transition: all 0.2s;
}

.options-btn:hover {
  background: var(--background-modifier-hover);
  color: var(--text-primary);
}

/* Options Dropdown */
.options-dropdown {
  position: absolute;
  top: 60px;
  right: 20px;
  background: var(--background-floating);
  border-radius: 8px;
  padding: 8px;
  min-width: 180px;
  box-shadow: var(--shadow-large);
  z-index: 100;
}

.option-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 10px 12px;
  background: none;
  border: none;
  color: var(--text-primary);
  font-size: 14px;
  cursor: pointer;
  border-radius: 4px;
  transition: background 0.15s;
}

.option-item:hover {
  background: var(--background-modifier-hover);
}

.option-item svg {
  color: var(--text-muted);
}

.option-item.danger {
  color: var(--text-danger);
}

.option-item.danger:hover {
  background: color-mix(in srgb, var(--error) 10%, transparent);
}

.option-item.danger svg {
  color: var(--text-danger);
}

.options-divider {
  height: 1px;
  background: var(--border-color, var(--background-quinary));
  margin: 4px 8px;
}

/* Parent Message Section */
.thread-divider {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 4px 20px 8px;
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

.parent-message.highlighted {
  background-color: color-mix(in srgb, var(--harmony-primary) 15%, transparent);
  border-left: 3px solid var(--harmony-primary);
  border-radius: 8px;
}

.parent-message {
  display: flex;
  gap: 16px;
  padding: 16px 20px 8px;
  outline: none;
  transition: background-color 0.3s ease;
}

.parent-message .message-content {
  flex: 1;
  min-width: 0;
}

.parent-message .message-header {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 4px;
}

.parent-message .username {
  font-weight: 600;
  font-size: 15px;
}

.parent-message .timestamp {
  font-size: 12px;
  color: var(--text-muted);
}

.parent-message .message-body {
  color: var(--text-primary);
  font-size: 15px;
  line-height: 1.375;
}

/* Messages Section */
/* MessageDisplay is the scroller. */
.messages-section {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-height: 0;
}

.loading-state,
.load-more-btn {
  display: block;
  margin: 0 auto 16px;
  padding: 8px 16px;
  background: var(--background-secondary);
  border: none;
  border-radius: 4px;
  color: var(--text-link);
  font-size: 13px;
  cursor: pointer;
  transition: background 0.15s;
}

.load-more-btn:hover {
  background: var(--background-tertiary);
}

/* Message styles */
.message-wrapper {
  display: flex;
  gap: 16px;
  padding: 4px 0;
  margin-top: 16px;
}

.message-wrapper.compact {
  margin-top: 0;
  padding-left: 56px;
  gap: 8px;
}

.message-wrapper .message-main {
  flex: 1;
  min-width: 0;
}

.message-wrapper .message-header {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 2px;
}

.message-wrapper .username {
  font-weight: 600;
  font-size: 15px;
  cursor: pointer;
}

.message-wrapper .username:hover {
  text-decoration: underline;
}

.message-wrapper .timestamp {
  font-size: 12px;
  color: var(--text-muted);
}

.compact-time {
  font-size: 11px;
  color: var(--text-muted);
  min-width: 40px;
  opacity: 0;
  transition: opacity 0.1s;
}

.message-wrapper.compact:hover .compact-time {
  opacity: 1;
}

.message-body {
  color: var(--text-primary);
  font-size: 15px;
  line-height: 1.375;
}

</style>

