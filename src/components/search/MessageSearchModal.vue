<template>
  <UnifiedModal
    :model-value="show"
    size="lg"
    full-height
    hide-header
    no-padding
    container-class="message-search-modal"
    :aria-label="t('messageSearch.title')"
    @close="emit('close')"
    @open="focusInput"
  >
    <div class="search-shell">
      <div class="search-bar">
        <SearchQueryInput
          ref="queryInputRef"
          v-model:tokens="tokens"
          v-model:text="text"
          class="search-bar-input"
          :members="members"
          :channels="channels"
          :allow-channels="!conversationId"
          :placeholder="placeholder"
          @submit="runSearch(0)"
          @member-query="onMemberQuery"
        />
        <button type="button" class="search-close" :aria-label="t('messageSearch.close')" @click="emit('close')">
          <Icon name="x" :size="18" />
        </button>
      </div>

      <div ref="bodyRef" class="search-body">
        <div v-if="!lastParams && !isSearching" class="search-state">
          <Icon name="search" :size="40" class="search-state-icon" />
          <h3>{{ t('messageSearch.title') }}</h3>
          <p>{{ t('messageSearch.intro') }}</p>
          <div v-if="recentSearches.length" class="search-recent">
            <div class="search-recent-header">
              <span>{{ t('messageSearch.recent') }}</span>
              <button type="button" class="search-link" @click="clearRecentSearches">{{ t('messageSearch.clearRecent') }}</button>
            </div>
            <button
              v-for="entry in recentSearches.slice(0, 5)"
              :key="entry"
              type="button"
              class="search-recent-item"
              @click="loadRecent(entry)"
            >
              <Icon name="clock" :size="14" />
              <span>{{ entry }}</span>
            </button>
          </div>
          <p class="search-e2ee"><Icon name="lock" :size="12" />{{ t('messageSearch.encryptedNote') }}</p>
        </div>

        <template v-else>
          <div class="search-toolbar">
            <span class="search-count" aria-live="polite">
              <template v-if="isSearching && total === null">{{ t('messageSearch.searching') }}</template>
              <template v-else-if="countCapped">{{ t('messageSearch.resultsCapped', { count: formatCount(resultCount) }) }}</template>
              <template v-else>{{ t('messageSearch.results', { count: formatCount(resultCount) }, resultCount) }}</template>
            </span>
            <div class="search-sort" role="group" :aria-label="t('messageSearch.sort')">
              <button
                v-for="option in sortOptions"
                :key="option.value"
                type="button"
                class="search-sort-option"
                :class="{ active: sort === option.value }"
                :disabled="option.value === 'relevance' && !lastParams?.p_query"
                :aria-pressed="sort === option.value"
                @click="changeSort(option.value)"
              >
                {{ option.label }}
              </button>
            </div>
          </div>
          <p class="search-e2ee"><Icon name="lock" :size="12" />{{ t('messageSearch.encryptedNote') }}</p>
          <p v-if="merged.similar" class="search-similar" role="status">{{ t('messageSearch.similar') }}</p>

          <div v-if="crawlShown" class="search-crawl" data-testid="encrypted-search-status">
            <p class="search-crawl-line">
              <LoadingSpinner v-if="encrypted.state.value === 'running'" :size="14" />
              <Icon v-else name="lock" :size="12" />
              <span data-testid="encrypted-search-progress">{{ crawlText }}</span>
              <button
                v-if="encrypted.state.value === 'running'"
                type="button"
                class="search-link"
                data-testid="encrypted-search-stop"
                @click="encrypted.stop()"
              >
                {{ t('messageSearch.encryptedStop') }}
              </button>
              <button
                v-else-if="encrypted.state.value === 'stopped' || encrypted.state.value === 'error'"
                type="button"
                class="search-link"
                data-testid="encrypted-search-older"
                @click="encrypted.searchOlder()"
              >
                {{ encrypted.state.value === 'error' ? t('common.retry') : t('messageSearch.encryptedSearchOlder') }}
              </button>
            </p>
            <p v-if="encrypted.unreadable.value > 0" class="search-crawl-line search-crawl-unreadable" data-testid="encrypted-search-unreadable">
              <Icon name="alert-circle" :size="12" />
              {{ t('messageSearch.encryptedUnreadable', { count: formatCount(encrypted.unreadable.value) }, encrypted.unreadable.value) }}
            </p>
            <span class="sr-only" role="status">{{ crawlAnnouncement }}</span>
          </div>

          <div v-if="(isSearching || encrypted.isQuerying.value || encrypted.active.value) && merged.messages.length === 0" class="search-state">
            <LoadingSpinner :size="32" />
            <p>{{ t('messageSearch.searching') }}</p>
          </div>

          <EmptyState
            v-else-if="error"
            tone="error"
            icon="alert-circle"
            :title="t('messageSearch.error')"
            :description="error"
            :action-label="t('common.retry')"
            @action="runSearch(page)"
          />

          <EmptyState
            v-else-if="merged.messages.length === 0"
            icon="search"
            :title="t('messageSearch.empty')"
            :description="t('messageSearch.emptyHint')"
          />

          <div v-else class="search-results" :class="{ stale: isSearching }">
            <section v-for="group in groups" :key="group.key" class="search-group">
              <h4 v-if="group.label" class="search-group-title">
                <Icon :name="group.icon" :size="12" />{{ group.label }}
              </h4>
              <SearchResultItem
                v-for="message in group.messages"
                :key="message.id"
                :message="message"
                :server-id="serverId"
                :highlight="merged.similar ? undefined : resultHighlight"
                @open="openMessage"
              />
            </section>

            <nav v-if="merged.pageCount > 1" class="search-pager" :aria-label="t('messageSearch.pages')">
              <button type="button" class="search-page" :disabled="page === 0 || isSearching" @click="goToPage(page - 1)">
                <Icon name="chevron-left" :size="14" />{{ t('messageSearch.previous') }}
              </button>
              <button
                v-for="n in pageWindow"
                :key="n"
                type="button"
                class="search-page"
                :class="{ active: n === page }"
                :aria-current="n === page ? 'page' : undefined"
                :disabled="isSearching"
                @click="goToPage(n)"
              >
                {{ n + 1 }}
              </button>
              <button type="button" class="search-page" :disabled="page >= merged.pageCount - 1 || isSearching" @click="goToPage(page + 1)">
                {{ t('messageSearch.next') }}<Icon name="chevron-right" :size="14" />
              </button>
            </nav>
          </div>
        </template>
      </div>
    </div>
  </UnifiedModal>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { memberDirectory } from '@/services/memberDirectory'
