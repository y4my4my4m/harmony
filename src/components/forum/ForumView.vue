<template>
  <div class="forum-view" data-testid="forum-view">
    <div class="forum-scroll">
      <div class="forum-toolbar">
        <div class="forum-search">
          <Icon name="search" :size="16" aria-hidden="true" />
          <input
            v-model="query"
            type="search"
            :placeholder="t('forum.search.placeholder')"
            :aria-label="t('forum.search.label')"
            data-testid="forum-search"
            @keydown.enter.prevent="startPost(query)"
          />
        </div>
        <div class="forum-toolbar-controls">
          <label class="forum-select">
            <span class="sr-only">{{ t('forum.sort.label') }}</span>
            <select v-model="sort" data-testid="forum-sort" :aria-label="t('forum.sort.label')" @change="writeView('sort')">
              <option value="activity">{{ t('forum.sort.activity') }}</option>
              <option value="creation">{{ t('forum.sort.creation') }}</option>
            </select>
          </label>
          <div class="forum-layout-switch" role="group" :aria-label="t('forum.layout.label')">
            <button
              type="button"
              :aria-pressed="layout === 'list'"
              :title="t('forum.layout.list')"
              :aria-label="t('forum.layout.list')"
              data-testid="forum-layout-list"
              @click="setLayout('list')"
            >
              <Icon name="list" :size="16" aria-hidden="true" />
            </button>
            <button
              type="button"
              :aria-pressed="layout === 'gallery'"
              :title="t('forum.layout.gallery')"
              :aria-label="t('forum.layout.gallery')"
              data-testid="forum-layout-gallery"
              @click="setLayout('gallery')"
            >
              <Icon name="grid" :size="16" aria-hidden="true" />
            </button>
          </div>
          <button
            v-if="canPost"
            type="button"
            class="forum-new-btn"
            data-testid="forum-new-post-btn"
            @click="startPost(query)"
          >
            <Icon name="plus" :size="16" aria-hidden="true" />
            <span>{{ t('forum.newPost.button') }}</span>
          </button>
        </div>
      </div>

      <div v-if="tags.length" class="forum-filter" role="group" :aria-label="t('forum.tags.filterLabel')">
        <ForumTagChip
          v-for="tag in tags"
          :key="tag.id"
          :tag="tag"
          interactive
          :selected="filterTags.includes(tag.id)"
          @toggle="toggleFilter"
        />
        <button v-if="filterTags.length" type="button" class="forum-filter-clear" data-testid="forum-filter-clear" @click="filterTags = []">
          {{ t('forum.tags.clear') }}
        </button>
      </div>

      <details v-if="guidelines" class="forum-guidelines" :open="guidelinesOpen" @toggle="onGuidelinesToggle">
        <summary>{{ t('forum.guidelines.title') }}</summary>
        <MarkdownContent :content="guidelines" />
      </details>

      <ForumNewPost
        v-if="composing"
        :key="composeKey"
        :channel-id="channelId"
        :channel-name="channel?.name"
        :server-id="serverId"
        :tags="tags"
        :can-moderate="canManageThreads"
        :require-tag="settings.require_tag"
        :initial-title="composeTitle"
        @cancel="composing = false"
        @created="onCreated"
      />

      <p v-if="loadError" class="forum-error" role="alert">{{ t('forum.list.failed') }}</p>

      <ul
        v-if="shownPosts.length"
        class="forum-posts"
        :class="layout"
        :aria-label="t('forum.list.label')"
        data-testid="forum-posts"
      >
        <ForumPostCard
          v-for="post in shownPosts"
          :key="post.id"
          :post="post"
          :layout="layout"
          :server-id="serverId"
          :active="post.id === openPostId"
          :unread="isUnread(post)"
          :media-hidden="mediaHidden"
          :reaction="defaultReaction"
          @open="openPost"
          @react="react"
        />
      </ul>
      <EmptyState
        v-else-if="!loading && !loadError"
        icon="message-square"
        :title="emptyTitle"
        :description="emptyDescription"
      />

      <div v-if="loading" class="forum-loading" role="status">{{ t('forum.list.loading') }}</div>
      <div ref="sentinel" class="forum-sentinel" aria-hidden="true"></div>
      <button
        v-if="hasMore && !loading"
        type="button"
        class="forum-more"
        @click="loadMore"
      >
        {{ t('forum.list.more') }}
      </button>

      <section class="forum-closed" :aria-label="t('forum.closed.title')">
        <button
          type="button"
          class="forum-closed-toggle"
          :aria-expanded="showClosed"
          data-testid="forum-closed-toggle"
          @click="toggleClosed"
        >
          <Icon :name="showClosed ? 'chevron-down' : 'chevron-right'" :size="14" aria-hidden="true" />
          {{ t('forum.closed.title') }}
        </button>
        <ul v-if="showClosed && shownClosed.length" class="forum-posts" :class="layout" data-testid="forum-closed-posts">
          <ForumPostCard
            v-for="post in shownClosed"
            :key="post.id"
            :post="post"
            :layout="layout"
            :server-id="serverId"
            :active="post.id === openPostId"
            :unread="isUnread(post)"
            :media-hidden="mediaHidden"
            :reaction="defaultReaction"
            @open="openPost"
            @react="react"
          />
        </ul>
        <p v-else-if="showClosed && !closedLoading" class="forum-closed-empty">{{ t('forum.closed.empty') }}</p>
        <button v-if="showClosed && closedHasMore && !closedLoading" type="button" class="forum-more" @click="loadClosed(true)">
          {{ t('forum.list.more') }}
        </button>
      </section>
    </div>

    <ThreadView
      :is-visible="!!openPostId"
      :thread-id="openPostId ?? undefined"
      :channel-id="channelId"
      @close="openPostId = null"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from '@/components/common/Icon.vue'
