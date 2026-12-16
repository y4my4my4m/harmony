import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// A tab's presence requests go out one at a time: one sent while another is in flight could land
// first and leave the device's idle flag as the older request had it. A request waiting for the
// one in flight stands for every change made meanwhile and carries the state of its sending.

const db = vi.hoisted(() => ({
  calls: [] as Array<{ fn: string; args: any }>,
  held: [] as Array<() => void>,
  hold: false,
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
      rpc: vi.fn((fn: string, args: any) => {
        db.calls.push({ fn, args })
        const answer = { data: fn === 'presence_heartbeat' ? 1 : [], error: null }
        if (!db.hold || (fn !== 'presence_heartbeat' && fn !== 'presence_offline')) return Promise.resolve(answer)
        return new Promise((resolve) => db.held.push(() => resolve(answer)))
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
vi.mock('@/services/ActivityTracker', () => ({
  activityTracker: Object.assign(new EventTarget(), {
    startTracking: () => {}, stopTracking: () => {}, lastActivityAt: () => Date.now(),
  }),
}))
vi.mock('@/services/unifiedEmojiService', () => ({ loadEmojiData: vi.fn(), isLoaded: { value: true } }))
vi.mock('@/utils/clientDeviceId', () => ({ getClientDeviceId: () => 'tab-1' }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/services/instanceCapabilities', () => ({ hasCapability: () => true }))

import { userDataService } from '@/services/userDataService'
import { activityTracker } from '@/services/ActivityTracker'

const beats = () => db.calls.filter((c) => c.fn === 'presence_heartbeat').map((c) => c.args.p_idle)
const idle = (value: boolean) => activityTracker.dispatchEvent(new CustomEvent('idle-change', { detail: { idle: value } }))
const release = async () => {
  const next = db.held.shift()
  next?.()
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(async () => {
  vi.useFakeTimers()
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  await userDataService.cleanup()
  db.calls.length = 0
  db.held.length = 0
  db.hold = false
  await userDataService.initialize('me', 'me')
  await userDataService.initializeBackgroundFeatures()
  db.calls.length = 0
  db.hold = true
})

afterEach(async () => {
  db.hold = false
  db.held.splice(0).forEach((resolve) => resolve())
  await userDataService.cleanup()
  vi.useRealTimers()
})

describe('presence requests of one tab', () => {
  it('a change waits for the heartbeat in flight, then goes out with the state of its sending', async () => {
    await vi.advanceTimersByTimeAsync(60_000)
    expect(beats()).toEqual([false])

    idle(true)
    idle(false)
    idle(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(beats()).toEqual([false])

    await release()
    expect(beats()).toEqual([false, true])
    await release()
    expect(beats()).toEqual([false, true])
    expect(db.held).toHaveLength(0)
  })

  it('the minute heartbeat waits behind a change in flight', async () => {
    idle(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(beats()).toEqual([true])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(beats()).toEqual([true])
    await release()
    expect(beats()).toEqual([true, true])
  })

  it('a request in flight for 30 s no longer holds the next', async () => {
    idle(true)
    await vi.advanceTimersByTimeAsync(0)
    idle(false)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(beats()).toEqual([true])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(beats()).toEqual([true, false])
  })
})
