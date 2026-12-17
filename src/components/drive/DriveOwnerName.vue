<!-- A file owner's display name with the custom emoji drive_owner_json sends: renders for a
     viewer without an account, whose emoji cache is empty. A remote owner's name draws those
     alone, never this instance's custom emoji. -->
<template>
  <DisplayName :parts="parts" :fallback="owner.display_name || owner.username" />
</template>

<script setup lang="ts">
import { computed } from 'vue'
import DisplayName from '@/components/DisplayName.vue'
import { userDataService } from '@/services/userDataService'
import type { DriveCardOwner } from '@/services/drive/driveService'

const props = defineProps<{ owner: DriveCardOwner }>()

const parts = computed(() => {
  const name = props.owner.display_name || props.owner.username
  const pinned = (props.owner.emojis ?? []).map((e) => ({ id: e.name, name: e.name, url: e.url }))
  return props.owner.is_local === false
    ? userDataService.resolveDisplayNameParts(name, pinned, { customEmoji: false })
    : userDataService.resolveDisplayNameParts(name, pinned)
})
</script>
