import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { activityTracker, HIDDEN_AWAY_AFTER_MS } from '@/services/ActivityTracker'

// A phone's app in the background is idle once it has been hidden HIDDEN_AWAY_AFTER_MS (120 s). A
// switch to another app and back within that time changes nothing.

let visibility: 'visible' | 'hidden' = 'visible'
const setVisibility = (state: 'visible' | 'hidden') => {
  visibility = state
  document.dispatchEvent(new Event('visibilitychange'))
}

let changes: boolean[] = []
const record = (event: Event) => changes.push((event as CustomEvent<{ idle: boolean }>).detail.idle)

beforeEach(() => {
  vi.useFakeTimers()
  visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  changes = []
  activityTracker.addEventListener('idle-change', record)
})

afterEach(() => {
  activityTracker.removeEventListener('idle-change', record)
  activityTracker.stopTracking()
  vi.useRealTimers()
})

describe('ActivityTracker on a phone', () => {
  it('waits 120 s in the background before the device is idle', async () => {
    expect(HIDDEN_AWAY_AFTER_MS).toBe(120_000)
    activityTracker.startTracking({ hiddenIsIdle: true })
    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(HIDDEN_AWAY_AFTER_MS - 1)
    expect(changes).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(changes).toEqual([true])
    setVisibility('visible')
    expect(changes).toEqual([true, false])
  })

  it('a return within 120 s changes nothing, and the next background starts the wait again', async () => {
    activityTracker.startTracking({ hiddenIsIdle: true })
    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(5_000)
    setVisibility('visible')
    await vi.advanceTimersByTimeAsync(60_000)
    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(HIDDEN_AWAY_AFTER_MS - 1_000)
    setVisibility('visible')
    expect(changes).toEqual([])
    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(HIDDEN_AWAY_AFTER_MS)
    expect(changes).toEqual([true])
  })

  it('a phone that starts in the background is idle 120 s later', async () => {
    visibility = 'hidden'
    activityTracker.startTracking({ hiddenIsIdle: true })
    expect(changes).toEqual([])
    await vi.advanceTimersByTimeAsync(HIDDEN_AWAY_AFTER_MS)
    expect(changes).toEqual([true])
  })

  it('a desktop page in the background still waits five minutes without input', async () => {
    activityTracker.startTracking()
    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(HIDDEN_AWAY_AFTER_MS)
    expect(changes).toEqual([])
  })
})
