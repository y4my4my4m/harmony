import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// An open client left without input: a heartbeat a minute, idle at five minutes, and from fifteen
// minutes without input one heartbeat every five minutes, idle all along (presence_state keeps an
// idle device live 390 s). Input brings back the minute beat at once. An instance without
// presence-platforms ends the device's presence at fifteen minutes instead.

const db = vi.hoisted(() => ({
  calls: [] as Array<{ fn: string; args: any; at: number }>,
}))
const caps = vi.hoisted(() => ({ presencePlatforms: true }))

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
vi.mock('@/services/instanceCapabilities', () => ({
  hasCapability: (name: string) => name !== 'presence-platforms' || caps.presencePlatforms,
}))

import { userDataService } from '@/services/userDataService'

const MINUTE = 60_000
const beats = () => db.calls.filter((c) => c.fn === 'presence_heartbeat')
/** Minutes after the start at which a heartbeat went out, and whether it said idle. */
const schedule = (start: number) =>
  beats().map((c) => `${Math.round((c.at - start) / 1000)}${c.args.p_idle || c.args.p_status === 2 ? 'i' : ''}`)

let start = 0

beforeEach(async () => {
  vi.useFakeTimers()
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  await userDataService.cleanup()
  db.calls.length = 0
  start = Date.now()
  await userDataService.initialize('me', 'me')
  await userDataService.initializeBackgroundFeatures()
})

afterEach(async () => {
  await userDataService.cleanup()
  vi.useRealTimers()
  caps.presencePlatforms = true
})

describe('heartbeats of an idle client', () => {
  it('beat every minute for fifteen minutes without input, then every five, idle throughout', async () => {
    await vi.advanceTimersByTimeAsync(60 * MINUTE)
    expect(beats().some((c) => c.args.p_idle === undefined)).toBe(false)
    expect(schedule(start)).toEqual([
      '0', '60', '120', '180', '240', '300', '300i', '360i', '420i', '480i', '540i', '600i', '660i',
      '720i', '780i', '840i', '1140i', '1440i', '1740i', '2040i', '2340i', '2640i', '2940i', '3240i',
      '3540i',
    ])
    expect(db.calls.some((c) => c.fn === 'presence_offline')).toBe(false)
  })

  it('a day open and idle takes 301 heartbeats', async () => {
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE)
    expect(beats()).toHaveLength(301)
  })

  it('input beats at once and brings back the minute beat', async () => {
    await vi.advanceTimersByTimeAsync(30 * MINUTE)
    const before = beats().length
    document.dispatchEvent(new Event('keydown'))
    await vi.advanceTimersByTimeAsync(0)
    expect(beats().slice(before).map((c) => c.args.p_idle)).toEqual([false])
    await vi.advanceTimersByTimeAsync(4 * MINUTE + 30_000)
    expect(beats().slice(before).map((c) => c.args.p_idle)).toEqual([false, false, false, false, false])
  })

  it('an instance without presence-platforms beats a minute apart, then goes offline at fifteen minutes', async () => {
    caps.presencePlatforms = false
    db.calls.length = 0
    await vi.advanceTimersByTimeAsync(60 * MINUTE)
    expect(beats()).toHaveLength(15)
    expect(beats().at(-1)?.args).toEqual({ p_device_id: 'tab-1', p_is_mobile: false, p_status: 2 })
    expect(db.calls.filter((c) => c.fn === 'presence_offline').map((c) => (c.at - start) / 1000)).toEqual([900])
  })
})
