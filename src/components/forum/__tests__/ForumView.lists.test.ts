/**
 * A forum's lists: open and closed posts follow live thread state, an idle-archived post stays
 * with the open ones, a forum switch drops the list read of the forum left, a new post merges
 * into the loaded pages, a list read updates the posts the thread store holds, Load more reads
 * past the oldest loaded post, the settings and the list are read at once, and opening the
 * forum reads it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, onMounted, reactive } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const forum = vi.hoisted(() => ({ listPosts: vi.fn(), getForum: vi.fn(), markPostRead: vi.fn() }))
const read = vi.hoisted(() => ({ markChannelRead: vi.fn() }))
const events = vi.hoisted(() => ({ handlers: new Map<string, (payload: Record<string, unknown>) => void>() }))
const unread = vi.hoisted(() => ({ rows: null as unknown as Record<string, { unread_messages: number; unread_mentions: number }> }))
const storage = vi.hoisted(() => ({ items: new Map<string, string>() }))
const newPost = vi.hoisted(() => ({ mounts: 0, focus: null as unknown as ReturnType<typeof vi.fn> }))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('@/services/ForumService', () => ({
  forumService: forum,
  DEFAULT_FORUM_SETTINGS: {
    default_sort: 'activity', default_layout: 'list', require_tag: false,
    default_reaction_emoji: null, default_reaction_emoji_id: null,
  },
}))
vi.mock('@/services/ThreadService', () => ({ threadService: {} }))
vi.mock('@/services/readState', () => ({ markChannelRead: read.markChannelRead }))
vi.mock('@/services/UserEventChannel', () => ({
  userEventChannel: {
    on: (event: string, handler: (payload: Record<string, unknown>) => void) => {
      events.handlers.set(event, handler)
      return () => events.handlers.delete(event)
    },
  },
}))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/stores/useReactions', () => ({
  useReactionsStore: () => ({
    startReactionCounts: () => {}, stopReactionCounts: () => {}, setReactionCounts: () => {}, toggleCountedReaction: vi.fn(),
  }),
}))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ channels: [], currentServerId: 'server' }),
}))
vi.mock('@/stores/useNotification', () => ({
  useNotificationStore: () => ({ unreadChannelMentions: () => 0 }),
}))
vi.mock('@/composables/useChannelMessagePermissions', () => ({
  useChannelMessagePermissions: () => ({ canManageThreads: { value: false }, canSendMessages: { value: true } }),
}))
vi.mock('@/composables/useInstanceMediaHidden', () => ({ useServerMediaHidden: () => ({ value: false }) }))
vi.mock('@/composables/useUnreadCounts', () => ({
  useUnreadCounts: () => ({ getUnreadCount: ({ channelId }: { channelId: string }) => unread.rows[channelId] ?? null }),
}))
vi.mock('@/utils/userScopedStorage', () => ({
  userStorage: {
    getItem: (key: string) => storage.items.get(key) ?? null,
    setItem: (key: string, value: string) => storage.items.set(key, value),
  },
}))
vi.mock('@/components/common/Icon.vue', () => ({ default: { template: '<span />' } }))
vi.mock('@/components/common/EmptyState.vue', () => ({ default: { template: '<div data-testid="empty" />' } }))
vi.mock('@/components/MarkdownContent.vue', () => ({ default: { template: '<div />' } }))
vi.mock('@/components/threads/ThreadView.vue', () => ({ default: { template: '<div />' } }))
vi.mock('@/components/forum/ForumNewPost.vue', () => ({
  default: defineComponent({
    setup(_props, { expose }) {
      onMounted(() => { newPost.mounts += 1 })
      expose({ focus: () => newPost.focus() })
      return () => h('div', { 'data-testid': 'forum-new-post' })
    },
  }),
}))
vi.mock('@/components/forum/ForumTagChip.vue', () => ({ default: { template: '<span />' } }))
vi.mock('@/components/forum/ForumPostCard.vue', () => ({
  default: defineComponent({
    props: { post: { type: Object, required: true }, unread: Boolean },
    emits: ['open', 'react'],
    setup(props, { emit }) {
      return () => h('li', {
        'data-card': props.post.id,
        'data-unread': String(props.unread),
        onClick: () => emit('open', props.post),
      })
    },
  }),
}))

import ForumView from '../ForumView.vue'
import { useForumStore } from '@/stores/useForum'
import { useThreadsStore } from '@/stores/useThreads'

const post = (id: string, channel: string, extra: Record<string, unknown> = {}) => ({
  id,
  channel_id: channel,
  name: id,
  created_by: 'author',
  created_at: '2026-12-01T00:00:00Z',
  archived: false,
  auto_archived: false,
  locked: false,
  pinned: false,
  applied_tags: [],
  message_count: 1,
  member_count: 1,
  last_message_at: '2026-12-01T00:00:00Z',
  sort_at: '2026-12-01T00:00:00Z',
  is_member: false,
  starter: null,
  starter_reactions: [],
  last_read_at: '2026-12-09T00:00:00Z',
  ...extra,
})

const page = (posts: unknown[], hasMore = false) => ({ posts, hasMore })
const settingsOf = (channelId: string, extra: Record<string, unknown> = {}) => ({
  settings: {
    channel_id: channelId, default_sort: 'activity', default_layout: 'list', require_tag: false,
    default_reaction_emoji: null, default_reaction_emoji_id: null, ...extra,
  },
  tags: [],
})
const ids = (wrapper: ReturnType<typeof mount>, list: 'forum-posts' | 'forum-closed-posts') =>
  wrapper.findAll(`[data-testid="${list}"] [data-card]`).map((card) => card.attributes('data-card'))

let visibility: DocumentVisibilityState = 'visible'
const mounted: Array<ReturnType<typeof mount>> = []
const open = (channelId: string) => {
  const wrapper = mount(ForumView, { props: { channelId, serverId: 'server' } })
  mounted.push(wrapper)
  return wrapper
}
const leave = (wrapper: ReturnType<typeof mount>) => {
  mounted.splice(mounted.indexOf(wrapper), 1)
  wrapper.unmount()
}

/** list_forum_posts over `rows`: open posts by activity, `size` a page, keyset on (sort_at, id). */
const keyset = (rows: Array<ReturnType<typeof post>>, size: number) =>
  async (_channel: string, options: { archived?: boolean; after?: { id: string; sort_at: string } | null }) => {
    const ordered = rows.filter((r) => !!r.archived === !!options.archived)
      .sort((a, b) => b.sort_at.localeCompare(a.sort_at) || b.id.localeCompare(a.id))
    const after = options.after
    const rest = after
      ? ordered.filter((r) => r.sort_at < after.sort_at || (r.sort_at === after.sort_at && r.id < after.id))
      : ordered
    return page(rest.slice(0, size).map((r) => ({ ...r })), rest.length > size)
  }

