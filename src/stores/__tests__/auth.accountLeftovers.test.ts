import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

// Sign-out and another account's session in this tab reset the account's drafts, emoji groups,
// frequent emojis, the device's server emoji rows, Drive and its usage, device approval requests,
// plaintext consents and notification settings;
// the settings store resets after the user channel drops its handlers, so it listens again.

const at = vi.hoisted(() => [] as string[])
const auth$ = vi.hoisted(() => ({ listener: null as unknown as (event: string, session: unknown) => unknown, factors: [] as unknown[] }))
const push = vi.hoisted(() => vi.fn(async (_to: unknown) => undefined))
const signOut = vi.hoisted(() => vi.fn(async () => {}))
const step = vi.hoisted(() => (name: string) => () => { at.push(name) })

vi.mock('@/supabase', () => ({
  onSessionRejected: () => () => {},
  signOutAndForget: signOut,
  signOutEverywhere: async () => {},
  supabase: {
    rpc: async () => ({ data: null, error: null }),
    from: () => {
      const chain: any = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: null, error: null }) }
      return chain
    },
    auth: {
      getSession: async () => ({ data: { session: null }, error: null }),
      signInWithPassword: async ({ email }: { email: string }) => {
        const session = { access_token: 'h.e30.s', user: { id: email } }
        return { data: { user: session.user, session }, error: null }
      },
      onAuthStateChange: (listener: typeof auth$.listener) => {
        auth$.listener = listener
        return { data: { subscription: { unsubscribe: () => {} } } }
      },
      mfa: { listFactors: async () => ({ data: { totp: auth$.factors }, error: null }) },
    },
  },
}))
vi.mock('@/router', () => ({ default: { push } }))
vi.mock('@/services/AuthContextService', () => ({ authContextService: { clearCache: step('auth context') } }))
vi.mock('@/services/DMCallSignaling', () => ({ dmCallSignaling: { cleanup: step('calls') } }))
vi.mock('@/services/GlobalDMCallListener', () => ({ globalDMCallListener: { cleanup: () => {} } }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ clearProfile: step('profile'), fetchProfileByAuthUserId: async () => {} }) }))
vi.mock('@/composables/useVisualTheme', () => ({ useVisualTheme: () => ({ initialize: async () => {}, reset: () => {} }) }))
vi.mock('@/stores/useFunding', () => ({ useFundingStore: () => ({ load: async () => {}, clear: () => {} }) }))
vi.mock('@/stores/useActivityPub', () => ({
  useActivityPubStore: () => ({
    initialize: async () => { at.push('timelines of the next account') },
    cleanupRealtimeSubscriptions: () => {}, clearTimelineCache: step('timelines'), resetUserRelationshipState: () => {},
  }),
}))
vi.mock('@/stores/unifiedVoiceChannel', () => ({
  useUnifiedVoiceChannelStore: () => ({ isConnected: false, clearVoiceChannelState: () => {}, stopVoiceSessionHeartbeat: () => {} }),
}))
vi.mock('@/stores/useReactions', () => ({ useReactionsStore: () => ({ $dispose: () => {} }) }))
vi.mock('@/stores/postReactions', () => ({ usePostReactionsStore: () => ({ $dispose: () => {} }) }))
vi.mock('@/stores/useNotification', () => ({
  useNotificationStore: () => ({ cleanupBroadcastHandlers: () => {}, resetForLogout: step('notifications') }),
}))
vi.mock('@/stores/useEmojiCache', () => ({ useEmojiCacheStore: () => ({ reset: step('emoji') }) }))
vi.mock('@/composables/useFrequentEmojis', () => ({ resetFrequentEmojis: step('frequent emojis') }))
vi.mock('@/services/emojiIndexedDBCache', () => ({ clearCachedServerEmojis: step('emoji device cache') }))
vi.mock('@/stores/useChat', () => ({
  useChatStore: () => ({ unsubscribeFromMessages: () => {}, clearAllCaches: step('messages'), replyMessageCache: new Map(), $reset: () => {} }),
}))
vi.mock('@/stores/useDM', () => ({ useDMStore: () => ({ cleanup: step('conversations') }) }))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => ({ cleanupSubscriptions: async () => {}, $reset: step('servers') }) }))
vi.mock('@/stores/useServerUsers', () => ({ useServerUsersStore: () => ({ cleanup: step('members') }) }))
vi.mock('@/stores/useServerWelcome', () => ({ useServerWelcomeStore: () => ({ reset: () => {} }) }))
vi.mock('@/composables/usePushNotifications', () => ({ usePushNotifications: () => ({ resetState: () => {} }) }))
vi.mock('@/services/StatePersistence', () => ({ statePersistence: { cleanup: async () => {} } }))
vi.mock('@/composables/useServerPermissions', () => ({ clearAllPermissionCaches: step('permissions') }))
vi.mock('@/stores/useOutbox', () => ({ useOutboxStore: () => ({ reset: step('outbox') }) }))
vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { disconnect: step('user channel') } }))
vi.mock('@/stores/drafts', () => ({ useDraftsStore: () => ({ reset: step('drafts') }) }))
vi.mock('@/stores/drive', () => ({ useDriveStore: () => ({ reset: step('drive') }) }))
vi.mock('@/composables/useDriveUsage', () => ({ resetDriveUsage: step('drive usage') }))
vi.mock('@/composables/useDeviceApprovals', () => ({ resetDeviceApprovals: step('device approvals') }))
vi.mock('@/composables/useEncryptionFallbackPrompt', () => ({ forgetPlaintextFallbackConsents: step('plaintext consents') }))
vi.mock('@/stores/useServerNotificationSettings', () => ({
  useServerNotificationSettingsStore: () => ({ reset: () => { at.push(at.includes('user channel') ? 'notification settings' : 'notification settings before the user channel') } }),
}))

