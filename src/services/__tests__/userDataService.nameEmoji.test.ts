import { beforeEach, describe, expect, it, vi } from 'vitest'

// resolveDisplayNameParts with customEmoji false: a name of unknown origin draws the unified pack's
// emoji and none of this instance's custom emoji, and looks no token up.

const resolver = vi.hoisted(() => ({
  ensure: vi.fn(async () => 0),
}))

vi.mock('@/services/emojiShortcodeResolver', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/emojiShortcodeResolver')>()
  return {
    ...original,
    findCustomEmojiInCache: (token: string) =>
      token === 'verified' ? { id: 'local-verified', name: 'verified', url: 'https://here.test/verified.png' } : null,
    getDbCachedEmoji: () => null,
    isDbMissCached: () => false,
    ensureCustomEmojisResolved: resolver.ensure,
    resolveUnifiedEmojiDisplay: (name: string) =>
      name === 'fire' ? { id: 'fire', name: 'fire', url: 'https://twemoji.test/1f525.svg' } : null,
  }
})
vi.mock('@/supabase', () => ({
  SUPABASE_URL: 'http://db.test',
  SUPABASE_ANON_KEY: 'anon',
  supabase: {
    from: () => ({}),
    rpc: vi.fn(),
    channel: () => ({ on: () => ({}), subscribe: () => ({}) }),
    removeChannel: vi.fn(async () => 'ok'),
    auth: {
      getSession: async () => ({ data: { session: null } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
  },
}))
vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { on: () => () => {} } }))
vi.mock('@/services/ActivityTracker', () => ({
  activityTracker: Object.assign(new EventTarget(), { startTracking: () => {}, stopTracking: () => {} }),
}))
vi.mock('@/services/unifiedEmojiService', () => ({ loadEmojiData: vi.fn(), isLoaded: { value: true } }))
vi.mock('@/utils/clientDeviceId', () => ({ getClientDeviceId: () => 'tab-1' }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { userDataService } from '@/services/userDataService'

type Parts = ReturnType<typeof userDataService.resolveDisplayNameParts>
const spell = (parts: Parts) => (parts ?? []).map((p) => (p.type === 'text' ? p.text : `[${p.emoji.name}]`)).join('')
const emojiUrls = (parts: Parts) => (parts ?? []).flatMap((p) => (p.type === 'emoji' ? [p.emoji.url] : []))

beforeEach(() => {
  resolver.ensure.mockClear()
})

describe('display name emoji of a name of unknown origin', () => {
  it('draws no custom emoji of this instance and looks no token up', () => {
    const parts = userDataService.resolveDisplayNameParts('Alice :verified: :fire: :unseen:', undefined, { customEmoji: false })
    expect(spell(parts)).toBe('Alice :verified: [fire] :unseen:')
    expect(emojiUrls(parts)).toEqual(['https://twemoji.test/1f525.svg'])
    expect(resolver.ensure).not.toHaveBeenCalled()
  })

  it('names of a cached profile still draw this instance\'s emoji and look unseen tokens up', () => {
    const parts = userDataService.resolveDisplayNameParts('Alice :verified: :unseen:')
    expect(spell(parts)).toBe('Alice [verified] :unseen:')
    expect(emojiUrls(parts)).toEqual(['https://here.test/verified.png'])
    expect(resolver.ensure).toHaveBeenCalledWith(['unseen'])
  })
})
