import { beforeEach, describe, expect, it, vi } from 'vitest'

// The frequent emoji list is the signed-in account's: sign-out empties it, and the next account
// on this device reads its own, also when the list was read while nobody was signed in.

const storage = vi.hoisted(() => ({ user: null as string | null, items: new Map<string, string>() }))
vi.mock('@/utils/userScopedStorage', () => ({
  userStorage: {
    getCurrentUser: () => storage.user,
    getItem: (key: string) => (storage.user ? storage.items.get(`${storage.user}:${key}`) ?? null : null),
    setItem: (key: string, value: string) => { if (storage.user) storage.items.set(`${storage.user}:${key}`, value) },
  },
}))

import { resetFrequentEmojis, useFrequentEmojis } from '@/composables/useFrequentEmojis'

const list = (...names: string[]) => JSON.stringify(names.map((name, i) => ({ id: `:${name}:`, name, count: 10 - i, lastUsed: i })))
const names = () => useFrequentEmojis().frequentEmojis.value.map((e) => e.name)

beforeEach(() => {
  resetFrequentEmojis()
  storage.items.clear()
  storage.items.set('alice:frequent-emojis', list('alicesecret', 'wave'))
  storage.items.set('bob:frequent-emojis', list('bobcat'))
  storage.user = 'alice'
})

describe('frequent emojis across accounts', () => {
  it('sign-out empties the list and the next account reads its own', () => {
    expect(names()).toEqual(['alicesecret', 'wave'])
    storage.user = null
    resetFrequentEmojis()
    expect(useFrequentEmojis().frequentEmojis.value).toEqual([])
    storage.user = 'bob'
    expect(names()).toEqual(['bobcat'])
  })

  it('a list read with nobody signed in gives way to the next account\'s', () => {
    expect(names()).toEqual(['alicesecret', 'wave'])
    storage.user = null
    resetFrequentEmojis()
    expect(names()).toEqual([])
    storage.user = 'bob'
    expect(names()).toEqual(['bobcat'])
  })

  it('an account with no list starts empty', () => {
    expect(names()).toEqual(['alicesecret', 'wave'])
    storage.items.delete('bob:frequent-emojis')
    storage.user = 'bob'
    expect(names()).toEqual([])
    useFrequentEmojis().recordEmojiUsage({ id: ':bobcat:', name: 'bobcat' })
    expect(JSON.parse(storage.items.get('bob:frequent-emojis')!).map((e: { name: string }) => e.name)).toEqual(['bobcat'])
  })
})
