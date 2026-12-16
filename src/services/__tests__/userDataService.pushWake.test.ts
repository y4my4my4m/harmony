import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// A phone the OS suspended in the background and woke for a push sends nothing from there, and one
// active heartbeat when the person opens it: no idle one ahead of it, whose publish
// presence_publish's 1 s limit would hold. Where an idle one does go first (pushes in a row), the
// active one goes again past that limit. A background tab whose timers run every 60 or 90 s is not
// a suspended page and turns idle as before.

const db = vi.hoisted(() => ({ calls: [] as Array<{ fn: string; args: any; at: number }> }))
const caps = vi.hoisted(() => ({ presencePlatforms: true }))
const device = vi.hoisted(() => ({ platform: 'mobile' }))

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
vi.mock('@/utils/clientDeviceId', () => ({ getClientDeviceId: () => 'phone-1' }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/utils/platform', () => ({ presencePlatform: () => device.platform }))
vi.mock('@/services/instanceCapabilities', () => ({
  hasCapability: (name: string) => name !== 'presence-platforms' || caps.presencePlatforms,
}))

import { userDataService } from '@/services/userDataService'

const SECOND = 1_000
const MINUTE = 60 * SECOND

// Timers as a browser runs them: in due order, a late interval rescheduled from when it ran.
const realImmediate = globalThis.setImmediate
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => realImmediate(() => resolve())) }
let now = 0
let nextId = 1
let timers = new Map<number, { due: number; every: number | null; fn: () => void }>()

function installTimers() {
  now = 1_800_000_000_000
  timers = new Map()
  const add = (fn: () => void, ms: number, every: number | null) => {
    const id = nextId++
    timers.set(id, { due: now + ms, every, fn })
    return id
  }
  vi.stubGlobal('setTimeout', (fn: () => void, ms = 0) => add(fn, ms, null))
  vi.stubGlobal('setInterval', (fn: () => void, ms: number) => add(fn, ms, ms))
  vi.stubGlobal('clearTimeout', (id: number) => timers.delete(id))
  vi.stubGlobal('clearInterval', (id: number) => timers.delete(id))
  vi.spyOn(Date, 'now').mockImplementation(() => now)
}

/** Runs the timers due until `until`, each at its due time or, when overdue, now. */
async function runUntil(until: number) {
  for (;;) {
    const next = [...timers.entries()].sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0]
    if (!next || next[1].due > until) break
    const [id, timer] = next
    now = Math.max(now, timer.due)
    if (timer.every === null) timers.delete(id)
    else timer.due = now + timer.every
    timer.fn()
    await settle()
  }
  now = until
}
const run = (ms: number) => runUntil(now + ms)
/** The clock moves and nothing runs. */
const freeze = (ms: number) => { now += ms }
/** A background tab: timers run once every `every` ms. */
async function runThrottled(ms: number, every: number) {
  for (const until = now + ms; now + every <= until;) {
    now += every
    await runUntil(now)
  }
}

let visibility: 'visible' | 'hidden' = 'visible'
const setVisibility = async (state: 'visible' | 'hidden') => {
  visibility = state
  document.dispatchEvent(new Event('visibilitychange'))
  await settle()
}

/** The status others are told (1 online, 2 away): presence_publish drops a change within 1 s of the last. */
function published(): number {
  let status = 0
  let at = Number.NEGATIVE_INFINITY
  for (const call of db.calls.filter((c) => c.fn === 'presence_heartbeat')) {
    const next = call.args.p_idle ? 2 : 1
    if (next === status || call.at - at < SECOND) continue
    status = next
    at = call.at
  }
  return status
}

const isPresence = (c: { fn: string }) => c.fn === 'presence_heartbeat' || c.fn === 'presence_offline'
/** Presence requests since the last take: `active`, `idle`, or `off` for presence_offline. */
const take = () => db.calls.splice(0).filter(isPresence)
  .map((c) => c.fn === 'presence_offline' ? 'off' : c.args.p_idle ? 'idle' : 'active')

async function start(runFor: number) {
  await userDataService.cleanup()
  visibility = 'visible'
  await userDataService.initialize('me', 'me')
  await userDataService.initializeBackgroundFeatures()
  await run(runFor)
}

/** The app opened: overdue timers first, then visibilitychange. */
async function open() {
  await run(0)
  const before = take()
  await setVisibility('visible')
  return { before, opened: take() }
}

const ONLINE_ONCE = { before: [], opened: ['active'] }
// Where in the minute between two heartbeats the app goes to the background.
const PHASES = Array.from({ length: 12 }, (_, i) => i * 5 * SECOND)

beforeEach(() => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  installTimers()
  db.calls.length = 0
  device.platform = 'mobile'
})

afterEach(async () => {
  await userDataService.cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  caps.presencePlatforms = true
})

