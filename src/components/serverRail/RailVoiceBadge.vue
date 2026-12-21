<template>
  <div class="rail-voice-badge" data-testid="rail-voice-badge" aria-hidden="true">
    <Icon name="volume-2" :size="10" />
  </div>
</template>

<script setup lang="ts">
/**
 * Speaker in the bottom-left corner of a rail server or collapsed folder while someone is in one of
 * its voice channels (useVoiceOccupancyStore), as Discord draws it. The globe takes the bottom-right
 * corner, the mention count the top-right.
 */
import Icon from '@/components/common/Icon.vue'
</script>

<style scoped>
.rail-voice-badge {
  position: absolute;
  bottom: -2px;
  left: -2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--background-secondary);
  color: var(--status-online, #43b581);
  box-shadow: 0 0 0 2px var(--background-tertiary);
  pointer-events: none;
}
</style>
