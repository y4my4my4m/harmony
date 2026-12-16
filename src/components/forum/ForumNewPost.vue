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
      @keydown.esc.stop="onTitleEscape"
      @compositionstart="titleIme.compositionStart()"
      @compositionend="titleIme.compositionEnd($event)"
      @blur="titleIme.reset()"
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
        :allow-voice="false"
        hold-draft
        @send-message="submit"
        @send-gif="addGif"
        @toggle-giphy="openPicker('gifs')"
        @toggle-emoji-list="(isReaction: boolean) => { if (!isReaction) openPicker('emoji') }"
      />
      <ul
        v-if="picks.length"
        class="forum-new-post-picks"
        :aria-label="t('messageA11y.upload.listLabel')"
        data-testid="forum-new-post-picks"
      >
        <li v-for="pick in picks" :key="pick.key" class="forum-new-post-pick" data-testid="forum-new-post-pick">
          <video v-if="pick.video" :src="pick.url" muted loop autoplay playsinline />
          <img v-else :src="pick.url" alt="" />
          <button
            type="button"
            class="forum-new-post-pick-remove"
            :disabled="submitting"
            :aria-label="t('messageA11y.upload.remove', { name: pick.name })"
            :title="t('messageA11y.upload.remove', { name: pick.name })"
            @click="removePick(pick.key)"
          >
            <Icon name="x" :size="14" aria-hidden="true" />
          </button>
        </li>
      </ul>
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
      @send-gif="addGif"
      @send-sticker="addSticker"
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
        @click="post"
      >
        {{ submitting ? t('forum.newPost.posting') : t('forum.newPost.submit') }}
      </button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from '@/components/common/Icon.vue'
import MessageInput from '@/components/MessageInput.vue'
import MediaPickerPopup from '@/components/MediaPickerPopup.vue'
import ForumTagPicker from '@/components/forum/ForumTagPicker.vue'
import { forumErrorCode, forumService, type ForumTag } from '@/services/ForumService'
import { attachmentParts, mediaRoom } from '@/services/privateMedia'
import { isChannelEncryptionError } from '@/services/core/channelMessageEncryption'
import { isModerationRejectionCode } from '@/services/AutoModService'
import { useEncryptionFallbackPrompt } from '@/composables/useEncryptionFallbackPrompt'
import { useDraftsStore } from '@/stores/drafts'
import { draftAttachments } from '@/stores/draftAttachments'
import { channelComposerParts } from '@/utils/channelComposerParts'
import { uid as makeUid } from '@/utils/a11y/focus'
import { createImeKeyFilter } from '@/utils/editorShortcuts'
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
// A tag deleted from the forum leaves the selection: the picker no longer shows it to unselect.
watch(() => props.tags, (tags) => {
  if (tagIds.value.some((id) => !tags.some((tag) => tag.id === id))) {
    tagIds.value = tagIds.value.filter((id) => tags.some((tag) => tag.id === id))
  }
})
// The new post's message is the forum's channel draft: a forum has no other channel composer.
const draftKey = computed(() => draftsStore.makeKey('channel', props.channelId))
const body = ref(draftsStore.getDraft(draftKey.value) ?? '')
watch(body, (text) => draftsStore.saveDraft(draftKey.value, text))
const pickerOpen = ref(false)
const pickerTab = ref<'gifs' | 'emoji'>('emoji')
/** A GIF or sticker of the draft: its message parts, and the url, kind and name of its preview. */
interface MediaPick { key: number; parts: MessagePart[]; url: string; video: boolean; name: string }
const picks = ref<MediaPick[]>([])
let pickSeq = 0
const submitting = ref(false)
const error = ref('')
const room = computed(() => mediaRoom({ channelId: props.channelId }))

const tagMissing = computed(() => props.requireTag && props.tags.length > 0 && tagIds.value.length === 0)
const canSubmit = computed(() => title.value.trim().length > 0)

const focus = () => titleInput.value?.focus()

// Escape that cancels an input method's conversion stays in the title (ImeKeyFilter: Chromium's
// isComposing, WebKit's keyCode 229 just after compositionend).
const titleIme = createImeKeyFilter()
const onTitleEscape = (event: KeyboardEvent) => {
  if (titleIme.isImeKey(event)) return
  event.preventDefault()
  emit('cancel')
}

