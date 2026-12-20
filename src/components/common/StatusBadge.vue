<template>
  <span
    :class="['status-badge', `status-${status}`, { 'status-phone': phone }]"
    :data-testid="phone ? 'avatar-status-phone' : undefined"
    v-bind="labelAttrs"
  >
    <!-- 2:3 body; the screen and the home button are holes. -->
    <svg v-if="phone" viewBox="0 0 10 15" fill="currentColor" fill-rule="evenodd" class="status-phone-icon" aria-hidden="true">
      <path d="M2 0h6a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2V2a2 2 0 0 1 2-2zM1.6 2v8.4h6.8V2zM5 11.6a1 1 0 1 0 0 2a1 1 0 1 0 0-2z"/>
    </svg>
  </span>
</template>

<script setup lang="ts">
/**
 * The presence mark beside a picture: the status dot, or a phone in its place while the user is
 * online from phones only (published_mobile, 20261205200001), as Discord draws it. Away, busy and
 * offline keep their dot. Size, ring and position belong to the parent, through status-phone;
 * Avatar cuts the ring out of the picture (avatar--phone).
 */
import { computed } from 'vue'
import { useT } from '@/composables/useT'

export type PresenceMark = 'online' | 'away' | 'busy' | 'offline' | 'invisible'

const props = withDefaults(defineProps<{
  status: PresenceMark
  isMobile?: boolean
  /** Named for screen readers; otherwise hidden beside the name it accompanies. */
  label?: boolean
}>(), { isMobile: false, label: false })

const { t } = useT()

const KEYS: Record<PresenceMark, string> = {
  online: 'user.online',
  away: 'user.away',
  busy: 'user.dnd',
  offline: 'user.offline',
  invisible: 'user.invisible',
}

const phone = computed(() => props.isMobile && props.status === 'online')
const labelAttrs = computed(() =>
  props.label
    ? { role: 'img', 'aria-label': t(phone.value ? 'user.onlineMobile' : (KEYS[props.status] ?? 'user.offline')) }
    : { 'aria-hidden': 'true' as const },
)
</script>

<style scoped>
.status-phone-icon {
  display: block;
  width: 100%;
  height: 100%;
  color: var(--status-online, #43b581);
}
</style>
