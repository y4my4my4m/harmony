/**
 * ForumView stays mounted across forum switches. Threads of the forum opened that the store already
 * holds (an earlier visit, a thread:* broadcast of the server) are not arrivals against the list of
 * the forum left behind: the switch reads the new forum's list once. A refresh due for the forum
 * left behind is dropped with it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, onMounted, reactive } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const forum = vi.hoisted(() => ({ listPosts: vi.fn(), getForum: vi.fn(), markPostRead: vi.fn() }))
const thread = vi.hoisted(() => ({ firstMessages: vi.fn() }))
const read = vi.hoisted(() => ({ markChannelRead: vi.fn() }))
const unread = vi.hoisted(() => ({ rows: null as unknown as Record<string, { unread_messages: number; unread_mentions: number }> }))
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
vi.mock('@/services/ThreadService', () => ({ threadService: thread }))
vi.mock('@/services/readState', () => ({ markChannelRead: read.markChannelRead }))
vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { on: () => () => {} } }))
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
vi.mock('@/utils/userScopedStorage', () => ({ userStorage: { getItem: () => null, setItem: () => {} } }))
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
vi.mock('@/components/forum/ForumTagChip.vue', () => ({
  default: defineComponent({
    props: { tag: { type: Object, required: true } },
    emits: ['toggle'],
    setup(props, { emit }) {
      return () => h('button', { 'data-tag': props.tag.id, onClick: () => emit('toggle', props.tag.id) })
    },
  }),
}))
vi.mock('@/components/forum/ForumPostCard.vue', () => ({
  default: defineComponent({
    props: { post: { type: Object, required: true }, unread: Boolean },
    setup(props) {
      return () => h('li', {
        'data-card': props.post.id,
        'data-unread': String(props.unread),
        'data-starter': props.post.starter?.id ?? '',
      })
    },
  }),
}))

import ForumView from '../ForumView.vue'
import { useThreadsStore } from '@/stores/useThreads'

const at = (day: number, minute = 0) => new Date(Date.UTC(2026, 11, day, 0, minute)).toISOString()

const post = (id: string, day: number, extra: Record<string, unknown> = {}) => ({
  id,
  channel_id: 'f1',
  name: id,
  created_by: 'author',
  created_at: at(day),
  archived: false,
  auto_archived: false,
  locked: false,
  pinned: false,
  applied_tags: [],
  message_count: 1,
  member_count: 1,
  last_message_at: at(day),
  sort_at: at(day),
  is_member: false,
  starter: null,
  starter_reactions: [],
  last_read_at: at(day),
  ...extra,
})

// The row of a thread:insert broadcast: the thread before its first message.
const inserted = (id: string, day: number, extra: Record<string, unknown> = {}) => ({
  id,
  channel_id: 'f1',
  name: id,
  created_by: 'other',
  created_at: at(day),
  archived: false,
  auto_archived: false,
  locked: false,
  pinned: false,
  applied_tags: [],
  message_count: 0,
  member_count: 1,
  last_message_at: null,
  federation_status: 'pending',
  ...extra,
})

const page = (posts: unknown[], hasMore = false) => ({ posts, hasMore })
const settingsOf = (channelId: string) => ({
  settings: {
    channel_id: channelId, default_sort: 'activity', default_layout: 'list', require_tag: false,
    default_reaction_emoji: null, default_reaction_emoji_id: null,
  },
  tags: [{ id: 'tag1', channel_id: channelId, name: 'Help', emoji: null, emoji_id: null, moderated: false, position: 0 }],
})
const ids = (wrapper: ReturnType<typeof mount>) =>
  wrapper.findAll('[data-testid="forum-posts"] [data-card]').map((card) => card.attributes('data-card'))

const mounted: Array<ReturnType<typeof mount>> = []
const open = () => {
  const wrapper = mount(ForumView, { props: { channelId: 'f1', serverId: 'server' } })
  mounted.push(wrapper)
  return wrapper
}
const reads = (channelId: string) => forum.listPosts.mock.calls.filter(([id]) => id === channelId).length

describe('ForumView forum switch', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    forum.listPosts.mockReset()
    forum.listPosts.mockImplementation(async (channelId: string) =>
      page(channelId === 'f1' ? [post('a1', 1)] : [post('b1', 2, { channel_id: 'f2' }), post('b2', 1, { channel_id: 'f2' })]))
    forum.getForum.mockReset()
    forum.getForum.mockImplementation(async (channelId: string) => settingsOf(channelId))
    thread.firstMessages.mockReset()
    thread.firstMessages.mockResolvedValue(new Map())
    read.markChannelRead.mockReset()
    read.markChannelRead.mockResolvedValue(undefined)
    newPost.mounts = 0
    newPost.focus = vi.fn()
    unread.rows = reactive({})
  })

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('reads the second forum once when the store holds its threads', async () => {
    vi.useFakeTimers()
    const wrapper = open()
    await flushPromises()
    expect(reads('f1')).toBe(1)

    // Threads of f2 with messages, as a reply broadcast in f2 or an earlier visit leaves them.
    const threads = useThreadsStore()
    threads.upsert({ ...inserted('b1', 2), channel_id: 'f2', message_count: 3, last_message_at: at(2) } as never)
    threads.upsert({ ...inserted('b2', 1), channel_id: 'f2', message_count: 1, last_message_at: at(1) } as never)
    await nextTick()
    await vi.advanceTimersByTimeAsync(1000)
    await flushPromises()
    expect(reads('f2')).toBe(0)

    await wrapper.setProps({ channelId: 'f2' })
    await flushPromises()
    await vi.advanceTimersByTimeAsync(1000)
    await flushPromises()
    expect(reads('f2')).toBe(1)
    expect(ids(wrapper)).toEqual(['b1', 'b2'])
  })

  it('reads the second forum once when a refresh of the first was due', async () => {
    vi.useFakeTimers()
    const wrapper = open()
    await flushPromises()

    // A post of f1 with messages this client never listed schedules a refresh of f1's list.
    useThreadsStore().upsert({ ...inserted('a2', 9), message_count: 2, last_message_at: at(9) } as never)
    await nextTick()
    await wrapper.setProps({ channelId: 'f2' })
    await flushPromises()
    await vi.advanceTimersByTimeAsync(1000)
    await flushPromises()
    expect(reads('f1')).toBe(1)
    expect(reads('f2')).toBe(1)
    expect(ids(wrapper)).toEqual(['b1', 'b2'])
  })

  it('still places a post of the opened forum that arrives after the switch', async () => {
    vi.useFakeTimers()
    const wrapper = open()
    await flushPromises()
    await wrapper.setProps({ channelId: 'f2' })
    await flushPromises()
    expect(reads('f2')).toBe(1)

    useThreadsStore().upsert({ ...inserted('b3', 9), channel_id: 'f2' } as never)
    await nextTick()
    await vi.advanceTimersByTimeAsync(1000)
    await flushPromises()
    expect(ids(wrapper)).toEqual(['b3', 'b1', 'b2'])
    expect(reads('f2')).toBe(1)
  })
})
