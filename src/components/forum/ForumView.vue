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
            @keydown.enter="onSearchEnter"
            @compositionstart="searchIme.compositionStart()"
            @compositionend="searchIme.compositionEnd($event)"
            @blur="searchIme.reset()"
          />
        </div>
        <div class="forum-toolbar-controls">
          <label class="forum-select">
            <span class="sr-only">{{ t('forum.sort.label') }}</span>
            <select v-model="sort" data-testid="forum-sort" :aria-label="t('forum.sort.label')" @change="pickSort">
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
            :disabled="!forumReady"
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

      <div v-if="settingsFailed" class="forum-error forum-settings-failed" role="alert">
        <span data-testid="forum-settings-load-error">{{ t('forum.settings.loadFailed') }}</span>
        <button type="button" class="forum-retry" data-testid="forum-settings-retry" @click="readSettings(true)">
          {{ t('common.retry') }}
        </button>
      </div>

      <ForumNewPost
        v-if="composing"
        ref="composer"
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
          :default-reaction="defaultReaction"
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
            :default-reaction="defaultReaction"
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
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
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
import { useProfileStore } from '@/stores/useProfile'
import { isOptimisticThreadId, useThreadsStore, type StoredThread } from '@/stores/useThreads'
import { useEmojiCacheStore } from '@/stores/useEmojiCache'
import { useReactionsStore } from '@/stores/useReactions'
import { useServerChannelStore } from '@/stores/useServerChannel'
import { useNotificationStore } from '@/stores/useNotification'
import { useChannelMessagePermissions } from '@/composables/useChannelMessagePermissions'
import { useServerMediaHidden } from '@/composables/useInstanceMediaHidden'
import { useUnreadCounts } from '@/composables/useUnreadCounts'
import { markChannelRead } from '@/services/readState'
import { threadService } from '@/services/ThreadService'
import { userEventChannel } from '@/services/UserEventChannel'
import {
  freshPostFields,
  goneFromFirstPage,
  isPostClosed,
  isPostUnread,
  laterOf,
  livePostState,
  mergeFirstPage,
  pageCursor,
  sameFields,
  splitPosts,
  type LivePostState,
} from '@/utils/forumPosts'
import { userStorage } from '@/utils/userScopedStorage'
import { createImeKeyFilter } from '@/utils/editorShortcuts'
import { debug } from '@/utils/debug'
import { reactionGroupOf } from '@/utils/reactionGroups'
import { reactionGroupKey } from '@/utils/reactionUsers'
import type { Message, ReactionGroup } from '@/types'

const props = defineProps<{ channelId: string; serverId?: string | null }>()

const { t } = useI18n()
const forumStore = useForumStore()
const profileStore = useProfileStore()
const threadsStore = useThreadsStore()
const reactionsStore = useReactionsStore()
const emojiCache = useEmojiCacheStore()
const serverChannelStore = useServerChannelStore()

const channel = computed(() => serverChannelStore.channels.find((c) => c.id === props.channelId) ?? null)
const serverId = computed(() => props.serverId ?? channel.value?.server_id ?? serverChannelStore.currentServerId ?? null)
const settings = computed(() => forumStore.settingsOf(props.channelId))
const tags = computed(() => forumStore.tagsOf(props.channelId))
const guidelines = computed(() => (channel.value?.description ?? '').trim())
const mediaHidden = useServerMediaHidden(() => serverId.value)
const { canManageThreads, canSendMessages } = useChannelMessagePermissions(serverId, () => props.channelId)
const canPost = computed(() => canSendMessages.value)
// A new post needs the forum's tags and whether one is required.
const forumReady = computed(() => forumStore.isLoaded(props.channelId))

