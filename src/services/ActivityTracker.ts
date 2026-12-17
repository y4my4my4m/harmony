/**
 * Whether this device's user is away from it, for presence (20261205200001_presence_platforms).
 * Input in the page within AWAY_AFTER_MS keeps the device active; the page coming into view
 * counts as input. With hiddenIsIdle (phones), a page hidden for HIDDEN_AWAY_AFTER_MS is idle:
 * a switch to another app and back within it changes nothing. On an instance with
 * presence-platforms idle never ends presence: the device stays listed until it stops checking in.
 *
 * Input is what a person does: pointer, key, wheel, touch. `scroll` is not listened for: a list
 * pinned to its newest row scrolls itself, and a person's scroll arrives as wheel, touch, key
 * or a pointer on the scrollbar.
 */

export const AWAY_AFTER_MS = 5 * 60 * 1000
// Below presence_state's 150 s live window.
export const HIDDEN_AWAY_AFTER_MS = 120 * 1000
const CHECK_INTERVAL_MS = 30 * 1000
// A timer that runs longer than this after its last run ran in a page the OS suspended. The
// timers of a background tab run once a minute, some engines' less often.
const SUSPENDED_AFTER_MS = 120 * 1000
const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const

export interface IdleChangeDetail {
  idle: boolean
}

class ActivityTracker extends EventTarget {
  private lastActivity = Date.now()
  private idle = false
  private hiddenIsIdle = false
  private tracking = false
  private timer: ReturnType<typeof setInterval> | null = null
  private hiddenSince: number | null = null
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null
  // ms; a timer's check before this time leaves the device as it is.
  private idleHeldUntil = 0
  // ms; the last check a timer ran, or the start of tracking.
  private lastTimerCheck = 0
  private pointerX: number | null = null
  private pointerY: number | null = null
  private readonly onInput = (event: Event) => {
    // WebKit dispatches mousemove, and pointermove with it, for a pointer at rest when content
    // scrolls under it (EventHandler::fakeMouseMoveEventTimerFired): same screen position.
    if (event.type === 'pointermove') {
      const { screenX, screenY } = event as PointerEvent
      if (screenX === this.pointerX && screenY === this.pointerY) return
      this.pointerX = screenX
      this.pointerY = screenY
    }
    this.markActive()
  }
  private readonly onVisibility = () => {
    if (document.visibilityState === 'visible') {
      this.clearHidden()
      this.markActive()
    } else {
      this.markHidden()
      this.check()
    }
  }

  startTracking(options: { hiddenIsIdle?: boolean } = {}): void {
    this.hiddenIsIdle = options.hiddenIsIdle === true
    if (this.tracking) return
    this.tracking = true
    this.lastActivity = Date.now()
    this.idle = false
    this.idleHeldUntil = 0
    this.lastTimerCheck = Date.now()
    if (document.visibilityState === 'hidden') this.markHidden()
    for (const name of INPUT_EVENTS) {
      document.addEventListener(name, this.onInput, { passive: true, capture: true })
    }
    document.addEventListener('visibilitychange', this.onVisibility)
    this.timer = setInterval(() => this.check(true), CHECK_INTERVAL_MS)
    this.check()
  }

  stopTracking(): void {
    if (!this.tracking) return
    this.tracking = false
    for (const name of INPUT_EVENTS) {
      document.removeEventListener(name, this.onInput, { capture: true })
    }
    document.removeEventListener('visibilitychange', this.onVisibility)
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.clearHidden()
    this.idle = false
  }

  isIdle(): boolean {
    return this.idle
  }

  lastActivityAt(): number {
    return this.lastActivity
  }

  /** Past the time this device turns idle; a held check leaves isIdle false meanwhile. */
  isOverdue(): boolean {
    return Date.now() >= this.idleDue()
  }

  private idleDue(): number {
    return Math.min(
      this.lastActivity + AWAY_AFTER_MS,
      this.hiddenIsIdle && this.hiddenSince !== null ? this.hiddenSince + HIDDEN_AWAY_AFTER_MS : Infinity,
    )
  }

  /** Moves the last input back by ms and re-evaluates; for the status debugger. */
  rewind(ms: number): void {
    this.lastActivity = Date.now() - ms
    this.check()
  }

  private markActive(): void {
    this.lastActivity = Date.now()
    this.check()
  }

  private markHidden(): void {
    if (this.hiddenSince !== null) return
    this.hiddenSince = Date.now()
    if (this.hiddenIsIdle) this.hiddenTimer = setTimeout(() => this.check(true), HIDDEN_AWAY_AFTER_MS)
  }

  private clearHidden(): void {
    this.hiddenSince = null
    if (this.hiddenTimer) clearTimeout(this.hiddenTimer)
    this.hiddenTimer = null
  }

  /**
   * `timer`: run by the check interval or the hidden timer. A page the OS suspended runs its
   * overdue timers when it resumes, possibly before visibilitychange: a timer that runs more than
   * CHECK_INTERVAL_MS after the device was due to turn idle leaves it as it is, and the check one
   * interval later decides from visibility and input. In a hidden page every resume holds the
   * checks, for SUSPENDED_AFTER_MS: a page a push woke is often suspended again before the next
   * check and opened within that time.
   */
  private check(timer = false): void {
    const now = Date.now()
    const due = this.idleDue()
    const resumed = timer && this.hiddenSince !== null && now - this.lastTimerCheck > SUSPENDED_AFTER_MS
    if (timer) this.lastTimerCheck = now
    if (timer && !this.idle && now >= due) {
      if (now < this.idleHeldUntil) return
      if (resumed) {
        this.idleHeldUntil = now + SUSPENDED_AFTER_MS
        return
      }
      if (now - due > CHECK_INTERVAL_MS && this.idleHeldUntil < due) {
        this.idleHeldUntil = now + CHECK_INTERVAL_MS
        return
      }
    }
    this.setIdle(now >= due)
  }

  private setIdle(idle: boolean): void {
    if (idle === this.idle) return
    this.idle = idle
    this.dispatchEvent(new CustomEvent<IdleChangeDetail>('idle-change', { detail: { idle } }))
  }
}

export const activityTracker = new ActivityTracker()
