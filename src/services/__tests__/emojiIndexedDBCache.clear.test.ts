import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vitest'

// Sign-out drops every server's emoji row from the device's cache; the unicode data stays.

vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import {
  clearCachedServerEmojis,
  getAllCachedServerEmojis,
  getCachedStaticEmojiData,
  setCachedServerEmojis,
  setCachedStaticEmojiData,
} from '@/services/emojiIndexedDBCache'

const row = (serverId: string) => ({
  serverId, serverName: serverId, allowCrossServer: true, emojis: [{ id: `${serverId}-e`, name: 'secret' }], lastFetched: Date.now(),
})

describe('emoji IndexedDB cache at sign-out', () => {
  it('drops every server row and keeps the static data', async () => {
    await setCachedServerEmojis(row('private-a'))
    await setCachedServerEmojis(row('public-b'))
    await setCachedStaticEmojiData('unicode', { a: 1 }, 'v1')
    expect((await getAllCachedServerEmojis()).map((r) => r.serverId).sort()).toEqual(['private-a', 'public-b'])

    await clearCachedServerEmojis()
    expect(await getAllCachedServerEmojis()).toEqual([])
    expect(await getCachedStaticEmojiData('unicode', 'v1')).toEqual({ a: 1 })
  })
})
