<template>
  <div class="forum-settings" data-testid="forum-settings">
    <p v-if="loadState === 'loading'" class="forum-settings-hint" role="status">{{ t('common.loading') }}</p>
    <div v-else-if="loadState === 'failed'" class="forum-settings-load-failed">
      <p class="forum-settings-error" role="alert" data-testid="forum-settings-load-error">{{ t('forum.settings.loadFailed') }}</p>
      <button type="button" class="forum-settings-link" data-testid="forum-settings-retry" @click="loadForum">
        {{ t('common.retry') }}
      </button>
    </div>

    <section v-if="ready" class="forum-settings-group" :aria-labelledby="`${uid}-tags`">
      <h3 :id="`${uid}-tags`" class="forum-settings-title">{{ t('forum.settings.tagsTitle') }}</h3>
      <p class="forum-settings-hint">{{ t('forum.settings.tagsHint', { max: FORUM_TAG_LIMIT }) }}</p>
      <ul class="forum-settings-tags">
        <li v-for="(tag, index) in draftTags" :key="tag.key" class="forum-settings-tag" :data-testid="`forum-settings-tag-${index}`">
          <button
            :ref="(el) => { emojiButtons[tag.key] = el as HTMLElement | null }"
            type="button"
            class="forum-settings-emoji"
            :aria-label="t('forum.settings.tagEmoji', { name: tag.name || t('forum.settings.tagUnnamed') })"
            @click="openPicker(tag.key)"
          >
            <ForumEmoji v-if="tag.emoji || tag.emoji_id" :emoji="tag.emoji" :emoji-id="tag.emoji_id" />
            <Icon v-else name="smile-plus" :size="16" aria-hidden="true" />
          </button>
          <input
            v-model="tag.name"
            type="text"
            class="forum-settings-input"
            :maxlength="FORUM_TAG_NAME_MAX"
            :aria-label="t('forum.settings.tagName')"
            :placeholder="t('forum.settings.tagNamePlaceholder')"
            data-testid="forum-settings-tag-name"
          />
          <label class="forum-settings-moderated">
            <input v-model="tag.moderated" type="checkbox" data-testid="forum-settings-tag-moderated" />
            <span>{{ t('forum.tags.moderated') }}</span>
          </label>
          <div class="forum-settings-tag-actions">
            <button type="button" :disabled="index === 0" :aria-label="t('forum.settings.moveUp')" :title="t('forum.settings.moveUp')" @click="move(index, -1)">
              <Icon name="chevron-up" :size="14" aria-hidden="true" />
            </button>
            <button type="button" :disabled="index === draftTags.length - 1" :aria-label="t('forum.settings.moveDown')" :title="t('forum.settings.moveDown')" @click="move(index, 1)">
              <Icon name="chevron-down" :size="14" aria-hidden="true" />
            </button>
            <button v-if="tag.id" type="button" :aria-label="t('forum.settings.copyTagId')" :title="t('forum.settings.copyTagId')" data-testid="forum-settings-tag-copy-id" @click="copyTagId(tag.id)">
              <Icon name="copy" :size="14" aria-hidden="true" />
            </button>
            <button v-if="tag.emoji || tag.emoji_id" type="button" :aria-label="t('forum.settings.clearEmoji')" :title="t('forum.settings.clearEmoji')" @click="tag.emoji = null; tag.emoji_id = null">
              <Icon name="x-circle" :size="14" aria-hidden="true" />
            </button>
            <button type="button" class="danger" :aria-label="t('forum.settings.removeTag')" :title="t('forum.settings.removeTag')" data-testid="forum-settings-tag-remove" @click="removeTag(index)">
              <Icon name="trash-2" :size="14" aria-hidden="true" />
            </button>
          </div>
        </li>
      </ul>
      <button
        type="button"
        class="forum-settings-add"
        :disabled="draftTags.length >= FORUM_TAG_LIMIT"
        data-testid="forum-settings-add-tag"
        @click="addTag"
      >
        <Icon name="plus" :size="14" aria-hidden="true" />
        {{ t('forum.settings.addTag') }}
      </button>
      <label class="forum-settings-check">
        <input v-model="requireTag" type="checkbox" :disabled="draftTags.length === 0" data-testid="forum-settings-require-tag" />
        <span>{{ t('forum.settings.requireTag') }}</span>
      </label>
    </section>

    <section v-if="ready" class="forum-settings-group" :aria-labelledby="`${uid}-reaction`">
      <h3 :id="`${uid}-reaction`" class="forum-settings-title">{{ t('forum.settings.reactionTitle') }}</h3>
      <p class="forum-settings-hint">{{ t('forum.settings.reactionHint') }}</p>
      <div class="forum-settings-row">
        <button
          ref="reactionButton"
          type="button"
          class="forum-settings-emoji large"
          :aria-label="t('forum.settings.reactionPick')"
          data-testid="forum-settings-reaction"
          @click="openPicker('reaction')"
        >
          <ForumEmoji v-if="reaction.emoji || reaction.emoji_id" :emoji="reaction.emoji" :emoji-id="reaction.emoji_id" />
          <Icon v-else name="smile-plus" :size="18" aria-hidden="true" />
        </button>
        <button v-if="reaction.emoji || reaction.emoji_id" type="button" class="forum-settings-link" @click="reaction = { emoji: null, emoji_id: null }">
          {{ t('forum.settings.reactionNone') }}
        </button>
      </div>
    </section>

    <section v-if="ready" class="forum-settings-group">
      <fieldset class="forum-settings-fieldset">
        <legend class="forum-settings-title">{{ t('forum.settings.sortTitle') }}</legend>
        <label class="forum-settings-check"><input v-model="defaultSort" type="radio" value="activity" /> <span>{{ t('forum.sort.activity') }}</span></label>
        <label class="forum-settings-check"><input v-model="defaultSort" type="radio" value="creation" /> <span>{{ t('forum.sort.creation') }}</span></label>
      </fieldset>
      <fieldset class="forum-settings-fieldset">
        <legend class="forum-settings-title">{{ t('forum.settings.layoutTitle') }}</legend>
        <label class="forum-settings-check"><input v-model="defaultLayout" type="radio" value="list" /> <span>{{ t('forum.layout.list') }}</span></label>
        <label class="forum-settings-check"><input v-model="defaultLayout" type="radio" value="gallery" /> <span>{{ t('forum.layout.gallery') }}</span></label>
      </fieldset>
    </section>

    <p v-if="error" class="forum-settings-error" role="alert" data-testid="forum-settings-error">{{ error }}</p>
    <div v-if="ready" class="forum-settings-actions">
      <button
        type="button"
        class="forum-settings-save"
        :aria-disabled="!dirty || saving ? 'true' : undefined"
        data-testid="forum-settings-save"
        @click="save"
      >
        {{ saving ? t('channel.edit.saving') : t('forum.settings.save') }}
      </button>
    </div>

    <EmojiPopup
      v-if="pickerFor"
      :trigger-element="pickerTrigger || undefined"
      position="below"
      :is-reaction="true"
      :channel-id="channelId"
      server-emoji-only
      :close-emoji-list="() => (pickerFor = null)"
      @send-emoji="onPicked"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useToast } from 'vue-toastification'