import { useI18n } from 'vue-i18n'
import UnifiedModal from '@/components/shared/UnifiedModal.vue'
import Icon from '@/components/common/Icon.vue'
import EmptyState from '@/components/common/EmptyState.vue'
import LoadingSpinner from '@/components/common/LoadingSpinner.vue'
import SearchQueryInput from '@/components/search/SearchQueryInput.vue'
import SearchResultItem from '@/components/search/SearchResultItem.vue'
import { SEARCH_PAGE_SIZE, useMessageSearch } from '@/composables/useMessageSearch'
import { useEncryptedSearch } from '@/composables/useEncryptedSearch'
import { SEARCH_TOTAL_CAP } from '@/services/SearchService'
import { localWindow, mergeSearchPage, type PageInput } from '@/utils/searchMerge'
import { userDataService } from '@/services/userDataService'
import { useServerChannelStore } from '@/stores/useServerChannel'
import { useDMStore } from '@/stores/useDM'
import { useProfileStore } from '@/stores/useProfile'
import { isForumChannel } from '@/utils/forumChannel'
import {
  buildSearchParams,
  highlightTerms,
  parseSearchQuery,
  resolveToken,
  type SearchChannel,
  type SearchMember,
  type SearchSort,
} from '@/utils/searchQuery'
import type { Message } from '@/types'

const props = defineProps<{
  show: boolean
  serverId?: string | null
  conversationId?: string | null
  /** Listed first among in: suggestions. */
  currentChannelId?: string | null
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'message-click', message: Message, searchText?: string): void
}>()

const { t, locale } = useI18n()
const serverChannelStore = useServerChannelStore()
const dmStore = useDMStore()
const profileStore = useProfileStore()

const scope = computed(() => props.conversationId
  ? { conversationId: props.conversationId }
  : { serverId: props.serverId ?? undefined })

const {
  tokens, text, sort, page, results, total, fuzzy, before, totalCapped, pageCount, isSearching, error, lastParams,
  recentSearches, execute, reset, clearRecentSearches,
} = useMessageSearch(scope)

const encrypted = useEncryptedSearch(() => ({ conversationId: props.conversationId, serverId: props.serverId }))

const queryInputRef = ref<InstanceType<typeof SearchQueryInput>>()
const bodyRef = ref<HTMLElement>()

