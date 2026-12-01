<template>
  <section class="bot-card" :class="{ compact: card.blocks.length === 0 && !card.text }" role="group" :aria-label="label" data-testid="bot-card">
    <header v-if="card.media || card.eyebrow || card.title || card.aside" class="card-head">
      <div v-if="card.media" class="card-media" :class="`kind-${card.media.kind}`">
        <template v-if="card.media.kind === 'user'">
          <svg v-if="card.media.ring !== undefined" class="media-ring" viewBox="0 0 72 72" aria-hidden="true">
            <circle class="ring-track" cx="36" cy="36" :r="RING_RADIUS" />
            <circle
              v-if="card.media.ring > 0"
              class="ring-value"
              cx="36"
              cy="36"
              :r="RING_RADIUS"
              :stroke-dasharray="`${card.media.ring * RING_LENGTH} ${RING_LENGTH}`"
            />
          </svg>
          <button
            type="button"
            class="media-avatar"
            :class="{ ringed: card.media.ring !== undefined }"
            :aria-label="t('cards.openProfile', { name: userName(card.media.user, card.title) })"
            @click="$emit('show-user-profile', card.media.user, $event)"
          >
            <Avatar :src="getUserAvatarUrl(card.media.user).value" size="lg" />
          </button>
          <span v-if="card.media.badge" class="media-badge">{{ card.media.badge }}</span>
        </template>
        <ServerIcon v-else-if="card.media.kind === 'server'" :src="server.icon" :name="server.name" :show-title="false" size="lg" />
        <span v-else class="media-emoji" aria-hidden="true"><TwemojiText :text="card.media.emoji" /></span>
      </div>

      <div class="card-heading">
        <span v-if="card.eyebrow" class="card-eyebrow"><TwemojiText :text="card.eyebrow" /></span>
        <h4 v-if="card.title" class="card-title"><TwemojiText :text="card.title" /></h4>
      </div>

      <div v-if="card.aside" class="card-aside">
        <span class="aside-value">{{ card.aside.value }}</span>
        <span v-if="card.aside.label" class="aside-label">{{ card.aside.label }}</span>
      </div>
    </header>

    <!-- eslint-disable-next-line vue/no-v-html -->
    <div v-if="card.text" class="card-text" v-html="markdown(card.text)"></div>

    <template v-for="(block, i) in card.blocks" :key="i">
      <!-- eslint-disable-next-line vue/no-v-html -->
      <div v-if="block.kind === 'text'" class="card-text" v-html="markdown(block.text)"></div>

      <div v-else-if="block.kind === 'progress'" class="card-progress">
        <div
          class="progress-track"
          role="progressbar"
          :aria-valuenow="Math.floor(block.value * 100)"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-valuetext="[block.start, block.end].filter(Boolean).join(', ') || undefined"
          :aria-label="label"
        >
          <div class="progress-fill" :class="{ empty: block.value === 0 }" :style="{ width: `${block.value * 100}%` }"></div>
        </div>
        <div v-if="block.start || block.end" class="progress-ends" aria-hidden="true">
          <span>{{ block.start }}</span>
          <span>{{ block.end }}</span>
        </div>
      </div>

      <dl v-else-if="block.kind === 'stats'" class="card-stats">
        <div v-for="(item, k) in block.items" :key="k" class="stat">
          <dt>{{ item.label }}</dt>
          <dd>{{ item.value }}</dd>
        </div>
      </dl>

      <dl v-else-if="block.kind === 'fields'" class="card-fields">
        <template v-for="(item, k) in block.items" :key="k">
          <dt>{{ item.label }}</dt>
          <dd>
            <button v-if="item.user" type="button" class="name-link" @click="$emit('show-user-profile', item.user, $event)">
              <DisplayName :user-id="item.user" :fallback="item.value" />
            </button>
            <TwemojiText v-else :text="item.value ?? ''" />
          </dd>
        </template>
      </dl>

      <ol v-else-if="block.kind === 'ranking'" class="card-ranking">
        <li
          v-for="(item, k) in block.items"
          :key="k"
          class="rank-row"
          :class="[podium(item.rank), { 'is-you': isViewer(item.user) }]"
          data-testid="bot-card-rank-row"
        >
          <span v-if="item.progress" class="rank-fill" :style="{ width: `${item.progress * 100}%` }" aria-hidden="true"></span>
          <span class="rank-number">{{ item.rank }}</span>
          <Avatar v-if="item.user" :src="getUserAvatarUrl(item.user).value" size="sm" class="rank-avatar" />
          <span class="rank-who">
            <button v-if="item.user" type="button" class="name-link rank-name" @click="$emit('show-user-profile', item.user, $event)">
              <DisplayName :user-id="item.user" :fallback="item.name" truncate />
            </button>
            <span v-else class="rank-name"><TwemojiText :text="item.name ?? ''" /></span>
            <span v-if="isViewer(item.user)" class="rank-you">{{ t('cards.you') }}</span>
          </span>
          <span v-if="item.note" class="rank-note">{{ item.note }}</span>
          <span v-if="item.value" class="rank-value">{{ item.value }}</span>
        </li>
      </ol>

      <div v-else-if="block.kind === 'commands'" class="card-commands">
        <h5 v-if="block.title" class="block-title">{{ block.title }}</h5>
        <dl>
          <template v-for="(item, k) in block.items" :key="k">
            <dt><code>{{ item.name }}</code></dt>
            <dd>{{ item.text }}</dd>
          </template>
        </dl>
      </div>

      <div v-else-if="block.kind === 'chips'" class="card-chips">
        <span v-if="block.title" class="chips-title">{{ block.title }}</span>
        <span v-for="(item, k) in block.items" :key="k" class="chip">
          <span class="chip-dot" :style="item.color ? { background: item.color } : undefined" aria-hidden="true"></span>
          <TwemojiText :text="item.text ?? ''" />
        </span>
      </div>
    </template>

    <footer v-if="card.footer" class="card-foot"><TwemojiText :text="card.footer" /></footer>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import Avatar from '@/components/common/Avatar.vue'
