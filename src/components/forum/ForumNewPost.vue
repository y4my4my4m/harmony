<template>
  <section class="forum-new-post" :aria-labelledby="`${uid}-heading`" data-testid="forum-new-post">
    <h2 :id="`${uid}-heading`" class="sr-only">{{ t('forum.newPost.heading') }}</h2>
    <label class="forum-new-post-label" :for="`${uid}-title`">{{ t('forum.newPost.titleLabel') }}</label>
    <input
      :id="`${uid}-title`"
      ref="titleInput"
      v-model="title"
      class="forum-new-post-title"
      type="text"
      maxlength="100"
      autocomplete="off"
      :placeholder="t('forum.newPost.titlePlaceholder')"
      :disabled="submitting"
      data-testid="forum-new-post-title"
      @keydown.esc.stop.prevent="$emit('cancel')"
    />
    <ForumTagPicker
      v-if="tags.length"
      v-model="tagIds"
      :tags="tags"
      :can-moderate="canModerate"
      :required="requireTag"
    />
    <div class="forum-new-post-body">
      <span class="forum-new-post-label">{{ t('forum.newPost.messageLabel') }}</span>
      <MessageInput
        ref="inputRef"
        v-model="body"
        :channel-id="channelId"
        :server-id="serverId ?? undefined"
        :channel-name="channelName"
        :media-room="room"
        :draft-key="draftKey"
        @send-message="submit"
        @toggle-giphy="openPicker('gifs')"
        @toggle-emoji-list="(isReaction: boolean) => { if (!isReaction) openPicker('emoji') }"
      />
    </div>
    <MediaPickerPopup
      v-if="pickerOpen"
      custom-stickers
      :close-popup="() => { pickerOpen = false }"
      :position="'above'"
      :trigger-element="(pickerTab === 'gifs' ? inputRef?.gifTriggerRef : inputRef?.emojiTriggerRef) || undefined"
      :composer-element="inputRef?.composerRef || undefined"
      :initial-tab="pickerTab"
      :channel-id="channelId"
      @click.stop
      @send-gif="sendGif"
      @send-sticker="sendSticker"
      @send-emoji="insertEmoji"
    />
    <p v-if="error" class="forum-new-post-error" role="alert" data-testid="forum-new-post-error">{{ error }}</p>
    <div class="forum-new-post-actions">
      <button type="button" class="forum-btn secondary" :disabled="submitting" @click="$emit('cancel')">
        {{ t('common.cancel') }}
      </button>
      <button
        type="button"
        class="forum-btn primary"
        :disabled="submitting || !canSubmit"
        data-testid="forum-new-post-submit"
        @click="inputRef?.send()"
      >
        {{ submitting ? t('forum.newPost.posting') : t('forum.newPost.submit') }}
      </button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import MessageInput from '@/components/MessageInput.vue'
import MediaPickerPopup from '@/components/MediaPickerPopup.vue'
import ForumTagPicker from '@/components/forum/ForumTagPicker.vue'
import { forumErrorCode, forumService, type ForumTag } from '@/services/ForumService'
import { attachmentParts, mediaRoom } from '@/services/privateMedia'
import { isChannelEncryptionError } from '@/services/core/channelMessageEncryption'
import { isModerationRejectionCode } from '@/services/AutoModService'
import { useEncryptionFallbackPrompt } from '@/composables/useEncryptionFallbackPrompt'
import { useDraftsStore } from '@/stores/drafts'
import { channelComposerParts } from '@/utils/channelComposerParts'
import { uid as makeUid } from '@/utils/a11y/focus'
import { getEmojiShortcodeForInsert } from '@/services/emojiShortcodeResolver'
import { stickerMessageParts, type StickerPartSource } from '@/utils/stickerParts'
import { isVideoMessageUrl } from '@/utils/klipyAttribution'
import type { FilePreviewData } from '@/components/FilePreview.vue'
import type { Emoji, Gif, MessagePart } from '@/types'

const props = defineProps<{
  channelId: string
  channelName?: string
  serverId?: string | null
  tags: ForumTag[]
  canModerate: boolean
  requireTag: boolean
  initialTitle?: string
}>()

const emit = defineEmits<{ cancel: []; created: [threadId: string] }>()

const { t } = useI18n()
const draftsStore = useDraftsStore()
const { runWithEncryptionFallback } = useEncryptionFallbackPrompt()
const uid = makeUid('forum-new-post')

const titleInput = ref<HTMLInputElement | null>(null)
const inputRef = ref<InstanceType<typeof MessageInput> | null>(null)
const title = ref(props.initialTitle ?? '')
const tagIds = ref<string[]>([])
// The new post's message is the forum's channel draft: a forum has no other channel composer.
const draftKey = computed(() => draftsStore.makeKey('channel', props.channelId))
const body = ref(draftsStore.getDraft(draftKey.value) ?? '')
watch(body, (text) => draftsStore.saveDraft(draftKey.value, text))
const pickerOpen = ref(false)
const pickerTab = ref<'gifs' | 'emoji'>('emoji')
const submitting = ref(false)
const error = ref('')
const room = computed(() => mediaRoom({ channelId: props.channelId }))