import Icon from '@/components/common/Icon.vue'
import EmojiPopup from '@/components/EmojiPopup.vue'
import ForumEmoji from '@/components/forum/ForumEmoji.vue'
import {
  FORUM_TAG_LIMIT,
  FORUM_TAG_NAME_MAX,
  forumErrorCode,
  forumService,
  type ForumLayout,
  type ForumSort,
} from '@/services/ForumService'
import { useForumStore } from '@/stores/useForum'
import { uid as makeUid } from '@/utils/a11y/focus'
import { debug } from '@/utils/debug'
import type { Emoji } from '@/types'

const props = defineProps<{ channelId: string }>()

const { t } = useI18n()
const toast = useToast()
const forumStore = useForumStore()
const uid = makeUid('forum-settings')

interface DraftTag {
  key: string
  id?: string
  name: string
  emoji: string | null
  emoji_id: string | null
  moderated: boolean
}

let keySeq = 0
// Nothing is shown or saved until the forum's settings and tags are read.
const loadState = ref<'loading' | 'ready' | 'failed'>('loading')
const ready = computed(() => loadState.value === 'ready')
const draftTags = ref<DraftTag[]>([])
// Ids of the tags deleted in this form. save_forum_tags deletes these and no other tag.
const removedIds = ref<string[]>([])
const requireTag = ref(false)
const defaultSort = ref<ForumSort>('activity')
const defaultLayout = ref<ForumLayout>('list')
const reaction = ref<{ emoji: string | null; emoji_id: string | null }>({ emoji: null, emoji_id: null })
const saving = ref(false)
const error = ref('')
const saved = ref('')
const pickerFor = ref<string | null>(null)
const reactionButton = ref<HTMLElement | null>(null)
const emojiButtons = reactive<Record<string, HTMLElement | null>>({})

