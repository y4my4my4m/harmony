<template>
  <!--
    Teleport the popup to <body> so it escapes any ancestor that creates a
    new positioning containing block. In particular:
      - `transform: translateY(...)` on a parent (e.g. .admin-module:hover)
        traps `position: fixed` children - they position relative to the
        transformed ancestor instead of the viewport. The popup then renders
        inside the box and gets clipped by `overflow: hidden` on the module.
      - Same trap is triggered by `filter`, `perspective`, `will-change`,
        `contain: layout|paint|strict`, etc.
    Teleporting to body sidesteps all of these because the popup's nearest
    positioned ancestor becomes the viewport, regardless of CSS transforms
    further up the original DOM tree.
  -->
  <Teleport :to="teleportTo === 'body' ? portalTarget : teleportTo">
    <div
      ref="emojiPopup"
      class="emoji-popup"
      role="dialog"
      aria-modal="true"
      :aria-label="isReaction ? t('messageA11y.emoji.reactionDialog') : t('messageA11y.emoji.dialog')"
      tabindex="-1"
      data-testid="emoji-popup"
      :style="positionStyle"
    >
    <!-- Search Input -->
    <div class="emoji-search">
      <input
        ref="searchInput"
        v-model="searchQuery"
        type="text"
        :placeholder="t('messageA11y.emoji.searchTerms')"
        :aria-label="t('messageA11y.emoji.search')"
        :aria-describedby="searchHintId"
        class="search-input"
        data-autofocus
        @keydown="onSearchKeydown"
      />
      <span :id="searchHintId" class="sr-only">{{ t('messageA11y.emoji.searchHint') }}</span>
    </div>
    <div v-if="limitNotice" class="emoji-limit-notice" role="status" data-testid="emoji-limit-notice">
      {{ limitNotice }}
    </div>
    <div v-if="externalRestricted" class="emoji-limit-notice" role="note">
      {{ t('emoji.externalNotAllowed') }}
    </div>

    <!-- Emoji Content Area -->
    <div ref="contentRef" class="emoji-content" @keydown="onGridKeydown" @pointerover="trackPreview" @focusin="trackPreview">
      <!-- Favorite Emojis (always visible) -->
      <div v-if="!activeQuery" class="emoji-section">
        <h3 class="section-title">
          <button
            type="button"
            class="section-title-collapsible"
            :aria-expanded="!isSectionCollapsed('favorites')"
            @click="toggleSection('favorites')"
          >
            <span aria-hidden="true" class="section-chevron" :class="{ collapsed: isSectionCollapsed('favorites') }">&#9662;</span>
            <Icon name="star" :size="12" />
            {{ t('emoji.picker.favorites') }}
          </button>
        </h3>
        <template v-if="!isSectionCollapsed('favorites')">
          <div v-if="shownFavorites.length" class="emoji-list frequent-list">
            <button
              v-for="fav in shownFavorites"
              :key="fav.emoji_id"
              class="emoji-item"
              :class="{ 'native-emoji-item': isNativePack && !fav.emoji_url, 'svg-emoji-item': !isNativePack || fav.emoji_url, 'emoji-item--blocked': isBlocked(favoriteAsEmoji(fav)) }"
              :aria-disabled="isBlocked(favoriteAsEmoji(fav)) || undefined"
              @click="selectFavoriteEmoji(fav)"
              @contextmenu.prevent="openEmojiCtxFavorite(fav, $event)"
              @touchstart="handleTouchHold($event, (e) => openEmojiCtxFavorite(fav, e))"
              @pointerenter="hoveredEmojiName = fav.emoji_name"
              @pointerleave="hoveredEmojiName = null"
              type="button"
              tabindex="-1"
              :aria-label="favoriteLabel(fav)"
              @focus="hoveredEmojiName = fav.emoji_name"
              @blur="hoveredEmojiName = null"
            >
              <template v-if="fav.emoji_url">
                <svg v-if="brokenEmojiUrls.has(fav.emoji_url)" class="emoji-broken-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="2" x2="22" y2="22"/><path d="M10.41 10.41a2 2 0 1 1-2.83-2.83"/><line x1="13.5" y1="13.5" x2="6" y2="21"/><line x1="18" y1="12" x2="21" y2="15"/><path d="M3.59 3.59A1.99 1.99 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.052-.22 1.41-.59"/><path d="M21 15V5a2 2 0 0 0-2-2H9"/></svg>
                <img v-else :src="getEmojiUrl(fav.emoji_url, 42)" :data-preview-src="getEmojiUrl(fav.emoji_url, 96)" alt="" class="frequent-emoji-img" @error="brokenEmojiUrls.add(fav.emoji_url!)" />
              </template>
              <img
                v-else-if="!isNativePack && getFavoriteSvgUrl(fav)"
                :src="getFavoriteSvgUrl(fav)!"
                alt=""
                class="frequent-emoji-img"
              />
              <span v-else class="native-emoji-char">{{ fav.emoji_id }}</span>
            </button>
          </div>
          <div v-else class="no-favorites-hint">
            <p>{{ t('emoji.picker.favoritesHint') }}</p>
          </div>
        </template>
      </div>

      <!-- Frequently Used Emojis -->
      <div v-if="!activeQuery && hasFrequentEmojis && shownFrequent.length" class="emoji-section">
        <h3 class="section-title">
          <button
            type="button"
            class="section-title-collapsible"
            :aria-expanded="!isSectionCollapsed('frequent')"
            @click="toggleSection('frequent')"
          >
            <span aria-hidden="true" class="section-chevron" :class="{ collapsed: isSectionCollapsed('frequent') }">&#9662;</span>
            <Icon name="clock" :size="12" />
            {{ t('emoji.picker.frequent') }}
          </button>
        </h3>
        <div v-if="!isSectionCollapsed('frequent')" class="emoji-list frequent-list">
          <button
            v-for="emoji in shownFrequent"
            :key="emoji.id"
            class="emoji-item"
            :class="{ 'native-emoji-item': isNativePack, 'svg-emoji-item': !isNativePack, 'emoji-item--blocked': isBlocked(frequentAsEmoji(emoji)) }"
            :aria-disabled="isBlocked(frequentAsEmoji(emoji)) || undefined"
            @click="selectFrequentEmoji(emoji)"
            @contextmenu.prevent="openEmojiCtxFrequent(emoji, $event)"
            @touchstart="handleTouchHold($event, (e) => openEmojiCtxFrequent(emoji, e))"
            @pointerenter="hoveredEmojiName = emoji.name"
            @pointerleave="hoveredEmojiName = null"
            type="button"
            tabindex="-1"
            :aria-label="frequentLabel(emoji)"
            @focus="hoveredEmojiName = emoji.name"
            @blur="hoveredEmojiName = null"
          >
            <template v-if="getFrequentEmojiDisplayUrl(emoji)">
              <svg v-if="brokenEmojiUrls.has(getFrequentEmojiDisplayUrl(emoji)!)" class="emoji-broken-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="2" x2="22" y2="22"/><path d="M10.41 10.41a2 2 0 1 1-2.83-2.83"/><line x1="13.5" y1="13.5" x2="6" y2="21"/><line x1="18" y1="12" x2="21" y2="15"/><path d="M3.59 3.59A1.99 1.99 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.052-.22 1.41-.59"/><path d="M21 15V5a2 2 0 0 0-2-2H9"/></svg>
              <img v-else :src="getFrequentEmojiDisplayUrl(emoji) ?? undefined" :data-preview-src="getFrequentEmojiDisplayUrl(emoji, 96) ?? undefined" alt="" class="frequent-emoji-img" @error="brokenEmojiUrls.add(getFrequentEmojiDisplayUrl(emoji)!)" />
            </template>
            <img
              v-else-if="!isNativePack && getFrequentEmojiSvgUrl(emoji)"
              :src="getFrequentEmojiSvgUrl(emoji) ?? undefined"
              alt=""
              class="frequent-emoji-img"
            />
            <span v-else-if="emoji.native">{{ emoji.native }}</span>
            <span v-else class="emoji-shortcode">:{{ emoji.name }}:</span>
          </button>
        </div>
      </div>

      <!-- Server Emojis List -->
      <div v-if="filteredEmojiList.length">
        <LazyEmojiSection
          v-for="group in filteredEmojiList"
          :key="group.serverId"
          :emoji-count="isSectionCollapsed('server-' + group.serverId) ? 0 : group.emojis.length"
        >
          <template #header>
            <h3 class="section-title">
              <button
                type="button"
                class="section-title-collapsible"
                :aria-expanded="!isSectionCollapsed('server-' + group.serverId)"
                @click="toggleSection('server-' + group.serverId)"
              >
                <span aria-hidden="true" class="section-chevron" :class="{ collapsed: isSectionCollapsed('server-' + group.serverId) }">&#9662;</span>
                <ServerIcon :src="group.server_icon" :name="group.server_name" size="mini" :shape="group.serverId === PERSONAL_EMOJI_GROUPS.user ? 'round' : 'rounded'" :show-title="false" class="section-server-icon" />
                {{ group.server_name }}
              </button>
            </h3>
          </template>
          <div v-if="!isSectionCollapsed('server-' + group.serverId)" class="emoji-list">
            <button
              v-for="emoji in group.emojis"
              :key="emoji.id"
              class="emoji-item"
              :class="{ 'emoji-item--blocked': isBlocked(emoji) }"
              :aria-disabled="isBlocked(emoji) || undefined"
              @click="selectEmoji(emoji)"
              @contextmenu.prevent="openEmojiCtxServer(emoji, $event)"
              @touchstart="handleTouchHold($event, (e) => openEmojiCtxServer(emoji, e))"
              @pointerenter="hoveredEmojiName = emoji.display_name"
              @pointerleave="hoveredEmojiName = null"
              type="button"
              tabindex="-1"
              :aria-label="customEmojiLabel(emoji.name)"
              @focus="hoveredEmojiName = emoji.display_name"
              @blur="hoveredEmojiName = null"
            >
              <svg v-if="brokenEmojiUrls.has(emoji.url)" class="emoji-broken-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="2" x2="22" y2="22"/><path d="M10.41 10.41a2 2 0 1 1-2.83-2.83"/><line x1="13.5" y1="13.5" x2="6" y2="21"/><line x1="18" y1="12" x2="21" y2="15"/><path d="M3.59 3.59A1.99 1.99 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.052-.22 1.41-.59"/><path d="M21 15V5a2 2 0 0 0-2-2H9"/></svg>
              <img v-else :src="getEmojiUrl(emoji.url, 42)" :data-preview-src="getEmojiUrl(emoji.url, 96)" alt="" loading="lazy" decoding="async" @error="brokenEmojiUrls.add(emoji.url)" />
            </button>
          </div>
        </LazyEmojiSection>
      </div>
      
      <!-- Unified Emojis by Category (from unified emoji service) -->
      <div v-if="unifiedLoading" class="emoji-loading">
        <LoadingSpinner :size="16" />
        <span>{{ t('emoji.picker.loading') }}</span>
      </div>
      
      <LazyEmojiSection
        v-for="category in displayedCategories"
        :key="category.id"
        :emoji-count="isSectionCollapsed('cat-' + category.id) ? 0 : category.emojis.length"
      >
        <template #header>
          <h3 class="section-title">
            <button
              type="button"
              class="section-title-collapsible"
              :aria-expanded="!isSectionCollapsed('cat-' + category.id)"
              @click="toggleSection('cat-' + category.id)"
            >
              <span aria-hidden="true" class="section-chevron" :class="{ collapsed: isSectionCollapsed('cat-' + category.id) }">&#9662;</span>
              <span aria-hidden="true">{{ category.icon }}</span> {{ categoryLabel(category) }}
            </button>
          </h3>
        </template>
        <div v-if="!isSectionCollapsed('cat-' + category.id)" class="emoji-list unified-list">
          <button
            v-for="emoji in category.emojis"
            :key="emoji.shortcode"
            class="emoji-item"
            :class="{ 'svg-emoji-item': !isNativePack, 'native-emoji-item': isNativePack, 'emoji-item--blocked': isBlocked({ id: emoji.unicode, name: emoji.shortcode }) }"
            :aria-disabled="isBlocked({ id: emoji.unicode, name: emoji.shortcode }) || undefined"
            @click="selectUnifiedEmoji(emoji)"
            @contextmenu.prevent="openEmojiCtxUnified(emoji, $event)"
            @touchstart="handleTouchHold($event, (e) => openEmojiCtxUnified(emoji, e))"
            @pointerenter="hoveredEmojiName = emoji.shortcode"
            @pointerleave="hoveredEmojiName = null"
            type="button"
            tabindex="-1"
            :aria-label="humanizeEmojiName(emoji.shortcode)"
            @focus="hoveredEmojiName = emoji.shortcode"
            @blur="hoveredEmojiName = null"
          >
            <img 
              v-if="!isNativePack"
              :src="getEmojiSvgUrl(emoji)" 
              alt=""
              loading="lazy"
              decoding="async"
              class="emoji-svg"
            />
            <span v-else class="native-emoji-char">{{ emoji.unicode }}</span>
          </button>
        </div>
      </LazyEmojiSection>
      
      <!-- No Results -->
      <EmptyState
        v-if="activeQuery && !filteredEmojiList.length && !displayedCategories.length"
        size="sm"
        icon="search"
        :title="$t('empty.emojiSearch.title', { query: searchQuery })"
        :description="$t('gif.tryDifferentSearch')"
      />
    </div>

    <EmojiPreviewBar :name="hoveredEmojiName" :glyph="previewGlyph" />

    <!-- Favorite toast -->
    <Transition name="fav-toast">
      <div v-if="favToast" class="fav-toast" aria-hidden="true">{{ favToast }}</div>
    </Transition>

    <!-- Emoji right-click context menu -->
    <Teleport :to="portalTarget">
      <div
        v-if="emojiCtx.visible"
        ref="emojiCtxBackdropRef"
        data-emoji-ctx-backdrop
        class="emoji-ctx-backdrop"
        @click="closeEmojiCtx"
        @contextmenu.prevent="closeEmojiCtx"
      >
        <div
          class="emoji-ctx-menu"
          :style="{ top: emojiCtx.y + 'px', left: emojiCtx.x + 'px' }"
          @click.stop
        >
          <div class="emoji-ctx-item" @click="ctxToggleFavorite">
            <span>{{ emojiCtx.isFav ? t('emoji.picker.unfavorite') : t('emoji.picker.favorite') }}</span>
          </div>
          <div class="emoji-ctx-item" @click="ctxCopyId">
            <span>{{ t('emoji.picker.copyId') }}</span>
            <span class="emoji-ctx-badge">ID</span>
          </div>
          <div v-if="emojiCtx.imageUrl" class="emoji-ctx-item" @click="ctxCopyImageLink">
            <span>{{ t('emojiInfo.copyLink') }}</span>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
          </div>
          <div v-if="emojiCtx.isFrequent" class="emoji-ctx-item emoji-ctx-item-danger" @click="ctxRemoveFrequent">
            <span>{{ t('emoji.picker.removeFrequent') }}</span>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </div>
        </div>
      </div>
    </Teleport>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, nextTick, watch, toRaw } from 'vue';
