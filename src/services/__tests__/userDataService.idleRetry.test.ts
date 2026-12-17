import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// A five-minute idle heartbeat that fails goes again at the next interval: presence_state keeps an
// idle device live 390 s (20261205200001), and the next slow beat would land 600 s after the last.

const db = vi.hoisted(() => ({
  calls: [] as Array<{ fn: string; args: any; at: number; failed: boolean }>,
  failAt: Infinity,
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
        const failed = fn === 'presence_heartbeat' && Date.now() === db.failAt
        db.calls.push({ fn, args, at: Date.now(), failed })
        if (failed) return { data: null, error: { message: 'TypeError: Failed to fetch' } }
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
vi.mock('@/utils/clientDeviceId', () => ({ getClientDeviceId: () => 'tab-1' }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/services/instanceCapabilities', () => ({ hasCapability: () => true }))

import { userDataService } from '@/services/userDataService'

const MINUTE = 60_000
let start = 0

beforeEach(async () => {
  vi.useFakeTimers()
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  await userDataService.cleanup()
  db.calls.length = 0
  db.failAt = Infinity
  start = Date.now()
  await userDataService.initialize('me', 'me')
  await userDataService.initializeBackgroundFeatures()
})

afterEach(async () => {
  await userDataService.cleanup()
  vi.useRealTimers()
})

describe('a failed idle heartbeat', () => {
  it('goes again one interval later, and the five-minute beat counts from the one that landed', async () => {
    db.failAt = start + 1740_000
    await vi.advanceTimersByTimeAsync(45 * MINUTE)
    const beats = db.calls.filter((c) => c.fn === 'presence_heartbeat')
    const slow = beats.filter((c) => c.at - start >= 840_000)
      .map((c) => `${Math.round((c.at - start) / 1000)}${c.failed ? 'x' : ''}`)
    expect(slow).toEqual(['840', '1140', '1440', '1740x', '1800', '2100', '2400', '2700'])
    const landed = beats.filter((c) => !c.failed).map((c) => c.at)
    const gaps = landed.slice(1).map((at, i) => (at - landed[i]) / 1000)
    expect(Math.max(...gaps)).toBe(360)
  })
})