const snapshot = () => JSON.stringify({
  tags: draftTags.value.map(({ key: _key, ...tag }) => ({ ...tag, name: tag.name.trim() })),
  requireTag: requireTag.value,
  defaultSort: defaultSort.value,
  defaultLayout: defaultLayout.value,
  reaction: reaction.value,
})
const dirty = computed(() => ready.value && snapshot() !== saved.value)

const reset = () => {
  const settings = forumStore.settingsOf(props.channelId)
  draftTags.value = forumStore.tagsOf(props.channelId).map((tag) => ({
    key: `t${++keySeq}`,
    id: tag.id,
    name: tag.name,
    emoji: tag.emoji,
    emoji_id: tag.emoji_id,
    moderated: tag.moderated,
  }))
  removedIds.value = []
  requireTag.value = settings.require_tag
  defaultSort.value = settings.default_sort
  defaultLayout.value = settings.default_layout
  reaction.value = { emoji: settings.default_reaction_emoji, emoji_id: settings.default_reaction_emoji_id }
  saved.value = snapshot()
}

const loadForum = async () => {
  const id = props.channelId
  loadState.value = 'loading'
  const read = await forumStore.load(id, true)
  if (id !== props.channelId) return
  if (read) reset()
  loadState.value = read ? 'ready' : 'failed'
}

watch(() => props.channelId, loadForum, { immediate: true })

watch(() => draftTags.value.length, (count) => {
  if (count === 0) requireTag.value = false
})

const pickerTrigger = computed(() =>
  pickerFor.value === 'reaction' ? reactionButton.value : (pickerFor.value ? emojiButtons[pickerFor.value] : null))

const openPicker = (target: string) => {
  pickerFor.value = pickerFor.value === target ? null : target
}

// A unicode pick carries the character as its id and no URL; a server emoji its uuid and URL.
// save_forum_tags and update_forum_settings refuse the emoji of any other server
// (FORUM_EMOJI_UNKNOWN), so the picker lists none.
const onPicked = (emoji: Emoji) => {
  const custom = !!emoji.url
  const value = { emoji: custom ? null : (emoji.content || emoji.id), emoji_id: custom ? emoji.id : null }
  if (pickerFor.value === 'reaction') {
    reaction.value = value
  } else {
    const tag = draftTags.value.find((x) => x.key === pickerFor.value)
    if (tag) Object.assign(tag, value)
  }
  pickerFor.value = null
}

// Webhooks and bots name tags by id (applied_tags).
const copyTagId = async (id: string) => {
  try {
    await navigator.clipboard.writeText(id)
    toast.success(t('forum.settings.tagIdCopied'))
  } catch (failure) {
    debug.error('Failed to copy a tag ID:', failure)
    toast.error(t('forum.settings.tagIdCopyFailed'))
  }
}

const addTag = () => {
  if (draftTags.value.length >= FORUM_TAG_LIMIT) return
  draftTags.value.push({ key: `t${++keySeq}`, name: '', emoji: null, emoji_id: null, moderated: false })
}

const removeTag = (index: number) => {
  const [tag] = draftTags.value.splice(index, 1)
  if (tag?.id) removedIds.value.push(tag.id)
}