import EmptyState from '@/components/common/EmptyState.vue'
import MarkdownContent from '@/components/MarkdownContent.vue'
import ThreadView from '@/components/threads/ThreadView.vue'
import ForumNewPost from '@/components/forum/ForumNewPost.vue'
import ForumPostCard from '@/components/forum/ForumPostCard.vue'
import ForumTagChip from '@/components/forum/ForumTagChip.vue'
import { forumService, type ForumLayout, type ForumPost, type ForumSort } from '@/services/ForumService'
import { useForumStore } from '@/stores/useForum'
import { useThreadsStore } from '@/stores/useThreads'
import { useReactionsStore } from '@/stores/useReactions'
import { useServerChannelStore } from '@/stores/useServerChannel'
import { useNotificationStore } from '@/stores/useNotification'
import { useChannelMessagePermissions } from '@/composables/useChannelMessagePermissions'
import { useServerMediaHidden } from '@/composables/useInstanceMediaHidden'
import { useUnreadCounts } from '@/composables/useUnreadCounts'
import { markChannelRead } from '@/services/readState'
import { threadService } from '@/services/ThreadService'
import { userEventChannel } from '@/services/UserEventChannel'
import { isPostUnread, mergeFirstPage, splitPosts } from '@/utils/forumPosts'
import { userStorage } from '@/utils/userScopedStorage'
import { debug } from '@/utils/debug'
import type { Emoji } from '@/types'

const props = defineProps<{ channelId: string; serverId?: string | null }>()

const { t } = useI18n()
const forumStore = useForumStore()
const threadsStore = useThreadsStore()
const reactionsStore = useReactionsStore()
const serverChannelStore = useServerChannelStore()

const channel = computed(() => serverChannelStore.channels.find((c) => c.id === props.channelId) ?? null)
const serverId = computed(() => props.serverId ?? channel.value?.server_id ?? serverChannelStore.currentServerId ?? null)
const settings = computed(() => forumStore.settingsOf(props.channelId))
const tags = computed(() => forumStore.tagsOf(props.channelId))
const guidelines = computed(() => (channel.value?.description ?? '').trim())
const mediaHidden = useServerMediaHidden(() => serverId.value)
const { canManageThreads, canSendMessages } = useChannelMessagePermissions(serverId, () => props.channelId)
const canPost = computed(() => canSendMessages.value)

