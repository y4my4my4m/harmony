<template>
  <component
    :is="interactive ? 'button' : 'span'"
    :type="interactive ? 'button' : undefined"
    class="forum-tag"
    :class="{ selected, interactive, small }"
    :aria-pressed="interactive ? selected : undefined"
    :disabled="interactive ? disabled : undefined"
    :data-testid="`forum-tag-${tag.name}`"
    @click="interactive && !disabled && $emit('toggle', tag.id)"
  >
    <ForumEmoji :emoji="tag.emoji" :emoji-id="tag.emoji_id" />
    <span class="forum-tag-name">{{ tag.name }}</span>
    <Icon v-if="tag.moderated && showModerated" name="shield" :size="12" class="forum-tag-moderated" :title="t('forum.tags.moderated')" />
  </component>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import Icon from '@/components/common/Icon.vue'
import ForumEmoji from '@/components/forum/ForumEmoji.vue'
import type { ForumTag } from '@/services/ForumService'

// The one drawing of a forum tag: on posts, in filters, pickers and settings.
withDefaults(defineProps<{
  tag: Pick<ForumTag, 'id' | 'name' | 'emoji' | 'emoji_id' | 'moderated'>
  selected?: boolean
  interactive?: boolean
  small?: boolean
  showModerated?: boolean
  disabled?: boolean
}>(), { selected: false, interactive: false, small: false, showModerated: false, disabled: false })

defineEmits<{ toggle: [tagId: string] }>()

const { t } = useI18n()
</script>

<style scoped>
.forum-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border-color);
  background: var(--background-secondary);
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  white-space: nowrap;
}

.forum-tag.small {
  padding: 0 6px;
  font-size: 11px;
}

.forum-tag.interactive {
  cursor: pointer;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
}

.forum-tag.interactive:hover {
  background: var(--background-modifier-hover);
}

.forum-tag.interactive:disabled {
  cursor: default;
  opacity: 0.5;
}

.forum-tag.selected {
  border-color: var(--harmony-primary);
  background: color-mix(in srgb, var(--harmony-primary) 18%, transparent);
}

.forum-tag-name {
  overflow: hidden;
  text-overflow: ellipsis;
}

.forum-tag-moderated {
  opacity: 0.7;
}
</style>
