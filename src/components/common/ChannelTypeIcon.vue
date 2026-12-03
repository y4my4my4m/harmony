<template>
  <Icon :name="name" :size="size" aria-hidden="true" />
</template>

<script setup lang="ts">
import { computed } from 'vue'
import Icon from '@/components/common/Icon.vue'
import { VOICE_CHANNEL_TYPE } from '@/utils/channelName'
import { FORUM_CHANNEL_TYPE } from '@/utils/forumChannel'

// A channel's type as an icon: # text, speaker voice, speech bubbles forum.
const props = withDefaults(defineProps<{ type?: number | string | null; size?: number }>(), { size: 16 })

const name = computed(() => {
  const type = Number(props.type)
  if (type === VOICE_CHANNEL_TYPE) return 'volume-2'
  if (type === FORUM_CHANNEL_TYPE) return 'forum'
  return 'hash'
})
</script>