const placeholder = computed(() => props.conversationId
  ? t('messageSearch.placeholderDm')
  : t('messageSearch.placeholderServer'))

const sortOptions = computed<Array<{ value: SearchSort; label: string }>>(() => [
  { value: 'newest', label: t('messageSearch.newest') },
  { value: 'oldest', label: t('messageSearch.oldest') },
  { value: 'relevance', label: t('messageSearch.relevant') },
])

// ---------------------------------------------------------------------------
// Entities for autocomplete and for resolving typed filters
// ---------------------------------------------------------------------------

const channels = computed<SearchChannel[]>(() => {
  if (props.conversationId) return []
  const list = serverChannelStore.channels
    .filter(c => (c.type === 0 || isForumChannel(c)) && (!props.serverId || !c.server_id || c.server_id === props.serverId))
    .map(c => ({ id: c.id, name: c.name }))
  const current = list.findIndex(c => c.id === props.currentChannelId)
  return current > 0 ? [list[current], ...list.slice(0, current), ...list.slice(current + 1)] : list
})

const members = ref<SearchMember[]>([])

// A server whose member list is windowed holds the members near the sidebar's viewport: the
// instance finds the rest as a from: or mentions: value is typed.
const foundMembers = new Map<string, SearchMember>()
let memberQueryTimer: ReturnType<typeof setTimeout> | null = null
let memberQuerySeq = 0
const onMemberQuery = (partial: string) => {
  const serverId = props.serverId
  if (!serverId || memberDirectory.serverId !== serverId || memberDirectory.mode !== 'windowed') return
  if (memberQueryTimer) clearTimeout(memberQueryTimer)
  const seq = ++memberQuerySeq
  memberQueryTimer = setTimeout(async () => {
    memberQueryTimer = null
    const found = await memberDirectory.searchMembers(serverId, partial, 8).catch(() => null)
    if (seq !== memberQuerySeq || !found) return
    for (const m of found) {
      if (!m.username) continue
      foundMembers.set(m.id, { id: m.id, username: m.username, displayName: m.display_name || undefined, domain: m.domain ?? null, isLocal: m.is_local ?? null })
    }
    loadMembers()
  }, 150)
}

const loadMembers = () => {
  const out = new Map<string, SearchMember>()
  type Who = { id?: string | null; username?: string | null; displayName?: string | null; domain?: string | null; isLocal?: boolean | null }
  const add = ({ id, username, displayName, domain, isLocal }: Who) => {
    if (!id || !username || out.has(id)) return
    out.set(id, { id, username, displayName: displayName || undefined, domain: domain ?? null, isLocal: isLocal ?? null })
  }
  const profileWho = (p?: { id?: string | null; username?: string | null; display_name?: string | null; domain?: string | null; is_local?: boolean | null } | null): Who =>
    ({ id: p?.id, username: p?.username, displayName: p?.display_name, domain: p?.domain, isLocal: p?.is_local })
  if (props.conversationId) {
    add(profileWho(profileStore.profile as any))
    const conv = dmStore.conversations.find(c => c.id === props.conversationId)
    add(profileWho(conv?.other_user as any))
    for (const p of conv?.participants ?? []) add(profileWho(p as any))
  } else {
    const inServer = props.serverId ? userDataService.getUsersInContext(props.serverId) : []
    for (const u of inServer.length ? inServer : userDataService.getAllUsers()) {
      add({ id: u.id, username: u.username, displayName: u.displayName, domain: u.domain, isLocal: u.isLocal })
    }
    for (const m of foundMembers.values()) add(m)
  }
  members.value = [...out.values()]
}

// ---------------------------------------------------------------------------
// Encrypted messages, searched on this device
// ---------------------------------------------------------------------------

const crawlShown = computed(() =>
  encrypted.crawlRooms.value > 0 || encrypted.state.value === 'locked' || encrypted.unreadable.value > 0)

const formatDay = (ms: number) =>
  new Intl.DateTimeFormat(locale.value, { year: 'numeric', month: 'long', day: 'numeric' }).format(new Date(ms))

