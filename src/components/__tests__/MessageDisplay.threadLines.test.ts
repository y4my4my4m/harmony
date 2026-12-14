/**
 * A thread view pages its replies itself (threadHasOlder): a slash command line older than the
 * oldest loaded reply waits for its page, and leads the list once the thread's first reply is
 * loaded.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { computed, ref } from 'vue'
import type { Message } from '@/types'

const users = vi.hoisted(() => ({
  'a1111111-1111-4111-8111-111111111111': { id: 'a1111111-1111-4111-8111-111111111111', displayName: 'Alice', username: 'alice', isLocal: true, domain: 'home.test' },
  'bot-1': { id: 'bot-1', displayName: 'Botty', username: 'botty', isLocal: true, domain: 'home.test', isBot: true },
} as Record<string, { id: string; displayName: string; username: string; isLocal: boolean; domain: string; isBot?: boolean }>))

const fetchUserProfile = vi.hoisted(() => vi.fn(async (id: string) => ({ id, username: id })))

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

const ensureBotsLoaded = vi.hoisted(() => vi.fn(async (_ids: string[]) => {}))

// Every supabase call resolves to no data.
vi.mock('@/supabase', () => {
  const empty = (): unknown => new Proxy(function () {}, {
    get: (_t, key) => key === 'then'
      ? (resolve: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(resolve)
      : empty(),
    apply: () => empty(),
  })
  return { supabase: empty() }
})
vi.mock('@/services/userDataService', () => ({ userDataService: loose({ ensureBotsLoaded }) }))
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
// The viewer's slash command lines: rows as given, placed by first reply or invocation time.
const interactionRows = vi.hoisted(() => ({ value: [] as Array<{ id: string; at: number; replies: Array<{ created_at: string }> }> }))
const interactionStore = vi.hoisted(() => ({ listen: vi.fn(), resync: vi.fn(async () => {}), noteMessage: vi.fn(), dismiss: vi.fn() }))
vi.mock('@/stores/useBotInteractions', () => ({
  useBotInteractionsStore: () => ({ ...interactionStore, rowsFor: () => interactionRows.value }),
  interactionTime: (row: { at: number; replies: Array<{ created_at: string }> }) =>
    row.replies[0] ? Date.parse(row.replies[0].created_at) : row.at,
}))
// allMessagesLoaded: the channel list reaches the channel's first message.
const chatPaging = vi.hoisted(() => ({ allMessagesLoaded: true }))
vi.mock('@/stores/useChat', () => ({
  useChatStore: () => loose({ hasNewerMessages: false, allMessagesLoaded: chatPaging.allMessagesLoaded, loadingOlderMessages: false }),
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
    fetchUserProfile,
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

const at = (minutes: number) => new Date(Date.UTC(2026, 10, 10, 9, minutes))

const BOT_ID = 'bot-1'
const message = (id: string, minutes: number, extra: Partial<Message> = {}): Message => ({
  id,
  created_at: at(minutes),
  channel_id: 'chan-1',
  bot_id: BOT_ID,
  content: [{ type: 'text', text: `text of ${id}` }],
  metadata: {},
  ...extra,
} as Message)

let wrapper: VueWrapper | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  ensureBotsLoaded.mockClear()
  vi.useRealTimers()
  interactionRows.value = []
  interactionStore.resync.mockClear()
  interactionStore.noteMessage.mockClear()
  chatPaging.allMessagesLoaded = true
})

async function mountThread(messages: Message[], threadHasOlder: boolean) {
  wrapper = shallowMount(MessageDisplay, {
    props: { messages, currentUserId: 'me', channelId: 'chan-1', threadId: 'thread-1', threadHasOlder },
    global: { mocks: { $t: (key: string) => key } },
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
}

describe('MessageDisplay slash command lines in a thread', () => {
  const line = (id: string, minutes: number) => ({ id, at: at(minutes).getTime(), replies: [] })
  const rowKeys = () => wrapper!.findAll('[data-row-key]').map((row) => row.attributes('data-row-key'))

  it('leaves out a line older than the oldest loaded reply while older replies exist', async () => {
    interactionRows.value = [line('r0', -5), line('r1', 5)]
    await mountThread([message('m1', 0), message('m2', 10)], true)
    expect(rowKeys()).toEqual(['msg-m1', 'interaction-r1', 'msg-m2'])
  })

  it('leads the list with that line once the thread\'s first reply is loaded', async () => {
    interactionRows.value = [line('r0', -5), line('r1', 5)]
    await mountThread([message('m1', 0), message('m2', 10)], false)
    expect(rowKeys()).toEqual(['interaction-r0', 'msg-m1', 'interaction-r1', 'msg-m2'])
  })

  it('reads its paging state from the thread view as it changes', async () => {
    interactionRows.value = [line('r0', -5)]
    await mountThread([message('m1', 0)], true)
    expect(rowKeys()).toEqual(['msg-m1'])
    await wrapper!.setProps({ messages: [message('m0', -10), message('m1', 0)], threadHasOlder: false })
    await flushPromises()
    expect(rowKeys()).toEqual(['msg-m0', 'interaction-r0', 'msg-m1'])
  })
})
