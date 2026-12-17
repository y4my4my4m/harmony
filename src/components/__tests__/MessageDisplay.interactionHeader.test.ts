/**
 * A bot reply to a slash command carries metadata.interaction: a line above it names the member
 * who used the command, and the name opens their profile. An invoker missing from the user cache
 * reads "Someone". Follow-ups carry the line too, and the reply always shows its header.
 * A bot author reads from the user cache (userDataService.ensureBotsLoaded, getUser); a bridged
 * person or a webhook speaking through a bot never looks the bot up.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { computed, defineComponent, h, ref } from 'vue'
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

// DisplayName as its props: the name the user cache gives, the server and colour it was asked for.
const DisplayNameStub = defineComponent({
  props: { userId: String, fallback: String, serverId: { type: String, default: null }, colored: Boolean },
  setup: (p) => () => h('span', {
    class: 'display-name-stub',
    'data-server-id': String(p.serverId),
    'data-colored': String(p.colored),
  }, users[p.userId ?? '']?.displayName ?? p.fallback ?? p.userId),
})

async function mountList(messages: Message[]) {
  wrapper = shallowMount(MessageDisplay, {
    props: { messages, currentUserId: 'me', channelId: 'chan-1' },
    global: { mocks: { $t: (key: string) => key }, stubs: { DisplayName: DisplayNameStub } },
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
}

const headerOf = (id: string) => wrapper!.find(`#message-${id} [data-testid="interaction-header"]`)

describe('MessageDisplay interaction header', () => {
  it('names the member who used the command above the reply', async () => {
    await mountList([
      message('m1', 0, { metadata: { interaction: { id: 'i1', name: 'weather', user_id: 'a1111111-1111-4111-8111-111111111111' } } }),
    ])
    const header = headerOf('m1')
    expect(header.exists()).toBe(true)
    expect(header.text().replace(/\s+/g, ' ')).toBe('Alice used /weather')
    expect(header.find('button.interaction-user').text()).toBe('Alice')
    expect(wrapper!.get('#message-m1').attributes('aria-labelledby')).toContain('msg-interaction-m1')
  })

  it('opens the invoker\'s profile from the name', async () => {
    await mountList([
      message('m1', 0, { metadata: { interaction: { id: 'i1', name: 'weather', user_id: 'a1111111-1111-4111-8111-111111111111' } } }),
    ])
    await headerOf('m1').get('button.interaction-user').trigger('click')
    await flushPromises()
    expect(fetchUserProfile).toHaveBeenCalledWith('a1111111-1111-4111-8111-111111111111')
  })

  it('reads Someone for an invoker missing from the cache', async () => {
    await mountList([
      message('m1', 0, { metadata: { interaction: { id: 'i1', name: 'bridge clone-server', user_id: 'a2222222-2222-4222-8222-222222222222' } } }),
    ])
    const header = headerOf('m1')
    expect(header.text()).toBe('Someone used /bridge clone-server')
    expect(header.find('button').exists()).toBe(false)
  })

  it('heads follow-ups too, and each reply shows its author header', async () => {
    await mountList([
      message('m1', 0, { metadata: { interaction: { id: 'i1', name: 'weather', user_id: 'a1111111-1111-4111-8111-111111111111' } } }),
      message('m2', 1, { metadata: { interaction: { id: 'i1', name: 'weather', user_id: 'a1111111-1111-4111-8111-111111111111', followup: true } } }),
      message('m3', 2),
    ])
    expect(headerOf('m2').text().replace(/\s+/g, ' ')).toBe('Alice used /weather')
    expect(wrapper!.find('#message-m2 .message-header').exists()).toBe(true)
    expect(headerOf('m3').exists()).toBe(false)
    expect(wrapper!.find('#message-m3 .message-header').exists()).toBe(false)
  })

  it('draws the invoker through DisplayName, in the colour of their role', async () => {
    await mountList([
      message('m1', 0, { metadata: { interaction: { id: 'i1', name: 'weather', user_id: 'a1111111-1111-4111-8111-111111111111' } } }),
    ])
    const name = headerOf('m1').get('.display-name-stub')
    expect(name.attributes('data-colored')).toBe('true')
    expect(headerOf('m1').get('button.interaction-user').attributes('style')).toBeUndefined()
  })
})

describe('MessageDisplay slash command lines', () => {
  const line = (id: string, minutes: number, replyMinutes?: number) => ({
    id,
    at: at(minutes).getTime(),
    replies: replyMinutes === undefined ? [] : [{ created_at: at(replyMinutes).toISOString() }],
  })
  const rowKeys = () => wrapper!.findAll('[data-row-key]').map((row) => row.attributes('data-row-key'))

  it('places a line among the messages at its reply\'s time, as Discord places an ephemeral reply', async () => {
    interactionRows.value = [line('r1', 1, 5)]
    await mountList([message('m1', 0), message('m2', 10)])
    expect(rowKeys()).toEqual(['msg-m1', 'interaction-r1', 'msg-m2'])
  })

  it('places a line still waiting for its reply at its invocation, after the newest message', async () => {
    interactionRows.value = [line('r1', 20)]
    await mountList([message('m1', 0), message('m2', 10)])
    expect(rowKeys()).toEqual(['msg-m1', 'msg-m2', 'interaction-r1'])
  })

  it('leaves out a line older than the oldest loaded message while older pages exist', async () => {
    interactionRows.value = [line('r0', -5), line('r1', 5)]
    chatPaging.allMessagesLoaded = false
    await mountList([message('m1', 0), message('m2', 10)])
    expect(rowKeys()).toEqual(['msg-m1', 'interaction-r1', 'msg-m2'])
  })

  it('leads the list with that line once the channel\'s first message is loaded', async () => {
    interactionRows.value = [line('r0', -5)]
    await mountList([message('m1', 0), message('m2', 10)])
    expect(rowKeys()).toEqual(['interaction-r0', 'msg-m1', 'msg-m2'])
  })

  it('heads the message after a line, which stands between it and the one before', async () => {
    interactionRows.value = [line('r1', 1, 1)]
    await mountList([message('m1', 0), message('m2', 2)])
    expect(wrapper!.find('#message-m2 .message-header').exists()).toBe(true)
  })

  it('re-reads the lines of the list it opens, and notes the public replies in it', async () => {
    interactionRows.value = [line('i1', 0)]
    await mountList([
      message('m1', 1, { metadata: { interaction: { id: 'i1', name: 'weather', user_id: 'a1111111-1111-4111-8111-111111111111' } } }),
    ])
    expect(interactionStore.resync).toHaveBeenCalledWith({ channelId: 'chan-1', threadId: null })
    expect(interactionStore.noteMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'm1' }))
  })
})

describe('MessageDisplay bot author', () => {
  it('names a bot from the user cache and asks the cache for it', async () => {
    await mountList([message('m1', 0)])
    expect(ensureBotsLoaded).toHaveBeenCalledWith([BOT_ID])
    expect(wrapper!.get('#message-m1 .username-text').text()).toBe('Botty')
  })

  it('draws no placeholder while a bot is read, and "Unknown bot" once the read ended without it', async () => {
    let ended!: () => void
    const read = new Promise<void>((resolve) => { ended = resolve })
    ensureBotsLoaded.mockImplementation(() => read)
    try {
      await mountList([message('m1', 0, { bot_id: 'bot-gone' })])
      expect(ensureBotsLoaded).toHaveBeenCalledWith(['bot-gone'])
      expect(wrapper!.get('#message-m1 .username-text').text()).toBe('')
      ended()
      await flushPromises()
      expect(wrapper!.get('#message-m1 .username-text').text()).toBe('Unknown bot')
    } finally {
      ensureBotsLoaded.mockImplementation(async () => {})
    }
  })

  it('a bot that was read keeps its name once the read ended', async () => {
    await mountList([message('m1', 0)])
    await flushPromises()
    expect(wrapper!.get('#message-m1 .username-text').text()).toBe('Botty')
  })

  it('names a bridged person and never looks up the relay bot behind them', async () => {
    await mountList([message('m1', 0, {
      bot_id: 'relay-bot',
      metadata: { discord_user: { id: '42', username: 'gus', display_name: 'Gus', avatar_url: null } },
    } as Partial<Message>)])
    expect(ensureBotsLoaded).not.toHaveBeenCalledWith(['relay-bot'])
    expect(wrapper!.get('#message-m1 .username-text').text()).toBe('Gus')
  })

  it('names a webhook and never looks up the bot behind it', async () => {
    await mountList([message('m1', 0, {
      bot_id: 'hook-bot',
      metadata: { webhook: { id: 'w1', name: 'Deploys', avatar_url: null } },
    } as Partial<Message>)])
    expect(ensureBotsLoaded).not.toHaveBeenCalledWith(['hook-bot'])
    expect(wrapper!.get('#message-m1 .username-text').text()).toBe('Deploys')
  })
})
