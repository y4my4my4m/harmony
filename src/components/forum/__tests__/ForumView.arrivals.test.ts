/**
 * Enter in the forum search and posts that arrive while the forum is on screen. The Enter that
 * commits an input method's conversion stays in the search; a plain Enter opens New Post. A post
 * opened elsewhere (thread:insert) is drawn from its thread row without a list read when the
 * unfiltered list holds its place, and its first message is read once it is counted; a filtered
 * list, a post with messages this client never listed, and a read in flight read the list as
 * before. A resumed topic reads the settings and the list once each.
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
const card = (wrapper: ReturnType<typeof mount>, id: string) => wrapper.get(`[data-card="${id}"]`)

const mounted: Array<ReturnType<typeof mount>> = []
const open = () => {
  const wrapper = mount(ForumView, { props: { channelId: 'f1', serverId: 'server' } })
  mounted.push(wrapper)
  return wrapper
}

describe('ForumView arrivals', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    forum.listPosts.mockReset()
    forum.getForum.mockReset()
    forum.getForum.mockImplementation(async (channelId: string) => settingsOf(channelId))
    thread.firstMessages.mockReset()
    thread.firstMessages.mockImplementation(async (threadIds: string[]) =>
      new Map(threadIds.map((id) => [id, { id: `${id}.m`, thread_id: id, content: [] }])))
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

  describe('Enter in the search', () => {
    it('keeps the Enter that commits a conversion in Chromium (isComposing) out of New Post', async () => {
      forum.listPosts.mockResolvedValue(page([]))
      const wrapper = open()
      await flushPromises()
      const search = wrapper.get('[data-testid="forum-search"]')
      await search.trigger('compositionstart')
      await search.setValue('にほんご')
      await search.trigger('keydown', { key: 'Enter', keyCode: 229, isComposing: true })
      await nextTick()
      expect(wrapper.findAll('[data-testid="forum-new-post"]')).toHaveLength(0)
    })

    it('keeps the Enter WebKit sends after compositionend (keyCode 229) out of New Post', async () => {
      forum.listPosts.mockResolvedValue(page([]))
      const wrapper = open()
      await flushPromises()
      const search = wrapper.get('[data-testid="forum-search"]')
      await search.trigger('compositionstart')
      await search.setValue('検索')
      await search.trigger('compositionend')
      await search.trigger('keydown', { key: 'Enter', keyCode: 229, isComposing: false })
      await nextTick()
      expect(wrapper.findAll('[data-testid="forum-new-post"]')).toHaveLength(0)

      await search.trigger('keydown', { key: 'Enter', keyCode: 13 })
      await nextTick()
      expect(wrapper.findAll('[data-testid="forum-new-post"]')).toHaveLength(1)
    })

    it('opens New Post on a plain Enter, and on a keyCode 229 Enter with no conversion (IBus, fcitx)', async () => {
      forum.listPosts.mockResolvedValue(page([]))
      const wrapper = open()
      await flushPromises()
      const search = wrapper.get('[data-testid="forum-search"]')
      await search.setValue('How do I')
      await search.trigger('keydown', { key: 'Enter', keyCode: 229 })
      await nextTick()
      expect(wrapper.findAll('[data-testid="forum-new-post"]')).toHaveLength(1)
    })
  })

  describe('posts opened elsewhere', () => {
    it('draws three new posts from their rows with no list read, then reads their first messages once', async () => {
      vi.useFakeTimers()
      forum.listPosts.mockResolvedValue(page([post('old', 1)]))
      const wrapper = open()
      await flushPromises()
      expect(forum.listPosts).toHaveBeenCalledTimes(1)

      const threads = useThreadsStore()
      for (const [i, id] of ['n1', 'n2', 'n3'].entries()) threads.upsert(inserted(id, 9, { created_at: at(9, i) }) as never)
      await nextTick()
      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(ids(wrapper)).toEqual(['n3', 'n2', 'n1', 'old'])
      expect(forum.listPosts).toHaveBeenCalledTimes(1)
      expect(thread.firstMessages).not.toHaveBeenCalled()

      // thread:update of each first message.
      for (const [i, id] of ['n1', 'n2', 'n3'].entries()) {
        threads.upsert({ id, message_count: 1, last_message_at: at(9, i) } as never)
      }
      await nextTick()
      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(thread.firstMessages).toHaveBeenCalledTimes(1)
      expect([...thread.firstMessages.mock.calls[0][0]].sort()).toEqual(['n1', 'n2', 'n3'])
      expect(card(wrapper, 'n2').attributes('data-starter')).toBe('n2.m')
      expect(forum.listPosts).toHaveBeenCalledTimes(1)
    })

    it('draws another member\'s new post unread and the viewer\'s own read', async () => {
      vi.useFakeTimers()
      forum.listPosts.mockResolvedValue(page([post('old', 1)]))
      const wrapper = open()
      await flushPromises()

      const threads = useThreadsStore()
      threads.upsert(inserted('theirs', 9) as never)
      threads.upsert(inserted('mine', 9, { created_by: 'me', created_at: at(9, 1) }) as never)
      await nextTick()
      threads.upsert({ id: 'theirs', message_count: 1, last_message_at: at(9) } as never)
      threads.upsert({ id: 'mine', message_count: 1, last_message_at: at(9, 1) } as never)
      await nextTick()
      expect(card(wrapper, 'theirs').attributes('data-unread')).toBe('true')
      expect(card(wrapper, 'mine').attributes('data-unread')).toBe('false')
    })

    it('reads the list for a post that arrives under a search or a tag filter', async () => {
      vi.useFakeTimers()
      forum.listPosts.mockResolvedValue(page([post('old', 1)]))
      const wrapper = open()
      await flushPromises()
      await wrapper.get('[data-testid="forum-search"]').setValue('old')
      await vi.advanceTimersByTimeAsync(300)
      await flushPromises()
      const reads = forum.listPosts.mock.calls.length

      forum.listPosts.mockResolvedValue(page([post('found', 9), post('old', 1)]))
      useThreadsStore().upsert(inserted('found', 9) as never)
      await nextTick()
      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(forum.listPosts.mock.calls.length).toBe(reads + 1)
      expect(forum.listPosts.mock.calls.at(-1)![1]).toMatchObject({ query: 'old' })
      expect(ids(wrapper)).toEqual(['found', 'old'])
    })

    it('reads the list for a post that arrives under a tag filter', async () => {
      vi.useFakeTimers()
      forum.listPosts.mockResolvedValue(page([post('old', 1, { applied_tags: ['tag1'] })]))
      const wrapper = open()
      await flushPromises()
      await wrapper.get('[data-tag="tag1"]').trigger('click')
      await flushPromises()
      const reads = forum.listPosts.mock.calls.length
      expect(forum.listPosts.mock.calls.at(-1)![1]).toMatchObject({ tagIds: ['tag1'] })

      // Untagged: the filtered list leaves it out.
      useThreadsStore().upsert(inserted('untagged', 9) as never)
      await nextTick()
      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(forum.listPosts.mock.calls.length).toBe(reads + 1)
      expect(forum.listPosts.mock.calls.at(-1)![1]).toMatchObject({ tagIds: ['tag1'] })
      expect(ids(wrapper)).toEqual(['old'])
    })

    it('reads the list for a post with messages this client never listed, and skips one below the loaded page', async () => {
      vi.useFakeTimers()
      forum.listPosts.mockResolvedValue(page([post('p5', 5), post('p4', 4)], true))
      const wrapper = open()
      await flushPromises()
      expect(forum.listPosts).toHaveBeenCalledTimes(1)

      // A post older than the loaded page, joined in the sidebar's read: Load more reaches it.
      useThreadsStore().upsert({ ...inserted('older', 2), message_count: 3, last_message_at: at(2) } as never)
      await nextTick()
      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(forum.listPosts).toHaveBeenCalledTimes(1)
      expect(ids(wrapper)).toEqual(['p5', 'p4'])

      // A post with replies that sorts on the loaded page: its reactions and read marker are the list's.
      forum.listPosts.mockResolvedValue(page([post('missed', 9, { message_count: 4 }), post('p5', 5)], true))
      useThreadsStore().upsert({ ...inserted('missed', 6), message_count: 4, last_message_at: at(9) } as never)
      await nextTick()
      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(forum.listPosts).toHaveBeenCalledTimes(2)
      expect(ids(wrapper)).toEqual(['missed', 'p5', 'p4'])
    })

    it('places a post that arrives while the first list read runs once it answers, without a second read', async () => {
      vi.useFakeTimers()
      let answer!: (value: unknown) => void
      forum.listPosts.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
      const wrapper = open()
      await flushPromises()
      useThreadsStore().upsert(inserted('early', 9) as never)
      await nextTick()
      answer(page([post('old', 1)]))
      await flushPromises()
      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(ids(wrapper)).toEqual(['early', 'old'])
      expect(forum.listPosts).toHaveBeenCalledTimes(1)
    })

    it('reads the settings and the list once each when the topic resumes, a post arriving meanwhile included', async () => {
      vi.useFakeTimers()
      forum.listPosts.mockResolvedValue(page([post('old', 1)]))
      const wrapper = open()
      await flushPromises()
      expect(forum.getForum).toHaveBeenCalledTimes(1)
      expect(forum.listPosts).toHaveBeenCalledTimes(1)

      let answer!: (value: unknown) => void
      forum.listPosts.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
      window.dispatchEvent(new CustomEvent('server-structure:resumed', { detail: { serverId: 'server' } }))
      await nextTick()
      useThreadsStore().upsert(inserted('during', 9) as never)
      await nextTick()
      answer(page([post('missed', 8), post('old', 1)]))
      await flushPromises()
      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(forum.getForum).toHaveBeenCalledTimes(2)
      expect(forum.listPosts).toHaveBeenCalledTimes(2)
      expect(ids(wrapper)).toEqual(['during', 'missed', 'old'])
    })
  })
})
