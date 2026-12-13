import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { activityTracker, AWAY_AFTER_MS } from '@/services/ActivityTracker'

// What counts as input: pointer, key, wheel, touch. A list that scrolls itself is not a person.

let changes: boolean[] = []
const record = (event: Event) => changes.push((event as CustomEvent<{ idle: boolean }>).detail.idle)
let list: HTMLElement

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  changes = []
  list = document.createElement('div')
  document.body.appendChild(list)
  activityTracker.addEventListener('idle-change', record)
})

afterEach(() => {
  activityTracker.removeEventListener('idle-change', record)
  activityTracker.stopTracking()
  list.remove()
  vi.useRealTimers()
})

const pointerMove = (screenX: number, screenY: number) =>
  list.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, screenX, screenY }))

describe('ActivityTracker input', () => {
  it('a list scrolling itself every few seconds does not keep the device active', async () => {
    activityTracker.startTracking()
    for (let elapsed = 0; elapsed < AWAY_AFTER_MS; elapsed += 10_000) {
      list.dispatchEvent(new Event('scroll'))
      document.dispatchEvent(new Event('scroll'))
      await vi.advanceTimersByTimeAsync(10_000)
    }
    expect(changes).toEqual([true])
    list.dispatchEvent(new Event('scroll'))
    expect(activityTracker.isIdle()).toBe(true)
  })

  it.each(['wheel', 'touchstart', 'keydown', 'pointerdown'])('%s inside a scrolling element is input', async (type) => {
    activityTracker.startTracking()
    await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS)
    expect(changes).toEqual([true])
    list.dispatchEvent(new Event(type, { bubbles: true }))
    expect(changes).toEqual([true, false])
  })

  it('reads input an element keeps to itself', async () => {
    list.addEventListener('wheel', (event) => event.stopPropagation())
    activityTracker.startTracking()
    await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS)
    list.dispatchEvent(new Event('wheel', { bubbles: true }))
    expect(changes).toEqual([true, false])
  })

  it('a pointer that moved is input; one reported again at the same place is not', async () => {
    activityTracker.startTracking()
    pointerMove(300, 200)
    await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS)
    expect(changes).toEqual([true])
    pointerMove(300, 200)
    expect(changes).toEqual([true])
    pointerMove(301, 200)
    expect(changes).toEqual([true, false])
  })
})
