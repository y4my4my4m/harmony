import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// An instance without presence-platforms (1.9.9) keeps the status of the last heartbeat any device
// of the account sent. An idle device sends the account's status, as an active one does, and
// fifteen minutes after its last input sends presence_offline and nothing more until input, as
// 1.9.9 apps did (ActivityTracker OFFLINE_THRESHOLD).

const db = vi.hoisted(() => ({
  calls: [] as Array<{ fn: string; args: any; at: number }>,
  failOffline: 0,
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
        db.calls.push({ fn, args, at: Date.now() })
        if (fn === 'presence_offline' && db.failOffline > 0) {
          db.failOffline--
          return { data: null, error: { message: 'TypeError: Failed to fetch' } }
        }
        return { data: null, error: null }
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
vi.mock('@/utils/clientDeviceId', () => ({ getClientDeviceId: () => 'tab-1' }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/services/instanceCapabilities', () => ({
  hasCapability: (name: string) => name !== 'presence-platforms',
}))

import { userDataService } from '@/services/userDataService'
import { UserStatus } from '@/types'

const MINUTE = 60_000
let start = 0

/** Presence requests as `seconds:what`: a heartbeat's status, or `off` for presence_offline. */
const presence = () => db.calls
  .filter((c) => c.fn === 'presence_heartbeat' || c.fn === 'presence_offline')
  .map((c) => `${Math.round((c.at - start) / 1000)}:${c.fn === 'presence_offline' ? 'off' : c.args.p_status}`)

beforeEach(async () => {
  vi.useFakeTimers()
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  await userDataService.cleanup()
  db.calls.length = 0
  db.failOffline = 0
  start = Date.now()
  await userDataService.initialize('me', 'me')
  await userDataService.initializeBackgroundFeatures()
})

afterEach(async () => {
  await userDataService.cleanup()
  vi.useRealTimers()
})

describe('presence of an idle device on an instance without presence-platforms', () => {
  it('beats the account status every minute, then goes offline at fifteen minutes and stays silent', async () => {
    await vi.advanceTimersByTimeAsync(60 * MINUTE)
    const minuteBeats = Array.from({ length: 15 }, (_, i) => `${i * 60}:1`)
    expect(presence()).toEqual([...minuteBeats, '900:off'])
    expect(db.calls.every((c) => c.fn !== 'presence_heartbeat' || Object.keys(c.args).length === 3)).toBe(true)
  })

  it('input beats at once and brings back the minute beat', async () => {
    await vi.advanceTimersByTimeAsync(30 * MINUTE)
    db.calls.length = 0
    document.dispatchEvent(new Event('keydown'))
    await vi.advanceTimersByTimeAsync(0)
    expect(presence()).toEqual(['1800:1'])
    await vi.advanceTimersByTimeAsync(3 * MINUTE)
    expect(presence()).toEqual(['1800:1', '1860:1', '1920:1', '1980:1'])
  })

  it('a chosen Do not disturb is what the idle device beats', async () => {
    await userDataService.updateCurrentUserStatus(UserStatus.Busy, true)
    await vi.advanceTimersByTimeAsync(14 * MINUTE)
    const statuses = db.calls.filter((c) => c.fn === 'presence_heartbeat').map((c) => c.args.p_status)
    expect(statuses.slice(1)).toEqual(Array(statuses.length - 1).fill(UserStatus.Busy))
    expect(db.calls.some((c) => c.fn === 'presence_offline')).toBe(false)
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(presence().at(-1)).toBe('900:off')
  })

  it('a failed presence_offline goes again at the next interval, then nothing', async () => {
    db.failOffline = 1
    await vi.advanceTimersByTimeAsync(30 * MINUTE)
    expect(presence().slice(-3)).toEqual(['840:1', '900:off', '960:off'])
  })
})
