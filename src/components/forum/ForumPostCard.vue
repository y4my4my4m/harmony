<template>
  <li
    class="forum-post"
    :class="[layout, { open: active, closed, unread }]"
    :data-testid="`forum-post-${post.id}`"
    :data-post-name="post.name"
    :data-unread="unread ? 'true' : undefined"
  >
    <button
      type="button"
      class="forum-post-open"
      :aria-current="active ? 'true' : undefined"
      :aria-describedby="`${uid}-meta`"
      @click="$emit('open', post)"
    >
      <span v-if="layout === 'gallery'" class="forum-post-cover" aria-hidden="true">
        <img v-if="thumbnail" :src="thumbnail" alt="" loading="lazy" draggable="false" />
        <span v-else class="forum-post-cover-text"><PreviewRuns :runs="previewLong" /></span>
      </span>
      <span class="forum-post-body">
        <span class="forum-post-title-row">
          <span v-if="unread" class="forum-post-unread" data-testid="forum-post-unread">
            <span class="sr-only">{{ t('forum.post.unread') }}</span>
          </span>
          <Icon v-if="post.pinned" name="pin" :size="14" class="forum-post-flag" :title="t('forum.post.pinned')" />
          <Icon v-if="post.locked" name="lock" :size="14" class="forum-post-flag" :title="t('forum.post.locked')" />
          <span class="forum-post-title">{{ post.name }}</span>
        </span>
        <span v-if="tags.length" class="forum-post-tags">
          <ForumTagChip v-for="tag in tags" :key="tag.id" :tag="tag" small />
        </span>
        <span v-if="layout === 'list'" class="forum-post-preview">
          <span v-if="post.created_by" class="forum-post-author"><DisplayName :user-id="post.created_by" colored :server-id="serverId" /></span>
          <span v-else-if="automatedAuthor" class="forum-post-author"><DisplayName :fallback="automatedAuthor" /></span>
          <span v-if="starterDeleted" class="forum-post-muted">{{ t('forum.post.starterDeleted') }}</span>
          <span v-else-if="starterSealed" class="forum-post-muted">{{ t('forum.post.starterEncrypted') }}</span>
          <PreviewRuns v-else :runs="previewShort" />
        </span>
        <span :id="`${uid}-meta`" class="forum-post-meta">
          <span class="forum-post-replies">
            <Icon name="message-square" :size="13" aria-hidden="true" />
            {{ t('forum.post.replies', { count: replies }, replies) }}
          </span>
          <span class="forum-post-dot" aria-hidden="true">·</span>
          <time :datetime="activityIso" :title="activityFull">{{ activityText }}</time>
          <span v-if="closed" class="forum-post-closed">{{ t('forum.post.closed') }}</span>
        </span>
      </span>
      <span v-if="layout === 'list' && thumbnail" class="forum-post-thumb" aria-hidden="true">
        <img :src="thumbnail" alt="" loading="lazy" draggable="false" />
      </span>
    </button>
    <button
      v-if="reaction && post.starter && !starterDeleted"
      type="button"
      class="forum-post-reaction"
      :class="{ reacted: reaction.current_user_reacted }"
      :aria-pressed="reaction.current_user_reacted ? 'true' : 'false'"
      :aria-label="reactionLabel"
      :data-emoji-key="reactionGroupKey(reaction)"
      data-testid="forum-post-reaction"
      @click="$emit('react', post, reaction)"
    >
      <ReactionEmoji :emoji="reaction.emoji" :emoji-id="reaction.emoji_id" />
      <span v-if="reaction.count > 0" class="forum-post-reaction-count">{{ reaction.count }}</span>
    </button>
  </li>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from '@/components/common/Icon.vue'
import PreviewRuns from '@/components/common/PreviewRuns.vue'
import DisplayName from '@/components/DisplayName.vue'
import ReactionEmoji from '@/components/common/ReactionEmoji.vue'
import ForumTagChip from '@/components/forum/ForumTagChip.vue'
import { useForumStore } from '@/stores/useForum'
import { useReactionsStore } from '@/stores/useReactions'
import { useUnifiedEmoji } from '@/services/unifiedEmojiService'
import { bridgedAuthorName, getBridgedAuthor } from '@/utils/messageAuthor'
import { extractFileParts } from '@/utils/messageContentUtils'
import { cutRuns, messagePreviewRuns } from '@/utils/previewRuns'
import { mediaPartSource } from '@/services/privateMedia'
import { formatFullDateTime, formatShortRelativeTime } from '@/utils/shortRelativeTime'
import { uid as makeUid } from '@/utils/a11y/focus'
import { isPostClosed } from '@/utils/forumPosts'
import { reactionPillLabel } from '@/utils/a11y/reactionLabels'
import { cardReaction } from '@/utils/reactionGroups'
import { reactionGroupKey } from '@/utils/reactionUsers'
import type { ForumPost } from '@/services/ForumService'
import type { MessagePart, ReactionGroup } from '@/types'

const props = defineProps<{
  post: ForumPost
  layout: 'list' | 'gallery'
  serverId?: string | null
  active?: boolean
  /** Messages later than the reader's marker. */
  unread?: boolean
  mediaHidden?: boolean
  /** The forum's default reaction, at a count of 0; null when it has none. */
  defaultReaction: ReactionGroup | null
}>()

defineEmits<{ open: [post: ForumPost]; react: [post: ForumPost, reaction: ReactionGroup] }>()

const { t, locale } = useI18n()
const forumStore = useForumStore()
const reactionsStore = useReactionsStore()
const { resolveEmoji } = useUnifiedEmoji()
const uid = makeUid('forum-post')

