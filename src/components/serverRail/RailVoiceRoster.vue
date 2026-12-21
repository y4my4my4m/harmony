<template>
  <div v-if="channels.length" class="rail-voice-roster" data-testid="rail-voice-roster">
    <div v-for="channel in channels" :key="channel.channelId" class="roster-channel">
      <div class="roster-channel-name">
        <Icon name="volume-2" :size="12" />
        <span>{{ channel.name }}</span>
      </div>
      <div v-for="userId in channel.userIds.slice(0, MAX_SHOWN)" :key="userId" class="roster-person">
        <Avatar :src="getUser(userId).value?.avatarUrl ?? null" size="mini" />
        <DisplayName :user-id="userId" :server-id="serverId" colored truncate />
      </div>
      <div v-if="channel.userIds.length > MAX_SHOWN" class="roster-more">
        +{{ channel.userIds.length - MAX_SHOWN }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * Who is in which voice channel of a server, under its name in the rail's hover tooltip, as Discord
 * shows it. Channels the user cannot view are not listed (voice_channel_participants' select policy).
 */
import { ref, watch } from 'vue'
import Icon from '@/components/common/Icon.vue'
import Avatar from '@/components/common/Avatar.vue'
import DisplayName from '@/components/DisplayName.vue'
import { useUserData } from '@/composables/useUserData'
import { userDataService } from '@/services/userDataService'
import { useVoiceOccupancyStore, type VoiceRosterChannel } from '@/stores/useVoiceOccupancy'

const MAX_SHOWN = 5

const props = defineProps<{ serverId: string }>()

const voiceOccupancy = useVoiceOccupancyStore()
const { getUser } = useUserData()
const channels = ref<VoiceRosterChannel[]>([])

watch(() => props.serverId, async (serverId) => {
  const roster = await voiceOccupancy.rosterOf(serverId)
  if (serverId !== props.serverId) return
  await userDataService.ensureUsersLoaded(roster.flatMap((c) => c.userIds.slice(0, MAX_SHOWN)))
  if (serverId === props.serverId) channels.value = roster
}, { immediate: true })
</script>

<style scoped>
.rail-voice-roster {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid color-mix(in srgb, var(--tooltip-text, currentColor) 18%, transparent);
  min-width: 160px;
  max-width: 240px;
}

.roster-channel {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.roster-channel-name {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  font-weight: 600;
  color: var(--tooltip-text, var(--text-secondary));
  opacity: 0.8;
}

.roster-channel-name span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.roster-person {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-left: 16px;
  font-size: 13px;
  min-width: 0;
  color: var(--tooltip-text, var(--text-primary));
}

.roster-more {
  padding-left: 16px;
  font-size: 12px;
  color: var(--tooltip-text, var(--text-muted));
  opacity: 0.7;
}
</style>
