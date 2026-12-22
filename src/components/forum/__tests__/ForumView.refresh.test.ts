/**
 * A forum's list as threads change: a thread event draws again only the card of the post it
 * changed, a search typed while a list read runs is read once that read answers, and a resumed
 * server-structure topic reads the forum's settings and tags and the first pages again, merges
 * them and drops the loaded posts the first pages leave out within their range.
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
const cards = vi.hoisted(() => ({ renders: 0 }))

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
      return () => {
        cards.renders += 1
        return h('li', {
          'data-card': props.post.id,
          'data-unread': String(props.unread),
          onClick: () => emit('open', props.post),
        })
      }
    },
  }),
}))

import ForumView from '../ForumView.vue'
import { useThreadsStore } from '@/stores/useThreads'
import { useForumStore } from '@/stores/useForum'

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


describe('ForumView refresh', () => {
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
    cards.renders = 0
    unread.rows = reactive({})
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  })

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('draws again only the card of the post a thread event changed, of 200', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => post(`p${String(i).padStart(3, '0')}`, 'f1', {
      last_message_at: new Date(Date.UTC(2026, 11, 1, 0, 200 - i)).toISOString(),
    }))
    forum.listPosts.mockResolvedValue(page(rows))
    const wrapper = open('f1')
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toHaveLength(200)

    const threads = useThreadsStore()
    cards.renders = 0
    threads.patch('p100', { message_count: 7 })
    await nextTick()
    expect(cards.renders).toBe(1)

    cards.renders = 0
    threads.upsert({ id: 'p150', name: 'Renamed' })
    await nextTick()
    expect(cards.renders).toBe(1)

    cards.renders = 0
    threads.patch('p100', { message_count: 7 })
    await nextTick()
    expect(cards.renders).toBe(0)
  })

  it('reads a search typed while a list read runs once that read answers, with the text typed by then', async () => {
    vi.useFakeTimers()
    const answers: Array<(value: unknown) => void> = []
    const queries: Array<string | undefined> = []
    forum.listPosts.mockImplementation((_channel: string, options: { query?: string }) => {
      queries.push(options.query)
      return new Promise((resolve) => answers.push(resolve))
    })
    const wrapper = open('f1')
    await flushPromises()
    answers.shift()!(page([post('all', 'f1')]))
    await flushPromises()
    expect(queries).toEqual([''])

    const search = wrapper.get('[data-testid="forum-search"]')
    await search.setValue('a')
    await vi.advanceTimersByTimeAsync(250)
    expect(queries).toEqual(['', 'a'])
    await search.setValue('ab')
    await vi.advanceTimersByTimeAsync(250)
    await search.setValue('abc')
    await vi.advanceTimersByTimeAsync(250)
    expect(queries).toEqual(['', 'a'])

    answers.shift()!(page([post('a-match', 'f1')]))
    await flushPromises()
    expect(queries).toEqual(['', 'a', 'abc'])
    expect(ids(wrapper, 'forum-posts')).toEqual(['all'])

    answers.shift()!(page([post('abc-match', 'f1')]))
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['abc-match'])
  })

  it('reads the open and the shown closed first page again when its server\'s topic resumes', async () => {
    let open1 = [post('a', 'f1', { last_message_at: '2026-12-08T00:00:00Z' })]
    let closed1 = [post('c1', 'f1', { archived: true, last_message_at: '2026-12-02T00:00:00Z' })]
    forum.listPosts.mockImplementation(async (_channel: string, options: { archived?: boolean }) =>
      page((options.archived ? closed1 : open1).map((row) => ({ ...row }))))
    const wrapper = open('f1')
    await flushPromises()
    await wrapper.find('[data-testid="forum-closed-toggle"]').trigger('click')
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['a'])
    expect(ids(wrapper, 'forum-closed-posts')).toEqual(['c1'])

    // Posts opened and closed while the topic was down.
    open1 = [post('new', 'f1', { last_message_at: '2026-12-09T00:00:00Z' }), ...open1]
    closed1 = [post('c2', 'f1', { archived: true, last_message_at: '2026-12-03T00:00:00Z' }), ...closed1]
    const reads = forum.listPosts.mock.calls.length

    window.dispatchEvent(new CustomEvent('server-structure:resumed', { detail: { serverId: 'elsewhere' } }))
    await flushPromises()
    expect(forum.listPosts.mock.calls.length).toBe(reads)

    window.dispatchEvent(new CustomEvent('server-structure:resumed', { detail: { serverId: 'server' } }))
    await flushPromises()
    expect(forum.listPosts.mock.calls.length).toBe(reads + 2)
    expect(ids(wrapper, 'forum-posts')).toEqual(['new', 'a'])
    expect(ids(wrapper, 'forum-closed-posts')).toEqual(['c2', 'c1'])
  })

  it('reads the forum\'s settings and tags again when its server\'s topic resumes', async () => {
    forum.listPosts.mockResolvedValue(page([post('a', 'f1')]))
    open('f1')
    await flushPromises()
    expect(forum.getForum).toHaveBeenCalledTimes(1)

    // A tag added and a tag required while the topic was down (forum:update reached no client).
    forum.getForum.mockImplementation(async (channelId: string) => ({
      ...settingsOf(channelId, { require_tag: true }),
      tags: [{ id: 't-new', channel_id: channelId, name: 'New', emoji: null, emoji_id: null, moderated: false, position: 0 }],
    }))
    window.dispatchEvent(new CustomEvent('server-structure:resumed', { detail: { serverId: 'server' } }))
    await flushPromises()
    expect(forum.getForum).toHaveBeenCalledTimes(2)
    expect(useForumStore().settingsOf('f1').require_tag).toBe(true)
    expect(useForumStore().tagsOf('f1').map((tag) => tag.id)).toEqual(['t-new'])
  })

  it('drops the loaded posts the resumed first pages leave out within their range', async () => {
    const at = (day: number) => `2026-12-${String(day).padStart(2, '0')}T00:00:00Z`
    const row = (id: string, day: number, extra: Record<string, unknown> = {}) =>
      post(id, 'f1', { last_message_at: at(day), sort_at: at(day), ...extra })
    let open1 = [row('a', 8), row('b', 7), row('c', 6)]
    let openMore = true
    let closed1 = [row('c1', 2, { archived: true })]
    forum.listPosts.mockImplementation(async (_channel: string, options: { archived?: boolean }) =>
      options.archived ? page(closed1.map((r) => ({ ...r }))) : page(open1.map((r) => ({ ...r })), openMore))
    const wrapper = open('f1')
    await flushPromises()
    await wrapper.find('[data-testid="forum-closed-toggle"]').trigger('click')
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['a', 'b', 'c'])
    expect(ids(wrapper, 'forum-closed-posts')).toEqual(['c1'])

    // While the topic was down: b deleted, a newer post opened, c1 deleted. The first open page
    // reaches down to c; the closed list has nothing left.
    open1 = [row('new', 9), row('a', 8), row('c', 6)]
    closed1 = []
    window.dispatchEvent(new CustomEvent('server-structure:resumed', { detail: { serverId: 'server' } }))
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['new', 'a', 'c'])
    expect(ids(wrapper, 'forum-closed-posts')).toEqual([])

    // A page that ends above a says nothing of a and c: they stay.
    open1 = [row('newer', 10), row('new', 9)]
    window.dispatchEvent(new CustomEvent('server-structure:resumed', { detail: { serverId: 'server' } }))
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['newer', 'new', 'a', 'c'])

    // A last page holds every post: a and c are gone.
    open1 = [row('newer', 10), row('new', 9)]
    openMore = false
    window.dispatchEvent(new CustomEvent('server-structure:resumed', { detail: { serverId: 'server' } }))
    await flushPromises()
    expect(ids(wrapper, 'forum-posts')).toEqual(['newer', 'new'])
  })
})