// Archived by a person; a post the idle sweep archived is drawn as an open one.
const closed = computed(() => isPostClosed(props.post))

const tags = computed(() =>
  props.post.applied_tags
    .map((id) => forumStore.tagById(props.post.channel_id, id))
    .filter((tag): tag is NonNullable<typeof tag> => !!tag))

// A bot's or webhook's post has no author profile; its first message names the sender.
const automatedAuthor = computed(() => {
  const starter = props.post.starter as (ForumPost['starter'] & { bot?: { display_name?: string } | null }) | null
  if (props.post.created_by || !starter) return ''
  const webhook = (starter.metadata as { webhook?: { name?: unknown } } | undefined)?.webhook?.name
  if (typeof webhook === 'string' && webhook) return webhook
  const bridged = getBridgedAuthor(starter)
  if (bridged) return bridgedAuthorName(bridged)
  return starter.bot?.display_name ?? ''
})

const starterDeleted = computed(() => !!(props.post.starter as { is_deleted?: boolean } | null)?.is_deleted)
const starterSealed = computed(() => !!props.post.starter?.encrypted && !props.post.starter?.decrypted)
const parts = computed<MessagePart[]>(() =>
  Array.isArray(props.post.starter?.content) && !starterSealed.value ? props.post.starter!.content as MessagePart[] : [])

const previewShort = computed(() => cutRuns(messagePreviewRuns(parts.value), 180))
const previewLong = computed(() => cutRuns(messagePreviewRuns(parts.value), 280))

const thumbnail = computed(() => {
  if (props.mediaHidden || starterDeleted.value) return undefined
  const image = extractFileParts(parts.value).find((p) =>
    p.fileType === 'image' || (p.mimeType ?? '').startsWith('image/'))
  return image ? mediaPartSource(image, 'thumbnail') : undefined
})

// A copy: syncOptimisticToReal writes a group in place, and a computed that returns the object it
// returned before re-renders nothing.
const reaction = computed(() => {
  const shown = cardReaction(reactionsStore.countedReactions(props.post.starter?.id), props.defaultReaction)
  return shown && { ...shown }
})
const reactionLabel = computed(() => !reaction.value ? '' : reaction.value.count > 0
  ? reactionPillLabel(reaction.value, t, resolveEmoji)
  : t('forum.post.reactLabel', { count: 0 }))

// The starter is the post's first message; replies are the rest.
const replies = computed(() => Math.max(0, props.post.message_count - 1))

const activityAt = computed(() => props.post.last_message_at || props.post.created_at)
const activityIso = computed(() => new Date(activityAt.value).toISOString())
const activityText = computed(() => formatShortRelativeTime(activityAt.value, { locale: locale.value }))
const activityFull = computed(() => formatFullDateTime(activityAt.value, locale.value))
</script>

<style scoped>
.forum-post {
  position: relative;
  list-style: none;
  border-radius: 8px;
  background: var(--background-secondary);
  border: 1px solid transparent;
}

.forum-post:hover,
.forum-post.open {
  border-color: var(--border-color);
  background: var(--background-modifier-hover);
}

.forum-post.closed .forum-post-title {
  color: var(--text-muted);
}

.forum-post-open {
  display: flex;
  gap: 12px;
  width: 100%;
  padding: 12px 14px;
  border: none;
  background: none;
  color: inherit;
  font: inherit;
  text-align: start;
  cursor: pointer;
  border-radius: 8px;
}

.forum-post-open:focus-visible {
  outline: 2px solid var(--border-focus);
  outline-offset: -2px;
}

.forum-post-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.forum-post-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.forum-post-flag {
  flex-shrink: 0;
  color: var(--text-muted);
}

.forum-post-unread {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-primary);
}

.forum-post.unread .forum-post-title {
  font-weight: 700;
}

.forum-post-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.forum-post-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.forum-post-preview {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: 13px;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.forum-post-author {
  font-weight: 600;
  margin-inline-end: 4px;
}

.forum-post-author::after {
  content: ':';
}

.forum-post-muted {
  font-style: italic;
  color: var(--text-muted);
}

.forum-post-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-muted);
}

.forum-post-replies {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.forum-post-closed {
  padding: 0 6px;
  border-radius: 4px;
  background: var(--background-tertiary);
}

.forum-post-thumb {
  flex-shrink: 0;
  width: 72px;
  height: 72px;
  border-radius: 6px;
  overflow: hidden;
  background: var(--background-tertiary);
}

.forum-post-thumb img,
.forum-post-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.forum-post-reaction {
  position: absolute;
  inset-inline-end: 12px;
  bottom: 10px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border-color);
  background: var(--background-primary);
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  --reaction-emoji-size: 14px;
}

.forum-post-reaction.reacted {
  border-color: var(--harmony-primary);
  color: var(--text-primary);
}

.forum-post.list .forum-post-open {
  padding-inline-end: 14px;
}

.forum-post.list:has(.forum-post-reaction) .forum-post-meta {
  padding-inline-end: 56px;
}

/* Gallery: a card with its image, or the starter's text, above the title. */
.forum-post.gallery .forum-post-open {
  flex-direction: column;
  padding: 0;
  gap: 0;
  height: 100%;
}

.forum-post.gallery .forum-post-body {
  padding: 10px 12px 40px;
}

.forum-post-cover {
  display: block;
  aspect-ratio: 16 / 10;
  width: 100%;
  border-radius: 8px 8px 0 0;
  overflow: hidden;
  background: var(--background-tertiary);
}

.forum-post-cover-text {
  display: -webkit-box;
  -webkit-line-clamp: 6;
  -webkit-box-orient: vertical;
  overflow: hidden;
  padding: 12px;
  font-size: 13px;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}
</style>