const defaultReaction = computed(() => {
  const s = settings.value
  if (s.default_reaction_emoji_id) return { emoji: null, emojiId: s.default_reaction_emoji_id }
  if (s.default_reaction_emoji) return { emoji: s.default_reaction_emoji, emojiId: null }
  return null
})

// The viewer's sort and layout, per forum on this device; the forum's defaults otherwise.
const viewKey = computed(() => `forum-view:${props.channelId}`)
const sort = ref<ForumSort>('activity')
const layout = ref<ForumLayout>('list')
const readView = () => {
  let saved: { sort?: ForumSort; layout?: ForumLayout } = {}
  try {
    saved = JSON.parse(userStorage.getItem(viewKey.value) || '{}')
  } catch { /* storage unavailable */ }
  sort.value = saved.sort === 'activity' || saved.sort === 'creation' ? saved.sort : settings.value.default_sort
  layout.value = saved.layout === 'list' || saved.layout === 'gallery' ? saved.layout : settings.value.default_layout
}
// Written when the viewer picks, so a forum default changed later still reaches viewers who never did.
const writeView = (picked: 'sort' | 'layout') => {
  try {
    const saved = JSON.parse(userStorage.getItem(viewKey.value) || '{}')
    saved[picked] = picked === 'sort' ? sort.value : layout.value
    userStorage.setItem(viewKey.value, JSON.stringify(saved))
  } catch { /* storage unavailable */ }
}
const setLayout = (value: ForumLayout) => {
  layout.value = value
  writeView('layout')
}

const query = ref('')
const filterTags = ref<string[]>([])
const posts = ref<ForumPost[]>([])
const hasMore = ref(false)
const loading = ref(false)
const loadError = ref(false)
const showClosed = ref(false)
const closedPosts = ref<ForumPost[]>([])
const closedHasMore = ref(false)
const closedLoading = ref(false)
const openPostId = ref<string | null>(null)
const composing = ref(false)
const composeTitle = ref('')
const composeKey = ref(0)
const sentinel = ref<HTMLElement | null>(null)
const guidelinesOpen = ref(false)

// Fields a thread:update broadcast changes; the list draws the store's copy over its own.
const live = (post: ForumPost): ForumPost => {
  const row = threadsStore.byId[post.id]
  if (!row) return post
  return {
    ...post,
    name: row.name ?? post.name,
    archived: row.archived ?? post.archived,
    auto_archived: row.auto_archived ?? post.auto_archived,
    locked: row.locked ?? post.locked,
    pinned: (row as { pinned?: boolean }).pinned ?? post.pinned,
    applied_tags: (row as { applied_tags?: string[] }).applied_tags ?? post.applied_tags,
    message_count: row.message_count ?? post.message_count,
    last_message_at: row.last_message_at ?? post.last_message_at,
  }
}

// Both lists come from every loaded row in its live state: a post a person closes or reopens,
// here or elsewhere, changes list at once, and a reply or a pin moves it.
const lists = computed(() => splitPosts([...posts.value, ...closedPosts.value].map(live), sort.value))
const shownPosts = computed(() => lists.value.open)
const shownClosed = computed(() => lists.value.closed)

const isUnread = (post: ForumPost): boolean =>
  post.id !== openPostId.value
  && isPostUnread(post.last_message_at, forumStore.readAt[post.id] ?? post.last_read_at)

// The panel's Close, Reopen and Lock write archived on the open post's entry; the row says whether
// the close is a person's (auto_archived), which thread:update also delivers where Realtime runs.
const openPostArchived = () =>
  [openPostId.value, openPostId.value ? threadsStore.byId[openPostId.value]?.archived : undefined] as const
watch(openPostArchived, async ([id, now], [previousId, before]) => {
  if (!id || id !== previousId || now === undefined || before === undefined || now === before) return
  try {
    const row = await threadService.getThreadRow(id)
    if (row) threadsStore.upsert(row)
  } catch (error) {
    debug.warn('Failed to read the post after its state changed:', error)
  }
})