import { useEmojiCacheStore, PERSONAL_EMOJI_GROUPS } from '@/stores/useEmojiCache';
import { usePopupPositioning } from '@/composables/usePopupPositioning';
import { useFrequentEmojis } from '@/composables/useFrequentEmojis';
import { useHapticSettings } from '@/composables/useHapticSettings';
import { useUnifiedEmoji, type EmojiEntry } from '@/services/unifiedEmojiService';
import { emojiFavoriteService, type EmojiFavorite } from '@/services/EmojiFavoriteService';
import type { Emoji, ResolvedEmoji } from '@/types';
import { getEmojiUrl } from '@/utils/emojiUtils';
import { EMOJI_CATEGORIES } from '@/utils/emojiConstants';
import { debug } from '@/utils/debug';
import LazyEmojiSection from '@/components/LazyEmojiSection.vue';
import EmojiPreviewBar from '@/components/EmojiPreviewBar.vue';
import { useEmojiPreviewGlyph } from '@/composables/useEmojiPreviewGlyph';
import ServerIcon from '@/components/common/ServerIcon.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import Icon from '@/components/common/Icon.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import { useServerChannelStore } from '@/stores/useServerChannel';
import { useExternalEmojiPolicy } from '@/composables/useExternalEmojiPolicy';
import { customEmojiIndex, customEmojiUrlByName, customMatches } from '@/services/emojiSearchIndex';
import { useEmojiSearchQuery } from '@/composables/useEmojiSearchQuery';
import type { PickedEmoji } from '@/utils/reactionLimits';
import { useDialog } from '@/composables/useDialog';
import { useEmojiPickerA11y } from '@/composables/useEmojiPickerA11y';
import { useT } from '@/composables/useT';
import { announce } from '@/composables/useAnnouncer';
import { uid } from '@/utils/a11y/focus';
import { stylePoint, styleViewport } from '@/utils/appZoom';
import { customEmojiLabel, humanizeEmojiName } from '@/utils/a11y/emojiNames';
import { usePortalTarget } from '@/composables/usePortalTarget';
import { isMobileLayout } from '@/composables/useLayoutState';