onMounted(() => {
  void nextTick(focus)
})

defineExpose({ focus })

const errorText = (failure: unknown): string => {
  const code = forumErrorCode(failure)
  if (code) return t(`forum.errors.${code}`)
  const e = failure as { code?: string; message?: string } | null
  // enforce_channel_slowmode: SLOWMODE_ACTIVE:<seconds left>. The composer's countdown takes them.
  const slowmode = /SLOWMODE_ACTIVE:(\d+)/.exec(`${e?.code ?? ''} ${e?.message ?? ''}`)
  if (slowmode) {
    const seconds = parseInt(slowmode[1], 10)
    window.dispatchEvent(new CustomEvent('harmony:slowmode-hit', { detail: { seconds, channelId: props.channelId } }))
    return t('message.composer.slowmodeToast', { seconds })
  }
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

// A GIF or sticker picked for the post waits with the draft; Post sends it after the text and files.
const addPick = (parts: MessagePart[], url: string, name: string) => {
  pickerOpen.value = false
  pickSeq += 1
  picks.value = [...picks.value, { key: pickSeq, parts, url, video: isVideoMessageUrl(url), name }]
}

const addGif = (gif: Gif) => {
  const url = gif.media_formats.gif.url
  addPick([{ type: 'file', url, fileType: isVideoMessageUrl(url) ? 'video' : 'image' }], url,
    gif.title?.trim() || t('activitypub.gifLabel'))
}

const addSticker = (sticker: StickerPartSource) => addPick(stickerMessageParts(sticker), sticker.url, sticker.name)

const removePick = (key: number) => {
  picks.value = picks.value.filter((pick) => pick.key !== key)
}

/** The Post button. An empty composer emits nothing on `send`; picks alone, or nothing, go straight to `publish`. */
const post = () => {
  if (body.value.trim() || draftAttachments(draftKey.value).length) inputRef.value?.send()
  else void publish('', [])
}

const submit = (content: string, files: FilePreviewData[] = []) => void publish(content, files)

/**
 * Opens the post. The composer holds its draft (holdDraft) until the post exists: a refusal,
 * here or by the server, leaves the title, text, files and picks as written.
 */
const publish = async (content: string, files: FilePreviewData[]) => {
  if (submitting.value) return
  error.value = ''
  if (!title.value.trim()) {
    error.value = t('forum.newPost.titleRequired')
    titleInput.value?.focus()
    return
  }
  if (tagMissing.value) {
    error.value = t('forum.errors.FORUM_TAG_REQUIRED')
    return
  }
  if (files.some((file) => file.uploadStatus !== 'completed')) {
    error.value = t('message.upload.removeFailed')
    return
  }
  if (!content.trim() && !files.length && !picks.value.length) {
    error.value = t('forum.newPost.messageRequired')
    return
  }
  submitting.value = true
  try {
    const parts: MessagePart[] = []
    if (content.trim()) parts.push(...await channelComposerParts(content, { serverId: props.serverId, channelId: props.channelId }))
    parts.push(...await attachmentParts(files, room.value))
    for (const pick of picks.value) parts.push(...pick.parts)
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
      inputRef.value?.sent()
      picks.value = []
      draftsStore.clearDraft(draftKey.value)
      emit('created', sent.result.threadId)
      return
    }
    if (sent.status === 'error' && !isChannelEncryptionError(sent.error)) error.value = errorText(sent.error)
  } catch (failure) {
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

.forum-new-post-picks {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.forum-new-post-pick {
  position: relative;
  border-radius: 6px;
  overflow: hidden;
  border: 1px solid var(--border-color);
  background: var(--background-primary);
}

.forum-new-post-pick img,
.forum-new-post-pick video {
  display: block;
  height: 96px;
  max-width: 192px;
  object-fit: contain;
}

.forum-new-post-pick-remove {
  position: absolute;
  top: 4px;
  right: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: 50%;
  background: var(--background-tertiary);
  color: var(--text-primary);
  cursor: pointer;
}

.forum-new-post-pick-remove:focus-visible {
  outline: 2px solid var(--border-focus);
  outline-offset: 1px;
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