const emptyTitle = computed(() => (query.value.trim() || filterTags.value.length)
  ? t('forum.list.noMatchTitle') : t('forum.list.emptyTitle'))
const emptyDescription = computed(() => (query.value.trim() || filterTags.value.length)
  ? t('forum.list.noMatch') : t('forum.list.empty'))

let seq = 0
const listOptions = (archived: boolean) => ({
  sort: sort.value,
  tagIds: filterTags.value,
  query: query.value,
  archived,
})

const load = async () => {
  const current = ++seq
  loading.value = true
  loadError.value = false
  try {
    const page = await forumService.listPosts(props.channelId, listOptions(false))
    if (current !== seq) return
    posts.value = page.posts
    hasMore.value = page.hasMore
    prime(page.posts)
  } catch (error) {
    if (current !== seq) return
    debug.error('Failed to list forum posts:', error)
    loadError.value = true
  } finally {
    if (current === seq) loading.value = false
  }
  if (showClosed.value) void loadClosed(false)
}

const loadMore = async () => {
  if (loading.value || !hasMore.value) return
  const last = posts.value[posts.value.length - 1]
  const current = seq
  loading.value = true
  try {
    const page = await forumService.listPosts(props.channelId, { ...listOptions(false), after: last })
    if (current !== seq) return
    const known = new Set(posts.value.map((p) => p.id))
    posts.value.push(...page.posts.filter((p) => !known.has(p.id)))
    hasMore.value = page.hasMore
    prime(page.posts)
  } catch (error) {
    debug.error('Failed to list more forum posts:', error)
  } finally {
    if (current === seq) loading.value = false
  }
}

const loadClosed = async (more: boolean) => {
  closedLoading.value = true
  const current = seq
  try {
    const after = more ? closedPosts.value[closedPosts.value.length - 1] : null
    const page = await forumService.listPosts(props.channelId, { ...listOptions(true), after })
    if (current !== seq) return
    closedPosts.value = more ? [...closedPosts.value, ...page.posts] : page.posts
    closedHasMore.value = page.hasMore
    prime(page.posts)
  } catch (error) {
    debug.error('Failed to list closed forum posts:', error)
  } finally {
    closedLoading.value = false
  }
}

const toggleClosed = () => {
  showClosed.value = !showClosed.value
  if (showClosed.value) void loadClosed(false)
}

// Posts enter the thread index, so thread:* broadcasts reach them; their read markers enter the store.
const prime = (list: ForumPost[]) => {
  forumStore.primeReads(list)
  for (const post of list) {
    const held = threadsStore.byId[post.id]
    if (held) {
      // The entry keeps what broadcasts gave it. A close or reopen made in this session wrote
      // archived alone, so where the row agrees on archived its auto_archived is the newer one.
      if (!!held.archived === post.archived) held.auto_archived = post.auto_archived
      continue
    }
    threadsStore.upsert({
      id: post.id,
      channel_id: post.channel_id,
      name: post.name,
      created_by: post.created_by ?? '',
      created_at: post.created_at,
      archived: post.archived,
      auto_archived: post.auto_archived,
      locked: post.locked,
      message_count: post.message_count,
      member_count: post.member_count,
      last_message_at: post.last_message_at ?? undefined,
      is_member: post.is_member,
      applied_tags: post.applied_tags,
      pinned: post.pinned,
    } as never)
  }
}

// A post opened or bumped elsewhere: the first page is read again and merged into the loaded rows,
// which keeps the later pages and the scroll position.
const refreshHead = async () => {
  if (loading.value) {
    scheduleReload()
    return
  }
  const current = seq
  try {
    const page = await forumService.listPosts(props.channelId, listOptions(false))
    if (current !== seq) return
    posts.value = mergeFirstPage(posts.value, page.posts)
    prime(page.posts)
  } catch (error) {
    debug.error('Failed to refresh forum posts:', error)
  }
}