const portalTarget = usePortalTarget();

// --- Types ---

interface ResolvedServerEmojiData {
  server_name: string;
  server_icon?: string;
  emojis: ResolvedEmoji[];
}

interface FilteredServerEmojiGroup extends ResolvedServerEmojiData {
  serverId: string;
}

interface DisplayCategory {
  id: string;
  name: string;
  icon: string;
  order: number;
  emojis: EmojiEntry[];
}

// --- Props & Emits ---

const props = withDefaults(
  defineProps<{
    /** Function to call to close the popup. */
    closeEmojiList?: () => void;
    /** Flag indicating if the popup was opened via the icon click. */
    emojiIconClicked?: boolean;
    /** Marks the selection as a reaction; names the dialog "Add reaction". */
    isReaction?: boolean;
    /** The element that triggers the popup for positioning. */
    triggerElement?: HTMLElement;
    /** The desired position relative to the trigger element. */
    position?: 'above' | 'below' | 'left' | 'right';
    /** True for an emoji a reaction limit refuses; it is shown dimmed and not sent. */
    isEmojiBlocked?: (emoji: PickedEmoji) => boolean;
    /** Shown above the list while a reaction limit is reached. */
    limitNotice?: string | null;
    /** Mount point; an element in browser full screen keeps the popup visible there. */
    teleportTo?: string | HTMLElement;
    /** Server channel the picked emoji goes to; its USE_EXTERNAL_EMOJIS decides which custom emoji show. */
    channelId?: string | null;
    /** Only unicode and the emoji of channelId's server, whatever the viewer's permissions. */
    serverEmojiOnly?: boolean;
  }>(),
  {
    emojiIconClicked: false,
    isReaction: false,
    position: 'above',
    triggerElement: undefined,
    closeEmojiList: () => {},
    isEmojiBlocked: undefined,
    limitNotice: null,
    teleportTo: 'body',
    channelId: null,
    serverEmojiOnly: false,
  },
);

const emit = defineEmits<{
  /** Emits the selected emoji object. */
  (e: 'sendEmoji', emoji: Emoji): void;
  /** Notifies the parent to reset the emojiIconClicked flag. */
  (e: 'resetEmojiIconClicked'): void;
}>();

// --- State ---
const brokenEmojiUrls = ref(new Set<string>());