const move = (index: number, by: number) => {
  const target = index + by
  if (target < 0 || target >= draftTags.value.length) return
  const list = [...draftTags.value]
  const [item] = list.splice(index, 1)
  list.splice(target, 0, item)
  draftTags.value = list
}

const save = async () => {
  if (!ready.value || !dirty.value || saving.value) return
  error.value = ''
  if (draftTags.value.some((tag) => !tag.name.trim())) {
    error.value = t('forum.errors.FORUM_TAG_NAME')
    return
  }
  saving.value = true
  try {
    const tags = await forumService.saveTags(props.channelId, draftTags.value.map((tag) => ({
      id: tag.id,
      name: tag.name.trim(),
      emoji: tag.emoji,
      emoji_id: tag.emoji_id,
      moderated: tag.moderated,
    })), removedIds.value)
    forumStore.setTags(props.channelId, tags)
    // The tags are stored: a save again after the settings below fail changes them. save_forum_tags
    // gives the listed tags positions 0..n-1 in list order.
    draftTags.value.forEach((tag, index) => {
      tag.id = tags.find((stored) => stored.position === index)?.id ?? tag.id
    })
    removedIds.value = []
    const settings = await forumService.updateSettings(props.channelId, {
      default_sort: defaultSort.value,
      default_layout: defaultLayout.value,
      require_tag: requireTag.value && tags.length > 0,
      default_reaction_emoji: reaction.value.emoji,
      default_reaction_emoji_id: reaction.value.emoji_id,
    })
    forumStore.setSettings(settings)
    reset()
    toast.success(t('forum.settings.saved'))
  } catch (failure) {
    debug.error('Failed to save forum settings:', failure)
    const code = forumErrorCode(failure)
    error.value = code ? t(`forum.errors.${code}`) : t('forum.settings.failed')
  } finally {
    saving.value = false
  }
}

defineExpose({ dirty })
</script>

<style scoped>
.forum-settings {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.forum-settings-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.forum-settings-title {
  margin: 0;
  padding: 0;
  font-size: 12px;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--text-secondary);
}

.forum-settings-hint {
  margin: 0;
  font-size: 13px;
  color: var(--text-muted);
}

.forum-settings-tags {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.forum-settings-tag {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.forum-settings-emoji {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--background-secondary);
  color: var(--text-secondary);
  font-size: 18px;
  cursor: pointer;
}

.forum-settings-emoji.large {
  width: 42px;
  height: 42px;
  font-size: 22px;
}

.forum-settings-input {
  flex: 1 1 140px;
  min-width: 0;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--background-primary);
  color: var(--text-primary);
  font: inherit;
}

.forum-settings-moderated,
.forum-settings-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--text-primary);
}

.forum-settings-tag-actions {
  display: inline-flex;
  gap: 2px;
}

.forum-settings-tag-actions button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: 4px;
  background: none;
  color: var(--text-secondary);
  cursor: pointer;
}

.forum-settings-tag-actions button:hover:not(:disabled) {
  background: var(--background-modifier-hover);
}

.forum-settings-tag-actions button:disabled {
  opacity: 0.4;
  cursor: default;
}

.forum-settings-tag-actions .danger {
  color: var(--text-danger);
}

.forum-settings-add,
.forum-settings-link {
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: none;
  color: var(--text-link);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  padding: 4px 0;
}

.forum-settings-add:disabled {
  opacity: 0.5;
  cursor: default;
}

.forum-settings-row,
.forum-settings-load-failed {
  display: flex;
  align-items: center;
  gap: 12px;
}

.forum-settings-load-failed .forum-settings-link {
  align-self: center;
}

.forum-settings-fieldset {
  border: none;
  margin: 0 0 8px;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.forum-settings-error {
  margin: 0;
  color: var(--text-danger);
  font-size: 13px;
}

.forum-settings-actions {
  display: flex;
  justify-content: flex-end;
}

.forum-settings-save {
  padding: 8px 16px;
  border: none;
  border-radius: 6px;
  background: var(--harmony-primary-fill);
  color: var(--text-on-primary);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}

.forum-settings-save[aria-disabled='true'] {
  opacity: 0.6;
  cursor: default;
}
</style>