let reloadTimer: ReturnType<typeof setTimeout> | null = null
const scheduleReload = () => {
  if (reloadTimer) clearTimeout(reloadTimer)
  reloadTimer = setTimeout(() => {
    reloadTimer = null
    void refreshHead()
  }, 400)
}

const toggleFilter = (id: string) => {
  filterTags.value = filterTags.value.includes(id)
    ? filterTags.value.filter((x) => x !== id)
    : [...filterTags.value, id]
}

const startPost = (title = '') => {
  if (!canPost.value) return
  composeTitle.value = title.trim()
  composeKey.value += 1
  composing.value = true
}

const onCreated = (threadId: string) => {
  composing.value = false
  query.value = ''
  openPostId.value = threadId
  void load()
}

const openPost = (post: ForumPost) => {
  openPostId.value = post.id
}

const react = async (post: ForumPost) => {
  const r = defaultReaction.value
  if (!r || !post.starter) return
  const emojiId = r.emojiId ?? r.emoji!
  const emoji: Emoji | undefined = r.emojiId ? undefined : ({ id: r.emoji!, name: r.emoji!, url: '' } as Emoji)
  const before = { reacted: post.reacted, count: post.reaction_count }
  const target = [...posts.value, ...closedPosts.value].filter((p) => p.id === post.id)
  for (const p of target) {
    p.reacted = !before.reacted
    p.reaction_count = Math.max(0, before.count + (before.reacted ? -1 : 1))
  }
  const result = await reactionsStore.toggleReaction(post.starter.id, emojiId, undefined, emoji)
  if (!result.success) {
    for (const p of target) {
      p.reacted = before.reacted
      p.reaction_count = before.count
    }
  }
}

const onGuidelinesToggle = (event: Event) => {
  guidelinesOpen.value = (event.target as HTMLDetailsElement).open
}

// New posts of this forum arrive as thread:insert broadcasts.
const channelThreadIds = computed(() =>
  threadsStore.channelThreads(props.channelId, { includeArchived: true }).map((thread) => thread.id))
watch(channelThreadIds, (ids, previous) => {
  const known = new Set([...posts.value, ...closedPosts.value].map((p) => p.id))
  const before = new Set(previous ?? [])
  if (ids.some((id) => !known.has(id) && !before.has(id))) scheduleReload()
  const gone = [...known].filter((id) => !ids.includes(id) && before.has(id))
  if (gone.length) {
    posts.value = posts.value.filter((p) => !gone.includes(p.id))
    closedPosts.value = closedPosts.value.filter((p) => !gone.includes(p.id))
    if (openPostId.value && gone.includes(openPostId.value)) openPostId.value = null
  }
})

let queryTimer: ReturnType<typeof setTimeout> | null = null
watch(query, () => {
  if (queryTimer) clearTimeout(queryTimer)
  queryTimer = setTimeout(() => { queryTimer = null; void load() }, 250)
})
watch([sort, () => filterTags.value.join(',')], () => void load())

watch(() => props.channelId, async (id) => {
  // A list read of the forum being left is still in flight; its answer belongs to no list here.
  seq += 1
  loading.value = false
  loadError.value = false
  openPostId.value = null
  composing.value = false
  query.value = ''
  filterTags.value = []
  posts.value = []
  hasMore.value = false
  closedPosts.value = []
  closedHasMore.value = false
  showClosed.value = false
  await forumStore.load(id)
  if (props.channelId !== id) return
  readView()
  void load()
}, { immediate: true })

// Opening the forum reads it: posts opened since the last visit, and mentions inside its posts.
// A post or mention that arrives while the forum is on screen is read as it arrives.
const { getUnreadCount } = useUnreadCounts()
const notificationStore = useNotificationStore()
const forumUnread = computed(() => {
  const unread = getUnreadCount({ channelId: props.channelId })
  return (unread?.unread_messages ?? 0) > 0
    || (unread?.unread_mentions ?? 0) > 0
    || notificationStore.unreadChannelMentions(props.channelId) > 0
})
const pageVisible = ref(typeof document === 'undefined' || document.visibilityState !== 'hidden')
const onVisibility = () => { pageVisible.value = document.visibilityState !== 'hidden' }
let readingForum: string | null = null
watch([() => props.channelId, forumUnread, pageVisible], async () => {
  const id = props.channelId
  if (!forumUnread.value || !pageVisible.value || readingForum === id) return
  readingForum = id
  try {
    await markChannelRead(id)
  } catch (error) {
    debug.warn('Failed to mark the forum read:', error)
  } finally {
    if (readingForum === id) readingForum = null
  }
}, { immediate: true })