const emojiCacheStore = useEmojiCacheStore();
const serverChannelStore = useServerChannelStore();
const { topEmojisForPicker, hasFrequentEmojis, recordEmojiUsage, removeFrequentEmoji, isFrequentEmoji } = useFrequentEmojis();
const { restricted: externalRestricted, serverId: policyServerId, refuses: refusesEmoji } =
  useExternalEmojiPolicy(() => props.channelId, () => props.serverEmojiOnly);
const { triggerReaction } = useHapticSettings();
const { 
  isNativePack, 
  isTwemojiPack,
  isLoaded: unifiedLoaded,
  isLoading: unifiedLoading,
  getEmojisByCategory,
  getCategories,
  searchEmojiHits,
  resolveEmoji,
  getTwemojiUrl,
  reload: loadUnifiedEmojiData,
} = useUnifiedEmoji();

const emojiPopup = ref<HTMLElement | null>(null);
const searchInput = ref<HTMLInputElement | null>(null);
const contentRef = ref<HTMLElement | null>(null);
const { searchQuery, activeQuery } = useEmojiSearchQuery();
const { t } = useT();
const searchHintId = uid('emoji-search-hint');

// Modal while mounted: focus starts in the search field (the popup itself in the
// mobile layout, where a focused field raises the keyboard), Escape closes, and
// focus returns to the control that opened the picker.
const { focusInitial } = useDialog({
  open: () => true,
  element: emojiPopup,
  onClose: () => props.closeEmojiList?.(),
  initialFocus: () => (isMobileLayout() ? 'dialog' : searchInput.value),
});

/** Accessible names: :name: for custom emoji, the shortcode in words otherwise. */
const favoriteLabel = (fav: EmojiFavorite): string =>
  fav.emoji_url ? customEmojiLabel(fav.emoji_name) : humanizeEmojiName(fav.emoji_name) || fav.emoji_id;
const frequentLabel = (emoji: { id: string; native?: string; name: string; url?: string }): string =>
  getFrequentEmojiDisplayUrl(emoji) ? customEmojiLabel(emoji.name) : humanizeEmojiName(emoji.name) || emoji.native || emoji.id;
const hoveredEmojiName = ref<string | null>(null);
const { glyph: previewGlyph, track: trackPreview } = useEmojiPreviewGlyph();
const favoriteEmojis = ref<EmojiFavorite[]>([]);
const collapsedSections = ref(new Set<string>());

const toggleSection = (id: string) => {
  const s = new Set(collapsedSections.value);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  collapsedSections.value = s;
};

const isSectionCollapsed = (id: string) => {
  // An active search forces every section open. A collapsed category holding a
  // match would otherwise render its header with the emoji list hidden, reading
  // as no result. Manual collapse state stays in `collapsedSections` and
  // re-applies once the query is cleared.
  if (activeQuery.value) return false;
  return collapsedSections.value.has(id);
};

// --- Composables ---

const triggerElementRef = computed(() => props.triggerElement || null);
// `zIndex` is passed explicitly: the composable inlines 1050 by default, which
// wins over the scoped CSS rule and puts this popup behind StatusPicker's modal
// overlay (z-index 1100), since both teleport to <body>. 99999 clears every
// modal; the 1050 default stays intact for the other consumers
// (MediaPickerPopup, GifComponent, AutoSuggest).
const { positionStyle, updatePosition } = usePopupPositioning(
  triggerElementRef,
  { width: 320, height: 400 },
  { position: props.position, zIndex: 99999 },
);

// --- Computed ---

/**
 * Server groups, current server first. Rows absent from the global emoji index
 * are dropped. A query keeps only search-index matches.
 */
const filteredEmojiList = computed((): FilteredServerEmojiGroup[] => {
  const query = activeQuery.value;
  const resolved = emojiCacheStore.resolvedEmojis as Record<string, ResolvedServerEmojiData>;
  // Raw map: one membership probe per row without per-key tracking. The store
  // replaces resolvedEmojis whenever the index changes, which carries the dependency.
  const known = toRaw(emojiCacheStore.globalEmojiIndex);
  const currentId = serverChannelStore.currentServerId ?? null;

  const groups = new Map<string, FilteredServerEmojiGroup>();
  for (const entry of customEmojiIndex(resolved, currentId)) {
    if (!known.has(entry.emoji.id)) continue;
    if (query && !customMatches(entry, query)) continue;
    let group = groups.get(entry.serverId);
    if (!group) {
      const source = resolved[entry.serverId];
      group = { serverId: entry.serverId, server_name: source.server_name, server_icon: source.server_icon, emojis: [] };
      groups.set(entry.serverId, group);
    }
    group.emojis.push(entry.emoji);
  }
  return [...groups.values()].filter((g) => !externalRestricted.value || g.serverId === policyServerId.value);
});

// Favorites and frequent picks without the custom emoji this channel refuses.
const shownFavorites = computed(() => favoriteEmojis.value.filter((fav) =>
  !refusesEmoji({ id: fav.emoji_id, url: fav.emoji_url, server_id: fav.emoji_server_id })));
// A frequent custom emoji (uuid) the loaded caches no longer hold was removed, or its server left.
const FREQUENT_CUSTOM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const stillOffered = (id: string | undefined): boolean =>
  !id || !emojiCacheStore.isInitialized || !FREQUENT_CUSTOM_ID.test(id) || emojiCacheStore.globalEmojiIndex.has(id);
const shownFrequent = computed(() => topEmojisForPicker.value.filter((emoji) =>
  stillOffered(emoji.id) &&
  !refusesEmoji({ id: emoji.id, url: getFrequentEmojiDisplayUrl(emoji) })));

/** Unicode categories in Unicode order; a query keeps only search-index matches. */
// Category ids of the unicode emoji data; unknown ids keep the pack's own name.
const CATEGORY_KEYS: Record<string, string> = {
  people: 'emoji.smileys',
  nature: 'emoji.animals',
  food: 'emoji.food',
  activities: 'emoji.activities',
  travel: 'emoji.travel',
  objects: 'emoji.objects',
  symbols: 'emoji.symbols',
  flags: 'emoji.flags',
};
const categoryLabel = (category: { id: string; name: string }): string =>
  CATEGORY_KEYS[category.id] ? t(CATEGORY_KEYS[category.id]) : category.name;

const displayedCategories = computed((): DisplayCategory[] => {
  if (!unifiedLoaded.value) return [];

  const query = activeQuery.value;
  const matches = query ? new Set(searchEmojiHits(query, Infinity).map((h) => h.item.emoji)) : null;

  const serviceCats = getCategories();
  const categoryMetadata = serviceCats.length > 0 ? serviceCats : EMOJI_CATEGORIES;

  const categories: DisplayCategory[] = [];
  for (const meta of categoryMetadata) {
    const all = getEmojisByCategory(meta.id);
    const emojis = matches ? all.filter((e) => matches.has(e)) : all;
    if (emojis.length === 0) continue;
    categories.push({ id: meta.id, name: meta.name, icon: meta.icon, order: meta.order, emojis });
  }

  return categories.sort((a, b) => a.order - b.order);
});

