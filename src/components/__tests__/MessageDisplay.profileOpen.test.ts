/**
 * The profile card a mention opens: a lookup that answers after a newer open, or after the
 * card was closed, neither replaces the account shown nor reopens the card.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { computed, ref } from 'vue'
import type { Message } from '@/types'

const users = vi.hoisted(() => ({
  'remote-1': { id: 'remote-1', displayName: 'spartzy', isLocal: false, domain: 'spacify.cloud' },
  'local-1': { id: 'local-1', displayName: 'localperson', isLocal: true, domain: 'home.test' },
} as Record<string, { id: string; displayName: string; isLocal: boolean; domain: string }>))

/** A store double: named fields as given, any other member an async no-op. */
function loose<T extends object>(fields: T): T {
  return new Proxy(fields, {
    get(target, key) {
      if (key in target) return (target as Record<PropertyKey, unknown>)[key]
      if (typeof key === 'symbol' || key === 'then') return undefined
      const fn = vi.fn(async () => undefined)
      ;(target as Record<PropertyKey, unknown>)[key] = fn
      return fn
    },
  })
}

// Answers the bot lookup of a bot row. Every other call resolves to no data.
vi.mock('@/supabase', () => {
  const bots: Record<string, object> = { 'bot-1': { id: 'bot-1', username: 'botty', display_name: 'Botty', avatar_url: '' } }
  const empty = (): unknown => new Proxy(function () {}, {
    get: (_t, key) => key === 'then'
      ? (resolve: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(resolve)
      : empty(),
    apply: () => empty(),
  })
  const botQuery = {
    select: () => botQuery,
    eq: (_column: string, id: string) => ({ maybeSingle: async () => ({ data: bots[id] ?? null, error: null }) }),
  }
  return { supabase: new Proxy({}, { get: (_t, key) => key === 'from' ? (table: string) => (table === 'bots' ? botQuery : empty()) : empty() }) }
})
vi.mock('@/composables/useT', async () => {
  const { createI18n } = await import('vue-i18n')
  const en = (await import('@/locales/en.json')).default
  const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })
  return { useT: () => ({ t: i18n.global.t, locale: i18n.global.locale }) }
})
vi.mock('@/stores/useOutbox', () => ({ useOutboxStore: () => ({ has: () => false, discard: () => {} }) }))
vi.mock('@/stores/useServerUsers', () => ({ useServerUsersStore: () => loose({}) }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => loose({ currentServerId: null, currentServer: null, channels: [], servers: [] }),
}))
vi.mock('@/stores/useServerRoles', () => ({ useServerRolesStore: () => loose({ getUserRoleColor: () => null }) }))
vi.mock('@/stores/useBotInteractions', () => ({
  useBotInteractionsStore: () => ({ rowsFor: () => [], listen: () => {}, resync: async () => {}, noteMessage: () => {}, dismiss: () => {} }),
  interactionTime: () => 0,
}))
vi.mock('@/stores/useChat', () => ({
  useChatStore: () => loose({ hasNewerMessages: false, allMessagesLoaded: true, loadingOlderMessages: false }),
}))
vi.mock('@/stores/useDM', () => ({ useDMStore: () => loose({ allMessagesLoaded: true, hasNewerMessages: false }) }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => loose({ session: { user: { id: 'auth-1' } } }) }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => loose({ profile: { id: 'me' }, profileId: 'me' }) }))
vi.mock('@/stores/useNotification', () => ({ useNotificationStore: () => loose({}) }))
vi.mock('@/stores/useActivityPub', () => ({
  useActivityPubStore: () => loose({ blockedUsers: new Set(), isBlocked: () => false }),
}))
vi.mock('@/composables/usePinActions', () => ({ usePinActions: () => ({ setPinned: vi.fn(async () => true) }) }))
vi.mock('@/stores/useReactions', () => ({ useReactionsStore: () => loose({ getMessageReactions: () => [] }) }))
vi.mock('@/stores/postReactions', () => ({ usePostReactionsStore: () => loose({}) }))
vi.mock('@/stores/useThreads', () => ({
  useThreadsStore: () => loose({ threadForMessage: () => null, threadsForChannel: () => [] }),
}))
vi.mock('@/composables/useServerPermissions', () => ({
  useServerPermissions: () => ({
    isCurrentUserServerOwner: ref(false),
    canManageMessages: ref(false),
    getCurrentUserRole: computed(() => ({ roles: [] })),
  }),
}))
vi.mock('@/composables/useUserData', () => ({
  DEFAULT_USER_COLOR: '#fff',
  useUserData: () => ({
    getUser: (id: string) => computed(() => users[id]),
    getUserDisplayName: (id: string) => computed(() => users[id]?.displayName ?? id),
    getUserColor: () => ref('#fff'),
    getUserAvatarUrl: () => ref(''),
    ensureProfilesAvailable: vi.fn(async () => {}),
    fetchUserProfile: vi.fn(async () => null),
    getUserProfile: () => ref(null),
  }),
}))
vi.mock('@/composables/useHapticSettings', () => ({
  useHapticSettings: () => ({ triggerInteraction: vi.fn(), triggerDestructive: vi.fn() }),
}))
vi.mock('@/composables/useQuickReactSettings', () => ({
  useQuickReactSettings: () => ({
    doubleClick: computed(() => true),
    doubleTap: computed(() => true),
    emoji: ref({ id: 'thumbs', name: 'thumbs', url: '', content: '👍' }),
  }),
}))
vi.mock('@/composables/useLayoutState', () => ({ useLayoutState: () => ({ isMobile: ref(false) }) }))
vi.mock('@/composables/useUnreadCounts', () => ({ useUnreadCounts: () => ({ getUnreadCount: () => null }) }))
vi.mock('@/composables/useReadDivider', () => ({
  useReadDivider: () => ({
    dividerBeforeMessageId: ref(null),
    captureBoundary: vi.fn(),
    resolveDivider: vi.fn(() => null),
    clear: vi.fn(),
  }),
}))
vi.mock('@/composables/useFloatingVideo', () => ({
  floatingReturnTarget: () => null,
  useFloatingVideo: () => ({ floatingMessageId: ref(null) }),
}))
// Handle lookups the profile card makes, and the accounts they answer.
const handles = vi.hoisted(() => ({ calls: [] as string[], users: {} as Record<string, object> }))
vi.mock('@/services/activityPubService', () => ({
  activityPubService: {
    getUserByHandle: vi.fn(async (handle: string) => {
      handles.calls.push(handle)
      return handles.users[handle] ?? null
    }),
  },
}))
vi.mock('@/services/readState', () => ({ markChannelRead: vi.fn(), markConversationRead: vi.fn() }))
vi.mock('@/services/FundingService', () => ({ fundingService: loose({}) }))
vi.mock('@/services/AutoModService', () => ({ isModerationRejectionCode: () => false }))
vi.mock('@/utils/unifiedContentProcessing', () => ({
  parseContentToMessageParts: vi.fn(),
  resolveMentionsUserData: vi.fn(),
  resolveEmojisData: vi.fn(),
  resolveRoleMentionsData: vi.fn(),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ error: vi.fn(), info: vi.fn(), success: vi.fn() }) }))
