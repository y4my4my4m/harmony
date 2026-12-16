/**
 * A cached remote profile whose parts are not resolved yet resolves its name without this
 * instance's custom emoji: only the emoji its own instance sent.
 */
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import DisplayName from '@/components/DisplayName.vue'

const staff = { id: 'local-staff', name: 'staff', url: 'https://here.test/staff.png' }
const REMOTE = 'aaaaaaaa-0000-4000-8000-0000000000f1'
const LOCAL = 'bbbbbbbb-0000-4000-8000-0000000000f2'

const resolve = vi.hoisted(() => vi.fn())

vi.mock('@/composables/useUserData', async () => {
  const { ref } = await import('vue')
  return {
    useUserData: () => ({
      getUser: (id: string) => ref(id === REMOTE ? { id, isLocal: false, displayNameEmojis: undefined }
        : id === LOCAL ? { id, isLocal: true, displayNameEmojis: undefined } : null),
      getUserDisplayName: () => ref('Alice :staff:'),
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

resolve.mockImplementation((text: string, _pinned?: unknown, options: { customEmoji?: boolean } = {}) =>
  options.customEmoji === false ? undefined : [{ type: 'text', text: text.replace(':staff:', '') }, { type: 'emoji', emoji: staff }])

describe('DisplayName of a remote profile', () => {
  it('draws the shortcode as text, not this instance\'s emoji of that name', () => {
    resolve.mockClear()
    const w = mount(DisplayName, { props: { userId: REMOTE } })
    expect(w.findAll('img.display-name-emoji')).toHaveLength(0)
    expect(w.text()).toBe('Alice :staff:')
    expect(resolve).toHaveBeenCalledWith('Alice :staff:', undefined, { customEmoji: false })
  })

  it('a local profile still draws it', () => {
    resolve.mockClear()
    const w = mount(DisplayName, { props: { userId: LOCAL } })
    expect(w.findAll('img.display-name-emoji')).toHaveLength(1)
  })
})
