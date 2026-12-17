import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// A phone idle in the background, then suspended by the OS, runs its overdue heartbeat timer when
// it resumes, possibly before visibilitychange. That tick sends no idle heartbeat: one landing just
// ahead of the active one would publish away, and presence_publish's 1 s limit would hold the
// online that follows. visibilitychange, input or the next tick decides. `suspend` moves the
// page's clock ahead of its timers: the timers due meanwhile run late.

const db = vi.hoisted(() => ({
  calls: [] as Array<{ fn: string; args: any }>,
}))

vi.mock('@/supabase', () => {
  const q: any = {
    select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q,
    single: async () => ({ data: { id: 'me', username: 'me', status: 1 }, error: null }),
    maybeSingle: async () => ({ data: { id: 'me', username: 'me', status: 1 }, error: null }),
    then: (resolve: any) => resolve({ data: [], error: null }),
    update: () => ({ eq: async () => ({ error: null }) }),
  }
  return {
    SUPABASE_URL: 'http://db.test',
    SUPABASE_ANON_KEY: 'anon',
    supabase: {
      rpc: vi.fn(async (fn: string, args: any) => {
        db.calls.push({ fn, args })
        return { data: fn === 'presence_heartbeat' ? 1 : [], error: null }
      }),
      from: () => q,
      channel: () => { const ch: any = { on: () => ch, subscribe: () => ch, unsubscribe: async () => 'ok' }; return ch },
      removeChannel: vi.fn(async () => 'ok'),
      auth: {
        getSession: async () => ({ data: { session: { access_token: 'jwt' } } }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      },
    },
  }
})
vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { on: () => () => {} } }))
vi.mock('@/services/unifiedEmojiService', () => ({ loadEmojiData: vi.fn(), isLoaded: { value: true } }))
vi.mock('@/utils/clientDeviceId', () => ({ getClientDeviceId: () => 'phone-1' }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/utils/platform', () => ({ presencePlatform: () => 'mobile' }))
const caps = vi.hoisted(() => ({ presencePlatforms: true }))
vi.mock('@/services/instanceCapabilities', () => ({
  hasCapability: (name: string) => name !== 'presence-platforms' || caps.presencePlatforms,
}))

import { userDataService } from '@/services/userDataService'

let visibility: 'visible' | 'hidden' = 'visible'
const setVisibility = (state: 'visible' | 'hidden') => {
  visibility = state
  document.dispatchEvent(new Event('visibilitychange'))
}

let skew = 0
const suspend = (ms: number) => { skew += ms }

/** Presence requests since the last take: `idle` / `active` heartbeats, `off` for presence_offline. */
const take = () => db.calls.splice(0)
  .filter((c) => c.fn === 'presence_heartbeat' || c.fn === 'presence_offline')
  .map((c) => c.fn === 'presence_offline' ? 'off' : c.args.p_idle ? 'idle' : 'active')

beforeEach(async () => {
  vi.useFakeTimers()
  skew = 0
  const clock = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(() => clock() + skew)
  visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  await userDataService.cleanup()
  db.calls.length = 0
  await userDataService.initialize('me', 'me')
  await userDataService.initializeBackgroundFeatures()
  // Two minutes in the background from 10 s, the page running: the idle heartbeat at 130 s.
  await vi.advanceTimersByTimeAsync(10_000)
  setVisibility('hidden')
  await vi.advanceTimersByTimeAsync(130_000)
  expect(take()).toEqual(['active', 'active', 'active', 'idle'])
})

afterEach(async () => {
  await userDataService.cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  caps.presencePlatforms = true
})

describe('heartbeat of an idle phone resumed after a suspension', () => {
  it('opened ten minutes later: one active heartbeat, no idle one before it', async () => {
    suspend(10 * 60_000)
    await vi.advanceTimersByTimeAsync(40_000)
    expect(take()).toEqual([])
    setVisibility('visible')
    await vi.advanceTimersByTimeAsync(0)
    expect(take()).toEqual(['active'])
  })

  it('woken still in the background: the idle heartbeat goes at the next tick', async () => {
    suspend(10 * 60_000)
    await vi.advanceTimersByTimeAsync(40_000)
    expect(take()).toEqual([])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(take()).toEqual(['idle'])
  })

  it('a heartbeat late by less than one interval goes as it is', async () => {
    suspend(50_000)
    await vi.advanceTimersByTimeAsync(40_000)
    expect(take()).toEqual(['idle'])
  })

  it('without presence-platforms a resumed long idle phone sends no presence_offline ahead of its heartbeat', async () => {
    caps.presencePlatforms = false
    suspend(20 * 60_000)
    await vi.advanceTimersByTimeAsync(40_000)
    expect(take()).toEqual([])
    setVisibility('visible')
    await vi.advanceTimersByTimeAsync(0)
    expect(take()).toEqual(['active'])
  })
})