vi.mock('@tanstack/vue-virtual', async () => {
  const { computed: vueComputed, unref } = await import('vue')
  return {
    defaultRangeExtractor: (range: { startIndex: number; endIndex: number }) =>
      Array.from({ length: range.endIndex - range.startIndex + 1 }, (_, i) => range.startIndex + i),
    useVirtualizer: (options: unknown) => vueComputed(() => {
      const opts = unref(options as { value: { count: number; getItemKey: (i: number) => unknown } })
      return {
        getVirtualItems: () => Array.from({ length: opts.count }, (_, index) => ({
          index, key: opts.getItemKey(index), start: index * 60, size: 60, end: (index + 1) * 60,
        })),
        getTotalSize: () => opts.count * 60,
        measureElement: () => {},
        scrollToIndex: () => {},
        scrollToOffset: () => {},
        isScrolling: false,
      }
    }),
  }
})

import MessageDisplay from '../MessageDisplay.vue'
import { DisplayNameStub } from '../../../tests/helpers/displayNameStub'

const at = (minutes: number) => new Date(Date.UTC(2026, 9, 23, 9, minutes))

const message = (id: string, minutes: number, extra: Partial<Message> = {}): Message => ({
  id,
  created_at: at(minutes),
  channel_id: 'chan-1',
  user_id: 'local-1',
  content: [{ type: 'text', text: `text of ${id}` }],
  metadata: {},
  ...extra,
} as Message)

let wrapper: VueWrapper | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
})

async function mountList(messages: Message[], props: Record<string, unknown> = { channelId: 'chan-1' }) {
  wrapper = shallowMount(MessageDisplay, {
    props: { messages, currentUserId: 'me', ...props },
    global: { mocks: { $t: (key: string) => key }, stubs: { FederatedUserBadge: false, DisplayName: DisplayNameStub } },
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

const mention = (handle: string) =>
  wrapper!.findComponent({ name: 'UnifiedMessageContent' }).vm.$emit('show-user-profile', handle, new MouseEvent('click'))

describe('MessageDisplay profile card opens', () => {
  it('keeps the newest account when an earlier lookup answers last', async () => {
    const slow = deferred<object>()
    handles.users['slow@far.example'] = slow.promise
    handles.users['quick@near.example'] = { id: 'remote-quick', username: 'quick', domain: 'near.example' }
    await mountList([message('one', 0)])
    mention('slow@far.example')
    mention('quick@near.example')
    await flushPromises()
    expect(wrapper!.getComponent({ name: 'UserProfileModal' }).props('user')).toMatchObject({ id: 'remote-quick' })

    slow.resolve({ id: 'remote-slow', username: 'slow', domain: 'far.example' })
    await flushPromises()
    const card = wrapper!.getComponent({ name: 'UserProfileModal' })
    expect(card.props('show')).toBe(true)
    expect(card.props('user')).toMatchObject({ id: 'remote-quick' })
  })

  it('leaves a closed card closed when a lookup answers after the close', async () => {
    const slow = deferred<object>()
    handles.users['slow@far.example'] = slow.promise
    await mountList([message('one', 0)])
    mention('slow@far.example')
    await flushPromises()
    wrapper!.getComponent({ name: 'UserProfileModal' }).vm.$emit('close')
    await flushPromises()

    slow.resolve({ id: 'remote-slow', username: 'slow', domain: 'far.example' })
    await flushPromises()
    const card = wrapper!.getComponent({ name: 'UserProfileModal' })
    expect(card.props('show')).toBe(false)
    expect(card.props('user')).toBeNull()
  })
})