describe('a phone frozen ten seconds after it goes to the background', () => {
  it.each([0, 1, 2, 3])('%i pushes ten minutes apart: each wake sends nothing, opening sends one active heartbeat', async (pushes) => {
    for (const phase of PHASES) {
      await start(25 * SECOND + phase)
      await setVisibility('hidden')
      await run(10 * SECOND)
      take()
      for (let push = 0; push < pushes; push++) {
        freeze(10 * MINUTE)
        await run(12 * SECOND)
        expect(take(), `push ${push + 1}, phase ${phase}`).toEqual([])
      }
      freeze(10 * MINUTE)
      expect(await open(), `phase ${phase}`).toEqual(ONLINE_ONCE)
    }
  })

  it('opened 10 s to 5 min after the push: one active heartbeat, no idle one before it', async () => {
    for (const phase of PHASES) {
      for (let gap = 10; gap <= 300; gap += 10) {
        await start(25 * SECOND + phase)
        await setVisibility('hidden')
        await run(10 * SECOND)
        freeze(10 * MINUTE)
        await run(12 * SECOND)
        take()
        freeze(gap * SECOND)
        expect(await open(), `${gap} s after the push, phase ${phase}`).toEqual(ONLINE_ONCE)
      }
    }
  })

  it('opened with visibilitychange ahead of the overdue timers: active heartbeats alone', async () => {
    for (const pushes of [0, 1]) {
      await start(25 * SECOND)
      await setVisibility('hidden')
      await run(10 * SECOND)
      freeze(10 * MINUTE)
      if (pushes) {
        await run(12 * SECOND)
        freeze(MINUTE)
      }
      take()
      await setVisibility('visible')
      await run(0)
      const sent = take()
      expect(sent.length).toBeGreaterThan(0)
      expect(new Set(sent)).toEqual(new Set(['active']))
    }
  })

  it('left running by the push: nothing for two minutes, then idle', async () => {
    await start(25 * SECOND)
    await setVisibility('hidden')
    await run(10 * SECOND)
    freeze(10 * MINUTE)
    take()
    await run(119 * SECOND)
    expect(take()).toEqual([])
    await run(SECOND)
    expect(take()[0]).toBe('idle')
    await setVisibility('visible')
    expect(take()).toEqual(['active'])
  })

  it('on an instance without presence-platforms: the same', async () => {
    caps.presencePlatforms = false
    await start(25 * SECOND)
    await setVisibility('hidden')
    await run(10 * SECOND)
    freeze(10 * MINUTE)
    take()
    await run(12 * SECOND)
    expect(take()).toEqual([])
    freeze(10 * MINUTE)
    expect(await open()).toEqual(ONLINE_ONCE)
  })
})

/** Opens the app; two seconds later others see the person online. */
async function expectOpenedOnline(label: string) {
  await run(0)
  await setVisibility('visible')
  await run(2 * SECOND)
  expect(published(), label).toBe(1)
}

it('a phone idle before it was frozen: a push sends nothing, opening it 10 s to 5 min later shows online', async () => {
  for (const phase of PHASES) {
    for (let gap = 10; gap <= 300; gap += 10) {
      await start(25 * SECOND + phase)
      await setVisibility('hidden')
      await run(130 * SECOND)
      expect(take().at(-1)).toBe('idle')
      freeze(10 * MINUTE)
      await run(12 * SECOND)
      expect(take()).toEqual([])
      freeze(gap * SECOND)
      await expectOpenedOnline(`${gap} s after the push, phase ${phase}`)
    }
  }
})

it.each([40, 60, 90, 115])('pushes %i s apart: no wake shows the person online, opening the app does', async (every) => {
  for (const phase of PHASES) {
    for (let pushes = 2; pushes <= 5; pushes++) {
      for (let gap = 5; gap <= 115; gap += 10) {
        await start(25 * SECOND + phase)
        await setVisibility('hidden')
        await run(10 * SECOND)
        freeze(10 * MINUTE)
        take()
        const label = `${pushes} pushes, opened ${gap} s after the last, phase ${phase}`
        for (let push = 0; push < pushes; push++) {
          if (push) freeze((every - 12) * SECOND)
          await run(12 * SECOND)
          expect(published(), label).not.toBe(1)
        }
        freeze(gap * SECOND)
        await expectOpenedOnline(label)
      }
    }
  }
})

describe('a background tab', () => {
  // Five minutes without input, the tab's own step, and one late check held for the next step.
  it.each([60, 90])('with timers every %i s turns idle within two steps of five minutes and beats idle from then on', async (step) => {
    device.platform = 'desktop'
    for (const phase of PHASES) {
      await start(25 * SECOND + phase)
      document.dispatchEvent(new Event('keydown'))
      const input = now
      await setVisibility('hidden')
      take()
      db.calls.length = 0
      await runThrottled(14 * MINUTE, step * SECOND)
      const beats = db.calls.filter(isPresence)
      const firstIdle = beats.findIndex((c) => c.args.p_idle)
      expect(firstIdle).toBeGreaterThan(0)
      expect(beats[firstIdle].at - input).toBeLessThanOrEqual(5 * MINUTE + 2 * step * SECOND)
      expect(beats.slice(firstIdle).every((c) => c.args.p_idle)).toBe(true)
      // presence_state lists a device 150 s after its last heartbeat.
      const times = [input, ...beats.map((c) => c.at)]
      expect(Math.max(...times.slice(1).map((at, i) => at - times[i]))).toBeLessThan(150 * SECOND)
    }
  })

  it('whose timers run every ten minutes sends nothing once past its idle time', async () => {
    device.platform = 'desktop'
    await start(25 * SECOND)
    await setVisibility('hidden')
    take()
    await runThrottled(3 * 60 * MINUTE, 10 * MINUTE)
    expect(take()).toEqual([])
  })
})

it('a sleeping computer with the app in view, waking by itself every hour, is online once at most', async () => {
  device.platform = 'desktop'
  await start(60 * SECOND)
  take()
  const wakes: string[][] = []
  for (let wake = 0; wake < 5; wake++) {
    freeze(60 * MINUTE)
    await run(12 * SECOND)
    wakes.push(take())
  }
  expect(wakes).toEqual([['active'], ['idle'], [], [], []])
})