/**
 * Get SVG URL for an emoji based on current pack
 */
function getEmojiSvgUrl(emoji: EmojiEntry): string {
  if (isNativePack.value) return '';
  
  // For twemoji, use codepoint-based URL
  if (isTwemojiPack.value) {
    const url = getTwemojiUrl(emoji.unicode);
    if (url) return url;
  }
  
  // Fallback to resolve
  const resolved = resolveEmoji(emoji.unicode);
  return resolved.display.type === 'svg' ? resolved.display.content : '';
}

/**
 * Check if a URL is a local emoji pack asset (not a custom/remote emoji)
 */
function isLocalAssetUrl(url: string): boolean {
  return url.startsWith('/assets/') || 
         url.includes('/twemoji/');
}

/**
 * Check if an emoji is a custom server emoji (not a unified pack emoji)
 */
function isCustomServerEmoji(emoji: { id: string; native?: string; name: string; url?: string }): boolean {
  // Has a URL that's not from our local emoji packs
  if (emoji.url && !isLocalAssetUrl(emoji.url)) {
    return true;
  }
  
  // Has no native unicode character and ID looks like a UUID or custom ID
  if (!emoji.native && emoji.id) {
    // UUIDs have hyphens, unicode emojis don't
    if (emoji.id.includes('-')) return true;
    // If the ID is the same as the name and not a unicode character, it's likely custom
    if (emoji.id === emoji.name && !/[\u{1F300}-\u{1F9FF}]/u.test(emoji.id)) return true;
  }
  
  return false;
}

/**
 * Get the display URL for a frequently used emoji
 * Handles custom server emojis by checking stored URL or looking up in emoji cache
 */
function getFrequentEmojiDisplayUrl(emoji: { id: string; native?: string; name: string; url?: string }, size = 42): string | null {
  if (emoji.url && !isLocalAssetUrl(emoji.url)) {
    return getEmojiUrl(emoji.url, size);
  }
  
  // If it's not identified as a custom emoji, return null (let other handlers deal with it)
  if (!isCustomServerEmoji(emoji)) {
    return null;
  }
  
  const url = customEmojiUrlByName(emojiCacheStore.resolvedEmojis).get(emoji.name);
  return url ? getEmojiUrl(url, size) : null;
}

/**
 * Get SVG URL for a frequent emoji
 * Only works for unified pack emojis (twemoji/native), not custom server emojis
 */
function getFrequentEmojiSvgUrl(emoji: { id: string; native?: string; name: string; url?: string }): string | null {
  if (isNativePack.value) return null;
  
  // Don't try to resolve custom server emojis as unified pack emojis
  if (isCustomServerEmoji(emoji)) return null;
  
  const unicode = emoji.native || emoji.id;
  if (!unicode) return null;
  
  const resolved = resolveEmoji(unicode);
  return resolved.display.type === 'svg' ? resolved.display.content : null;
}

/**
 * Provides content for the "no results" message.
 */
// --- Logic & Handlers ---

/**
 * Select an emoji from the unified emoji data
 * Stores the unicode character, never a pack-specific id, for portability
 * across packs.
 */
const isBlocked = (emoji: PickedEmoji): boolean => props.isEmojiBlocked?.(emoji) ?? false;

const favoriteAsEmoji = (fav: EmojiFavorite): PickedEmoji =>
  ({ id: fav.emoji_id, name: fav.emoji_name, url: fav.emoji_url || undefined });

const frequentAsEmoji = (emoji: { id: string; native?: string; name: string; url?: string }): PickedEmoji => {
  const url = getFrequentEmojiDisplayUrl(emoji);
  return url ? { id: emoji.id, name: emoji.name, url } : { id: emoji.native || emoji.id, name: emoji.name };
};

/** A refused pick shows the limit and sends nothing. */
const refuse = (emoji: PickedEmoji): boolean => {
  if (!isBlocked(emoji)) return false;
  if (props.limitNotice) showFavToast(props.limitNotice);
  return true;
};

const selectUnifiedEmoji = (emoji: EmojiEntry): void => {
  if (refuse({ id: emoji.unicode, name: emoji.shortcode })) return;
  triggerReaction();
  
  // Record usage with the unicode character
  recordEmojiUsage({
    id: emoji.unicode,
    native: emoji.unicode,
    name: emoji.shortcode
  });
  
  // Send the unicode character; rendering is the display component's job
  const emojiObj = {
    id: emoji.unicode,
    name: emoji.shortcode,
    url: '',
    created_at: new Date(),
    uploader: '',
    server_id: ''
  } as Emoji;
  emit('sendEmoji', emojiObj);
};

const selectEmoji = (emoji: Emoji): void => {
  if (refuse(emoji)) return;
  triggerReaction();
  
  // Record usage for frequently used list (with URL for custom emojis)
  recordEmojiUsage({
    id: emoji.id,
    name: emoji.name,
    url: emoji.url
  });
  
  emit('sendEmoji', emoji);
};

// Select from frequently used emojis (handles all types)
const selectFrequentEmoji = (emoji: { id: string; native?: string; name: string; url?: string }): void => {
  if (refuse(frequentAsEmoji(emoji))) return;
  triggerReaction();
  
  let unicode = emoji.native || emoji.id;
  
  // Custom server emoji - check stored URL or look up from cache
  const emojiUrl = getFrequentEmojiDisplayUrl(emoji);
  if (emojiUrl) {
    const emojiObj = {
      id: emoji.id,
      name: emoji.name,
      url: emojiUrl,
      created_at: new Date(),
      uploader: '',
      server_id: ''
    } as Emoji;
    emit('sendEmoji', emojiObj);
  } else {
    // Native or unified pack emoji - send unicode
    const emojiObj = {
      id: unicode,
      name: emoji.name,
      url: '',
      created_at: new Date(),
      uploader: '',
      server_id: ''
    } as Emoji;
    emit('sendEmoji', emojiObj);
  }
};

const handleClickOutside = (event: MouseEvent): void => {
  if (!emojiPopup.value) return;
  const target = event.target as Node;
  // Don't close if click was inside the popup
  if (emojiPopup.value.contains(target)) return;
  // Don't close if click was on the context menu (teleported to body) - use data attr since ref can be null after menu closes
  if ((target as Element).closest?.('[data-emoji-ctx-backdrop]')) return;
  props.closeEmojiList?.();
};