const tagMissing = computed(() => props.requireTag && props.tags.length > 0 && tagIds.value.length === 0)
const canSubmit = computed(() => title.value.trim().length > 0)

onMounted(() => {
  void nextTick(() => titleInput.value?.focus())
})

const errorText = (failure: unknown): string => {
  const code = forumErrorCode(failure)
  if (code) return t(`forum.errors.${code}`)
  const e = failure as { code?: string; message?: string } | null
  if (isModerationRejectionCode(e?.code) && e?.message) return e.message
  return t('forum.newPost.failed')
}

const openPicker = (tab: 'gifs' | 'emoji') => {
  pickerTab.value = tab
  pickerOpen.value = !pickerOpen.value
}

const insertEmoji = (emoji: Emoji) => {
  pickerOpen.value = false
  const shortcode = getEmojiShortcodeForInsert(emoji)
  if (!inputRef.value?.insertAtCaret(shortcode)) body.value += shortcode
}

// A GIF or sticker from the picker is the post's message, as in a channel.
const sendGif = (gif: Gif) => {
  pickerOpen.value = false
  const url = gif.media_formats.gif.url
  void publish(async () => [{ type: 'file', url, fileType: isVideoMessageUrl(url) ? 'video' : 'image' }] as MessagePart[], () => {})
}

const sendSticker = (sticker: StickerPartSource) => {
  pickerOpen.value = false
  void publish(async () => stickerMessageParts(sticker), () => {})
}

/** Title and tags are checked here first; `restore` puts back what the composer emptied. */
const ready = (restore: () => void): boolean => {
  error.value = ''
  if (!title.value.trim()) {
    error.value = t('forum.newPost.titleRequired')
    restore()
    titleInput.value?.focus()
    return false
  }
  if (tagMissing.value) {
    error.value = t('forum.errors.FORUM_TAG_REQUIRED')
    restore()
    return false
  }
  return true
}

const submit = (content: string, files: FilePreviewData[] = []) => {
  const restore = () => {
    if (!body.value) body.value = content
    if (files.length) inputRef.value?.restoreAttachments?.(files)
  }
  if (files.some((file) => file.uploadStatus !== 'completed')) {
    error.value = t('message.upload.removeFailed')
    restore()
    return
  }
  void publish(async () => {
    const parts: MessagePart[] = []
    if (content.trim()) parts.push(...await channelComposerParts(content, { serverId: props.serverId, channelId: props.channelId }))
    parts.push(...await attachmentParts(files, room.value))
    return parts
  }, restore)
}

const publish = async (build: () => Promise<MessagePart[]>, restore: () => void) => {
  if (!ready(restore)) return
  submitting.value = true
  try {
    const parts = await build()
    if (!parts.length) {
      error.value = t('forum.newPost.messageRequired')
      return
    }
    const sent = await runWithEncryptionFallback(
      () => forumService.createPost({
        channelId: props.channelId,
        serverId: props.serverId ?? null,
        title: title.value,
        tagIds: tagIds.value,
        content: parts,
      }),
      { scope: 'thread' },
    )
    if (sent.status === 'ok' && sent.result) {
      draftsStore.clearDraft(draftKey.value)
      emit('created', sent.result.threadId)
      return
    }
    restore()
    if (sent.status === 'error' && !isChannelEncryptionError(sent.error)) error.value = errorText(sent.error)
  } catch (failure) {
    restore()
    error.value = errorText(failure)
  } finally {
    submitting.value = false
  }
}
</script>

<style scoped>
.forum-new-post {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--background-secondary);
}

.forum-new-post-label {
  font-size: 12px;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--text-secondary);
}

.forum-new-post-title {
  width: 100%;
  padding: 10px 12px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--background-primary);
  color: var(--text-primary);
  font: inherit;
  font-size: 16px;
  font-weight: 600;
}

.forum-new-post-title:focus-visible {
  outline: 2px solid var(--border-focus);
  outline-offset: 1px;
}

.forum-new-post-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.forum-new-post-body :deep(.message-input) {
  padding: 0;
}

.forum-new-post-error {
  margin: 0;
  color: var(--text-danger);
  font-size: 13px;
}

.forum-new-post-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.forum-btn {
  padding: 8px 16px;
  border-radius: 6px;
  border: none;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}

.forum-btn.primary {
  background: var(--harmony-primary-fill);
  color: var(--text-on-primary);
}

.forum-btn.secondary {
  background: var(--background-tertiary);
  color: var(--text-primary);
}

.forum-btn:disabled {
  opacity: 0.6;
  cursor: default;
}
</style>
