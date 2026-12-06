import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { supabase } from '@/supabase'

vi.mock('@/services/ProfileService', () => ({
  updateUserStatus: vi.fn(),
}))
vi.mock('@/stores/useChat', () => ({
  useChatStore: vi.fn(() => ({})),
}))
vi.mock('@/stores/useActivityPub', () => ({
  useActivityPubStore: vi.fn(() => ({
    fetchBlockedUsers: vi.fn(),
    fetchMutedUsers: vi.fn(),
    loadBlockingData: vi.fn(),
    initialize: vi.fn().mockResolvedValue(undefined),
    cleanupRealtimeSubscriptions: vi.fn(),
    clearTimelineCache: vi.fn(),
    resetUserRelationshipState: vi.fn(),
  })),
}))
vi.mock('@/utils/userScopedStorage', () => ({
  userStorage: {
    get: vi.fn(),
    set: vi.fn(),
    remove: vi.fn(),
    clearAll: vi.fn(),
    setCurrentUser: vi.fn(),
    getCurrentUser: vi.fn(() => null),
    clearCurrentUser: vi.fn(),
  },
}))
const dmCleanup = vi.hoisted(() => vi.fn())
vi.mock('@/stores/useDM', () => ({
  useDMStore: vi.fn(() => ({ cleanup: dmCleanup })),
}))
const outboxReset = vi.hoisted(() => vi.fn())
vi.mock('@/stores/useOutbox', () => ({
  useOutboxStore: vi.fn(() => ({ reset: outboxReset })),
}))
// Post-sign-in setup (initializeUserSettings) is not under test. Several sign-ins finishing in
// one tick import the real useVisualTheme concurrently and read it mid-evaluation (TDZ).
vi.mock('@/composables/useVisualTheme', () => ({
  useVisualTheme: () => ({ initialize: vi.fn().mockResolvedValue(undefined), reset: vi.fn() }),
}))
vi.mock('@/services/RealtimeApiService', () => ({
  realtimeApiService: {
    goOffline: vi.fn().mockResolvedValue(undefined),
  },
}))

import { useAuthStore } from '@/stores/auth'
import { userStorage } from '@/utils/userScopedStorage'
import { waitForInitialLocale } from '@/i18n'
import { authContextService } from '@/services/AuthContextService'

beforeAll(async () => {
  await waitForInitialLocale()
})

function jwtWithAAL(aal: 'aal1' | 'aal2'): string {
  const payload = { aal, sub: 'sub-1' }
  const encoded = btoa(JSON.stringify(payload))
  return `header.${encoded}.signature`
}

// Build a JWT carrying both an AAL claim and an AMR claim. Mirrors the real
// Supabase token shape: `amr` is an array of `{ method, timestamp }` entries
// (see https://supabase.com/docs/guides/auth/auth-mfa#access-token-claims).
function jwtWithAALAndAMR(aal: 'aal1' | 'aal2', methods: string[]): string {
  const payload = {
    aal,
    sub: 'sub-1',
    amr: methods.map((m) => ({ method: m, timestamp: 1700000000 })),
  }
  const encoded = btoa(JSON.stringify(payload))
  return `header.${encoded}.signature`
}

/** Fires an auth event and waits for the store to handle it; the listener itself returns at once. */
async function fire(store: ReturnType<typeof useAuthStore>, listener: (event: any, session: any) => unknown, event: string, session: any) {
  let handled: Promise<void> | null = null
  const stop = store.$onAction(({ name, after, onError }) => {
    if (name === 'handleAuthEvent') handled = new Promise((resolve) => { after(() => resolve()); onError(() => resolve()) })
  })
  listener(event, session)
  stop()
  await handled
}