const { onGridKeydown, onSearchKeydown } = useEmojiPickerA11y(contentRef, activeQuery, () =>
  filteredEmojiList.value.reduce((n, group) => n + group.emojis.length, 0)
  + displayedCategories.value.reduce((n, category) => n + category.emojis.length, 0),
);

// --- Lifecycle Hooks ---

// Favorites
async function loadFavorites() {
  favoriteEmojis.value = await emojiFavoriteService.getFavorites();
}

function getFavoriteSvgUrl(fav: EmojiFavorite): string | null {
  if (isNativePack.value) return null;
  if (fav.emoji_url) return null;
  const resolved = resolveEmoji(fav.emoji_id);
  return resolved.display.type === 'svg' ? resolved.display.content : null;
}

// eslint-disable-next-line unused-imports/no-unused-vars
async function removeFavoriteEmoji(emojiId: string) {
  await emojiFavoriteService.removeFavorite(emojiId);
  favoriteEmojis.value = favoriteEmojis.value.filter(f => f.emoji_id !== emojiId);
}

function selectFavoriteEmoji(fav: EmojiFavorite) {
  if (refuse(favoriteAsEmoji(fav))) return;
  triggerReaction();
  recordEmojiUsage({ id: fav.emoji_id, name: fav.emoji_name, url: fav.emoji_url || undefined });
  emit('sendEmoji', {
    id: fav.emoji_id,
    name: fav.emoji_name,
    url: fav.emoji_url || '',
    created_at: new Date(),
    uploader: '',
    server_id: fav.emoji_server_id || ''
  } as Emoji);
  props.closeEmojiList?.();
}

const favToast = ref<string | null>(null);
let favToastTimer: ReturnType<typeof setTimeout> | null = null;

function showFavToast(msg: string) {
  favToast.value = msg;
  announce(msg);
  if (favToastTimer) clearTimeout(favToastTimer);
  favToastTimer = setTimeout(() => { favToast.value = null; }, 1500);
}

// eslint-disable-next-line unused-imports/no-unused-vars
async function toggleFavoriteUnified(emoji: EmojiEntry) {
  try {
    const result = await emojiFavoriteService.toggleFavorite(emoji.unicode, emoji.shortcode, null, null);
    showFavToast(t(result.isFavorite ? 'emoji.picker.addedFavorite' : 'emoji.picker.removedFavorite', { name: emoji.shortcode }));
    await loadFavorites();
  } catch (e) {
    debug.error('Failed to toggle favorite:', e);
  }
}

// eslint-disable-next-line unused-imports/no-unused-vars
async function toggleFavoriteServer(emoji: ResolvedEmoji) {
  try {
    const url = emoji.url ? getEmojiUrl(emoji.url, 42) : null;
    const result = await emojiFavoriteService.toggleFavorite(emoji.id, emoji.name, url, emoji.server_id || null);
    showFavToast(t(result.isFavorite ? 'emoji.picker.addedFavorite' : 'emoji.picker.removedFavorite', { name: emoji.name }));
    await loadFavorites();
  } catch (e) {
    debug.error('Failed to toggle favorite:', e);
  }
}

// eslint-disable-next-line unused-imports/no-unused-vars
async function toggleFavoriteFrequent(emoji: { id: string; native?: string; name: string; url?: string }) {
  try {
    const emojiId = emoji.native || emoji.id;
    const url = getFrequentEmojiDisplayUrl(emoji);
    const result = await emojiFavoriteService.toggleFavorite(emojiId, emoji.name, url, null);
    showFavToast(t(result.isFavorite ? 'emoji.picker.addedFavorite' : 'emoji.picker.removedFavorite', { name: emoji.name }));
    await loadFavorites();
  } catch (e) {
    debug.error('Failed to toggle favorite:', e);
  }
}

// --- Emoji Context Menu ---
interface EmojiCtxState {
  visible: boolean;
  x: number;
  y: number;
  emojiId: string;
  emojiName: string;
  imageUrl: string | null;
  serverIdOrNull: string | null;
  isFav: boolean;
  isFrequent: boolean;
}

const emojiCtx = ref<EmojiCtxState>({
  visible: false, x: 0, y: 0,
  emojiId: '', emojiName: '', imageUrl: null, serverIdOrNull: null, isFav: false, isFrequent: false,
});

function positionCtxMenu(event: MouseEvent | Touch): { x: number; y: number } {
  const menuW = 200, menuH = 120;
  let { x, y } = stylePoint(event);
  // On touch: position menu well above finger so it's not hidden under the thumb
  const isTouch = !('button' in event);
  if (isTouch) {
    y = Math.max(8, y - menuH - 120);
  }
  const vp = styleViewport(event.target as Node | null);
  if (x + menuW > vp.width - 8) x = vp.width - menuW - 8;
  if (x < 8) x = 8;
  if (y + menuH > vp.height - 8) y = vp.height - menuH - 8;
  if (y < 8) y = 8;
  return { x, y };
}

let holdTimeoutId: ReturnType<typeof setTimeout> | null = null;
let holdListenersAdded = false;

function clearHold() {
  if (holdTimeoutId) {
    clearTimeout(holdTimeoutId);
    holdTimeoutId = null;
  }
  if (holdListenersAdded) {
    document.removeEventListener('touchend', onHoldTouchEnd);
    document.removeEventListener('touchmove', onHoldTouchMove);
    holdListenersAdded = false;
  }
}

function onHoldTouchEnd() {
  clearHold();
}

function onHoldTouchMove() {
  clearHold();
}

function handleTouchHold(event: TouchEvent, ctxHandler: (e: MouseEvent | Touch) => void) {
  const touch = event.touches[0];
  if (!touch) return;
  clearHold();
  holdTimeoutId = setTimeout(() => {
    holdTimeoutId = null;
    clearHold();
    event.preventDefault();
    ctxHandler(touch);
    // Prevent the upcoming touchend from firing a synthetic click (which would select the emoji)
    const preventClick = (e: TouchEvent) => {
      e.preventDefault();
      document.removeEventListener('touchend', preventClick, { capture: true });
    };
    document.addEventListener('touchend', preventClick, { capture: true, once: true });
  }, 500);
  document.addEventListener('touchend', onHoldTouchEnd);
  document.addEventListener('touchmove', onHoldTouchMove, { passive: true });
  holdListenersAdded = true;
}

