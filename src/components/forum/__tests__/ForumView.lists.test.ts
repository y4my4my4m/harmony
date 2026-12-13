/**
 * A forum's lists: open and closed posts follow live thread state, an idle-archived post stays
 * with the open ones, a forum switch drops the list read of the forum left, a new post merges
 * into the loaded pages, and opening the forum reads it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, reactive } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const forum = vi.hoisted(() => ({ listPosts: vi.fn(), getForum: vi.fn(), markPostRead: vi.fn() }))
const read = vi.hoisted(() => ({ markChannelRead: vi.fn() }))
const events = vi.hoisted(() => ({ handlers: new Map<string, (payload: Record<string, unknown>) => void>() }))
const unread = vi.hoisted(() => ({ rows: null as unknown as Record<string, { unread_messages: number; unread_mentions: number }> }))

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
vi.mock('@/stores/useReactions', () => ({ useReactionsStore: () => ({ toggleReaction: vi.fn() }) }))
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
vi.mock('@/utils/userScopedStorage', () => ({ userStorage: { getItem: () => null, setItem: () => {} } }))
vi.mock('@/components/common/Icon.vue', () => ({ default: { template: '<span />' } }))
vi.mock('@/components/common/EmptyState.vue', () => ({ default: { template: '<div data-testid="empty" />' } }))
vi.mock('@/components/MarkdownContent.vue', () => ({ default: { template: '<div />' } }))
vi.mock('@/components/threads/ThreadView.vue', () => ({ default: { template: '<div />' } }))
vi.mock('@/components/forum/ForumNewPost.vue', () => ({ default: { template: '<div />' } }))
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
  reaction_count: 0,
  reacted: false,
  last_read_at: '2026-12-09T00:00:00Z',
  ...extra,
})

const page = (posts: unknown[], hasMore = false) => ({ posts, hasMore })
const ids = (wrapper: ReturnType<typeof mount>, list: 'forum-posts' | 'forum-closed-posts') =>
  wrapper.findAll(`[data-testid="${list}"] [data-card]`).map((card) => card.attributes('data-card'))

let visibility: DocumentVisibilityState = 'visible'
const mounted: Array<ReturnType<typeof mount>> = []
const open = (channelId: string) => {
  const wrapper = mount(ForumView, { props: { channelId, serverId: 'server' } })
  mounted.push(wrapper)
  return wrapper
}

describe('ForumView lists', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    forum.listPosts.mockReset()
    forum.markPostRead.mockReset()
    forum.getForum.mockReset()
    forum.getForum.mockImplementation(async (channelId: string) => ({
      settings: {
        channel_id: channelId, default_sort: 'activity', default_layout: 'list', require_tag: false,
        default_reaction_emoji: null, default_reaction_emoji_id: null,
      },
      tags: [],
    }))
    read.markChannelRead.mockReset()
    read.markChannelRead.mockResolvedValue(undefined)
    events.handlers.clear()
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
