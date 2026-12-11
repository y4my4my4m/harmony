<template>
  <fieldset class="forum-tag-picker" :aria-describedby="`${uid}-hint`">
    <legend class="forum-tag-picker-legend">
      {{ t('forum.tags.pick') }}
      <span v-if="required" class="forum-tag-picker-required">{{ t('forum.tags.required') }}</span>
    </legend>
    <p :id="`${uid}-hint`" class="forum-tag-picker-hint">
      {{ t('forum.tags.pickHint', { count: modelValue.length, max: FORUM_POST_TAG_LIMIT }) }}
    </p>
    <div class="forum-tag-picker-list" role="group">
      <ForumTagChip
        v-for="tag in choices"
        :key="tag.id"
        :tag="tag"
        interactive
        show-moderated
        :selected="modelValue.includes(tag.id)"
        :disabled="isLocked(tag.id)"
        @toggle="toggle"
      />
    </div>
  </fieldset>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import ForumTagChip from '@/components/forum/ForumTagChip.vue'
import { FORUM_POST_TAG_LIMIT, type ForumTag } from '@/services/ForumService'
import { uid as makeUid } from '@/utils/a11y/focus'

// Tags of a post. Moderated tags are offered to MANAGE_THREADS only; a moderated tag already on
// the post stays and cannot be removed without it (forum_post_tags_checked).
const props = defineProps<{
  tags: ForumTag[]
  modelValue: string[]
  canModerate: boolean
  required?: boolean
}>()

const emit = defineEmits<{ 'update:modelValue': [value: string[]] }>()

const { t } = useI18n()
const uid = makeUid('forum-tag-picker')

const choices = computed(() =>
  props.tags.filter((tag) => props.canModerate || !tag.moderated || props.modelValue.includes(tag.id)))

const isLocked = (id: string) => {
  const tag = props.tags.find((x) => x.id === id)
  if (tag?.moderated && !props.canModerate) return true
  return !props.modelValue.includes(id) && props.modelValue.length >= FORUM_POST_TAG_LIMIT
}

const toggle = (id: string) => {
  if (isLocked(id)) return
  emit('update:modelValue', props.modelValue.includes(id)
    ? props.modelValue.filter((x) => x !== id)
    : [...props.modelValue, id])
}
</script>

<style scoped>
.forum-tag-picker {
  border: none;
  margin: 0;
  padding: 0;
  min-width: 0;
}

.forum-tag-picker-legend {
  padding: 0;
  font-size: 12px;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--text-secondary);
}

.forum-tag-picker-required {
  margin-inline-start: 6px;
  font-weight: 600;
  text-transform: none;
  color: var(--text-danger);
}

.forum-tag-picker-hint {
  margin: 2px 0 8px;
  font-size: 12px;
  color: var(--text-muted);
}

.forum-tag-picker-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
</style>
