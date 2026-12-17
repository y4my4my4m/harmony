/**
 * The share dialog's server and channel pickers: the channels listed are the selected server's
 * whichever channel read answers last, and Add shares only with one of them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import en from '@/locales/en.json'

enableAutoUnmount(afterEach)

const { api, reads } = vi.hoisted(() => ({
  api: {
    getDriveFileUsage: vi.fn(),
    getDriveFileCard: vi.fn(),
    setDriveLinkAccess: vi.fn(),
    resetDriveLink: vi.fn(),
    shareDriveFile: vi.fn(),
    unshareDriveFile: vi.fn(),
  },
  // Channel reads by server, answered by the test.
  reads: new Map<string, (rows: unknown[]) => void>(),
}))

vi.mock('@/services/drive/driveService', () => api)
vi.mock('@/composables/useCopyDriveLink', () => ({ useCopyDriveLink: () => vi.fn() }))
vi.mock('@/utils/discordBridgeSetup', () => ({ resolveHarmonyBaseUrl: () => 'https://harmony.test' }))
vi.mock('@/utils/internalLinks', () => ({ toInternalPath: () => null }))
vi.mock('@/supabase', () => ({
  supabase: {
    from: () => {
      let server = ''
      const chain: any = {
        select: () => chain,
        eq: (_col: string, id: string) => { server = id; return chain },
        order: () => new Promise((resolve) => reads.set(server, (rows) => resolve({ data: rows, error: null }))),
      }
      return chain
    },
  },
}))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ servers: [{ id: 's1', name: 'One' }, { id: 's2', name: 'Two' }] }),
}))
vi.mock('@/composables/useUserSearch', () => ({
  normalizeUserQuery: (q: string) => q.trim(),
  useUserSearch: () => ({ query: ref(''), results: ref([]), searching: ref(false), error: ref(null), clear: vi.fn() }),
}))

const Modal = defineComponent({ name: 'UnifiedModal', setup: (_, { slots }) => () => h('div', slots.default?.()) })
vi.mock('@/components/shared/UnifiedModal.vue', () => ({ default: Modal }))
vi.mock('@/components/DisplayName.vue', () => ({
  default: defineComponent({ name: 'DisplayName', props: ['userId', 'fallback'], setup: (p) => () => h('span', p.fallback) }),
}))

const { default: DriveShareDialog } = await import('../DriveShareDialog.vue')

const FILE = { id: '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b', owner_id: 'o1' }

async function render() {
  const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })
  const wrapper = mount(DriveShareDialog, {
    props: { file: FILE, name: 'harbor.png', linkSharing: true },
    global: { plugins: [i18n], stubs: { Icon: true, Avatar: true, LoadingSpinner: true, ToggleSwitch: true } },
  })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  Object.values(api).forEach((fn) => fn.mockReset())
  reads.clear()
  api.getDriveFileCard.mockResolvedValue({ access: true, via: 'file', id: FILE.id, token: 't', public: false, link_expires_at: null, show_owner: false })
  api.getDriveFileUsage.mockResolvedValue({ messages: [], posts: [], shares: [] })
  api.shareDriveFile.mockResolvedValue(undefined)
})

const channelOptions = (w: Awaited<ReturnType<typeof render>>) =>
  w.get('[data-testid="drive-share-channel"]').findAll('option').map((o) => o.attributes('value'))

describe('DriveShareDialog server switch', () => {
  it('lists the selected server channels when the earlier server answers last', async () => {
    const w = await render()
    await w.get('[data-testid="drive-share-server"]').setValue('s1')
    await w.get('[data-testid="drive-share-server"]').setValue('s2')
    reads.get('s2')!([{ id: 'c2', name: 'two-general', type: 0 }])
    await flushPromises()
    reads.get('s1')!([{ id: 'c1', name: 'one-general', type: 0 }])
    await flushPromises()
    expect(channelOptions(w)).toEqual(['', 'c2'])
  })

  it('shares with a channel of the selected server only', async () => {
    const w = await render()
    await w.get('[data-testid="drive-share-server"]').setValue('s2')
    reads.get('s2')!([{ id: 'c2', name: 'two-general', type: 0 }])
    await flushPromises()
    await w.get('[data-testid="drive-share-channel"]').setValue('c2')
    await w.get('[data-testid="drive-share-add"]').trigger('click')
    await flushPromises()
    expect(api.shareDriveFile).toHaveBeenCalledTimes(1)
    expect(api.shareDriveFile).toHaveBeenCalledWith(FILE.id, 'channel', 'c2')
  })
})
