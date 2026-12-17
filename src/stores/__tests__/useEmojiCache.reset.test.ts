/**
 * reset() at sign-out leaves nothing of the account's emoji: the next account's picker and
 * autocomplete hold only its own servers' groups, and loads begun for the first account (in
 * flight, or queued on a timer) write nothing once they answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => ({
  emojis: [
    { id: 'e1', name: 'annsecret', url: 'https://x/1.png', server_id: 'private-a', scope: 'server' },
    { id: 'e2', name: 'benwave', url: 'https://x/2.png', server_id: 'server-b', scope: 'server' },
    { id: 'e3', name: 'annlater', url: 'https://x/3.png', server_id: 'later-a', scope: 'server' },
    { id: 'e4', name: 'annmine', url: 'https://x/4.png', server_id: null, scope: 'user', uploader: 'profile-a' },
  ],
  hold: false,
  held: [] as Array<() => void>,
}))

vi.mock('@/supabase', () => {
  const query = (table: string) => {
    let ids: string[] = []
    let scope: string | null = null
    let uploader: string | null = null
    const builder: any = {
      select: () => builder,
      in: (_col: string, v: string[]) => { ids = v; return builder },
      eq: (col: string, v: string) => {
        if (col === 'scope') scope = v
        if (col === 'uploader') uploader = v
        return builder
      },
      is: () => builder,
      order: () => builder,
      then: (resolve: (r: any) => void) => {
        const answer = () => {
          const data = table === 'emojis'
            ? h.emojis.filter(e => (scope ? e.scope === scope && (!uploader || e.uploader === uploader) : ids.includes(e.server_id ?? '')))
            : ids.map(id => ({ id, name: id, icon: null, allow_cross_server_emojis: true }))
          resolve({ data, error: null })
        }
        if (h.hold) h.held.push(answer)
        else answer()
      },
    }
    return builder
  }
  return { supabase: { from: query, rpc: async () => ({ data: [], error: null }) } }
})

vi.mock('@/services/emojiIndexedDBCache', () => ({
  getAllCachedServerEmojis: async () => [],
  setCachedServerEmojis: () => {},
  removeCachedServerEmojis: () => {},
}))

import { PERSONAL_EMOJI_GROUPS, useEmojiCacheStore } from '@/stores/useEmojiCache'

const groups = () => Object.keys(useEmojiCacheStore().resolvedEmojis).sort()
const release = () => { h.hold = false; h.held.splice(0).forEach(answer => answer()) }

describe('useEmojiCache reset at sign-out', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    h.hold = false
    h.held = []
    setActivePinia(createPinia())
  })
  afterEach(() => vi.useRealTimers())

  it('leaves the next account only its own servers\' groups', async () => {
    const store = useEmojiCacheStore()
    await store.initializeSelective(['private-a'], [])
    expect(groups()).toEqual(['private-a'])

    store.reset()
    await store.initializeSelective(['server-b'], [])
    expect(groups()).toEqual(['server-b'])
    expect(store.searchEmojisByName('ann')).toEqual([])
    expect(store.getEmojiById('e1')).toBeNull()
  })

  it('drops a server load of the first account that answers after the reset', async () => {
    const store = useEmojiCacheStore()
    h.hold = true
    const load = store.loadEmojisForServers(['private-a'])
    store.reset()
    release()
    await load
    expect(groups()).toEqual([])

    await store.loadEmojisForServers(['server-b'])
    expect(groups()).toEqual(['server-b'])
  })

  it('loads nothing queued for the first account\'s background servers', async () => {
    const store = useEmojiCacheStore()
    await store.initializeSelective(['private-a'], ['later-a'])
    store.reset()
    await vi.advanceTimersByTimeAsync(3000)
    expect(groups()).toEqual([])
  })

  it('drops the first account\'s personal emoji that answer after the reset', async () => {
    const store = useEmojiCacheStore()
    h.hold = true
    const load = store.loadPersonalEmojis('profile-a')
    store.reset()
    release()
    await load
    expect(groups()).not.toContain(PERSONAL_EMOJI_GROUPS.user)
    expect(groups()).toEqual([])
  })
})
