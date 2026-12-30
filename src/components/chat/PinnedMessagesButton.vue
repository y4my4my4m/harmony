<template>
  <button
    type="button"
    class="action-btn pinned-btn"
    :class="{ 'has-pins': count > 0 }"
    :title="label"
    :aria-label="label"
    aria-haspopup="dialog"
    data-testid="pinned-messages-button"
  >
    <Icon name="pin" :size="16" aria-hidden="true" />
    <span v-if="count > 0" class="pinned-count" aria-hidden="true">{{ count }}</span>
  </button>
</template>

<script setup lang="ts">
// The pins button of a chat header. The header styles .action-btn and hides .pinned-btn on
// phones, where its menu holds the entry.
import { computed } from 'vue'
import Icon from '@/components/common/Icon.vue'
import { useT } from '@/composables/useT'

const props = defineProps<{ count: number }>()

const { t } = useT()
const label = computed(() =>
  props.count > 0 ? t('chatNav.header.pinnedCount', { count: props.count }, props.count) : t('message.pinned'))
</script>

<style scoped>
.pinned-btn {
  position: relative;
}

.pinned-btn.has-pins {
  color: var(--text-link);
}

.pinned-count {
  position: absolute;
  top: -4px;
  right: -4px;
  background: var(--harmony-primary-fill);
  color: var(--text-on-primary);
  font-size: 10px;
  font-weight: 600;
  padding: 2px 5px;
  border-radius: var(--radius-full);
  min-width: 16px;
  text-align: center;
  line-height: 1.2;
}
</style>
