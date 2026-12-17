import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { activityTracker, AWAY_AFTER_MS, HIDDEN_AWAY_AFTER_MS } from '@/services/ActivityTracker'

// A page the OS suspended runs its overdue timers when it resumes, possibly before
// visibilitychange. A timer that runs more than one check interval (30 s) after the device was due
// to turn idle leaves it as it is; the check after it, 30 s later, decides from visibility and
// input. In a hidden page each resume (a timer more than 120 s after its last run) leaves it for
// 120 s. `suspend` moves the page's clock ahead of its timers: the timers due meanwhile run late.

let visibility: 'visible' | 'hidden' = 'visible'
const setVisibility = (state: 'visible' | 'hidden') => {
  visibility = state
  document.dispatchEvent(new Event('visibilitychange'))
}

let skew = 0
const suspend = (ms: number) => { skew += ms }

let changes: boolean[] = []
const record = (event: Event) => changes.push((event as CustomEvent<{ idle: boolean }>).detail.idle)

beforeEach(() => {
  vi.useFakeTimers()
  skew = 0
  const clock = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(() => clock() + skew)
  visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  changes = []
  activityTracker.addEventListener('idle-change', record)
})

afterEach(() => {
  activityTracker.removeEventListener('idle-change', record)
  activityTracker.stopTracking()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('ActivityTracker after a suspension', () => {
  it('a phone back from ten minutes suspended in the background is never idle', async () => {
    activityTracker.startTracking({ hiddenIsIdle: true })
    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(100_000)
    suspend(10 * 60_000)
    await vi.advanceTimersByTimeAsync(HIDDEN_AWAY_AFTER_MS - 100_000)
    expect(changes).toEqual([])
    setVisibility('visible')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(changes).toEqual([])
    expect(activityTracker.isIdle()).toBe(false)
  })

  it('a phone woken still in the background is idle two minutes later', async () => {
    activityTracker.startTracking({ hiddenIsIdle: true })
    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(100_000)
    suspend(10 * 60_000)
    await vi.advanceTimersByTimeAsync(HIDDEN_AWAY_AFTER_MS - 100_000)
    expect(changes).toEqual([])
    await vi.advanceTimersByTimeAsync(119_999)
    expect(changes).toEqual([])
    expect(activityTracker.isOverdue()).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(changes).toEqual([true])
  })

  it('a phone woken for a push and suspended again is held on every resume', async () => {
    activityTracker.startTracking({ hiddenIsIdle: true })
    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(10_000)
    for (let wake = 0; wake < 3; wake++) {
      suspend(10 * 60_000)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(changes).toEqual([])
    }
    suspend(60_000)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(changes).toEqual([])
    setVisibility('visible')
    expect(activityTracker.isOverdue()).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(changes).toEqual([])
  })

  it('a computer woken from an hour asleep waits one check for input', async () => {
    activityTracker.startTracking()
    await vi.advanceTimersByTimeAsync(100_000)
    suspend(60 * 60_000)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(changes).toEqual([])
    document.dispatchEvent(new Event('keydown'))
    await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS - 30_000)
    expect(changes).toEqual([])
  })

  it('a computer woken with no one at it is idle one check later', async () => {
    activityTracker.startTracking()
    await vi.advanceTimersByTimeAsync(100_000)
    suspend(60 * 60_000)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(changes).toEqual([])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(changes).toEqual([true])
  })

  it('a timer late by less than one check interval turns the device idle', async () => {
    activityTracker.startTracking({ hiddenIsIdle: true })
    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(100_000)
    suspend(25_000)
    await vi.advanceTimersByTimeAsync(HIDDEN_AWAY_AFTER_MS - 100_000)
    expect(changes).toEqual([true])
  })

  it('rewinding the last input for the status debugger turns the device idle at once', () => {
    activityTracker.startTracking()
    activityTracker.rewind(60 * 60_000)
    expect(changes).toEqual([true])
  })
})