const crawlText = computed(() => {
  const reached = encrypted.reachedAt.value
  switch (encrypted.state.value) {
    case 'locked':
      return t('messageSearch.encryptedLocked')
    case 'running':
      return reached === null
        ? t('messageSearch.encryptedSearching')
        : t('messageSearch.encryptedSearchedBack', { date: formatDay(reached) })
    case 'stopped':
      return reached === null
        ? t('messageSearch.encryptedStopped')
        : t('messageSearch.encryptedStoppedAt', { date: formatDay(reached) })
    case 'error':
      return t('messageSearch.encryptedError')
    case 'done':
      return t('messageSearch.encryptedDone')
    default:
      return ''
  }
})

/** Announced once per state, not on every page. */
const crawlAnnouncement = computed(() =>
  encrypted.state.value === 'running' ? t('messageSearch.encryptedSearching') : crawlText.value)

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

const pageInput = computed<PageInput>(() => ({
  server: results.value,
  page: page.value,
  pageSize: SEARCH_PAGE_SIZE,
  serverPageCount: pageCount.value,
  sort: sort.value,
  fuzzy: fuzzy.value,
  before: before.value,
}))

watch(() => localWindow(pageInput.value, encrypted.results.value.length), w => encrypted.setWindow(w), { immediate: true })

const merged = computed(() => mergeSearchPage({
  ...pageInput.value,
  local: encrypted.results.value,
  windowed: encrypted.windowed.value,
}))

/** Similar server rows that gave way to exact local results are not counted. */
const resultCount = computed(() => {
  const server = merged.value.serverPageCount > 0 ? Math.min(total.value ?? 0, SEARCH_TOTAL_CAP) : 0
  return server + encrypted.results.value.length
})
const countCapped = computed(() =>
  (merged.value.serverPageCount > 0 && totalCapped.value) || encrypted.capped.value)

// Similar server rows that give way to local results leave fewer pages: stay on the last.
watch(() => merged.value.serverPageCount === 0 && page.value > 0 && page.value >= merged.value.pageCount, (past) => {
  if (past) page.value = Math.max(0, merged.value.pageCount - 1)
})

const channelName = (id: string): string =>
  serverChannelStore.channels.find(c => c.id === id)?.name ?? t('messageSearch.unknownChannel')

/** Consecutive results from one channel share a heading; a conversation needs none. */
const groups = computed(() => {
  const out: Array<{ key: string; label: string | null; icon: string; messages: Message[] }> = []
  for (const message of merged.value.messages) {
    const where = message.thread_id ? `thread:${message.thread_id}` : message.channel_id ?? message.conversation_id ?? ''
    const last = out[out.length - 1]
    if (last && last.key.startsWith(`${where}|`)) {
      last.messages.push(message)
      continue
    }
    const label = props.conversationId || !message.channel_id
      ? null
      : message.thread_id
        ? t('messageSearch.threadIn', { channel: channelName(message.channel_id) })
        : channelName(message.channel_id)
    out.push({ key: `${where}|${out.length}`, label, icon: message.thread_id ? 'thread' : 'hash', messages: [message] })
  }
  return out
})

const pageWindow = computed(() => {
  const count = merged.value.pageCount
  const first = Math.max(0, Math.min(page.value - 2, count - 5))
  return Array.from({ length: Math.min(5, count) }, (_, i) => first + i)
})

const formatCount = (n: number) => new Intl.NumberFormat(locale.value).format(n)

const highlightWords = (query: string | null | undefined): string[] =>
  query ? highlightTerms(query).split(' ').filter(Boolean) : []
const resultHighlight = computed(() => highlightWords(lastParams.value?.p_query))

const runSearch = async (targetPage: number) => {
  tokens.value = tokens.value.map(tok => resolveToken(tok, { members: members.value, channels: channels.value }))
  if (targetPage === 0) {
    void encrypted.search(buildSearchParams({ text: text.value, tokens: tokens.value }, scope.value, { sort: sort.value }), sort.value)
  }
  await execute(targetPage)
  bodyRef.value?.scrollTo({ top: 0 })
}

/** Pages of local results alone need no server round trip. */
const goToPage = (target: number) => {
  if (merged.value.serverPageCount === 0) {
    page.value = target
    bodyRef.value?.scrollTo({ top: 0 })
    return
  }
  void runSearch(target)
}

const changeSort = (value: SearchSort) => {
  if (sort.value === value) return
  sort.value = value
  void runSearch(0)
}

const loadRecent = (entry: string) => {
  const parsed = parseSearchQuery(entry)
  tokens.value = parsed.tokens
  text.value = parsed.text
  void runSearch(0)
}

const openMessage = (message: Message) => {
  emit('message-click', message, highlightTerms(text.value) || undefined)
  emit('close')
}

