/**
 * Drafts belong to the signed-in account: the next account on the device reads its own, a save
 * still waiting for the first account is not written under the second, text typed with nobody
 * signed in reaches no account, and reset() (sign-out) drops them from memory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => ({ current: 'account-a' as string | null, stored: {} as Record<string, string> }))
vi.mock('@/utils/userScopedStorage', () => ({
  userStorage: {
    getCurrentUser: () => h.current,
    getItem: (key: string) => (h.current ? h.stored[`${h.current}:${key}`] ?? null : null),
    setItem: (key: string, value: string) => { if (h.current) h.stored[`${h.current}:${key}`] = value },
  },
}))

import { useDraftsStore } from '@/stores/drafts'

const persisted = (account: string) => JSON.parse(h.stored[`${account}:message-drafts`] ?? '{}')

describe('drafts per account', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    h.current = 'account-a'
    h.stored = { 'account-b:message-drafts': JSON.stringify({ 'channel:b': 'b wrote this' }) }
    setActivePinia(createPinia())
  })
  afterEach(() => vi.useRealTimers())

  it('shows the next account its own drafts, not the first one\'s', () => {
    const drafts = useDraftsStore()
    drafts.saveDraft('channel:shared', 'a wrote this')
    vi.advanceTimersByTime(500)

    drafts.reset()
    h.current = 'account-b'
    expect(drafts.getDraft('channel:shared')).toBe('')
    expect(drafts.getDraft('channel:b')).toBe('b wrote this')
  })

  it('reads the next account\'s drafts when its session replaces the first without a reset', () => {
    const drafts = useDraftsStore()
    drafts.saveDraft('channel:shared', 'a wrote this')
    h.current = 'account-b'
    expect(drafts.getDraft('channel:shared')).toBe('')
    vi.advanceTimersByTime(500)
    expect(persisted('account-b')).toEqual({ 'channel:b': 'b wrote this' })
  })

  it('writes a save still waiting for the first account under neither account', () => {
    const drafts = useDraftsStore()
    drafts.saveDraft('channel:shared', 'typed just before sign-out')
    drafts.reset()
    h.current = null
    vi.advanceTimersByTime(500)
    h.current = 'account-b'
    vi.advanceTimersByTime(500)
    expect(persisted('account-b')).toEqual({ 'channel:b': 'b wrote this' })
    expect(persisted('account-a')).toEqual({})
  })

  it('gives the next account nothing saved after the first one signed out', () => {
    const drafts = useDraftsStore()
    drafts.reset()
    h.current = null
    // A composer unmounting after sign-out saves what it held.
    drafts.saveDraft('channel:shared', 'a wrote this')
    vi.advanceTimersByTime(500)
    h.current = 'account-b'
    expect(drafts.getDraft('channel:shared')).toBe('')
    expect(persisted('account-b')).toEqual({ 'channel:b': 'b wrote this' })
  })
})
