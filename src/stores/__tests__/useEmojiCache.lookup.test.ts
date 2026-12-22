/**
 * getEmojiById counts its lookups without writing reactive state: renders that look the same emoji
 * up do not re-run each other ("Maximum recursive updates exceeded in component <ForumEmoji>").
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { computed, effectScope, nextTick, watchEffect } from 'vue'

vi.mock('@/supabase', () => ({ supabase: {} }))
vi.mock('@/services/emojiIndexedDBCache', () => ({
  getAllCachedServerEmojis: async () => [],
  setCachedServerEmojis: () => {},
  removeCachedServerEmojis: () => {},
}))

import { useEmojiCacheStore } from '@/stores/useEmojiCache'

const emoji = { id: 'e1', name: 'wave', url: 'https://x/1.png', server_id: 's1', scope: 'server' } as any

beforeEach(() => setActivePinia(createPinia()))

describe('getEmojiById', () => {
  it('two readers of one emoji and one of an unknown id run once each', async () => {
    const store = useEmojiCacheStore()
    store.reset()
    store.updateServerCache('s1', [emoji])
    const runs = [0, 0, 0]
    const scope = effectScope()
    scope.run(() => ['e1', 'e1', 'absent'].forEach((id, i) => {
      const found = computed(() => store.getEmojiById(id))
      watchEffect(() => { void found.value; runs[i]++ })
    }))
    for (let i = 0; i < 5; i++) await nextTick()
    expect(runs).toEqual([1, 1, 1])
    expect(store.getEmojiAnalytics()).toMatchObject({
      mostUsedEmojis: [{ name: 'wave', usage: 2 }],
      cachePerformance: { totalRequests: 3 },
    })
    scope.stop()
  })

  it('a reader follows an emoji that loads later', async () => {
    const store = useEmojiCacheStore()
    const scope = effectScope()
    const found = scope.run(() => computed(() => store.getEmojiById('e1')?.name ?? null))!
    expect(found.value).toBeNull()
    store.updateServerCache('s1', [emoji])
    await nextTick()
    expect(found.value).toBe('wave')
    scope.stop()
  })
})
