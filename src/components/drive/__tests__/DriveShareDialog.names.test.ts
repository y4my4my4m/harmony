/**
 * The list of who a file is shared with: a person is drawn by DisplayName from their profile id,
 * a server or a channel by its name as text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import en from '@/locales/en.json'

enableAutoUnmount(afterEach)

const api = vi.hoisted(() => ({
  getDriveFileUsage: vi.fn(),
  getDriveFileCard: vi.fn(),
  setDriveLinkAccess: vi.fn(),
  resetDriveLink: vi.fn(),
  shareDriveFile: vi.fn(),
  unshareDriveFile: vi.fn(),
}))

vi.mock('@/services/drive/driveService', () => api)
vi.mock('@/composables/useCopyDriveLink', () => ({ useCopyDriveLink: () => vi.fn(async () => true) }))
vi.mock('@/utils/discordBridgeSetup', () => ({ resolveHarmonyBaseUrl: () => 'https://harmony.test' }))
vi.mock('@/utils/internalLinks', () => ({ toInternalPath: () => null }))
vi.mock('@/supabase', () => ({ supabase: {} }))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => ({ servers: [] }) }))
vi.mock('@/composables/useUserSearch', () => ({
  normalizeUserQuery: (q: string) => q.trim(),
  useUserSearch: () => ({ query: ref(''), results: ref([]), searching: ref(false), error: ref(null), clear: vi.fn() }),
}))
vi.mock('@/components/shared/UnifiedModal.vue', () => ({
  default: defineComponent({ name: 'UnifiedModal', setup: (_, { slots }) => () => h('div', slots.default?.()) }),
}))
vi.mock('../DriveConfirmDialog.vue', () => ({ default: defineComponent({ name: 'DriveConfirmDialog', render: () => h('div') }) }))
vi.mock('@/components/DisplayName.vue', () => ({
  default: defineComponent({
    name: 'DisplayName',
    props: ['userId', 'fallback'],
    setup: (p) => () => h('span', { class: 'display-name', 'data-user-id': p.userId }, p.fallback),
  }),
}))

const { default: DriveShareDialog } = await import('../DriveShareDialog.vue')

const FILE = { id: '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b', owner_id: 'o1' }
const PERSON = 'aaaaaaaa-0000-4000-8000-000000000001'
const share = (id: string, scope: string, target_id: string, target_name: string | null) =>
  ({ id, scope, target_id, target_name, token: null, expires_at: null, created_at: '2026-12-01T00:00:00.000Z' })

async function render(shares: unknown[]) {
  api.getDriveFileCard.mockResolvedValue({ access: true, via: 'file', id: FILE.id, token: 't', public: false, link_expires_at: null, show_owner: false })
  api.getDriveFileUsage.mockResolvedValue({ messages: [], posts: [], shares })
  const wrapper = mount(DriveShareDialog, {
    props: { file: FILE, name: 'harbor.png', linkSharing: true },
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })],
      stubs: { Icon: true, Avatar: true, LoadingSpinner: true },
    },
  })
  await flushPromises()
  return wrapper.findAll('[data-testid="drive-share-list"] .drive-share__item-name')
}

beforeEach(() => {
  Object.values(api).forEach((fn) => fn.mockReset())
})

describe('DriveShareDialog share list names', () => {
  it('draws a person through DisplayName, by profile id with the stored name as fallback', async () => {
    const [name] = await render([share('s1', 'user', PERSON, 'Ana :fire:')])
    const drawn = name.get('.display-name')
    expect(drawn.attributes('data-user-id')).toBe(PERSON)
    expect(drawn.text()).toBe('Ana :fire:')
  })

  it('falls back to the id of a person whose name was not stored', async () => {
    const [name] = await render([share('s1', 'user', PERSON, null)])
    expect(name.get('.display-name').text()).toBe(PERSON)
  })

  it('writes a server and a channel as text', async () => {
    const names = await render([share('s2', 'server', 'srv-1', 'Harbor'), share('s3', 'channel', 'chan-1', 'general')])
    expect(names.map((n) => n.text())).toEqual(['Harbor', 'general'])
    expect(names.every((n) => !n.find('.display-name').exists())).toBe(true)
  })
})