import ServerIcon from '@/components/common/ServerIcon.vue'
import TwemojiText from '@/components/common/TwemojiText.vue'
import DisplayName from '@/components/DisplayName.vue'
import { useUserData } from '@/composables/useUserData'
import { useServerChannelStore } from '@/stores/useServerChannel'
import { useProfileStore } from '@/stores/useProfile'
import { renderMarkdownToHTML } from '@/utils/markdownRenderer'
import type { CardContent } from '@/types/chat'

const props = defineProps<{ card: CardContent }>()
defineEmits<{ 'show-user-profile': [userId: string, event: MouseEvent] }>()

// The ring's box is 72 units; the 64 px avatar sits inside a 3 unit stroke.
const RING_RADIUS = 34
const RING_LENGTH = 2 * Math.PI * RING_RADIUS

const { t } = useI18n()
const { getUserAvatarUrl, getUserDisplayName } = useUserData()
const serverChannelStore = useServerChannelStore()
const profileStore = useProfileStore()

const server = computed(() => serverChannelStore.currentServer ?? {})
const label = computed(() => [props.card.eyebrow, props.card.title].filter(Boolean).join(', ') || t('cards.card'))

const isViewer = (userId: string | undefined): boolean => !!userId && userId === profileStore.profile?.id
const podium = (rank: number | undefined): string | null => (rank && rank <= 3 ? `podium-${rank}` : null)
const userName = (userId: string, fallback: string | undefined): string => getUserDisplayName(userId).value || fallback || ''

const markdown = (text: string): string => renderMarkdownToHTML(text, { allowImages: false, allowVideos: false })
</script>

<style scoped>
.bot-card {
  --card-accent: var(--harmony-primary);
  --card-tile: color-mix(in srgb, var(--text-primary) 6%, transparent);
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 12px;
  box-sizing: border-box;
  width: 100%;
  max-width: 460px;
  margin: 6px 0 4px;
  padding: 14px 16px;
  color: var(--text-primary);
  background: var(--background-secondary);
  border: 1px solid var(--border-primary);
  border-radius: var(--radius-lg);
}

.bot-card.compact {
  width: fit-content;
  min-width: min(240px, 100%);
  padding-inline-end: 24px;
}

