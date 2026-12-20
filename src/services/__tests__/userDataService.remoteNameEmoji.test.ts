import { beforeEach, describe, expect, it, vi } from 'vitest'

// A remote profile's display name draws the emoji its own instance sent
// (federation_metadata.display_name_emojis) and never this instance's custom emoji of the same
// shortcode. A local profile's name draws this instance's.

const ALICE = 'aaaaaaaa-0000-4000-8000-00000000f121'
const BOB = 'bbbbbbbb-0000-4000-8000-00000000f122'
const CAROL = 'cccccccc-0000-4000-8000-00000000f123'

const rows = vi.hoisted(() => ({
  profiles: [] as any[],
  metadata: [] as Array<{ id: string; federation_metadata: unknown }>,
}))
const resolver = vi.hoisted(() => ({ ensure: vi.fn(async () => 0) }))

vi.mock('@/services/emojiShortcodeResolver', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/emojiShortcodeResolver')>()
  return {
    ...original,
    findCustomEmojiInCache: (token: string) =>
      token === 'staff' ? { id: 'local-staff', name: 'staff', url: 'https://here.test/staff.png' } : null,
    getDbCachedEmoji: () => null,
    isDbMissCached: () => false,
    ensureCustomEmojisResolved: resolver.ensure,
    resolveUnifiedEmojiDisplay: () => null,
  }
})
vi.mock('@/supabase', () => {
  const query = (columns: string, ids: string[]) => {
    const source = columns.includes('federation_metadata') && !columns.includes('username') ? rows.metadata : rows.profiles
    return Promise.resolve({ data: source.filter((r) => ids.includes(r.id)), error: null })
  }
  return {
    SUPABASE_URL: 'http://db.test',
    SUPABASE_ANON_KEY: 'anon',
    supabase: {
      from: () => ({ select: (columns: string) => ({ in: (_c: string, ids: string[]) => query(columns, ids) }) }),
      rpc: vi.fn(async () => ({ data: [], error: null })),
      channel: () => ({ on: () => ({}), subscribe: () => ({}) }),
      removeChannel: vi.fn(async () => 'ok'),
      auth: {
        getSession: async () => ({ data: { session: null } }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      },
    },
  }
})
vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { on: () => () => {} } }))
vi.mock('@/services/ActivityTracker', () => ({
  activityTracker: Object.assign(new EventTarget(), { startTracking: () => {}, stopTracking: () => {} }),
}))
vi.mock('@/services/unifiedEmojiService', () => ({ loadEmojiData: vi.fn(), isLoaded: { value: true } }))
vi.mock('@/utils/clientDeviceId', () => ({ getClientDeviceId: () => 'tab-1' }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { userDataService } from '@/services/userDataService'
import type { DirectoryMember } from '@/services/memberDirectoryService'

const spell = (id: string) =>
  (userDataService.getUser(id)?.displayNameParts ?? [{ type: 'text' as const, text: userDataService.getUser(id)?.displayName ?? '' }])
    .map((p) => (p.type === 'text' ? p.text : `[${p.emoji.url}]`)).join('')

const member = (id: string, display_name: string, is_local: boolean, domain: string | null): DirectoryMember =>
  ({ id, username: display_name.split(' ')[0].toLowerCase(), display_name, is_local, domain, online: false, presence_status: 0, is_mobile: false } as DirectoryMember)

beforeEach(async () => {
  await userDataService.cleanup()
  resolver.ensure.mockClear()
  rows.profiles = [
    { id: ALICE, username: 'alice', display_name: 'Alice :staff:', is_local: false, domain: 'remote.test' },
    { id: BOB, username: 'bob', display_name: 'Bob :staff:', is_local: true, domain: null },
    { id: CAROL, username: 'carol', display_name: 'Carol :staff:', is_local: false, domain: 'remote.test' },
  ]
  rows.metadata = [
    { id: CAROL, federation_metadata: { display_name_emojis: [{ name: 'staff', url: 'https://remote.test/staff.png' }] } },
  ]
})

describe('custom emoji in display names', () => {
  it('a member list draws a remote name\'s shortcode as text, its own instance\'s emoji, and a local name\'s', async () => {
    await userDataService.primeMembers([
      member(ALICE, 'Alice :staff:', false, 'remote.test'),
      member(BOB, 'Bob :staff:', true, null),
      member(CAROL, 'Carol :staff:', false, 'remote.test'),
    ])
    expect(spell(ALICE)).toBe('Alice :staff:')
    expect(spell(CAROL)).toBe('Carol [https://remote.test/staff.png]')
    expect(spell(BOB)).toBe('Bob [https://here.test/staff.png]')
    expect(resolver.ensure).not.toHaveBeenCalledWith(expect.arrayContaining(['staff']))
  })

  it('a message author loaded by id likewise', async () => {
    await userDataService.fetchUserProfile(ALICE)
    await userDataService.fetchUserProfile(BOB)
    expect(spell(ALICE)).toBe('Alice :staff:')
    expect(spell(BOB)).toBe('Bob [https://here.test/staff.png]')
  })

  it('and after the emoji cache changes', async () => {
    await userDataService.fetchUserProfile(ALICE)
    userDataService.reResolveAllDisplayNames()
    expect(spell(ALICE)).toBe('Alice :staff:')
  })
})
