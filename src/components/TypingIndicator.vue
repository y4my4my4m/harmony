<template>
  <div v-if="typingUsers.length > 0" class="typing-indicator">
    <div class="typing-dots" aria-hidden="true">
      <span></span>
      <span></span>
      <span></span>
    </div>
    <span class="typing-text">
      <!-- Single user: name appears once via DisplayName, then static suffix -->
      <template v-if="typingUsers.length === 1">
        <span class="typing-username">
          <DisplayName :user-id="typingUsers[0].user_id" />
        </span>
        <span class="typing-suffix">{{ t('message.typing.single') }}</span>
      </template>
      <!-- Two users: first name via DisplayName, second in i18n (no duplicate first name) -->
      <template v-else-if="typingUsers.length === 2">
        <span class="typing-username">
          <DisplayName :user-id="typingUsers[0].user_id" />
        </span>
        <i18n-t keypath="message.typing.two" scope="global" tag="span" class="typing-suffix">
          <template #name2><DisplayName :user-id="typingUsers[1].user_id" /></template>
        </i18n-t>
      </template>
      <!-- Three users: first name via DisplayName, rest in i18n -->
      <template v-else-if="typingUsers.length === 3">
        <span class="typing-username">
          <DisplayName :user-id="typingUsers[0].user_id" />
        </span>
        <i18n-t keypath="message.typing.three" scope="global" tag="span" class="typing-suffix">
          <template #name2><DisplayName :user-id="typingUsers[1].user_id" /></template>
          <template #name3><DisplayName :user-id="typingUsers[2].user_id" /></template>
        </i18n-t>
      </template>
      <!-- Many users (4+): "Many users are typing..." -->
      <template v-else>
        <span class="typing-suffix">{{ t('message.typing.many') }}</span>
      </template>
    </span>
  </div>
</template>

<script setup lang="ts">
import { computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { TypingUser } from '@/services/TypingIndicatorService'
import { useUserData } from '@/composables/useUserData'
import { announce } from '@/composables/useAnnouncer'
import DisplayName from '@/components/DisplayName.vue'

interface Props {
  typingUsers: TypingUser[]
}

const props = defineProps<Props>()

const { t } = useI18n()
const { getUserDisplayName } = useUserData()

// Typing is a verbose announcement: spoken only with "Screen reader support"
// on, the latest state replacing a pending one.
const spokenTyping = computed(() => {
  const users = props.typingUsers
  const name = (index: number) => getUserDisplayName(users[index].user_id).value
  if (users.length === 0) return ''
  if (users.length === 1) return `${name(0)}${t('message.typing.single')}`
  if (users.length === 2) return `${name(0)}${t('message.typing.two', { name2: name(1) })}`
  if (users.length === 3) return `${name(0)}${t('message.typing.three', { name2: name(1), name3: name(2) })}`
  return t('message.typing.many')
})

watch(spokenTyping, (text) => {
  if (text) announce(text, { verbose: true, key: 'typing', dedupeMs: 5000 })
})
</script>

<style scoped>
.typing-indicator {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0;
  min-height: 20px;
  font-size: 13px;
  line-height: 1.375;
}

.typing-dots {
  display: flex;
  gap: 3px;
  align-items: center;
  padding-top: 2px;
  flex-shrink: 0;
}

.typing-dots span {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background-color: var(--text-muted);
  opacity: 0.6;
}

@media (prefers-reduced-motion: no-preference) {
  .typing-dots span {
    animation: typing-dot 1.4s infinite ease-in-out;
  }

  .typing-dots span:nth-child(2) {
    animation-delay: 0.2s;
  }

  .typing-dots span:nth-child(3) {
    animation-delay: 0.4s;
  }
}

@keyframes typing-dot {
  0%, 60%, 100% {
    transform: translateY(0);
    opacity: 0.4;
  }
  30% {
    transform: translateY(-3px);
    opacity: 0.8;
  }
}

.typing-text {
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.typing-username {
  font-weight: 600;
}

.typing-suffix {
  font-weight: 400;
}
</style>
