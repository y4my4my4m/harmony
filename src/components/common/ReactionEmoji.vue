<template>
  <!-- Purged emoji: the image is gone, its :name: stays -->
  <Icon
    v-if="emoji?.removed"
    name="image-off"
    class="reaction-emoji-broken"
    data-testid="reaction-emoji-removed"
    role="img"
    :aria-label="emoji.content || emoji.name"
    :title="emoji.content || emoji.name"
  />
  <!-- Custom server emoji with URL (priority) -->
  <template v-else-if="emoji?.url && !emoji.is_native">
    <Icon
      v-if="brokenUrl === emoji.url"
      name="image-off"
      class="reaction-emoji-broken"
      :title="emoji.name || 'Broken emoji'"
    />
    <img
      v-else
      :src="getEmojiUrl(emoji.url, 32)"
      :alt="customEmojiLabel(emoji.name) || 'emoji'"
      class="reaction-emoji"
      @error="onError"
    />
  </template>
  <!-- Resolved emoji (native unicode or pack SVG) -->
  <template v-else-if="resolved">
    <img
      v-if="resolved.display.type === 'svg'"
      :src="resolved.display.content"
      :alt="humanizeEmojiName(resolved.shortcode) || 'emoji'"
      class="reaction-emoji"
    />
    <span v-else class="native-emoji" aria-hidden="true">{{ resolved.display.content }}</span>
  </template>
  <!-- Fallback for missing emoji -->
  <span v-else class="missing-emoji" aria-hidden="true" :title="`Emoji: ${emoji?.name || emojiId}`">?</span>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import Icon from '@/components/common/Icon.vue'
import { useUnifiedEmoji } from '@/services/unifiedEmojiService'
import { customEmojiLabel, humanizeEmojiName } from '@/utils/a11y/emojiNames'
import { reactionEmojiIdentifier } from '@/utils/a11y/reactionLabels'
import { debug } from '@/utils/debug'
import { getEmojiUrl } from '@/utils/emojiUtils'
import type { Emoji, ReactionGroup } from '@/types'

// The image or character of a reaction on a message. --reaction-emoji-size sets its height, 20px
// without it. Takes the group's emoji, not the group: syncOptimisticToReal writes a group in place
// and replaces its emoji.
const props = defineProps<{
  emoji: (Emoji & { is_native?: boolean }) | undefined
  /** ReactionGroup.emoji_id. */
  emojiId?: string | null
}>()

const { resolveEmoji } = useUnifiedEmoji()

/** Unicode and shortcodes, in the selected pack. */
const resolved = computed(() => {
  const identifier = reactionEmojiIdentifier({ emoji: props.emoji, emoji_id: props.emojiId ?? null } as ReactionGroup)
  if (!identifier) return null
  try {
    return resolveEmoji(identifier)
  } catch {
    return null
  }
})

const brokenUrl = ref('')
const onError = () => {
  debug.warn('Failed to load emoji:', props.emoji)
  brokenUrl.value = props.emoji?.url ?? ''
}
</script>

<style scoped>
.reaction-emoji {
  max-width: 80px;
  height: var(--reaction-emoji-size, 20px);
  margin: 2px 0;
  object-fit: contain;
  flex-shrink: 0;
}

.native-emoji {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: var(--reaction-emoji-size, 20px);
  margin: 2px 0;
  font-size: var(--reaction-emoji-size, 20px);
  line-height: var(--reaction-emoji-size, 20px);
  flex-shrink: 0;
}

.reaction-emoji-broken {
  width: var(--reaction-emoji-size, 20px);
  height: var(--reaction-emoji-size, 20px);
  margin: 2px 0;
  color: var(--text-muted);
  opacity: 0.5;
  flex-shrink: 0;
}

.missing-emoji {
  width: var(--reaction-emoji-size, 20px);
  height: var(--reaction-emoji-size, 20px);
  margin: 2px 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: var(--background-quinary);
  border-radius: 3px;
  font-size: 10px;
  color: var(--text-muted);
  flex-shrink: 0;
}
</style>