// At a count of 0, for the posts without reactions. A server emoji removed since has no entry in
// the cache, and takes no new reaction (check_reaction_emoji).
const defaultReaction = computed<ReactionGroup | null>(() => {
  const s = settings.value
  const custom = s.default_reaction_emoji_id ? emojiCache.getEmojiById(s.default_reaction_emoji_id) : null
  if (s.default_reaction_emoji_id ? !custom : !s.default_reaction_emoji) return null
  return reactionGroupOf({
    emoji_id: custom?.id ?? null,
    emoji_name: custom?.name ?? null,
    emoji_url: custom?.url ?? null,
    custom_emoji_content: custom ? null : s.default_reaction_emoji,
  })
})

// The viewer's sort and layout, per forum on this device; the forum's defaults otherwise.
// `picked` is the viewer's sort, sent with each list read; without it list_forum_posts takes the
// forum's default. `sort` is the sort the list is drawn in.
const viewKey = computed(() => `forum-view:${props.channelId}`)
const picked = ref<ForumSort | null>(null)
const sort = ref<ForumSort>('activity')
const layout = ref<ForumLayout>('list')
const readView = () => {
  let saved: { sort?: ForumSort; layout?: ForumLayout } = {}
  try {
    saved = JSON.parse(userStorage.getItem(viewKey.value) || '{}')
  } catch { /* storage unavailable */ }
  picked.value = saved.sort === 'activity' || saved.sort === 'creation' ? saved.sort : null
  sort.value = picked.value ?? settings.value.default_sort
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
const pickSort = () => {
  picked.value = sort.value
  writeView('sort')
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
const composer = ref<InstanceType<typeof ForumNewPost> | null>(null)
const settingsFailed = ref(false)
const sentinel = ref<HTMLElement | null>(null)
const guidelinesOpen = ref(false)

// The live copy last drawn of each loaded row. A copy with the same fields as the last one is the
// last one: its card is not drawn again when another post changes.
const drawn = new WeakMap<ForumPost, ForumPost>()

// Fields a thread:update broadcast changes; the list draws the store's copy over its own.
const live = (post: ForumPost): ForumPost => {
  const row = threadsStore.byId[post.id]
  if (!row) return post
  const copy = {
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
  const last = drawn.get(post)
  if (last && sameFields(last, copy)) return last
  drawn.set(post, copy)
  return copy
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
  sort: picked.value ?? undefined,
  tagIds: filterTags.value,
  query: query.value,
  archived,
})
// The forum and options of the last list read started. A change of sort, filter or search reads
// again; a change back to them before the read starts reads nothing.
const listKey = () => JSON.stringify([props.channelId, picked.value, filterTags.value, query.value.trim()])
let listed = ''
// The settings read of the forum on screen. A list read draws once both have answered: without
// the viewer's pick, the page's own sort, else the forum's default, is the sort it is drawn in.
let settingsRead: Promise<boolean> = Promise.resolve(true)
// List reads in flight under the options of a load, those a later read made stale included: the
// server runs each to its end. A search typed meanwhile waits for none to run (searchQueued), and
// the text typed by then is read once.
let readsInFlight = 0
let searchQueued = false
// Sort the loaded open rows were read in (sort_at): the forum's default when the viewer picked none.
let rowsSort: ForumSort | null = null

// Live fields of this forum's held thread entries, when a list read starts.
const heldNow = () => {
  const held = new Map<string, LivePostState>()
  for (const thread of Object.values(threadsStore.byId)) {
    if (thread.channel_id === props.channelId) held.set(thread.id, livePostState(thread))
  }
  return held
}

const load = async () => {
  const current = ++seq
  const key = listed = listKey()
  const since = heldNow()
  loading.value = true
  loadError.value = false
  readsInFlight += 1
  try {
    const [page] = await Promise.all([forumService.listPosts(props.channelId, listOptions(false)), settingsRead])
    if (current !== seq || key !== listKey()) return
    if (!picked.value) sort.value = page.sort ?? settings.value.default_sort
    posts.value = page.posts
    hasMore.value = page.hasMore
    rowsSort = page.sort ?? null
    prime(page.posts, since)
  } catch (error) {
    if (current !== seq) return
    debug.error('Failed to list forum posts:', error)
    loadError.value = true
  } finally {
    if (current === seq) loading.value = false
    readDone()
  }
  placeHeldArrivals()
  if (showClosed.value) void loadClosed(false)
}

const readDone = () => {
  readsInFlight -= 1
  if (!searchQueued || readsInFlight > 0) return
  searchQueued = false
  if (listKey() !== listed) void load()
}

const loadMore = async () => {
  if (loading.value || !hasMore.value) return
  const current = seq
  const since = heldNow()
  loading.value = true
  try {
    const page = await forumService.listPosts(props.channelId, { ...listOptions(false), after: pageCursor(posts.value) })
    if (current !== seq) return
    const known = new Set(posts.value.map((p) => p.id))
    posts.value.push(...page.posts.filter((p) => !known.has(p.id)))
    hasMore.value = page.hasMore
    prime(page.posts, since)
  } catch (error) {
    debug.error('Failed to list more forum posts:', error)
  } finally {
    if (current === seq) loading.value = false
  }
  placeHeldArrivals()
}

const loadClosed = async (more: boolean) => {
  closedLoading.value = true
  const current = seq
  const since = heldNow()
  readsInFlight += 1
  try {
    const after = more ? pageCursor(closedPosts.value) : null
    const page = await forumService.listPosts(props.channelId, { ...listOptions(true), after })
    if (current !== seq) return
    closedPosts.value = more ? [...closedPosts.value, ...page.posts] : page.posts
    closedHasMore.value = page.hasMore
    prime(page.posts, since)
  } catch (error) {
    debug.error('Failed to list closed forum posts:', error)
  } finally {
    closedLoading.value = false
    readDone()
  }
}

const toggleClosed = () => {
  showClosed.value = !showClosed.value
  if (showClosed.value) void loadClosed(false)
}

// Posts enter the thread index, so thread:* broadcasts reach them; their read markers and the
// reaction counts of their first messages enter the stores.
// A held entry takes the row's fields that nothing wrote while the read ran (`since`).
const prime = (list: ForumPost[], since: Map<string, LivePostState>) => {
  forumStore.primeReads(list)
  reactionsStore.setReactionCounts(Object.fromEntries(list.flatMap((post) =>
    post.starter ? [[post.starter.id, post.starter_reactions]] : [])))
  for (const post of list) {
    const held = threadsStore.byId[post.id]
    if (held) {
      const fresh = freshPostFields(livePostState(post), livePostState(held), since.get(post.id))
      // A reply of this session not yet confirmed holds the activity at its local value.
      if ((held.pending_replies ?? 0) > 0) delete fresh.last_message_at
      if (Object.keys(fresh).length) threadsStore.upsert({ id: post.id, ...fresh } as never)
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
// which keeps the later pages and the scroll position. With `closed`, the shown closed list's first
// page too. With `prune`, loaded rows the first pages leave out within their range go (deleted, or
// out of the list's filters, while no event reached this client). Options changed since the last
// list read leave it to the read they start.
const refreshHead = async (closed = false, prune = false) => {
  if (loading.value) {
    scheduleReload(closed, prune)
    return
  }
  const current = seq
  const key = listKey()
  if (key !== listed) return
  const since = heldNow()
  const heldOpen = [...posts.value]
  const heldClosed = [...closedPosts.value]
  try {
    const [page, closedPage] = await Promise.all([
      forumService.listPosts(props.channelId, listOptions(false)),
      closed && showClosed.value ? forumService.listPosts(props.channelId, listOptions(true)) : null,
    ])
    if (current !== seq || key !== listKey()) return
    // Read in another sort (the forum's default changed, none picked): its sort_at orders nothing
    // loaded, and the pages start the lists.
    const resorted = prune && !!page.sort && !!rowsSort && page.sort !== rowsSort
    if (resorted) {
      if (!picked.value) sort.value = page.sort!
      posts.value = page.posts
      hasMore.value = page.hasMore
      rowsSort = page.sort
    } else {
      const gone = prune ? goneFromFirstPage(heldOpen, page.posts, page.hasMore) : null
      posts.value = mergeFirstPage(gone ? posts.value.filter((p) => !gone.has(p.id)) : posts.value, page.posts)
    }
    prime(page.posts, since)
    if (closedPage && showClosed.value) {
      if (resorted) {
        closedPosts.value = closedPage.posts
        closedHasMore.value = closedPage.hasMore
      } else {
        const gone = prune ? goneFromFirstPage(heldClosed, closedPage.posts, closedPage.hasMore) : null
        closedPosts.value = mergeFirstPage(gone ? closedPosts.value.filter((p) => !gone.has(p.id)) : closedPosts.value, closedPage.posts)
      }
      prime(closedPage.posts, since)
    }
  } catch (error) {
    debug.error('Failed to refresh forum posts:', error)
  }
}

let reloadTimer: ReturnType<typeof setTimeout> | null = null
let reloadClosed = false
let reloadPrune = false
const scheduleReload = (closed = false, prune = false) => {
  if (reloadTimer) clearTimeout(reloadTimer)
  reloadClosed ||= closed
  reloadPrune ||= prune
  reloadTimer = setTimeout(() => {
    reloadTimer = null
    const withClosed = reloadClosed
    const withPrune = reloadPrune
    reloadClosed = false
    reloadPrune = false
    void refreshHead(withClosed, withPrune)
  }, 400)
}

// forum:update and thread:* events sent while the server's server-structure topic was down reached
// no client: the forum's settings and tags and the lists' first pages are read again.
const onStructureResumed = (event: Event) => {
  const resumed = (event as CustomEvent<{ serverId?: string } | null>).detail?.serverId
  if (!resumed || resumed !== serverId.value) return
  void readSettings(true)
  void refreshHead(true, true)
}

const toggleFilter = (id: string) => {
  filterTags.value = filterTags.value.includes(id)
    ? filterTags.value.filter((x) => x !== id)
    : [...filterTags.value, id]
}

// Enter that commits an input method's conversion stays in the search (ImeKeyFilter: Chromium's
// isComposing, WebKit's keyCode 229 just after compositionend).
const searchIme = createImeKeyFilter()
const onSearchEnter = (event: KeyboardEvent) => {
  if (searchIme.isImeKey(event)) return
  event.preventDefault()
  startPost(query.value)
}

// An open form keeps its title, tags, text and picks.
const startPost = (title = '') => {
  if (!canPost.value || !forumReady.value) return
  if (composing.value) {
    composer.value?.focus()
    return
  }
  composeTitle.value = title.trim()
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

const react = (post: ForumPost, reaction: ReactionGroup) => {
  if (post.starter) void reactionsStore.toggleCountedReaction(post.starter.id, reactionGroupKey(reaction), reaction.emoji)
}

const onGuidelinesToggle = (event: Event) => {
  guidelinesOpen.value = (event.target as HTMLDetailsElement).open
}

// New posts of this forum arrive as thread:insert broadcasts, before their first message: such a
// row is drawn as it is (nothing read), and its first message, the card's preview, is
// read once a thread:update counts it. A list read places the rest: a post with messages this
// client never listed (a missed broadcast, a reopened or bumped post) for its reactions and read
// marker, and any post under a search or tag filter, which the server matches. A post sorting
// below the loaded page comes with Load more.
type Arrival = 'draw' | 'read' | 'readClosed' | 'none'

const arrivalSortAt = (row: StoredThread): string => {
  const created = row.created_at
  return (rowsSort ?? sort.value) === 'creation' ? created : (laterOf(row.last_message_at, created) ?? created)
}

const arrivalOf = (row: StoredThread | undefined): Arrival => {
  if (!row || row.channel_id !== props.channelId || !row.created_at) return 'read'
  if (isPostClosed(row) && !row.pinned) return showClosed.value ? 'readClosed' : 'none'
  const cursor = hasMore.value ? pageCursor(posts.value) : null
  if (cursor && !row.pinned) {
    const sortAt = new Date(arrivalSortAt(row)).getTime()
    const cursorAt = new Date(cursor.sort_at).getTime()
    if (sortAt < cursorAt || (sortAt === cursorAt && row.id < cursor.id)) return 'none'
  }
  if (query.value.trim() || filterTags.value.length) return 'read'
  return (row.message_count ?? 0) === 0 ? 'draw' : 'read'
}

// A marker just before the post opened: its first message reads as unread, as list_forum_posts'
// marker (the viewer's join) does, unless the viewer wrote it.
const arrivalPost = (row: StoredThread): ForumPost => {
  const mine = !!row.created_by && row.created_by === profileStore.profileId
  return {
    id: row.id,
    channel_id: row.channel_id,
    name: row.name ?? '',
    created_by: row.created_by || null,
    created_at: row.created_at,
    archived: !!row.archived,
    auto_archived: !!row.auto_archived,
    locked: !!row.locked,
    pinned: !!row.pinned,
    applied_tags: row.applied_tags ?? [],
    message_count: row.message_count ?? 0,
    member_count: row.member_count ?? 0,
    last_message_at: row.last_message_at ?? null,
    sort_at: arrivalSortAt(row),
    is_member: mine,
    starter: null,
    starter_reactions: [],
    last_read_at: mine ? row.created_at : new Date(new Date(row.created_at).getTime() - 1).toISOString(),
  }
}

// Arrivals while a list read runs wait for it: its page may hold them.
const heldArrivals = new Set<string>()
const placeArrivals = (ids: string[]) => {
  if (loading.value) {
    for (const id of ids) heldArrivals.add(id)
    return
  }
  const drawn: ForumPost[] = []
  let read: Arrival = 'none'
  for (const id of ids) {
    const arrival = arrivalOf(threadsStore.byId[id])
    if (arrival === 'draw') drawn.push(arrivalPost(threadsStore.byId[id]))
    else if (arrival === 'readClosed' || (arrival === 'read' && read === 'none')) read = arrival
  }
  if (drawn.length) {
    posts.value = [...drawn, ...posts.value]
    forumStore.primeReads(drawn)
    for (const post of drawn) starterWanted.add(post.id)
  }
  if (read !== 'none') scheduleReload(read === 'readClosed')
}

const placeHeldArrivals = () => {
  if (loading.value || !heldArrivals.size) return
  const known = new Set([...posts.value, ...closedPosts.value].map((p) => p.id))
  const ids = [...heldArrivals].filter((id) => !known.has(id) && threadsStore.byId[id]?.channel_id === props.channelId)
  heldArrivals.clear()
  if (ids.length) placeArrivals(ids)
}

// Posts drawn from their rows whose first message is not read yet.
const starterWanted = reactive(new Set<string>())
const startersDue = computed(() =>
  [...starterWanted].filter((id) => (threadsStore.byId[id]?.message_count ?? 0) > 0))
let starterTimer: ReturnType<typeof setTimeout> | null = null
watch(startersDue, (due) => {
  if (!due.length || starterTimer) return
  starterTimer = setTimeout(() => {
    starterTimer = null
    void readStarters()
  }, 400)
})

const readStarters = async () => {
  const due = startersDue.value
  if (!due.length) return
  for (const id of due) starterWanted.delete(id)
  const forumId = props.channelId
  const counted = due.reduce((sum, id) => sum + (threadsStore.byId[id]?.message_count ?? 0), 0)
  let starters: Map<string, Message>
  try {
    starters = await threadService.firstMessages(due, counted)
  } catch (error) {
    debug.warn('Failed to read the first messages of new posts:', error)
    return
  }
  if (props.channelId !== forumId || !starters.size) return
  const withStarter = (list: ForumPost[]) =>
    list.map((p) => (starters.has(p.id) && !p.starter ? { ...p, starter: starters.get(p.id)! } : p))
  posts.value = withStarter(posts.value)
  closedPosts.value = withStarter(closedPosts.value)
}

const channelThreadIds = computed(() =>
  threadsStore.channelThreads(props.channelId, { includeArchived: true }).map((thread) => thread.id))
// A forum switch changes the ids as well: the switch's own read lists the forum opened.
watch([() => props.channelId, channelThreadIds], ([channelId, ids], [switchedFrom, previous]) => {
  if (channelId !== switchedFrom) return
  const known = new Set([...posts.value, ...closedPosts.value].map((p) => p.id))
  const before = new Set(previous ?? [])
  const arrived = ids.filter((id) => !known.has(id) && !before.has(id) && !isOptimisticThreadId(id))
  if (arrived.length) placeArrivals(arrived)
  const gone = [...known].filter((id) => !ids.includes(id) && before.has(id))
  if (gone.length) {
    posts.value = posts.value.filter((p) => !gone.includes(p.id))
    closedPosts.value = closedPosts.value.filter((p) => !gone.includes(p.id))
    for (const id of gone) starterWanted.delete(id)
    if (openPostId.value && gone.includes(openPostId.value)) openPostId.value = null
  }
})

let queryTimer: ReturnType<typeof setTimeout> | null = null
watch(query, () => {
  if (queryTimer) clearTimeout(queryTimer)
  queryTimer = setTimeout(() => {
    queryTimer = null
    if (listKey() === listed) return
    if (readsInFlight > 0) searchQueued = true
    else void load()
  }, 250)
})
watch([picked, () => filterTags.value.join(',')], () => {
  if (listKey() !== listed) void load()
})

// The forum's settings: tags, whether a post needs one, and the default sort and layout, which
// apply where the viewer picked none.
const readSettings = async (force: boolean) => {
  const id = props.channelId
  settingsFailed.value = false
  settingsRead = forumStore.load(id, force)
  const read = await settingsRead
  if (props.channelId !== id) return
  settingsFailed.value = !read
  readView()
  if (listKey() !== listed) void load()
}

watch(() => props.channelId, () => {
  openPostId.value = null
  composing.value = false
  query.value = ''
  searchQueued = false
  filterTags.value = []
  posts.value = []
  hasMore.value = false
  closedPosts.value = []
  closedHasMore.value = false
  showClosed.value = false
  heldArrivals.clear()
  starterWanted.clear()
  reactionsStore.startReactionCounts()
  // A refresh due for the forum left behind would read this one's list a second time.
  if (reloadTimer) clearTimeout(reloadTimer)
  reloadTimer = null
  reloadClosed = false
  reloadPrune = false
  // The list is read beside the settings, under the viewer's pick or the forum's default sort.
  readView()
  void readSettings(false)
  // A list read of the forum being left is still in flight; its answer belongs to no list here.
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
  window.addEventListener('server-structure:resumed', onStructureResumed)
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
  window.removeEventListener('server-structure:resumed', onStructureResumed)
  stopThreadRead?.()
  reactionsStore.stopReactionCounts()
  observer?.disconnect()
  if (reloadTimer) clearTimeout(reloadTimer)
  if (queryTimer) clearTimeout(queryTimer)
  if (starterTimer) clearTimeout(starterTimer)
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

.forum-new-btn:disabled {
  opacity: 0.6;
  cursor: default;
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

.forum-settings-failed {
  display: flex;
  align-items: center;
  gap: 12px;
}

.forum-retry {
  border: none;
  background: none;
  padding: 0;
  color: var(--text-link);
  font: inherit;
  cursor: pointer;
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
