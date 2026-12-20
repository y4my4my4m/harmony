/**
 * The reaction tooltip of a post lists remote reactors with the names their instances sent. Their
 * shortcodes draw the emoji those instances sent (display_name_emojis) and none of this
 * instance's custom emoji.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { reactive, ref, computed } from 'vue'

const { toggleFavorite, getFavouriteState, keepFavourite } = vi.hoisted(() => ({
  toggleFavorite: vi.fn(),
  getFavouriteState: vi.fn(),
  keepFavourite: vi.fn(),
}))

// A plural count is appended so a label can be told apart by it.
vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, arg?: unknown) => (key === 'activitypub.unfavoriteWithReactions' ? `${key}(${arg})` : key),
  }),
  createI18n: () => ({ install: () => {}, global: { t: (key: string) => key } }),
}))

vi.mock('@/services', () => ({
  services: { posts: { getFavouriteState, keepFavourite } },
}))

vi.mock('@/router', () => ({ default: { push: vi.fn() } }))

vi.mock('vue-toastification', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}))

vi.mock('@/composables/useUserData', () => ({
  useUserData: () => ({
    getCurrentUser: computed(() => ({ id: 'viewer-1' })),
    getUserProfile: () => computed(() => null),
  }),
}))

vi.mock('@/composables/usePostInteractions', () => ({
  usePostInteractions: () => ({
    toggleFavorite,
    toggleReblog: vi.fn(),
    toggleBookmark: vi.fn(),
    togglePinPost: vi.fn(),
  }),
}))

vi.mock('@/composables/useViewport', () => ({
  useViewport: () => ({ isTouchOnly: ref(false), isMobile: ref(false) }),
}))

vi.mock('@/composables/useRemotePostSync', () => ({
  useRemotePostSync: () => ({
    isFetchingReactions: ref(false),
    isFetchingReplies: ref(false),
    fetchRemoteReactions: vi.fn(),
    fetchRemoteReplies: vi.fn(),
  }),
}))

vi.mock('@/composables/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}))

vi.mock('@/stores/useActivityPub', () => ({
  useActivityPubStore: () => ({
    mutedUsers: new Set<string>(),
    openComposer: vi.fn(),
    deletePost: vi.fn(),
    muteUser: vi.fn(),
    unmuteUser: vi.fn(),
    blockUser: vi.fn(),
    updatePostMetadataInAllFeeds: vi.fn(),
  }),
}))

vi.mock('@/stores/useNotification', () => ({
  useNotificationStore: () => ({ showToast: vi.fn() }),
}))

vi.mock('@/stores/useTheme', () => ({
  useThemeStore: () => ({ playAudio: vi.fn() }),
}))

const { resolveDisplayNameParts } = vi.hoisted(() => ({ resolveDisplayNameParts: vi.fn(() => undefined) }))
vi.mock('@/services/userDataService', () => ({
  userDataService: {
    getCurrentUser: () => ({ id: 'viewer-1' }),
    resolveDisplayNameParts,
  },
}))

vi.mock('@/services/ConversationService', () => ({
  default: { getConversation: vi.fn() },
}))

vi.mock('@/services/unifiedEmojiService', () => ({
  unicodeToShortcode: () => '',
}))

vi.mock('@/services/FundingService', () => ({
  badgeFromMembership: () => null,
}))

vi.mock('@/services/AdminService', () => ({
  adminService: { refetchRemotePost: vi.fn() },
}))

import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { supabase } from '@/supabase'
import { usePostReactionsStore } from '@/stores/postReactions'
import MonyPost from '../MonyPost.vue'
import PostReactions from '../PostReactions.vue'

let pinia: Pinia

const rpc = supabase.rpc as unknown as ReturnType<typeof vi.fn>

const makePost = (counts: Partial<Record<'favorites_count' | 'reblogs_count' | 'replies_count', number>> = {}) => reactive({
  id: 'post-1',
  author_id: 'author-1',
  author: {
    id: 'author-1',
    username: 'alice',
    display_name: 'Alice',
    avatar_url: '/default_avatar.webp',
    domain: 'harmony.test',
    is_local: true,
  },
  content: [{ type: 'text', text: 'hello' }],
  created_at: '2026-01-01T00:00:00Z',
  visibility: 'public',
  is_local: true,
  favorites_count: 0,
  reblogs_count: 0,
  replies_count: 0,
  is_favorited: false,
  is_reblogged: false,
  is_bookmarked: false,
  ...counts,
}) as any

const mountPost = (post: any, detailed = false) =>
  mount(MonyPost, {
    props: { post, detailed },
    shallow: true,
    global: {
      plugins: [pinia],
      directives: { 'click-outside': {} },
      stubs: { teleport: true, AppToolbar: false },
    },
  })

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  vi.clearAllMocks()
  rpc.mockResolvedValue({ data: [], error: null })
})

describe('MonyPost remote reactors', () => {
  it('resolves each remote reactor\'s name without this instance\'s custom emoji', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = mountPost(makePost())
      const reaction = {
        emoji_name: ':blob:', emoji_url: 'https://remote.test/blob.png', custom_emoji_content: null,
        reaction_count: 2, user_reactions: [],
        reactors: [
          { username: 'alice', domain: 'remote.test', display_name: 'Alice :staff:', avatar_url: null },
          { username: 'carol', domain: 'remote.test', display_name: 'Carol :wave:', avatar_url: null,
            display_name_emojis: [{ name: ':wave:', url: 'https://remote.test/wave.png' }] },
        ],
      }
      wrapper.findComponent(PostReactions).vm.$emit('show-reaction-tooltip', new MouseEvent('mouseenter'), reaction)
      await vi.advanceTimersByTimeAsync(600)
      expect(resolveDisplayNameParts.mock.calls).toEqual([
        ['Alice :staff:', undefined, { customEmoji: false }],
        ['Carol :wave:', [{ id: ':wave:', name: 'wave', url: 'https://remote.test/wave.png' }], { customEmoji: false }],
      ])
    } finally {
      vi.useRealTimers()
    }
  })
})