const focusInput = () => {
  nextTick(() => queryInputRef.value?.focus())
}

watch(() => props.show, (open) => {
  if (open) {
    loadMembers()
  } else {
    reset()
    encrypted.clear()
  }
}, { immediate: true })

watch(() => [props.serverId, props.conversationId], () => {
  foundMembers.clear()
  memberQuerySeq++
  if (!props.show) return
  loadMembers()
  if (lastParams.value) void runSearch(0)
})
</script>

<style scoped>
.search-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.search-bar {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-4);
  border-bottom: 1px solid var(--border-secondary);
}

.search-bar-input {
  flex: 1;
  min-width: 0;
}

.search-close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  flex-shrink: 0;
  border: 1px solid var(--border-primary);
  border-radius: var(--radius-md);
  background: var(--bg-hover);
  color: var(--text-secondary);
  cursor: pointer;
}

.search-close:hover {
  color: var(--text-primary);
  border-color: var(--border-hover);
}

.search-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: var(--space-3) var(--space-4) var(--space-4);
}

.search-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.search-count {
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-semibold);
}

.search-sort {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--border-primary);
  border-radius: var(--radius-md);
  background: var(--background-tertiary);
}

.search-sort-option {
  padding: var(--space-1) var(--space-3);
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-size-xs);
  cursor: pointer;
}

.search-sort-option.active {
  background: var(--background-modifier-selected);
  color: var(--text-primary);
}

.search-sort-option:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.search-e2ee {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin: var(--space-2) 0 var(--space-3);
  color: var(--text-muted);
  font-size: var(--font-size-xs);
}

.search-similar {
  margin: 0 0 var(--space-3);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

.search-crawl {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0 0 var(--space-3);
}

.search-crawl-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--font-size-xs);
}

.search-crawl-unreadable {
  color: var(--text-muted);
}

.search-results {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  transition: opacity var(--transition-fast);
}

.search-results.stale {
  opacity: 0.6;
}

.search-group {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}

.search-group-title {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin: 0;
  color: var(--text-muted);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-semibold);
}

.search-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  padding: var(--space-12) var(--space-4);
  text-align: center;
  color: var(--text-secondary);
}

.search-state h3 {
  margin: 0;
  color: var(--text-primary);
  font-size: var(--font-size-lg);
  font-weight: var(--font-weight-semibold);
}

.search-state p {
  margin: 0;
  max-width: 420px;
  font-size: var(--font-size-sm);
}

.search-state-icon {
  color: var(--text-muted);
}

.search-recent {
  width: 100%;
  max-width: 420px;
  margin-top: var(--space-4);
  text-align: left;
}

.search-recent-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: var(--space-2);
  color: var(--text-muted);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-semibold);
}

.search-recent-item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  padding: var(--space-2) var(--space-3);
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  text-align: left;
  cursor: pointer;
}

.search-recent-item span {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.search-recent-item:hover {
  background: var(--background-modifier-hover);
  color: var(--text-primary);
}

.search-link {
  border: none;
  background: none;
  color: var(--text-link);
  font-size: var(--font-size-xs);
  cursor: pointer;
}

.search-button {
  padding: var(--space-2) var(--space-4);
  border: none;
  border-radius: var(--radius-md);
  background: var(--harmony-primary-fill);
  color: var(--text-on-primary);
  font-size: var(--font-size-sm);
  cursor: pointer;
}

.search-button:hover {
  background: var(--harmony-primary-fill-hover);
}

.search-pager {
  display: flex;
  justify-content: center;
  flex-wrap: wrap;
  gap: var(--space-1);
  padding-top: var(--space-2);
}

.search-page {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-width: 32px;
  justify-content: center;
  padding: var(--space-1) var(--space-2);
  border: 1px solid var(--border-primary);
  border-radius: var(--radius-sm);
  background: var(--background-secondary);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  cursor: pointer;
}

.search-page.active {
  background: var(--harmony-primary-fill);
  border-color: var(--harmony-primary);
  color: var(--text-on-primary);
}

.search-page:disabled:not(.active) {
  opacity: 0.5;
  cursor: not-allowed;
}

.search-page:hover:not(:disabled):not(.active) {
  color: var(--text-primary);
  border-color: var(--border-hover);
}
</style>

<style>
.message-search-modal.modal-container {
  height: min(90 * var(--app-vh), 900px);
}

.message-search-modal .modal-body {
  max-height: none;
  overflow: hidden;
}
</style>