let stopThreadRead: (() => void) | null = null

// Settings changed by a manager: tags and the default reaction redraw; a removed tag leaves the filter.
watch(tags, (list) => {
  const ids = new Set(list.map((tag) => tag.id))
  if (filterTags.value.some((id) => !ids.has(id))) filterTags.value = filterTags.value.filter((id) => ids.has(id))
})

let observer: IntersectionObserver | null = null
onMounted(() => {
  document.addEventListener('visibilitychange', onVisibility)
  // A post read in another session of this account.
  stopThreadRead = userEventChannel.on('thread:read', (payload) => forumStore.applyRead(payload))
  if (typeof IntersectionObserver === 'undefined' || !sentinel.value) return
  observer = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) void loadMore()
  }, { rootMargin: '400px' })
  observer.observe(sentinel.value)
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibility)
  stopThreadRead?.()
  observer?.disconnect()
  if (reloadTimer) clearTimeout(reloadTimer)
  if (queryTimer) clearTimeout(queryTimer)
})

defineExpose({ startPost, reload: load })
</script>

<style scoped>
.forum-view {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  background: var(--background-primary);
}

.forum-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 24px 32px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.forum-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.forum-search {
  flex: 1 1 240px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--background-secondary);
  color: var(--text-muted);
}

.forum-search input {
  flex: 1;
  min-width: 0;
  padding: 9px 0;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
}

.forum-search input:focus {
  outline: none;
}

.forum-search:focus-within {
  outline: 2px solid var(--border-focus);
  outline-offset: 1px;
}

.forum-toolbar-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}

.forum-select select {
  padding: 7px 8px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--background-secondary);
  color: var(--text-primary);
  font: inherit;
  font-size: 13px;
}

.forum-layout-switch {
  display: inline-flex;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  overflow: hidden;
}

.forum-layout-switch button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 32px;
  border: none;
  background: var(--background-secondary);
  color: var(--text-secondary);
  cursor: pointer;
}

.forum-layout-switch button[aria-pressed='true'] {
  background: var(--background-tertiary);
  color: var(--text-primary);
}

.forum-new-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  border: none;
  border-radius: 6px;
  background: var(--harmony-primary-fill);
  color: var(--text-on-primary);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

.forum-filter {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.forum-filter-clear {
  border: none;
  background: none;
  color: var(--text-link);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.forum-guidelines {
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--background-secondary);
  padding: 8px 12px;
}

.forum-guidelines summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--text-secondary);
}

.forum-guidelines :deep(.markdown-content) {
  margin-top: 8px;
  color: var(--text-primary);
  font-size: 14px;
}

.forum-posts {
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.forum-posts.gallery {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 12px;
}

.forum-error,
.forum-loading,
.forum-closed-empty {
  margin: 0;
  font-size: 13px;
  color: var(--text-muted);
}

.forum-error {
  color: var(--text-danger);
}

.forum-sentinel {
  height: 1px;
}

.forum-more {
  align-self: center;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  background: var(--background-secondary);
  color: var(--text-primary);
  padding: 6px 14px;
  font: inherit;
  cursor: pointer;
}

.forum-closed {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 8px;
}

.forum-closed-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  align-self: flex-start;
  border: none;
  background: none;
  color: var(--text-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: 700;
  text-transform: uppercase;
  cursor: pointer;
}

@media (max-width: 768px) {
  .forum-scroll {
    padding: 12px 12px 24px;
  }

  .forum-toolbar-controls {
    width: 100%;
    justify-content: space-between;
  }

  .forum-posts.gallery {
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 8px;
  }
}
</style>