vi.mock('@/services/ViewContextTracker', () => ({ viewContextTracker: { reset: () => {} } }))
vi.mock('@/services/ServiceWorkerManager', () => ({ forgetQuickReplies: step('quick replies') }))
vi.mock('@/services/ChannelEncryptionService', () => ({ forgetChannelEncryption: () => {} }))
vi.mock('@/services/conversationEncryption', () => ({ forgetConversationEncryption: () => {} }))
vi.mock('@/services/privateMedia', () => ({ forgetSignedMediaUrls: step('signed media') }))
vi.mock('@/services/uploads/storageUpload', () => ({ forgetResumableUploads: () => {} }))
vi.mock('@/services/transfers', () => ({ resetTransfers: () => {} }))
vi.mock('@/utils/remoteServerSync', () => ({ resetRemoteServerSync: () => {} }))
vi.mock('@/services/botCommandService', () => ({ clearBotCommandCache: () => {} }))
vi.mock('@/stores/useBotInteractions', () => ({ useBotInteractionsStore: () => ({ reset: () => {} }) }))
vi.mock('@/stores/playTogether', () => ({ usePlayTogetherStore: () => ({ reset: step('games') }) }))
vi.mock('@/stores/activities', () => ({ useActivitiesStore: () => ({ reset: step('watch together') }) }))
vi.mock('@/services/encryption/MegolmMessageEncryptionService', () => ({
  megolmMessageEncryptionService: { lockEncryption: async () => { at.push('encryption') } },
}))
vi.mock('@/utils/userScopedStorage', () => ({
  userStorage: {
    getItem: () => null, setItem: () => {}, removeItem: () => {}, getCurrentUser: () => null,
    setCurrentUser: (id: string) => { at.push(`storage of ${id}`) }, clearCurrentUser: () => { at.push('storage of no one') },
  },
}))

import { useAuthStore } from '@/stores/auth'

const jwt = (claims: object) => `h.${btoa(JSON.stringify(claims))}.s`
const session = (id: string, aal = 'aal2') => ({ access_token: jwt({ aal, sub: id, amr: [{ method: 'password' }] }), user: { id } }) as any
const RESETS = [
  'emoji', 'frequent emojis', 'emoji device cache', 'drafts', 'drive', 'drive usage', 'device approvals',
  'plaintext consents', 'notification settings',
]

let auth: any

async function fire(event: string, next: unknown) {
  let handled: Promise<void> | null = null
  const stop = auth.$onAction(({ name, after, onError }: any) => {
    if (name === 'handleAuthEvent') handled = new Promise((resolve) => { after(() => resolve()); onError(() => resolve()) })
  })
  auth$.listener(event, next)
  stop()
  await handled
}

beforeEach(async () => {
  setActivePinia(createPinia())
  auth = useAuthStore()
  auth.setUserOffline = vi.fn(async () => {})
  await auth.initializeAuth()
  auth.session = session('alice')
  auth.$subscribe((_m: unknown, state: any) => { at.push(`session ${state.session?.user?.id ?? 'none'}`) }, { flush: 'sync' })
  auth$.factors = []
  at.length = 0
})

describe('the account\'s leftovers', () => {
  it('reset on sign-out', async () => {
    await auth.logout()
    // The auth client's SIGNED_OUT, which signOutAndForget() brings.
    await fire('SIGNED_OUT', null)
    await vi.waitFor(() => { for (const reset of RESETS) expect(at, reset).toContain(reset) })
  })

  it('reset before another account\'s session is set', async () => {
    await fire('SIGNED_IN', session('bob', 'aal1'))
    const adopted = at.lastIndexOf('session bob')
    for (const reset of RESETS) {
      expect(at.indexOf(reset), reset).toBeGreaterThanOrEqual(0)
      expect(at.indexOf(reset), reset).toBeLessThan(adopted)
    }
  })
})
