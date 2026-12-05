<template>
  <div v-if="postTags.length || editing" class="forum-post-header" data-testid="forum-post-tags">
    <template v-if="!editing">
      <ForumTagChip v-for="tag in postTags" :key="tag.id" :tag="tag" small />
    </template>
    <form v-else class="forum-post-tag-edit" @submit.prevent="save">
      <ForumTagPicker
        v-model="draft"
        :tags="forumTags"
        :can-moderate="canModerate"
        :required="forumSettings.require_tag"
      />
      <p v-if="error" class="forum-post-tag-error" role="alert">{{ error }}</p>
      <div class="forum-post-tag-actions">
        <button type="button" class="forum-post-tag-btn" @click="editing = false">{{ t('common.cancel') }}</button>
        <button type="submit" class="forum-post-tag-btn primary" :disabled="saving" data-testid="forum-post-save-tags">{{ t('common.save') }}</button>
      </div>
    </form>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import ForumTagChip from '@/components/forum/ForumTagChip.vue'
import ForumTagPicker from '@/components/forum/ForumTagPicker.vue'
import { forumErrorCode, forumService } from '@/services/ForumService'
import { useForumStore } from '@/stores/useForum'
import { useThreadsStore } from '@/stores/useThreads'

// A forum post's tags under its title, and their editor (set_forum_post_tags).
const props = defineProps<{
  post: { id: string; channel_id?: string; applied_tags?: string[] } | null
  canModerate: boolean
}>()

const emit = defineEmits<{ updated: [appliedTags: string[]] }>()

const { t } = useI18n()
const forumStore = useForumStore()
const threadsStore = useThreadsStore()

const channelId = computed(() => props.post?.channel_id)
const forumTags = computed(() => forumStore.tagsOf(channelId.value))
const forumSettings = computed(() => forumStore.settingsOf(channelId.value))
const postTags = computed(() => (props.post?.applied_tags ?? [])
  .map((id) => forumStore.tagById(channelId.value, id))
  .filter((tag): tag is NonNullable<typeof tag> => !!tag))

watch(channelId, (id) => {
  if (id) void forumStore.load(id)
}, { immediate: true })

const editing = ref(false)
const draft = ref<string[]>([])
const error = ref('')
const saving = ref(false)

const startEdit = () => {
  draft.value = [...(props.post?.applied_tags ?? [])]
  error.value = ''
  editing.value = true
}

const save = async () => {
  if (!props.post || saving.value) return
  saving.value = true
  error.value = ''
  try {
    const applied = await forumService.setPostTags(props.post.id, draft.value)
    threadsStore.patch(props.post.id, { applied_tags: applied })
    emit('updated', applied)
    editing.value = false
  } catch (failure) {
    const code = forumErrorCode(failure)
    error.value = code ? t(`forum.errors.${code}`) : t('forum.post.tagsFailed')
  } finally {
    saving.value = false
  }
}

defineExpose({ startEdit, hasTags: computed(() => forumTags.value.length > 0) })
</script>

<style scoped>
.forum-post-header {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--border-color);
}

.forum-post-tag-edit {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
}

.forum-post-tag-error {
  margin: 0;
  font-size: 13px;
  color: var(--text-danger);
}

.forum-post-tag-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.forum-post-tag-btn {
  padding: 6px 12px;
  border: none;
  border-radius: 6px;
  background: var(--background-tertiary);
  color: var(--text-primary);
  font: inherit;
  cursor: pointer;
}

.forum-post-tag-btn.primary {
  background: var(--harmony-primary-fill);
  color: var(--text-on-primary);
}
</style>
