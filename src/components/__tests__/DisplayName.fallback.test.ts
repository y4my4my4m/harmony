/**
 * A name given only as fallback text (a bridged, webhook, remote or bot author) draws none of this
 * instance's custom emoji: its shortcodes may name the emoji of the instance that wrote it. A cached
 * profile's name still resolves them, with the profile's own emoji first.
 */
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import DisplayName from '@/components/DisplayName.vue'

const verified = { id: 'local-verified', name: 'verified', url: 'https://here.test/verified.png' }
const PERSON = 'aaaaaaaa-0000-4000-8000-0000000000a1'

const resolve = vi.hoisted(() => vi.fn())

vi.mock('@/composables/useUserData', async () => {
  const { ref } = await import('vue')
  return {
    useUserData: () => ({
      getUser: (id: string) => ref(id === PERSON ? { id, displayNameEmojis: [] } : null),
      getUserDisplayName: () => ref('Alice :verified:'),
      getUserDisplayNameParts: () => ref(undefined),
      fetchUserProfile: vi.fn(async () => undefined),
    }),
  }
})
vi.mock('@/services/unifiedEmojiService', async () => {
  const { ref } = await import('vue')
  return {
    useUnifiedEmoji: () => ({
      resolveEmoji: (s: string) => ({ display: { type: 'text', content: s } }),
      isNativePack: ref(true),
      isLoaded: ref(true),
    }),
  }
})
vi.mock('@/services/userDataService', () => ({ userDataService: { resolveDisplayNameParts: resolve } }))
vi.mock('@/utils/emojiUtils', () => ({ getEmojiUrl: (url: string) => url }))
vi.mock('@/composables/useNameColor', () => ({ useNameColor: () => ({ nameColor: () => '#fff' }) }))

// As the resolver: this instance's emoji only when custom emoji are read.
resolve.mockImplementation((text: string, _pinned?: unknown, options: { customEmoji?: boolean } = {}) =>
  options.customEmoji === false ? undefined : [{ type: 'text', text: text.replace(':verified:', '') }, { type: 'emoji', emoji: verified }])

describe('DisplayName fallback text', () => {
  it('draws a remote name\'s shortcode as text, not this instance\'s emoji of that name', () => {
    resolve.mockClear()
    const w = mount(DisplayName, { props: { fallback: 'Alice :verified:' } })
    expect(w.findAll('img.display-name-emoji')).toHaveLength(0)
    expect(w.text()).toBe('Alice :verified:')
    expect(resolve).toHaveBeenCalledWith('Alice :verified:', undefined, { customEmoji: false })
  })

  it('keeps the fallback of an id without a profile as text', () => {
    resolve.mockClear()
    const w = mount(DisplayName, { props: { userId: 'bbbbbbbb-0000-4000-8000-0000000000b9', fallback: 'Alice :verified:' } })
    expect(w.findAll('img.display-name-emoji')).toHaveLength(0)
    expect(resolve).not.toHaveBeenCalledWith('Alice :verified:')
  })

  it('resolves a cached profile\'s name with its own emoji first', () => {
    resolve.mockClear()
    const w = mount(DisplayName, { props: { userId: PERSON } })
    expect(w.findAll('img.display-name-emoji')).toHaveLength(1)
    expect(resolve).toHaveBeenCalledWith('Alice :verified:', [])
  })
})
