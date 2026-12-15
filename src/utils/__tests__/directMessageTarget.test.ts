import { describe, expect, it } from 'vitest'
import { canStartDirectMessage } from '../directMessageTarget'

describe('canStartDirectMessage', () => {
  it('takes a local account whatever the federation switches say', () => {
    expect(canStartDirectMessage({ id: 'u1' }, false, true)).toBe(true)
    expect(canStartDirectMessage({ id: 'u1' }, false, false)).toBe(true)
  })

  it('takes a remote account only while this instance federates outbound', () => {
    expect(canStartDirectMessage({ id: 'u2' }, true, true)).toBe(true)
    expect(canStartDirectMessage({ id: 'u2' }, true, false)).toBe(false)
  })

  it('refuses a bridged person and a missing user', () => {
    expect(canStartDirectMessage({ id: 'discord:123', bridge_source: 'discord' }, false, true)).toBe(false)
    expect(canStartDirectMessage({ id: 'discord:123' }, true, true)).toBe(false)
    expect(canStartDirectMessage(null, false, true)).toBe(false)
    expect(canStartDirectMessage({}, false, true)).toBe(false)
  })
})