function openEmojiCtxUnified(emoji: EmojiEntry, event: MouseEvent | Touch) {
  const pos = positionCtxMenu(event);
  const imgUrl = isNativePack.value ? null : getEmojiSvgUrl(emoji);
  const emojiId = emoji.unicode;
  emojiCtx.value = {
    visible: true, ...pos,
    emojiId, emojiName: emoji.shortcode,
    imageUrl: imgUrl, serverIdOrNull: null,
    isFav: emojiFavoriteService.isFavorite(emojiId),
    isFrequent: isFrequentEmoji(emojiId),
  };
}

function openEmojiCtxServer(emoji: ResolvedEmoji, event: MouseEvent | Touch) {
  const pos = positionCtxMenu(event);
  const imgUrl = emoji.url ? getEmojiUrl(emoji.url, 42) : null;
  emojiCtx.value = {
    visible: true, ...pos,
    emojiId: emoji.id, emojiName: emoji.name,
    imageUrl: imgUrl, serverIdOrNull: emoji.server_id || null,
    isFav: emojiFavoriteService.isFavorite(emoji.id),
    isFrequent: isFrequentEmoji(emoji.id),
  };
}

function openEmojiCtxFrequent(emoji: { id: string; native?: string; name: string; url?: string }, event: MouseEvent | Touch) {
  const pos = positionCtxMenu(event);
  const emojiId = emoji.native || emoji.id;
  const imgUrl = getFrequentEmojiDisplayUrl(emoji) || (isNativePack.value ? null : getFrequentEmojiSvgUrl(emoji));
  emojiCtx.value = {
    visible: true, ...pos,
    emojiId, emojiName: emoji.name,
    imageUrl: imgUrl, serverIdOrNull: null,
    isFav: emojiFavoriteService.isFavorite(emojiId),
    isFrequent: true,
  };
}

function openEmojiCtxFavorite(fav: EmojiFavorite, event: MouseEvent | Touch) {
  const pos = positionCtxMenu(event);
  const imgUrl = fav.emoji_url || (isNativePack.value ? null : getFavoriteSvgUrl(fav));
  const emojiId = fav.emoji_id;
  emojiCtx.value = {
    visible: true, ...pos,
    emojiId, emojiName: fav.emoji_name,
    imageUrl: imgUrl, serverIdOrNull: fav.emoji_server_id || null,
    isFav: true,
    isFrequent: isFrequentEmoji(emojiId),
  };
}

function closeEmojiCtx() {
  emojiCtx.value = { ...emojiCtx.value, visible: false };
}

async function ctxToggleFavorite() {
  const ctx = emojiCtx.value;
  closeEmojiCtx();
  try {
    const result = await emojiFavoriteService.toggleFavorite(ctx.emojiId, ctx.emojiName, ctx.imageUrl, ctx.serverIdOrNull);
    showFavToast(t(result.isFavorite ? 'emoji.picker.addedFavorite' : 'emoji.picker.removedFavorite', { name: ctx.emojiName }));
    await loadFavorites();
  } catch (e) {
    debug.error('Failed to toggle favorite:', e);
  }
}

async function ctxCopyId() {
  const ctx = emojiCtx.value;
  closeEmojiCtx();
  try {
    await navigator.clipboard.writeText(ctx.emojiId);
    showFavToast(t('emoji.picker.copied', { name: ctx.emojiName }));
  } catch { /* no-op */ }
}

async function ctxCopyImageLink() {
  const ctx = emojiCtx.value;
  closeEmojiCtx();
  if (!ctx.imageUrl) return;
  try {
    await navigator.clipboard.writeText(ctx.imageUrl);
    showFavToast(t('emoji.picker.copiedImageLink'));
  } catch { /* no-op */ }
}

function ctxRemoveFrequent() {
  const ctx = emojiCtx.value;
  closeEmojiCtx();
  removeFrequentEmoji(ctx.emojiId);
  showFavToast(t('emoji.picker.removedFrequent', { name: ctx.emojiName }));
}

// Lazy load emoji data when popup is mounted (user opened emoji picker)
let isUnmounted = false;
let outsideListenerTimeout: ReturnType<typeof setTimeout> | null = null;

onMounted(async () => {
  // Positioned against the trigger as it is now: the first open loads the emoji data below,
  // and by then a hover toolbar trigger may have hidden.
  updatePosition();

  const { loadPickerEmojiData } = await import('@/composables/useEmojiLoader')
  loadPickerEmojiData()
  
  await emojiFavoriteService.initializeCache()
  loadFavorites()
  
  // Also try to load unified emoji data if not already loaded (for picker display)
  // Load in background, don't await - popup should show immediately
  if (!unifiedLoaded.value && !unifiedLoading.value) {
    loadUnifiedEmojiData().catch(err => {
      debug.warn('Failed to load unified emoji data:', err)
    })
  }
  
  // onMounted awaits above this point, so the component may already be gone.
  if (isUnmounted) return;

  outsideListenerTimeout = setTimeout(() => {
    outsideListenerTimeout = null;
    document.addEventListener('click', handleClickOutside);
  }, 100);

  // The popup stays visibility:hidden until positioned, and a hidden field
  // takes no focus; initial focus runs again once it shows.
  nextTick(() => {
    updatePosition();
    nextTick(() => {
      if (!emojiPopup.value?.contains(document.activeElement)) focusInitial();
    });
  });
});

onUnmounted(() => {
  isUnmounted = true;
  // Registration is deferred 100ms; unmounting inside that window must clear it.
  if (outsideListenerTimeout !== null) {
    clearTimeout(outsideListenerTimeout);
    outsideListenerTimeout = null;
  }
  document.removeEventListener('click', handleClickOutside);
  clearHold();
});

// --- Watchers ---

// Collapse all unified emoji categories by default once loaded
let categoriesInitialized = false;
watch(displayedCategories, (cats) => {
  if (!categoriesInitialized && cats.length > 0) {
    categoriesInitialized = true;
    const s = new Set(collapsedSections.value);
    for (const cat of cats) {
      s.add('cat-' + cat.id);
    }
    collapsedSections.value = s;
  }
}, { immediate: true });

watch(
  () => props.emojiIconClicked,
  (isClicked) => {
    if (isClicked) {
      searchQuery.value = '';
    }
  },
);
</script>

<style scoped>
.emoji-popup {
  width: 320px;
  height: 400px;
  background: var(--background-floating);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-large);
  /*
   * The popup is teleported to <body>, so it competes with no in-page
   * stacking context. Values to clear:
   *   - .status-modal-overlay (StatusPicker) is 1100
   *   - .modal-overlay (UnifiedModal / BaseModal) is up to ~2000
   *   - Vue Toastification's default is 9999
   * 99999 sits above all of them with headroom.
   */
  z-index: 99999;
  display: flex;
  flex-direction: column;
}