.card-head {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.card-media {
  position: relative;
  flex: none;
  display: grid;
  place-items: center;
  width: 72px;
  height: 72px;
}

.media-emoji {
  display: grid;
  place-items: center;
  width: 48px;
  height: 48px;
  font-size: 30px;
  line-height: 1;
  border-radius: var(--radius-md);
  background: var(--card-tile);
}

.kind-emoji,
.kind-server {
  width: auto;
  height: auto;
}

.media-ring {
  position: absolute;
  inset: 0;
  transform: rotate(-90deg);
}

.media-ring circle {
  fill: none;
  stroke-width: 3;
}

.ring-track {
  stroke: color-mix(in srgb, var(--text-primary) 14%, transparent);
}

.ring-value {
  stroke: var(--card-accent);
  stroke-linecap: round;
}

.media-avatar {
  display: block;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: none;
  cursor: pointer;
  transform: scale(0.94);
}

/* Skins with square avatars: the ring is round. */
.media-avatar.ringed {
  overflow: hidden;
}

.media-badge {
  position: absolute;
  bottom: -4px;
  left: 50%;
  min-width: 26px;
  padding: 1px 8px;
  text-align: center;
  font-size: var(--font-size-xs, 12px);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 18px;
  white-space: nowrap;
  color: var(--text-primary);
  background: var(--background-tertiary);
  border: 2px solid var(--card-accent);
  border-radius: 999px;
  transform: translateX(-50%);
}

.card-heading {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.card-eyebrow {
  font-size: var(--font-size-sm, 13px);
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.card-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  line-height: 1.25;
  text-wrap: balance;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

.card-aside {
  display: flex;
  flex: none;
  flex-direction: column;
  align-items: flex-end;
  text-align: end;
}

.aside-value {
  font-size: 30px;
  font-weight: 800;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
}

.aside-label {
  margin-top: 4px;
  font-size: var(--font-size-xs, 12px);
  color: var(--text-secondary);
}

.card-text {
  line-height: 1.45;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

.card-text :deep(p) {
  margin: 0;
}

.progress-track {
  height: 10px;
  overflow: hidden;
  border-radius: 999px;
  background: color-mix(in srgb, var(--text-primary) 12%, transparent);
}

.progress-fill {
  min-width: 10px;
  height: 100%;
  border-radius: 999px;
  background: var(--card-accent);
}

.progress-fill.empty {
  min-width: 0;
}

.progress-ends {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  margin-top: 6px;
  font-size: var(--font-size-sm, 13px);
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
}

.card-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(max(76px, 30%), 1fr));
  gap: 8px;
  margin: 0;
}

.stat {
  display: flex;
  flex-direction: column-reverse;
  justify-content: flex-end;
  padding: 8px 12px;
  border-radius: var(--radius-md);
  background: var(--card-tile);
}

.stat dt {
  font-size: var(--font-size-xs, 12px);
  color: var(--text-secondary);
}

.stat dd {
  margin: 0;
  font-size: 17px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.card-fields,
.card-commands dl {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 6px 14px;
  margin: 0;
}

.card-commands dl {
  grid-template-columns: minmax(136px, max-content) 1fr;
}

.card-fields dt {
  color: var(--text-secondary);
}

.card-fields dd,
.card-commands dd {
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
}

.card-ranking {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.rank-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 46px;
  padding: 5px 12px 5px 8px;
  overflow: hidden;
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  background: var(--card-tile);
}

.rank-row > * {
  position: relative;
}

.rank-row > .rank-fill {
  position: absolute;
  inset: 0 auto 0 0;
  background: color-mix(in srgb, var(--rank-tint, var(--card-accent)) 14%, transparent);
}

.rank-row.is-you {
  border-color: var(--card-accent);
}

.podium-1 { --rank-tint: #f5b301; }
.podium-2 { --rank-tint: #a9b4c2; }
.podium-3 { --rank-tint: #cd7f4b; }

.rank-number {
  flex: none;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  font-size: var(--font-size-sm, 13px);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
  border-radius: 50%;
}

[class*='podium-'] .rank-number {
  color: #16181d;
  background: var(--rank-tint);
}

.rank-avatar {
  flex: none;
  width: 32px;
  height: 32px;
}

.rank-who {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.name-link {
  min-width: 0;
  padding: 0;
  border: 0;
  font: inherit;
  text-align: start;
  color: var(--text-primary);
  background: none;
  cursor: pointer;
}

.name-link:hover {
  text-decoration: underline;
}

.name-link:focus-visible,
.media-avatar:focus-visible {
  outline: 2px solid var(--card-accent);
  outline-offset: 2px;
}

.rank-name {
  overflow: hidden;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rank-name :deep(.display-name) {
  font-weight: inherit;
}

.rank-you {
  flex: none;
  padding: 1px 7px;
  font-size: var(--font-size-xs, 12px);
  font-weight: 600;
  color: var(--text-primary);
  border-radius: 999px;
  background: color-mix(in srgb, var(--card-accent) 28%, transparent);
}

.rank-note,
.rank-value {
  flex: none;
  font-size: var(--font-size-sm, 13px);
  font-variant-numeric: tabular-nums;
}

.rank-note {
  color: var(--text-secondary);
}

.rank-value {
  min-width: 72px;
  text-align: end;
  font-weight: 600;
}

.block-title {
  margin: 0 0 6px;
  font-size: var(--font-size-sm, 13px);
  font-weight: 700;
  color: var(--text-secondary);
}

.card-commands code {
  padding: 1px 6px;
  font-size: var(--font-size-sm, 13px);
  color: var(--text-primary);
  white-space: nowrap;
  border-radius: var(--radius-sm);
  background: var(--card-tile);
}

.card-commands dd {
  font-size: var(--font-size-sm, 13px);
  line-height: 1.5;
  color: var(--text-secondary);
}

.card-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.chips-title {
  margin-inline-end: 4px;
  font-size: var(--font-size-sm, 13px);
  color: var(--text-secondary);
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  font-size: var(--font-size-sm, 13px);
  font-weight: 600;
  border-radius: 999px;
  background: var(--card-tile);
}

.chip-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--card-accent);
}

.card-foot {
  font-size: var(--font-size-xs, 12px);
  color: var(--text-secondary);
}

@media (max-width: 480px) {
  .bot-card {
    padding: 12px;
  }

  .rank-row {
    gap: 8px;
  }

  .rank-note {
    display: none;
  }

  .rank-value {
    min-width: 0;
  }

  .card-commands dl {
    grid-template-columns: 1fr;
    gap: 2px;
  }

  .card-commands dd {
    margin-bottom: 6px;
  }
}
</style>
