/**
 * A Drive file owner's name: drive_owner_json sends the emoji of the name and is_local. A remote
 * owner's shortcodes draw only those, never this instance's custom emoji; an owner from an
 * instance before 1.9.10 (no is_local) reads as local.
 */
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import DriveOwnerName from '../DriveOwnerName.vue'
import type { DriveCardOwner } from '@/services/drive/driveService'

const { resolveDisplayNameParts } = vi.hoisted(() => ({ resolveDisplayNameParts: vi.fn(() => undefined) }))
vi.mock('@/services/userDataService', () => ({ userDataService: { resolveDisplayNameParts } }))

const OWNER: DriveCardOwner = {
  id: '11111111-0000-0000-0000-000000000001', username: 'alice', display_name: 'Alice :staff: :wave:',
  avatar_url: null, domain: 'remote.test', emojis: [{ name: 'wave', url: 'https://remote.test/wave.png' }],
}
const PINNED = [{ id: 'wave', name: 'wave', url: 'https://remote.test/wave.png' }]

const render = (owner: DriveCardOwner) =>
  mount(DriveOwnerName, { props: { owner }, global: { stubs: { DisplayName: true } } })

describe('DriveOwnerName', () => {
  it('resolves a remote owner\'s name without this instance\'s custom emoji', () => {
    resolveDisplayNameParts.mockClear()
    render({ ...OWNER, is_local: false })
    expect(resolveDisplayNameParts).toHaveBeenCalledWith('Alice :staff: :wave:', PINNED, { customEmoji: false })
  })

  it('a local owner\'s, or one without is_local, as before', () => {
    resolveDisplayNameParts.mockClear()
    render({ ...OWNER, is_local: true })
    render(OWNER)
    expect(resolveDisplayNameParts.mock.calls).toEqual([['Alice :staff: :wave:', PINNED], ['Alice :staff: :wave:', PINNED]])
  })
})