describe('useAuthStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('initializes with null session', () => {
    const store = useAuthStore()
    expect(store.session).toBeNull()
    expect(store.isLoggedIn).toBe(false)
    expect(store.isPasswordResetMode).toBe(false)
  })

  describe('isLoggedIn getter', () => {
    it('returns false when session is null', () => {
      const store = useAuthStore()
      expect(store.isLoggedIn).toBe(false)
    })

    it('returns true when session exists', () => {
      const store = useAuthStore()
      store.session = { access_token: 'test', user: { id: '1' } } as any
      expect(store.isLoggedIn).toBe(true)
    })

    it('returns false when in password reset mode even with session', () => {
      const store = useAuthStore()
      store.session = { access_token: 'test', user: { id: '1' } } as any
      store.isPasswordResetMode = true
      expect(store.isLoggedIn).toBe(false)
    })
  })

  describe('decodeJWT', () => {
    it('decodes a valid JWT payload', () => {
      const store = useAuthStore()
      const payload = { sub: 'user-123', aal: 'aal1', exp: 9999999999 }
      const encodedPayload = btoa(JSON.stringify(payload))
      const fakeJwt = `header.${encodedPayload}.signature`
      const decoded = store.decodeJWT(fakeJwt)
      expect(decoded.sub).toBe('user-123')
      expect(decoded.aal).toBe('aal1')
    })

    it('returns null for invalid JWT', () => {
      const store = useAuthStore()
      expect(store.decodeJWT('invalid')).toBeNull()
    })
  })

  describe('getAAL', () => {
    it('returns none when session is null', () => {
      const store = useAuthStore()
      expect(store.getAAL(null)).toBe('none')
    })

    it('extracts AAL from JWT', () => {
      const store = useAuthStore()
      expect(store.getAAL({ access_token: jwtWithAAL('aal2') } as any)).toBe('aal2')
    })

    it('defaults to aal1 when AAL not in token', () => {
      const store = useAuthStore()
      const payload = { sub: 'user' }
      const encodedPayload = btoa(JSON.stringify(payload))
      const session = { access_token: `h.${encodedPayload}.s` } as any
      expect(store.getAAL(session)).toBe('aal1')
    })
  })

  describe('validateSessionForMFA', () => {
    it('returns true when session is already AAL2', async () => {
      const store = useAuthStore()
      ;(supabase.auth as any).mfa = {
        listFactors: vi.fn().mockResolvedValue({ data: { totp: [] }, error: null }),
      }
      const ok = await store.validateSessionForMFA({ access_token: jwtWithAAL('aal2') } as any)
      expect(ok).toBe(true)
    })

    it('returns true when user has no MFA enrolled (AAL1 sufficient)', async () => {
      const store = useAuthStore()
      ;(supabase.auth as any).mfa = {
        listFactors: vi.fn().mockResolvedValue({ data: { totp: [] }, error: null }),
      }
      const ok = await store.validateSessionForMFA({ access_token: jwtWithAAL('aal1') } as any)
      expect(ok).toBe(true)
    })

    it('returns false when MFA is enrolled but session is only AAL1', async () => {
      const store = useAuthStore()
      ;(supabase.auth as any).mfa = {
        listFactors: vi.fn().mockResolvedValue({
          data: { totp: [{ status: 'verified' }] },
          error: null,
        }),
      }
      const ok = await store.validateSessionForMFA({ access_token: jwtWithAAL('aal1') } as any)
      expect(ok).toBe(false)
    })

    it('returns false (conservative) when listFactors errors', async () => {
      const store = useAuthStore()
      ;(supabase.auth as any).mfa = {
        listFactors: vi.fn().mockResolvedValue({ data: null, error: new Error('boom') }),
      }
      const ok = await store.validateSessionForMFA({ access_token: jwtWithAAL('aal1') } as any)
      expect(ok).toBe(false)
    })

    // AAL1 sessions whose JWT amr already records a `totp` verification are
    // accepted after Supabase's ~24h AAL2 grace period expires. Matches the
    // long-session model in `docs/contribute/architecture.md#two-factor-enforcement`.
    it('accepts AAL1 session when amr already records totp (post-AAL2-expiry long session)', async () => {
      const store = useAuthStore()
      const listFactors = vi.fn().mockResolvedValue({
        data: { totp: [{ status: 'verified' }] },
        error: null,
      })
      ;(supabase.auth as any).mfa = { listFactors }
      const session = {
        access_token: jwtWithAALAndAMR('aal1', ['password', 'totp']),
      } as any
      const ok = await store.validateSessionForMFA(session)
      expect(ok).toBe(true)
      // The amr fast path skips listFactors; the JWT alone records that MFA
      // completed for this session.
      expect(listFactors).not.toHaveBeenCalled()
    })

    it('still rejects AAL1 session whose amr lacks totp (mid-login or OAuth)', async () => {
      const store = useAuthStore()
      ;(supabase.auth as any).mfa = {
        listFactors: vi.fn().mockResolvedValue({
          data: { totp: [{ status: 'verified' }] },
          error: null,
        }),
      }
      // amr only carries `password` - same shape as a fresh password
      // sign-in that hasn't yet completed MFA, or an OAuth callback.
      const session = {
        access_token: jwtWithAALAndAMR('aal1', ['password']),
      } as any
      const ok = await store.validateSessionForMFA(session)
      expect(ok).toBe(false)
    })

    // Edge: user who once verified MFA then disabled it. amr still carries
    // historical totp, but listFactors is empty. Must accept.
    it('accepts AAL1 session when amr has totp but MFA was later removed', async () => {
      const store = useAuthStore()
      ;(supabase.auth as any).mfa = {
        listFactors: vi.fn().mockResolvedValue({ data: { totp: [] }, error: null }),
      }
      const session = {
        access_token: jwtWithAALAndAMR('aal1', ['password', 'totp']),
      } as any
      expect(await store.validateSessionForMFA(session)).toBe(true)
    })
  })

  describe('getAMR', () => {
    it('returns empty array when session is null', () => {
      const store = useAuthStore()
      expect(store.getAMR(null)).toEqual([])
    })

    it('extracts method names from amr claim', () => {
      const store = useAuthStore()
      const session = {
        access_token: jwtWithAALAndAMR('aal2', ['password', 'totp']),
      } as any
      expect(store.getAMR(session)).toEqual(['password', 'totp'])
    })

    it('returns empty array when amr is missing', () => {
      const store = useAuthStore()
      expect(store.getAMR({ access_token: jwtWithAAL('aal1') } as any)).toEqual([])
    })

    it('tolerates plain-string amr entries (older / non-Supabase tokens)', () => {
      const store = useAuthStore()
      const payload = { aal: 'aal2', sub: 'u', amr: ['password', 'totp'] }
      const encoded = btoa(JSON.stringify(payload))
      const session = { access_token: `h.${encoded}.s` } as any
      expect(store.getAMR(session)).toEqual(['password', 'totp'])
    })
  })

  describe('onAuthStateChange - SIGNED_IN with invalid AAL1 session', () => {
    it('signs out the AAL1 session, clears user storage, and leaves state null', async () => {
      let handler: ((event: string, session: any) => Promise<void>) | null = null
      ;(supabase.auth as any).onAuthStateChange = vi.fn((fn: any) => {
        handler = fn
        return { data: { subscription: { unsubscribe: vi.fn() } } }
      })
      ;(supabase.auth as any).mfa = {
        listFactors: vi.fn().mockResolvedValue({
          data: { totp: [{ status: 'verified' }] },
          error: null,
        }),
      }
      const signOutSpy = vi.fn().mockResolvedValue({ error: null })
      ;(supabase.auth as any).signOut = signOutSpy
      ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({ data: { session: null } })

      const store = useAuthStore()
      await store.initializeAuth()
      expect(handler).not.toBeNull()

      // Supabase fires SIGNED_IN with a brand-new AAL1 session for an
      // MFA-enrolled user. The store must not adopt it.
      await fire(store, handler!, 'SIGNED_IN', {
        access_token: jwtWithAAL('aal1'),
        user: { id: 'new-user' },
      })

      // Local scope: a global logout from an aal1 token deletes the account's aal2 sessions too.
      const { signOutAndForget } = await import('@/supabase')
      expect(signOutAndForget).toHaveBeenCalledWith()
      expect(signOutSpy).not.toHaveBeenCalled()
      expect(userStorage.clearCurrentUser).toHaveBeenCalled()
      expect(store.session).toBeNull()
    })

    it('adopts session when SIGNED_IN passes MFA validation', async () => {
      let handler: ((event: string, session: any) => Promise<void>) | null = null
      ;(supabase.auth as any).onAuthStateChange = vi.fn((fn: any) => {
        handler = fn
        return { data: { subscription: { unsubscribe: vi.fn() } } }
      })
      ;(supabase.auth as any).mfa = {
        listFactors: vi.fn().mockResolvedValue({ data: { totp: [] }, error: null }),
      }
      ;(supabase.auth as any).signOut = vi.fn().mockResolvedValue({ error: null })
      ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({ data: { session: null } })

      const store = useAuthStore()
      await store.initializeAuth()

      await fire(store, handler!, 'SIGNED_IN', {
        access_token: jwtWithAAL('aal1'),
        user: { id: 'valid-user' },
      })

      expect(store.session?.user?.id).toBe('valid-user')
    })
  })

  // On /auth/callback, `initializeAuth` must not run `validateSessionForMFA`.
  // `detectSessionInUrl: true` has already exchanged the code for an AAL1
  // session; the "MFA enrolled, no totp in amr" reject branch would `signOut()`
  // it before `AuthCallbackView` mounts, leaving that view's `getSession()`
  // with nothing.
  describe('initializeAuth - /auth/callback deferral', () => {
    let originalLocation: any
    beforeEach(() => {
      // happy-dom's `window.location` is read-only; redefine it for the test.
      originalLocation = window.location
      Object.defineProperty(window, 'location', {
        value: { pathname: '/auth/callback', hash: '', search: '' },
        writable: true,
        configurable: true,
      })
    })
    afterEach(() => {
      Object.defineProperty(window, 'location', {
        value: originalLocation,
        writable: true,
        configurable: true,
      })
    })

    it('does not validate or sign out the AAL1 OAuth session - defers to AuthCallbackView', async () => {
      const oauthSession = {
        access_token: jwtWithAALAndAMR('aal1', ['oauth']),
        user: { id: 'oauth-user' },
      }
      ;(supabase.auth as any).onAuthStateChange = vi.fn(() => ({
        data: { subscription: { unsubscribe: vi.fn() } },
      }))
      ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({
        data: { session: oauthSession },
      })
      const signOutSpy = vi.fn().mockResolvedValue({ error: null })
      ;(supabase.auth as any).signOut = signOutSpy
      // listFactors returns a verified factor: the path check bypasses MFA
      // validation regardless of the user's MFA state.
      ;(supabase.auth as any).mfa = {
        listFactors: vi.fn().mockResolvedValue({
          data: { totp: [{ status: 'verified' }] },
          error: null,
        }),
      }

      const store = useAuthStore()
      await store.initializeAuth()

      // No signOut, so AuthCallbackView's getSession() still finds the AAL1
      // session and can run its MFA challenge.
      expect(signOutSpy).not.toHaveBeenCalled()
      // Adoption is AuthCallbackView's job, once validation passes or the MFA
      // challenge completes.
      expect(store.session).toBeNull()
      // Flag set so in-flight SIGNED_IN / INITIAL_SESSION events from the
      // OAuth code exchange skip the reject path in `onAuthStateChange`.
      expect((store as any)._pendingMFAVerification).toBe(true)
    })

    // gotrue-js fires INITIAL_SESSION as a microtask right after
    // `detectSessionInUrl` exchanges the OAuth code, before `AuthCallbackView`
    // mounts. The flag check must cover every event type, not only SIGNED_IN,
    // or INITIAL_SESSION's reject branch signs out the AAL1 session.
    it('INITIAL_SESSION during /auth/callback is skipped, not validated', async () => {
      const oauthSession = {
        access_token: jwtWithAALAndAMR('aal1', ['oauth']),
        user: { id: 'oauth-user' },
      }
      let stateChangeHandler:
        | ((event: string, session: any) => Promise<void>)
        | null = null
      ;(supabase.auth as any).onAuthStateChange = vi.fn((fn: any) => {
        stateChangeHandler = fn
        return { data: { subscription: { unsubscribe: vi.fn() } } }
      })
      ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({
        data: { session: oauthSession },
      })
      const signOutSpy = vi.fn().mockResolvedValue({ error: null })
      ;(supabase.auth as any).signOut = signOutSpy
      const listFactorsSpy = vi.fn().mockResolvedValue({
        data: { totp: [{ status: 'verified' }] },
        error: null,
      })
      ;(supabase.auth as any).mfa = { listFactors: listFactorsSpy }

      const store = useAuthStore()
      await store.initializeAuth()

      // Simulate gotrue-js firing INITIAL_SESSION post-URL-exchange while
      // `_pendingMFAVerification` is still set by the callback path-check.
      await fire(store, stateChangeHandler!, 'INITIAL_SESSION', oauthSession)

      // The handler early-returns before `validateSessionForMFA`: no signOut,
      // no listFactors call.
      expect(signOutSpy).not.toHaveBeenCalled()
      expect(listFactorsSpy).not.toHaveBeenCalled()
      expect(store.session).toBeNull()
      // Flag is still set - AuthCallbackView clears it after handling.
      expect((store as any)._pendingMFAVerification).toBe(true)
    })

    // TOKEN_REFRESHED fires when the OAuth flow outlasts the access-token TTL;
    // the catch-all branch must skip it as well.
    it('TOKEN_REFRESHED during /auth/callback is skipped, not validated', async () => {
      const refreshedSession = {
        access_token: jwtWithAALAndAMR('aal1', ['oauth']),
        user: { id: 'oauth-user' },
      }
      let stateChangeHandler:
        | ((event: string, session: any) => Promise<void>)
        | null = null
      ;(supabase.auth as any).onAuthStateChange = vi.fn((fn: any) => {
        stateChangeHandler = fn
        return { data: { subscription: { unsubscribe: vi.fn() } } }
      })
      ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({
        data: { session: refreshedSession },
      })
      const signOutSpy = vi.fn().mockResolvedValue({ error: null })
      ;(supabase.auth as any).signOut = signOutSpy
      const listFactorsSpy = vi.fn().mockResolvedValue({
        data: { totp: [{ status: 'verified' }] },
        error: null,
      })
      ;(supabase.auth as any).mfa = { listFactors: listFactorsSpy }

      const store = useAuthStore()
      await store.initializeAuth()

      await fire(store, stateChangeHandler!, 'TOKEN_REFRESHED', refreshedSession)

      expect(signOutSpy).not.toHaveBeenCalled()
      expect(listFactorsSpy).not.toHaveBeenCalled()
      expect(store.session).toBeNull()
      expect((store as any)._pendingMFAVerification).toBe(true)
    })
  })

  // `login()` sets the pending-MFA flag before `signInWithPassword` resolves.
  // Otherwise SIGNED_IN's `validateSessionForMFA` tears down the freshly-issued
  // AAL1 session, `listFactors` runs against a dead session and returns empty,
  // and `login()` reports "no 2FA needed" for a user with a verified TOTP
  // factor.
  describe('login() - concurrent SIGNED_IN handling', () => {
    it('keeps the AAL1 session alive across SIGNED_IN microtask so listFactors can detect 2FA', async () => {
      // 2FA-enrolled user. SIGNED_IN normally fires on the global handler when
      // signInWithPassword resolves; the captured handler is invoked directly
      // to reproduce that mid-login ordering.
      let stateChangeHandler: ((event: string, session: any) => Promise<void>) | null = null
      ;(supabase.auth as any).onAuthStateChange = vi.fn((fn: any) => {
        stateChangeHandler = fn
        return { data: { subscription: { unsubscribe: vi.fn() } } }
      })

      const aal1Session = {
        access_token: jwtWithAALAndAMR('aal1', ['password']),
        user: { id: 'mfa-user' },
      }

      const signOutSpy = vi.fn().mockResolvedValue({ error: null })
      ;(supabase.auth as any).signOut = signOutSpy
      ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({ data: { session: null } })

      // SIGNED_IN is raced in before signInWithPassword returns, matching
      // Supabase firing it as a microtask while login() awaits.
      ;(supabase.auth as any).signInWithPassword = vi.fn(async () => {
        // SIGNED_IN dispatch runs as soon as login() yields.
        Promise.resolve().then(() => stateChangeHandler?.('SIGNED_IN', aal1Session))
        return { data: { user: aal1Session.user, session: aal1Session }, error: null }
      })

      const fromMock = vi.fn(() => ({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({ data: { is_suspended: false }, error: null }),
          }),
        }),
      }))
      ;(supabase as any).from = fromMock

      ;(supabase.auth as any).mfa = {
        listFactors: vi.fn().mockResolvedValue({
          data: { totp: [{ id: 'factor-1', status: 'verified' }] },
          error: null,
        }),
        challenge: vi.fn().mockResolvedValue({
          data: { id: 'challenge-1' },
          error: null,
        }),
      }

      const store = useAuthStore()
      await store.initializeAuth()

      const result = await store.login('mfa@example.com', 'pw')

      // MFA-required signal, not a silent `{ requires2FA: false }` from the
      // SIGNED_IN handler having already destroyed the session.
      expect(result.requires2FA).toBe(true)
      expect(result.factorId).toBe('factor-1')
      expect(result.challengeId).toBe('challenge-1')
      // The pending-MFA flag was set before signInWithPassword resolved, so
      // the SIGNED_IN handler early-returned instead of signing out.
      expect(signOutSpy).not.toHaveBeenCalled()
    })

    it('clears _pendingMFAVerification when login() throws (so subsequent attempts are not stuck)', async () => {
      ;(supabase.auth as any).onAuthStateChange = vi.fn(() => ({
        data: { subscription: { unsubscribe: vi.fn() } },
      }))
      ;(supabase.auth as any).signInWithPassword = vi.fn().mockResolvedValue({
        data: { user: null, session: null },
        error: new Error('Invalid login credentials'),
      })
      ;(supabase.auth as any).mfa = {
        listFactors: vi.fn(),
        challenge: vi.fn(),
      }
      ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({ data: { session: null } })

      const store = useAuthStore()
      await store.initializeAuth()

      await expect(store.login('bad@example.com', 'wrong')).rejects.toThrow()
      // The flag must be cleared on the error path. A leaked flag silently
      // skips the next SIGNED_IN event (e.g. a successful retry), leaving a
      // "logged in but empty" state.
      expect((store as any)._pendingMFAVerification).toBe(false)
    })
  })

  describe('second factor at sign-in', () => {
    const aal2Session = { access_token: jwtWithAAL('aal2'), user: { id: 'mfa-user' } }

    function profileQuery(profile: Record<string, unknown> | null) {
      const chain: any = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: vi.fn().mockResolvedValue({ data: profile, error: null }),
      }
      ;(supabase.from as any).mockReturnValue(chain)
    }

    it('retries an expired challenge once with a fresh one', async () => {
      profileQuery({ is_suspended: false })
      const verify = vi.fn()
        .mockResolvedValueOnce({ data: null, error: { code: 'mfa_challenge_expired', message: 'expired' } })
        .mockResolvedValueOnce({ data: { session: aal2Session }, error: null })
      const challenge = vi.fn().mockResolvedValue({ data: { id: 'challenge-2' }, error: null })
      ;(supabase.auth as any).mfa = { verify, challenge }

      const store = useAuthStore()
      store._pendingMFAVerification = true
      const { session } = await store.verify2FA('factor-1', 'challenge-1', '123456')

      expect(challenge).toHaveBeenCalledWith({ factorId: 'factor-1' })
      expect(verify.mock.calls[1][0]).toEqual({ factorId: 'factor-1', challengeId: 'challenge-2', code: '123456' })
      expect(session).toBe(aal2Session)
      expect(store.session).toEqual(aal2Session)
      expect(store._pendingMFAVerification).toBe(false)
      expect(userStorage.setCurrentUser).toHaveBeenCalledWith('mfa-user')
    })

    it('refuses a suspended account after the challenge', async () => {
      profileQuery({ is_suspended: true, suspension_reason: 'spam' })
      ;(supabase.auth as any).mfa = { verify: vi.fn().mockResolvedValue({ data: { session: aal2Session }, error: null }) }
      const signOut = vi.fn().mockResolvedValue({ error: null })
      ;(supabase.auth as any).signOut = signOut

      const store = useAuthStore()
      await expect(store.verify2FA('factor-1', 'challenge-1', '123456')).rejects.toThrow('suspended: spam')
      const { signOutEverywhere } = await import('@/supabase')
      expect(signOutEverywhere).toHaveBeenCalledTimes(1)
      expect(signOut).not.toHaveBeenCalled()
      expect(store.session).toBeNull()
    })

    it('signs in with a recovery code and runs the post-sign-in setup', async () => {
      profileQuery({ is_suspended: false })
      ;(supabase.rpc as any).mockResolvedValue({ data: true, error: null })
      const session = { access_token: jwtWithAAL('aal1'), user: { id: 'recovered' } }
      ;(supabase.auth as any).refreshSession = vi.fn().mockResolvedValue({ data: { session }, error: null })

      const store = useAuthStore()
      store._pendingMFAVerification = true
      await store.completeRecoverySignIn('abcde-12345')

      expect(supabase.rpc).toHaveBeenCalledWith('redeem_recovery_code_and_disable_mfa', { p_code: 'abcde-12345' })
      expect(store.session).toEqual(session)
      expect(store._pendingMFAVerification).toBe(false)
      expect(userStorage.setCurrentUser).toHaveBeenCalledWith('recovered')
    })

    it('keeps the pending session out of the store when the code is wrong', async () => {
      ;(supabase.rpc as any).mockResolvedValue({ data: false, error: null })
      const store = useAuthStore()
      store._pendingMFAVerification = true
      await expect(store.completeRecoverySignIn('WRONGWRONG')).rejects.toThrow('not valid')
      expect(store.session).toBeNull()
      expect(store._pendingMFAVerification).toBe(false)
    })

    describe('verification timeout', () => {
      const VERIFY_TIMEOUT_MS = 30_000

      function deferredVerify() {
        let answer!: (value: unknown) => void
        const verify = vi.fn(() => new Promise((resolve) => { answer = resolve }))
        ;(supabase.auth as any).mfa = { verify }
        return { verify, answer: (value: unknown) => answer(value) }
      }

      beforeEach(() => {
        vi.useFakeTimers()
        profileQuery({ is_suspended: false })
        ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({ data: { session: aal2Session } })
      })

      afterEach(() => {
        vi.useRealTimers()
      })

      it('leaves no timer once the code is verified', async () => {
        ;(supabase.auth as any).mfa = { verify: vi.fn().mockResolvedValue({ data: {}, error: null }) }
        const store = useAuthStore()
        store._pendingMFAVerification = true
        await store.verify2FA('factor-1', 'challenge-1', '123456')

        expect(vi.getTimerCount()).toBe(0)
      })

      it('finishes the sign-in when the session arrived before the timeout', async () => {
        const store = useAuthStore()
        store._pendingMFAVerification = true
        ;(supabase.auth as any).mfa = {
          // GoTrue stores the session and emits MFA_CHALLENGE_VERIFIED before mfa.verify resolves.
          verify: vi.fn(() => { store.session = aal2Session as any; return new Promise(() => {}) }),
        }

        const signIn = store.verify2FA('factor-1', 'challenge-1', '123456')
        await vi.advanceTimersByTimeAsync(VERIFY_TIMEOUT_MS)

        await expect(signIn).resolves.toEqual({ session: aal2Session })
        expect(userStorage.setCurrentUser).toHaveBeenCalledWith('mfa-user')
      })

      it('a code verified after the timeout finishes the sign-in it belongs to', async () => {
        const { answer } = deferredVerify()
        const store = useAuthStore()
        store._pendingMFAVerification = true

        const signIn = store.verify2FA('factor-1', 'challenge-1', '123456')
        const failed = expect(signIn).rejects.toThrow('timed out')
        await vi.advanceTimersByTimeAsync(VERIFY_TIMEOUT_MS)
        await failed
        expect(store.session).toBeNull()

        answer({ data: {}, error: null })
        await vi.advanceTimersByTimeAsync(0)

        expect(store.session).toEqual(aal2Session)
        expect(store.isLoggedIn).toBe(true)
        expect(userStorage.setCurrentUser).toHaveBeenCalledWith('mfa-user')
      })

      it('a code verified after the sign-in was cancelled is not adopted', async () => {
        const { answer } = deferredVerify()
        const store = useAuthStore()
        store._pendingMFAVerification = true

        const signIn = store.verify2FA('factor-1', 'challenge-1', '123456')
        const failed = expect(signIn).rejects.toThrow('timed out')
        await vi.advanceTimersByTimeAsync(VERIFY_TIMEOUT_MS)
        await failed
        await store.cancelPendingSignIn()

        answer({ data: {}, error: null })
        await vi.advanceTimersByTimeAsync(0)

        expect(store.session).toBeNull()
        expect(userStorage.setCurrentUser).not.toHaveBeenCalled()
      })

      it('MFA_CHALLENGE_VERIFIED of a timed-out code leaves the session to the sign-in', async () => {
        let handler: ((event: string, session: any) => Promise<void>) | null = null
        ;(supabase.auth as any).onAuthStateChange = vi.fn((fn: any) => {
          handler = fn
          return { data: { subscription: { unsubscribe: vi.fn() } } }
        })
        ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({ data: { session: null } })
        const { answer } = deferredVerify()
        const store = useAuthStore()
        await store.initializeAuth()
        store._pendingMFAVerification = true

        const signIn = store.verify2FA('factor-1', 'challenge-1', '123456')
        const failed = expect(signIn).rejects.toThrow('timed out')
        await vi.advanceTimersByTimeAsync(VERIFY_TIMEOUT_MS)
        await failed

        await fire(store, handler!, 'MFA_CHALLENGE_VERIFIED', aal2Session)
        expect(store.session).toBeNull()

        ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({ data: { session: aal2Session } })
        answer({ data: {}, error: null })
        await vi.advanceTimersByTimeAsync(0)
        expect(store.session).toEqual(aal2Session)
        expect(userStorage.setCurrentUser).toHaveBeenCalledWith('mfa-user')
      })
    })
  })

  describe('abandoned MFA challenge', () => {
    const aal1Session = { access_token: jwtWithAAL('aal1'), user: { id: 'mfa-user' } }

    function mfaLoginMocks() {
      let handler: ((event: string, session: any) => Promise<void>) | null = null
      ;(supabase.auth as any).onAuthStateChange = vi.fn((fn: any) => {
        handler = fn
        return { data: { subscription: { unsubscribe: vi.fn() } } }
      })
      ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({ data: { session: null } })
      ;(supabase.auth as any).signInWithPassword = vi.fn(async () => {
        // GoTrue-js dispatches SIGNED_IN before signInWithPassword resolves.
        await handler?.('SIGNED_IN', aal1Session)
        return { data: { user: aal1Session.user, session: aal1Session }, error: null }
      })
      ;(supabase.auth as any).mfa = {
        listFactors: vi.fn().mockResolvedValue({ data: { totp: [{ id: 'factor-1', status: 'verified' }] }, error: null }),
        challenge: vi.fn().mockResolvedValue({ data: { id: 'challenge-1' }, error: null }),
      }
      const chain: any = { select: () => chain, eq: () => chain, maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }) }
      ;(supabase.from as any).mockReturnValue(chain)
      const signOut = vi.fn().mockResolvedValue({ error: null })
      ;(supabase.auth as any).signOut = signOut
      return signOut
    }

    it('cancel ends only this device\'s pending session', async () => {
      const { signOutAndForget } = await import('@/supabase')
      const signOut = mfaLoginMocks()
      const store = useAuthStore()
      store._pendingMFAVerification = true

      await store.cancelPendingSignIn()

      expect(signOutAndForget).toHaveBeenCalledTimes(1)
      expect(signOutAndForget).toHaveBeenCalledWith()
      expect(signOut).not.toHaveBeenCalled()
      expect(store._pendingMFAVerification).toBe(false)
      expect(store.session).toBeNull()
    })

    it('login, cancel, login again never revokes other sessions', async () => {
      const { signOutAndForget } = await import('@/supabase')
      const signOut = mfaLoginMocks()
      const store = useAuthStore()
      await store.initializeAuth()

      const first = await store.login('mfa@example.com', 'pw')
      expect(first.requires2FA).toBe(true)
      await store.cancelPendingSignIn()
      const second = await store.login('mfa@example.com', 'pw')

      expect(second).toMatchObject({ requires2FA: true, factorId: 'factor-1', challengeId: 'challenge-1' })
      expect(store._pendingMFAVerification).toBe(true)
      expect(signOut).not.toHaveBeenCalled()
      expect((signOutAndForget as any).mock.calls).toEqual([[]])
    })

    it('a restored aal1 session of an enrolled account is dropped locally', async () => {
      const { signOutAndForget } = await import('@/supabase')
      const signOut = mfaLoginMocks()
      ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({ data: { session: aal1Session } })
      const store = useAuthStore()
      await store.initializeAuth()

      expect(store.session).toBeNull()
      expect(signOutAndForget).toHaveBeenCalledWith()
      expect(signOut).not.toHaveBeenCalled()
    })
  })

  describe('user-scoped storage account', () => {
    it('follows a session adopted outside the sign-in actions (OAuth callback)', async () => {
      const store = useAuthStore()
      await store.initializeAuth()
      ;(userStorage.setCurrentUser as any).mockClear()

      store.session = { access_token: jwtWithAAL('aal1'), user: { id: 'oauth-user' } } as any

      expect(userStorage.setCurrentUser).toHaveBeenCalledWith('oauth-user')
    })

    it('a recovery session names no account', async () => {
      const store = useAuthStore()
      await store.initializeAuth()
      ;(userStorage.setCurrentUser as any).mockClear()

      store.isPasswordResetMode = true
      store.session = { access_token: jwtWithAAL('aal1'), user: { id: 'recovering' } } as any

      expect(userStorage.setCurrentUser).not.toHaveBeenCalled()
    })
  })

  describe('logout', () => {
    it('signs out this device only', async () => {
      const { signOutAndForget, signOutEverywhere } = await import('@/supabase')
      const push = vi.fn().mockResolvedValue(undefined)
      vi.doMock('@/router', () => ({ default: { push } }))
      vi.doMock('@/composables/usePushNotifications', () => ({
        usePushNotifications: () => ({ detachForLogout: vi.fn().mockResolvedValue(undefined) }),
      }))
      vi.doMock('@/composables/useViewContext', () => ({ markDeviceAway: vi.fn().mockResolvedValue(undefined) }))
      const signOut = vi.fn().mockResolvedValue({ error: null })
      ;(supabase.auth as any).signOut = signOut

      const store = useAuthStore()
      store.session = { access_token: jwtWithAAL('aal2'), user: {} } as any
      await store.logout()

      expect(signOutAndForget).toHaveBeenCalledTimes(1)
      expect(signOutAndForget).toHaveBeenCalledWith()
      expect(signOutEverywhere).not.toHaveBeenCalled()
      expect(signOut).not.toHaveBeenCalled()
      expect(supabase.rpc).not.toHaveBeenCalledWith('sign_out_my_sessions', expect.anything())
      expect(store.session).toBeNull()
      expect(push).toHaveBeenCalledWith('/login')
      vi.doUnmock('@/router')
      vi.doUnmock('@/composables/usePushNotifications')
      vi.doUnmock('@/composables/useViewContext')
    })

    it('drops queued sends while the session still exists', async () => {
      vi.doMock('@/router', () => ({ default: { push: vi.fn().mockResolvedValue(undefined) } }))
      vi.doMock('@/composables/usePushNotifications', () => ({
        usePushNotifications: () => ({ detachForLogout: vi.fn().mockResolvedValue(undefined) }),
      }))
      vi.doMock('@/composables/useViewContext', () => ({ markDeviceAway: vi.fn().mockResolvedValue(undefined) }))
      const store = useAuthStore()
      const session = { access_token: jwtWithAAL('aal2'), user: {} } as any
      store.session = session
      let sessionAtReset: unknown = 'not reset'
      outboxReset.mockImplementationOnce(() => { sessionAtReset = store.session })

      await store.logout()

      expect(outboxReset).toHaveBeenCalled()
      expect(sessionAtReset).toStrictEqual(session)
      vi.doUnmock('@/router')
      vi.doUnmock('@/composables/usePushNotifications')
      vi.doUnmock('@/composables/useViewContext')
    })

    describe('in a call', () => {
      const leaveVoiceChannel = vi.fn()
      const voice = { isConnectedOrJoining: true, isConnected: false, leaveVoiceChannel, clearVoiceChannelState: vi.fn(), stopVoiceSessionHeartbeat: vi.fn() }

      beforeEach(() => {
        leaveVoiceChannel.mockReset()
        vi.doMock('@/router', () => ({ default: { push: vi.fn().mockResolvedValue(undefined) } }))
        vi.doMock('@/composables/usePushNotifications', () => ({
          usePushNotifications: () => ({ detachForLogout: vi.fn().mockResolvedValue(undefined), resetState: vi.fn() }),
        }))
        vi.doMock('@/composables/useViewContext', () => ({ markDeviceAway: vi.fn().mockResolvedValue(undefined) }))
        vi.doMock('@/stores/unifiedVoiceChannel', () => ({ useUnifiedVoiceChannelStore: () => voice }))
      })
      afterEach(() => {
        vi.useRealTimers()
        for (const path of ['@/router', '@/composables/usePushNotifications', '@/composables/useViewContext',
          '@/stores/unifiedVoiceChannel']) vi.doUnmock(path)
      })

      it('leaves it while the session still exists: its signals refuse an anonymous caller', async () => {
        const { signOutAndForget } = await import('@/supabase')
        const store = useAuthStore()
        const session = { access_token: jwtWithAAL('aal2'), user: {} } as any
        store.session = session
        let sessionAtLeave: unknown = 'not left'
        let signedOutAtLeave = -1
        leaveVoiceChannel.mockImplementation(async () => {
          sessionAtLeave = store.session
          signedOutAtLeave = vi.mocked(signOutAndForget).mock.calls.length
          return true
        })
        await store.logout()
        expect(leaveVoiceChannel).toHaveBeenCalledTimes(1)
        expect(sessionAtLeave).toStrictEqual(session)
        expect(signedOutAtLeave).toBe(0)
      })

      it('a leave that hangs holds sign-out at most 3 s', async () => {
        vi.useFakeTimers()
        const { signOutAndForget } = await import('@/supabase')
        leaveVoiceChannel.mockReturnValue(new Promise(() => {}))
        const store = useAuthStore()
        store.session = { access_token: jwtWithAAL('aal2'), user: {} } as any
        const done = store.logout()
        await vi.waitFor(() => expect(leaveVoiceChannel).toHaveBeenCalled())
        await vi.advanceTimersByTimeAsync(2_900)
        expect(signOutAndForget).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(200)
        await vi.waitFor(() => expect(signOutAndForget).toHaveBeenCalledTimes(1))
        vi.useRealTimers()
        await done
      })
    })

    // clear() also voids a funding read still running; $reset() would not.
    it('clears the funding store', async () => {
      const clear = vi.fn()
      vi.doMock('@/router', () => ({ default: { push: vi.fn().mockResolvedValue(undefined) } }))
      vi.doMock('@/composables/usePushNotifications', () => ({
        usePushNotifications: () => ({ detachForLogout: vi.fn().mockResolvedValue(undefined) }),
      }))
      vi.doMock('@/composables/useViewContext', () => ({ markDeviceAway: vi.fn().mockResolvedValue(undefined) }))
      vi.doMock('@/stores/useFunding', () => ({ useFundingStore: () => ({ clear }) }))
      const store = useAuthStore()
      store.session = { access_token: jwtWithAAL('aal2'), user: {} } as any

      await store.logout()

      expect(clear).toHaveBeenCalledTimes(1)
      vi.doUnmock('@/router')
      vi.doUnmock('@/composables/usePushNotifications')
      vi.doUnmock('@/composables/useViewContext')
      vi.doUnmock('@/stores/useFunding')
    })
  })

  describe('cleanupNotificationSystem', () => {
    // Every sign-out path runs it; a server copy synced as one account is read again as the next.
    it('forgets which server copies were synced', async () => {
      const resetRemoteServerSync = vi.fn()
      vi.doMock('@/utils/remoteServerSync', () => ({ resetRemoteServerSync }))
      useAuthStore().cleanupNotificationSystem()
      await vi.waitFor(() => expect(resetRemoteServerSync).toHaveBeenCalledTimes(1))
      vi.doUnmock('@/utils/remoteServerSync')
    })

    it('drops the games and the watch-together state of the account', async () => {
      const playTogether = vi.fn()
      const activities = vi.fn()
      vi.doMock('@/stores/playTogether', () => ({ usePlayTogetherStore: () => ({ reset: playTogether }) }))
      vi.doMock('@/stores/activities', () => ({ useActivitiesStore: () => ({ reset: activities }) }))
      useAuthStore().cleanupNotificationSystem()
      await vi.waitFor(() => {
        expect(playTogether).toHaveBeenCalledTimes(1)
        expect(activities).toHaveBeenCalledTimes(1)
      })
      vi.doUnmock('@/stores/playTogether')
      vi.doUnmock('@/stores/activities')
    })

    // A reply typed into a notification is the signed-out account's, never the next one's.
    it('empties the quick reply queue', async () => {
      const forgetQuickReplies = vi.fn(async () => {})
      vi.doMock('@/services/ServiceWorkerManager', () => ({ forgetQuickReplies }))
      useAuthStore().cleanupNotificationSystem()
      await vi.waitFor(() => expect(forgetQuickReplies).toHaveBeenCalledTimes(1))
      vi.doUnmock('@/services/ServiceWorkerManager')
    })
  })

  describe('suspended account', () => {
    it('ends every session when a restored session belongs to a suspended account', async () => {
      const { signOutEverywhere } = await import('@/supabase')
      const session = { access_token: jwtWithAAL('aal2'), user: { id: 'suspended-user' } }
      ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({ data: { session } })
      ;(supabase.auth as any).mfa = {
        listFactors: vi.fn().mockResolvedValue({ data: { totp: [] }, error: null }),
      }
      const chain: any = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: vi.fn().mockResolvedValue({ data: { is_suspended: true }, error: null }),
      }
      ;(supabase.from as any).mockReturnValue(chain)
      const signOut = vi.fn().mockResolvedValue({ error: null })
      ;(supabase.auth as any).signOut = signOut

      const store = useAuthStore()
      await store.initializeAuth()

      expect(signOutEverywhere).toHaveBeenCalledTimes(1)
      expect(signOut).not.toHaveBeenCalled()
      expect(store.session).toBeNull()
    })

    /** Session restore plus the suspension row that answers `id, is_suspended`. */
    function restoredSession(options: { profile: Record<string, unknown> | null; user?: () => Promise<unknown> }) {
      const session = { access_token: jwtWithAAL('aal2'), user: { id: 'restored-user' } }
      ;(supabase.auth as any).getSession = vi.fn().mockResolvedValue({ data: { session } })
      ;(supabase.auth as any).mfa = { listFactors: vi.fn().mockResolvedValue({ data: { totp: [] }, error: null }) }
      ;(supabase.auth as any).getUser = options.user
        ? vi.fn(options.user)
        : vi.fn().mockResolvedValue({ data: { user: { id: 'restored-user' } }, error: null })
      const maybeSingle = vi.fn().mockResolvedValue({ data: options.profile, error: null })
      const select = vi.fn()
      const chain: any = { select, eq: vi.fn(() => chain), maybeSingle }
      select.mockReturnValue(chain)
      ;(supabase.from as any).mockReturnValue(chain)
      return { session, select, maybeSingle }
    }

    it('reads the profile id in the suspension query and hands it to the auth context', async () => {
      authContextService.clearCache()
      const { select } = restoredSession({ profile: { id: 'profile-9', is_suspended: false } })
      const seedSpy = vi.spyOn(authContextService, 'seedProfileId')

      await useAuthStore().initializeAuth()

      expect(select).toHaveBeenCalledWith('id, is_suspended')
      expect(seedSpy).toHaveBeenCalledWith('restored-user', 'profile-9')
      seedSpy.mockRestore()
    })

    it('reuses the profile id the suspension check read, instead of reading the row again', async () => {
      authContextService.clearCache()
      const { maybeSingle } = restoredSession({ profile: { id: 'profile-9', is_suspended: false } })

      await useAuthStore().initializeAuth()
      const context = await authContextService.getCurrentContext()

      expect(context).toMatchObject({ isAuthenticated: true, profileId: 'profile-9' })
      // One row read for the whole restore: the context took the id from that answer.
      expect(maybeSingle).toHaveBeenCalledTimes(1)
    })

    it('seeds nothing for a suspended account, and drops its context', async () => {
      authContextService.clearCache()
      restoredSession({ profile: { id: 'profile-9', is_suspended: true } })
      const seedSpy = vi.spyOn(authContextService, 'seedProfileId')
      const clearSpy = vi.spyOn(authContextService, 'clearCache')

      const store = useAuthStore()
      await store.initializeAuth()

      expect(store.session).toBeNull()
      expect(seedSpy).not.toHaveBeenCalled()
      expect(clearSpy).toHaveBeenCalled()
      seedSpy.mockRestore()
      clearSpy.mockRestore()
    })

    it('does not let a suspended account\'s seed reach the account that signs in next', async () => {
      authContextService.clearCache()
      const { maybeSingle } = restoredSession({ profile: { id: 'suspended-profile', is_suspended: false } })
      const store = useAuthStore()
      await store.initializeAuth()
      // The restore seeded the suspended account's profile id.
      expect(maybeSingle).toHaveBeenCalledTimes(1)

      // Sign-out and the next account's sign-in both clear the cache; the seed must go with it.
      authContextService.clearCache()
      ;(supabase.auth as any).getUser = vi.fn().mockResolvedValue({ data: { user: { id: 'next-user' } }, error: null })
      const nextRow = vi.fn().mockResolvedValue({ data: { id: 'next-profile' }, error: null })
      const chain: any = { select: vi.fn(() => chain), eq: vi.fn(() => chain), maybeSingle: nextRow }
      ;(supabase.from as any).mockReturnValue(chain)

      const context = await authContextService.getCurrentContext()
      expect(context).toMatchObject({ isAuthenticated: true, profileId: 'next-profile' })
      expect(nextRow).toHaveBeenCalledTimes(1)
    })
  })

  describe('handleSessionRejected', () => {
    it('ignores refusals while a sign-in challenge is in progress', async () => {
      const signOut = vi.fn().mockResolvedValue({ error: null })
      ;(supabase.auth as any).signOut = signOut
      const store = useAuthStore()
      store.session = { access_token: jwtWithAAL('aal1'), user: { id: 'u' } } as any
      store._pendingMFAVerification = true
      await store.handleSessionRejected('insufficient_aal')
      expect(signOut).not.toHaveBeenCalled()
      expect(store.session).not.toBeNull()
    })

    it('drops the local session when PostgREST reports it revoked', async () => {
      const { signOutAndForget } = await import('@/supabase')
      const push = vi.fn().mockResolvedValue(undefined)
      vi.doMock('@/router', () => ({ default: { push } }))
      const store = useAuthStore()
      store.session = { access_token: jwtWithAAL('aal2'), user: { id: 'u' } } as any
      await store.handleSessionRejected('session_revoked')
      expect(signOutAndForget).toHaveBeenCalledWith()
      expect(store.session).toBeNull()
      expect(push).toHaveBeenCalledWith({ path: '/login', query: { reason: 'session_revoked' } })
      vi.doUnmock('@/router')
    })

    it('resets the DM store, so the next sign-in registers its user-channel handlers again', async () => {
      vi.doMock('@/router', () => ({ default: { push: vi.fn().mockResolvedValue(undefined) } }))
      const store = useAuthStore()
      store.session = { access_token: jwtWithAAL('aal2'), user: { id: 'u' } } as any
      await store.handleSessionRejected('session_revoked')
      await vi.waitFor(() => expect(dmCleanup).toHaveBeenCalledWith())
      vi.doUnmock('@/router')
    })

    it('drops queued sends', async () => {
      vi.doMock('@/router', () => ({ default: { push: vi.fn().mockResolvedValue(undefined) } }))
      const store = useAuthStore()
      store.session = { access_token: jwtWithAAL('aal2'), user: { id: 'u' } } as any
      await store.handleSessionRejected('session_revoked')
      await vi.waitFor(() => expect(outboxReset).toHaveBeenCalled())
      vi.doUnmock('@/router')
    })
  })
})