describe('ForumView lists', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    forum.listPosts.mockReset()
    forum.markPostRead.mockReset()
    forum.getForum.mockReset()
    forum.getForum.mockImplementation(async (channelId: string) => settingsOf(channelId))
    read.markChannelRead.mockReset()
    read.markChannelRead.mockResolvedValue(undefined)
    events.handlers.clear()
    storage.items.clear()
    newPost.mounts = 0
    newPost.focus = vi.fn()
    unread.rows = reactive({})
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  })

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('lists a post the idle sweep archived with the open ones, and a person\'s close under Closed', async () => {
    forum.listPosts.mockImplementation(async (_channel: string, options: { archived?: boolean }) => options.archived
      ? page([post('closed', 'f1', { archived: true })])
      : page([
          post('fresh', 'f1', { last_message_at: '2026-12-08T00:00:00Z' }),
          post('idle', 'f1', { archived: true, auto_archived: true, last_message_at: '2026-12-03T00:00:00Z' }),
        ]))
    const wrapper = open('f1')
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['fresh', 'idle'])

    await wrapper.find('[data-testid="forum-closed-toggle"]').trigger('click')
    await flushPromises()
    expect(ids(wrapper, 'forum-closed-posts')).toEqual(['closed'])
  })

  it('moves a post between the lists when it is reopened or closed, without a reload', async () => {
    forum.listPosts.mockImplementation(async (_channel: string, options: { archived?: boolean }) => options.archived
      ? page([post('was-closed', 'f1', { archived: true, last_message_at: '2026-12-02T00:00:00Z' })])
      : page([post('was-open', 'f1', { last_message_at: '2026-12-08T00:00:00Z' })]))
    const wrapper = open('f1')
    await flushPromises()
    await wrapper.find('[data-testid="forum-closed-toggle"]').trigger('click')
    await flushPromises()
    const reads = forum.listPosts.mock.calls.length
    const threads = useThreadsStore()

    // thread:update broadcasts: one post reopened, the other closed by a person.
    threads.upsert({ id: 'was-closed', archived: false })
    threads.upsert({ id: 'was-open', archived: true, auto_archived: false } as never)
    await nextTick()
    expect(ids(wrapper, 'forum-posts')).toEqual(['was-closed'])
    expect(ids(wrapper, 'forum-closed-posts')).toEqual(['was-open'])

    // The idle sweep's close is no close.
    threads.upsert({ id: 'was-closed', archived: true, auto_archived: true } as never)
    await nextTick()
    expect(ids(wrapper, 'forum-posts')).toEqual(['was-closed'])
    expect(forum.listPosts.mock.calls.length).toBe(reads)
  })

  it('reorders the open posts when one is bumped or pinned', async () => {
    forum.listPosts.mockResolvedValue(page([
      post('a', 'f1', { last_message_at: '2026-12-08T00:00:00Z' }),
      post('b', 'f1', { last_message_at: '2026-12-07T00:00:00Z' }),
      post('c', 'f1', { last_message_at: '2026-12-06T00:00:00Z' }),
    ]))
    const wrapper = open('f1')
    await flushPromises()
    const threads = useThreadsStore()
    threads.upsert({ id: 'c', last_message_at: '2026-12-09T00:00:00Z' })
    await nextTick()
    expect(ids(wrapper, 'forum-posts')).toEqual(['c', 'a', 'b'])
    threads.upsert({ id: 'b', pinned: true } as never)
    await nextTick()
    expect(ids(wrapper, 'forum-posts')).toEqual(['b', 'c', 'a'])
  })

  it('drops the list read of the forum it left', async () => {
    let answerFirst!: (value: unknown) => void
    let answerSecond!: (value: unknown) => void
    forum.listPosts.mockImplementation((channel: string) => new Promise((resolve) => {
      if (channel === 'f1') answerFirst = resolve
      else answerSecond = resolve
    }))
    let settingsOfSecond!: () => void
    const wrapper = open('f1')
    await flushPromises()
    expect(forum.listPosts).toHaveBeenCalledTimes(1)

    const settings = forum.getForum.getMockImplementation()!
    forum.getForum.mockImplementation((channelId: string) => new Promise((resolve) => {
      settingsOfSecond = () => resolve(settings(channelId))
    }))
    await wrapper.setProps({ channelId: 'f2' })
    // The first forum answers while the second forum's settings load.
    answerFirst(page([post('of-first', 'f1')]))
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual([])

    settingsOfSecond()
    await flushPromises()
    answerSecond(page([post('of-second', 'f2')]))
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['of-second'])
  })

  it('merges a new post into the loaded pages', async () => {
    vi.useFakeTimers()
    const p1 = post('p1', 'f1', { last_message_at: '2026-12-08T00:00:00Z', sort_at: '2026-12-08T00:00:00Z' })
    const p2 = post('p2', 'f1', { last_message_at: '2026-12-02T00:00:00Z', sort_at: '2026-12-02T00:00:00Z' })
    forum.listPosts.mockImplementation(async (_channel: string, options: { after?: unknown }) =>
      options.after ? page([{ ...p2 }]) : page([{ ...p1 }], true))
    const wrapper = open('f1')
    await flushPromises()
    await wrapper.find('.forum-more').trigger('click')
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['p1', 'p2'])

    // thread:insert broadcast of a post opened elsewhere.
    const fresh = post('new', 'f1', { last_message_at: '2026-12-09T00:00:00Z', sort_at: '2026-12-09T00:00:00Z' })
    forum.listPosts.mockImplementation(async (_channel: string, options: { after?: unknown }) =>
      options.after ? page([]) : page([fresh, { ...p1 }], true))
    useThreadsStore().upsert({ id: 'new', channel_id: 'f1', name: 'new', archived: false, created_at: '2026-12-09T00:00:00Z' })
    await nextTick()
    await vi.advanceTimersByTimeAsync(500)
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['new', 'p1', 'p2'])
  })

  it('takes a closed post and a reply missed while away from a fresh list read', async () => {
    forum.listPosts.mockImplementation(async (_channel: string, options: { archived?: boolean }) => options.archived
      ? page([])
      : page([post('p1', 'f1', { last_message_at: '2026-12-08T00:00:00Z', last_read_at: '2026-12-09T00:00:00Z' })]))
    const first = open('f1')
    await flushPromises()
    expect(ids(first, 'forum-posts')).toEqual(['p1'])
    expect(first.find('[data-card="p1"]').attributes('data-unread')).toBe('false')
    leave(first)

    // Closed elsewhere and replied to after the reader's marker; no broadcast reached this session.
    forum.listPosts.mockImplementation(async (_channel: string, options: { archived?: boolean }) => options.archived
      ? page([post('p1', 'f1', {
          archived: true, message_count: 2, last_message_at: '2026-12-10T00:00:00Z', last_read_at: '2026-12-09T00:00:00Z',
        })])
      : page([]))
    const again = open('f1')
    await flushPromises()
    expect(ids(again, 'forum-posts')).toEqual([])
    await again.find('[data-testid="forum-closed-toggle"]').trigger('click')
    await flushPromises()
    expect(ids(again, 'forum-closed-posts')).toEqual(['p1'])
    expect(again.find('[data-card="p1"]').attributes('data-unread')).toBe('true')
    expect(useThreadsStore().byId.p1).toMatchObject({ archived: true, message_count: 2 })
  })

  it('keeps what a broadcast wrote while the list read ran', async () => {
    forum.listPosts.mockResolvedValue(page([post('p1', 'f1')]))
    const wrapper = open('f1')
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['p1'])

    let answer!: (value: unknown) => void
    forum.listPosts.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    void (wrapper.vm as unknown as { reload: () => Promise<void> }).reload()
    await flushPromises()
    // thread:update of a close that committed after the read.
    useThreadsStore().upsert({ id: 'p1', archived: true, auto_archived: false } as never)
    answer(page([post('p1', 'f1', { name: 'Renamed' })]))
    await flushPromises()
    expect(useThreadsStore().byId.p1).toMatchObject({ archived: true, name: 'Renamed' })
    expect(ids(wrapper, 'forum-posts')).toEqual([])
  })

  it('loads every post after a bumped post merges in', async () => {
    vi.useFakeTimers()
    const at = (day: number) => `2026-12-${String(day).padStart(2, '0')}T00:00:00Z`
    const rows = [8, 7, 6, 5, 4].map((day, i) => post(`p${i + 1}`, 'f1', { last_message_at: at(day), sort_at: at(day) }))
    forum.listPosts.mockImplementation(keyset(rows, 2))
    const wrapper = open('f1')
    await flushPromises()
    await wrapper.find('.forum-more').trigger('click')
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['p1', 'p2', 'p3', 'p4'])

    // p4, the oldest loaded post, takes a reply; a post with a message this client never listed
    // arrives and reads the first page again.
    Object.assign(rows[3], { last_message_at: at(9), sort_at: at(9) })
    rows.push(post('new', 'f1', { created_at: at(10), last_message_at: at(10), sort_at: at(10) }))
    useThreadsStore().upsert({ id: 'new', channel_id: 'f1', name: 'new', archived: false, created_at: at(10), message_count: 1 })
    await nextTick()
    await vi.advanceTimersByTimeAsync(500)
    await flushPromises()

    await wrapper.find('.forum-more').trigger('click')
    await flushPromises()
    expect(forum.listPosts.mock.calls.at(-1)![1].after).toMatchObject({ id: 'p3' })
    expect(ids(wrapper, 'forum-posts')).toEqual(['new', 'p4', 'p1', 'p2', 'p3', 'p5'])
    expect(wrapper.findAll('.forum-more')).toHaveLength(0)
  })

  it('keeps an open new post form when New Post or Enter in the search is pressed again', async () => {
    forum.listPosts.mockResolvedValue(page([]))
    const wrapper = open('f1')
    await flushPromises()
    await wrapper.find('[data-testid="forum-new-post-btn"]').trigger('click')
    await nextTick()
    expect(wrapper.findAll('[data-testid="forum-new-post"]')).toHaveLength(1)
    expect(newPost.mounts).toBe(1)

    const search = wrapper.find('[data-testid="forum-search"]')
    await search.setValue('How do I')
    await search.trigger('keydown', { key: 'Enter' })
    await wrapper.find('[data-testid="forum-new-post-btn"]').trigger('click')
    await nextTick()
    expect(wrapper.findAll('[data-testid="forum-new-post"]')).toHaveLength(1)
    expect(newPost.mounts).toBe(1)
    expect(newPost.focus).toHaveBeenCalledTimes(2)
  })

  it('a failed settings read shows an error and a retry, and no new post until it loads', async () => {
    forum.getForum.mockRejectedValueOnce(new Error('network'))
    forum.listPosts.mockResolvedValue(page([post('p1', 'f1')]))
    const wrapper = open('f1')
    await flushPromises()
    expect(wrapper.findAll('[data-testid="forum-settings-load-error"]')).toHaveLength(1)
    expect(ids(wrapper, 'forum-posts')).toEqual(['p1'])
    const button = wrapper.find('[data-testid="forum-new-post-btn"]')
    expect(button.attributes('disabled')).toBeDefined()
    await button.trigger('click')
    expect(wrapper.findAll('[data-testid="forum-new-post"]')).toHaveLength(0)

    forum.getForum.mockResolvedValueOnce({
      ...settingsOf('f1', { require_tag: true }),
      tags: [{ id: 't1', channel_id: 'f1', name: 'question', emoji: null, emoji_id: null, moderated: false, position: 0 }],
    })
    await wrapper.find('[data-testid="forum-settings-retry"]').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('[data-testid="forum-settings-load-error"]')).toHaveLength(0)
    expect(wrapper.findAll('.forum-filter')).toHaveLength(1)
    expect(wrapper.find('[data-testid="forum-new-post-btn"]').attributes('disabled')).toBeUndefined()
    expect(forum.listPosts).toHaveBeenCalledTimes(1)
  })

  it('reads the settings and the list at once, shows loading until both answer, and lists once', async () => {
    let answerSettings!: () => void
    let answerList!: (value: unknown) => void
    forum.getForum.mockImplementation((channelId: string) => new Promise((resolve) => {
      answerSettings = () => resolve(settingsOf(channelId))
    }))
    forum.listPosts.mockImplementation(() => new Promise((resolve) => { answerList = resolve }))
    const wrapper = open('f1')
    await flushPromises()
    expect(forum.getForum).toHaveBeenCalledTimes(1)
    expect(forum.listPosts).toHaveBeenCalledTimes(1)
    expect(wrapper.findAll('.forum-loading')).toHaveLength(1)
    expect(wrapper.findAll('[data-testid="empty"]')).toHaveLength(0)

    answerList(page([post('p1', 'f1')]))
    await flushPromises()
    expect(wrapper.findAll('[data-testid="empty"]')).toHaveLength(0)
    expect(ids(wrapper, 'forum-posts')).toEqual([])

    answerSettings()
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['p1'])
    expect(wrapper.findAll('.forum-loading')).toHaveLength(0)
    expect(forum.listPosts).toHaveBeenCalledTimes(1)
  })

  it('lists once under a sort the viewer picked, or the default of settings already read', async () => {
    storage.items.set('forum-view:f1', JSON.stringify({ sort: 'creation' }))
    forum.listPosts.mockResolvedValue(page([post('p1', 'f1')]))
    const picked = open('f1')
    await flushPromises()
    expect(forum.listPosts.mock.calls.map((call) => call[1].sort)).toEqual(['creation'])
    leave(picked)

    forum.listPosts.mockClear()
    forum.getForum.mockImplementation(async (channelId: string) => settingsOf(channelId, { default_sort: 'creation' }))
    await useForumStore().load('f2')
    const known = open('f2')
    await flushPromises()
    expect(forum.listPosts.mock.calls.map((call) => call[1].sort)).toEqual([undefined])
    expect(ids(known, 'forum-posts')).toEqual(['p1'])
  })

  it('lists once on a first open, without a sort, and draws the page in the forum\'s default sort', async () => {
    forum.getForum.mockImplementation(async (channelId: string) => settingsOf(channelId, { default_sort: 'creation' }))
    // By creation: `older` opened first and has the latest message.
    forum.listPosts.mockResolvedValue(page([
      post('newer', 'f1', { created_at: '2026-12-05T00:00:00Z', last_message_at: '2026-12-05T00:00:00Z', sort_at: '2026-12-05T00:00:00Z' }),
      post('older', 'f1', { created_at: '2026-12-01T00:00:00Z', last_message_at: '2026-12-09T00:00:00Z', sort_at: '2026-12-01T00:00:00Z' }),
    ]))
    const wrapper = open('f1')
    await flushPromises()
    expect(forum.listPosts).toHaveBeenCalledTimes(1)
    expect(forum.listPosts.mock.calls[0][1].sort).toBeUndefined()
    expect(ids(wrapper, 'forum-posts')).toEqual(['newer', 'older'])
    expect((wrapper.find('[data-testid="forum-sort"]').element as HTMLSelectElement).value).toBe('creation')
  })

  it('draws the sort the page was read under over settings that name another, and reads a pick', async () => {
    forum.getForum.mockImplementation(async (channelId: string) => settingsOf(channelId, { default_sort: 'creation' }))
    forum.listPosts.mockResolvedValue({
      ...page([
        post('newer', 'f1', { created_at: '2026-12-05T00:00:00Z', last_message_at: '2026-12-05T00:00:00Z', sort_at: '2026-12-05T00:00:00Z' }),
        post('older', 'f1', { created_at: '2026-12-01T00:00:00Z', last_message_at: '2026-12-09T00:00:00Z', sort_at: '2026-12-09T00:00:00Z' }),
      ]),
      sort: 'activity',
    })
    const wrapper = open('f1')
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['older', 'newer'])
    expect((wrapper.find('[data-testid="forum-sort"]').element as HTMLSelectElement).value).toBe('activity')

    await wrapper.find('[data-testid="forum-sort"]').setValue('creation')
    await flushPromises()
    expect(forum.listPosts.mock.calls.map((call) => call[1].sort)).toEqual([undefined, 'creation'])
    expect(JSON.parse(storage.items.get('forum-view:f1')!)).toEqual({ sort: 'creation' })
  })

  it('draws a post unread until it is read, here or in another session', async () => {
    forum.listPosts.mockResolvedValue(page([
      post('unread', 'f1', { last_message_at: '2026-12-09T10:00:00Z', last_read_at: '2026-12-09T09:00:00Z' }),
      post('read', 'f1', { last_message_at: '2026-12-08T10:00:00Z', last_read_at: '2026-12-09T09:00:00Z' }),
    ]))
    const wrapper = open('f1')
    await flushPromises()
    const state = () => Object.fromEntries(
      wrapper.findAll('[data-card]').map((card) => [card.attributes('data-card'), card.attributes('data-unread')]))
    expect(state()).toEqual({ unread: 'true', read: 'false' })

    // A reply arrives in the read post.
    useThreadsStore().upsert({ id: 'read', last_message_at: '2026-12-09T11:00:00Z' })
    await nextTick()
    expect(state()).toEqual({ read: 'true', unread: 'true' })

    // Another session of this account reads one; this one reads the other.
    events.handlers.get('thread:read')!({ thread_id: 'unread', last_read_at: '2026-12-09T12:00:00Z' })
    useForumStore().setRead('read', '2026-12-09T12:00:00Z')
    await nextTick()
    expect(state()).toEqual({ read: 'false', unread: 'false' })
  })

  it('reads the forum when it opens with unread state, and again when a post arrives', async () => {
    unread.rows.f1 = { unread_messages: 2, unread_mentions: 0 }
    forum.listPosts.mockResolvedValue(page([post('p1', 'f1')]))
    open('f1')
    await flushPromises()
    expect(read.markChannelRead).toHaveBeenCalledTimes(1)
    expect(read.markChannelRead).toHaveBeenCalledWith('f1')

    delete unread.rows.f1
    await flushPromises()
    unread.rows.f1 = { unread_messages: 1, unread_mentions: 0 }
    await flushPromises()
    expect(read.markChannelRead).toHaveBeenCalledTimes(2)
  })

  it('leaves a forum without unread state unwritten, and a hidden page unread', async () => {
    forum.listPosts.mockResolvedValue(page([post('p1', 'f1')]))
    open('f1')
    await flushPromises()
    expect(read.markChannelRead).not.toHaveBeenCalled()

    visibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    unread.rows.f1 = { unread_messages: 0, unread_mentions: 1 }
    await flushPromises()
    expect(read.markChannelRead).not.toHaveBeenCalled()

    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(read.markChannelRead).toHaveBeenCalledTimes(1)
  })
})
