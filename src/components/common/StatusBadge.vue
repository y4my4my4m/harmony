<template>
  <span
    :class="['status-badge', `status-${status}`, { 'status-phone': phone }]"
    :data-testid="phone ? 'avatar-status-phone' : undefined"
    v-bind="labelAttrs"
  >
    <svg v-if="phone" viewBox="0 0 24 24" fill="currentColor" class="status-phone-icon" aria-hidden="true">
      <path d="M15.5 1h-8C6.12 1 5 2.12 5 3.5v17C5 21.88 6.12 23 7.5 23h8c1.38 0 2.5-1.12 2.5-2.5v-17C18 2.12 16.88 1 15.5 1zm-4 21c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5zm4.5-4H7V4h9v14z"/>
    </svg>
  </span>
</template>

<script setup lang="ts">
/**
 * The presence mark beside a picture: the status dot, or a phone in its place while the user is
 * online from phones only (published_mobile, 20261205200001), as Discord draws it. Away, busy and
 * offline keep their dot. Size, ring and position belong to the parent, through status-phone.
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
