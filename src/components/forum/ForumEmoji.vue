<template>
  <img
    v-if="custom?.url"
    class="forum-emoji custom"
    :src="getEmojiUrl(custom.url, 32)"
    :alt="label"
    draggable="false"
  />
  <span v-else-if="emoji" class="forum-emoji unicode" aria-hidden="true"><TwemojiText :text="emoji" /></span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import TwemojiText from '@/components/common/TwemojiText.vue'
import { useEmojiCacheStore } from '@/stores/useEmojiCache'
import { getEmojiUrl } from '@/utils/emojiUtils'
import { customEmojiLabel } from '@/utils/a11y/emojiNames'

// A forum tag's or default reaction's emoji: unicode in the selected pack, or a server emoji.
const props = defineProps<{ emoji?: string | null; emojiId?: string | null }>()

const emojiCache = useEmojiCacheStore()
const custom = computed(() => (props.emojiId ? emojiCache.getEmojiById(props.emojiId) : null))
const label = computed(() => customEmojiLabel(custom.value?.name) || '')
</script>

<style scoped>
.forum-emoji {
  display: inline-flex;
  align-items: center;
  line-height: 1;
}

.forum-emoji.custom {
  width: 1.1em;
  height: 1.1em;
  object-fit: contain;
}

.forum-emoji.unicode :deep(.inline-emoji) {
  margin: 0;
}
</style>
