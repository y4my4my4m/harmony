/**
 * The Escape stack under an input method: the Escape that cancels a conversion stays with the
 * input method (Chromium: isComposing; WebKit: keyCode 229 right after compositionend) and the
 * topmost layer stays open. A plain Escape, and a keyCode 229 Escape with no conversion near it,
 * close the layer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pushLayer, resetLayersForTests } from '../layers'

function escape(target: EventTarget, init: KeyboardEventInit = {}, keyCode = 27) {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init })
  Object.defineProperty(event, 'keyCode', { value: keyCode })
  target.dispatchEvent(event)
  return event
}

const compose = (target: EventTarget, type: 'compositionstart' | 'compositionend') =>
  target.dispatchEvent(new CompositionEvent(type, { bubbles: true, data: '' }))

let layer: HTMLElement
let input: HTMLInputElement
let onEscape: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.useRealTimers()
  document.body.innerHTML = ''
  resetLayersForTests()
  layer = document.createElement('div')
  input = document.createElement('input')
  layer.append(input)
  document.body.append(layer)
  onEscape = vi.fn()
  pushLayer({ kind: 'dialog', element: () => layer, onEscape })
})

afterEach(() => {
  resetLayersForTests()
  vi.useRealTimers()
})

describe('Escape of an input method', () => {
  it('keeps the layer open for the Escape that cancels a conversion in Chromium (isComposing)', () => {
    compose(input, 'compositionstart')
    const event = escape(input, { isComposing: true }, 229)
    expect(onEscape).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
    compose(input, 'compositionend')
  })

  it('keeps the layer open for the keyCode 229 Escape WebKit sends after compositionend', () => {
    compose(input, 'compositionstart')
    compose(input, 'compositionend')
    const event = escape(input, {}, 229)
    expect(onEscape).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)

    escape(input)
    expect(onEscape).toHaveBeenCalledTimes(1)
  })

  it('closes the layer on a keyCode 229 Escape with no conversion, and on one 500 ms after it ended', () => {
    escape(input, {}, 229)
    expect(onEscape).toHaveBeenCalledTimes(1)

    vi.useFakeTimers()
    compose(input, 'compositionstart')
    compose(input, 'compositionend')
    vi.advanceTimersByTime(600)
    escape(input, {}, 229)
    expect(onEscape).toHaveBeenCalledTimes(2)
  })

  it('closes the layer on a plain Escape', () => {
    const event = escape(input)
    expect(onEscape).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(true)
  })
})
