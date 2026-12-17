import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { activityTracker, AWAY_AFTER_MS, HIDDEN_AWAY_AFTER_MS } from '@/services/ActivityTracker'

// One device's idle flag: five minutes without input, or a phone's app in the background.
// Nothing but idle-change is ever emitted; idle never becomes offline.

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

describe('ActivityTracker', () => {
  it('goes idle after five minutes without input and stays idle, never more, for an hour', async () => {
    activityTracker.startTracking()
    await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS - 30_000)
    expect(changes).toEqual([])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(changes).toEqual([true])
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(changes).toEqual([true])
    expect(activityTracker.isIdle()).toBe(true)
  })

  it('input makes an idle device active again', async () => {
    activityTracker.startTracking()
    await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS)
    document.dispatchEvent(new Event('keydown'))
    expect(changes).toEqual([true, false])
  })

  it('a hidden desktop or web page is not idle until five minutes pass', async () => {
    activityTracker.startTracking()
    setVisibility('hidden')
    expect(changes).toEqual([])
    await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS)
    expect(changes).toEqual([true])
  })

  it('a phone in the background is idle after 120 s and active when opened', async () => {
    activityTracker.startTracking({ hiddenIsIdle: true })
    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(HIDDEN_AWAY_AFTER_MS)
    expect(changes).toEqual([true])
    document.dispatchEvent(new Event('touchstart'))
    expect(changes).toEqual([true])
    setVisibility('visible')
    expect(changes).toEqual([true, false])
  })

  it('a phone that starts in the background is idle after 120 s', async () => {
    visibility = 'hidden'
    activityTracker.startTracking({ hiddenIsIdle: true })
    await vi.advanceTimersByTimeAsync(HIDDEN_AWAY_AFTER_MS)
    expect(changes).toEqual([true])
  })
})