.emoji-search {
  padding: 12px;
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
}

.search-input {
  width: 100%;
  padding: 8px 12px;
  background: var(--background-tertiary);
  border: 1px solid var(--color-border);
  border-radius: 6px;
  color: var(--color-text-primary);
  font-size: 14px;
  outline: none;
  transition: border-color 0.15s ease;
}

.search-input:focus {
  border-color: var(--color-primary);
  box-shadow: 0 0 0 2px var(--harmony-primary-alpha-strong);
}

.search-input::placeholder {
  color: var(--color-text-secondary);
}

.emoji-content {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
}

.section-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--color-text-secondary, var(--text-secondary));
  text-transform: uppercase;
  margin: 12px 0 6px 0;
  letter-spacing: 0.02em;
}

.section-title:first-of-type {
  margin-top: 4px;
}

.section-title-collapsible {
  width: 100%;
  border: none;
  background: none;
  color: inherit;
  font: inherit;
  text-transform: inherit;
  letter-spacing: inherit;
  text-align: left;
  cursor: pointer;
  user-select: none;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 4px;
  border-radius: 4px;
  transition: background 0.12s ease;
}

.section-title-collapsible:hover {
  background: var(--background-modifier-hover);
}

.section-title-collapsible:focus-visible,
.emoji-item:focus-visible {
  outline: 2px solid var(--border-focus);
  outline-offset: -2px;
}

.section-server-icon {
  vertical-align: middle;
  flex-shrink: 0;
}

.section-chevron {
  display: inline-block;
  font-size: 10px;
  line-height: 1;
  transition: transform 0.15s ease;
}

.section-chevron.collapsed {
  transform: rotate(-90deg);
}

.no-favorites-hint {
  padding: 12px;
  text-align: center;
  color: var(--text-muted);
  font-size: 12px;
}

.no-favorites-hint p {
  margin: 0;
}

.emoji-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, 36px);
  gap: 6px;
  justify-content: start;
  margin-bottom: 8px;
}

.emoji-item {
  border: none;
  background: none;
  color: inherit;
  font: inherit;
  cursor: pointer;
  transition: background-color 0.15s ease;
  border-radius: 4px;
  padding: 2px;
  display: flex;
  align-items: center;
  justify-content: center;
  -webkit-touch-callout: none; /* Prevent iOS image selection/callout on long press */
  -webkit-user-select: none;
  user-select: none;
}

.emoji-item--blocked {
  opacity: 0.3;
  filter: grayscale(1);
  cursor: not-allowed;
}

.emoji-limit-notice {
  margin: 0 var(--space-2, 8px) var(--space-2, 8px);
  padding: 6px 8px;
  border-radius: var(--radius-md, 6px);
  background: var(--background-quaternary);
  color: var(--text-secondary);
  font-size: 0.75rem;
  line-height: 1.3;
}

.emoji-item:hover {
  background-color: var(--background-modifier-hover);
}

/* The glyph grows inside its own 36px cell (28px x 1.25 = 35px): no neighbour moves or is
   covered, and the button stays the only hit target. */
.emoji-item > * {
  pointer-events: none;
  transition: transform 0.12s ease;
}

@media (hover: hover) {
  .emoji-item:hover > * {
    transform: scale(1.25);
  }
}

.emoji-item:focus-visible > * {
  transform: scale(1.25);
}

.emoji-item img,
.emoji-svg {
  width: 28px;
  height: 28px;
  border-radius: 2px;
  object-fit: contain;
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
  -webkit-user-drag: none;
  user-drag: none;
}

.emoji-section {
  margin-bottom: 8px;
}

.native-emoji-item {
  width: 36px;
  height: 36px;
}

.native-emoji-item span,
.native-emoji-char {
  font-size: 24px;
  line-height: 1;
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
}

.svg-emoji-item {
  width: 36px;
  height: 36px;
}

.svg-emoji-item img {
  width: 28px;
  height: 28px;
  object-fit: contain;
}

.frequent-list {
  grid-template-columns: repeat(auto-fill, 36px);
}

.frequent-emoji-img {
  width: 28px;
  height: 28px;
  object-fit: contain;
}

.emoji-broken-icon {
  width: 22px;
  height: 22px;
  color: var(--text-muted);
  opacity: 0.5;
}

.emoji-shortcode {
  font-size: 10px;
  color: var(--color-text-secondary, var(--text-secondary));
  word-break: break-all;
}

/* Loading state */
.emoji-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  color: var(--color-text-secondary, var(--text-secondary));
  font-size: 13px;
}

/* Scrollbar styling */
.emoji-content::-webkit-scrollbar {
  width: 8px;
}

.emoji-content::-webkit-scrollbar-track {
  background: transparent;
}

.emoji-content::-webkit-scrollbar-thumb {
  background: var(--background-quaternary);
  border-radius: 4px;
}

.emoji-content::-webkit-scrollbar-thumb:hover {
  background: var(--border-hover);
}


.fav-toast {
  position: absolute;
  bottom: 56px;
  left: 50%;
  transform: translateX(-50%);
  background: var(--background-tertiary);
  color: var(--text-primary);
  padding: 6px 14px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  border: 1px solid var(--border-color);
  box-shadow: var(--shadow-medium);
  pointer-events: none;
  z-index: 10;
  white-space: nowrap;
}

.fav-toast-enter-active { transition: all 0.15s ease; }
.fav-toast-leave-active { transition: all 0.2s ease; }
.fav-toast-enter-from { opacity: 0; transform: translateX(-50%) translateY(4px); }
.fav-toast-leave-to { opacity: 0; }

@media (max-width: 768px) {
  .emoji-popup {
    width: 280px;
    height: 350px;
  }
}
</style>

<style>
/* Above the reaction picker (.emoji-popup, 99999): the menu opens over the popup it came from. */
.emoji-ctx-backdrop {
  position: fixed;
  inset: 0;
  z-index: 100000;
}

.emoji-ctx-menu {
  position: fixed;
  background: var(--background-floating);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-base);
  padding: 4px 0;
  min-width: 180px;
  box-shadow: var(--shadow-large);
  z-index: 100001;
}

.emoji-ctx-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  color: var(--text-secondary);
  cursor: pointer;
  font-size: 14px;
  transition: background-color 0.1s ease;
}

.emoji-ctx-item:hover {
  background-color: var(--harmony-primary-fill);
  color: var(--text-on-primary);
}

.emoji-ctx-item-danger:hover {
  background-color: var(--error);
}

.emoji-ctx-badge {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 4px;
  border-radius: 3px;
  border: 1px solid currentColor;
  opacity: 0.7;
  line-height: 1.2;
}
</style>
