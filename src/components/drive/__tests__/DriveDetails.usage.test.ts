/**
 * The details panel's "Used in" list is the shown file's: a usage read of the file shown before
 * that answers late is dropped.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import en from '@/locales/en.json'

enableAutoUnmount(afterEach)

const { reads } = vi.hoisted(() => ({ reads: new Map<string, (usage: unknown) => void>() }))

vi.mock('@/services/drive/driveService', () => ({
  driveFileDisplayName: (file: { name: string | null }, fallback: string) => file.name ?? fallback,
  getDriveFileUsage: (id: string) => new Promise((resolve) => reads.set(id, resolve)),
}))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/composables/useCopyDriveLink', () => ({ useCopyDriveLink: () => vi.fn() }))
vi.mock('../DriveFileThumb.vue', () => ({ default: defineComponent({ name: 'DriveFileThumb', render: () => h('span') }) }))
vi.mock('@/components/DisplayName.vue', () => ({ default: defineComponent({ name: 'DisplayName', render: () => h('span') }) }))
vi.mock('../driveFormat', () => ({
  daysUntil: () => 0,
  driveMediaSource: () => undefined,
  driveThumbnail: () => undefined,
  formatBytes: (n: number) => `${n} B`,
}))

const { default: DriveDetails } = await import('../DriveDetails.vue')

const file = (id: string) => ({
  id, owner_id: 'me', bucket: 'user_media', path: `me/${id}`, name: `${id}.pdf`, mime_type: 'application/pdf', kind: 'file',
  size_bytes: 10, sha256: null, folder_id: null, state: 'kept', gone_reason: null, expires_at: null, trashed_at: null,
  created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', link_token: `t-${id}`,
})

const usedIn = (channel: string) => ({
  messages: [{ message_id: `m-${channel}`, channel_id: 'c', server_id: 's', server_name: 'S', channel_name: channel, created_at: '2026-12-01T00:00:00Z' }],
  posts: [],
  shares: [],
})

describe('DriveDetails usage', () => {
  it('lists the shown file uses when the previous file answers last', async () => {
    const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })
    const w = mount(DriveDetails, {
      props: { file: file('a'), owner: null, ownId: 'me' },
      global: { plugins: [i18n], stubs: { Icon: true } },
    })
    await w.setProps({ file: file('b') })
    reads.get('b')!(usedIn('bee'))
    await flushPromises()
    reads.get('a')!(usedIn('ay'))
    await flushPromises()
    const uses = w.findAll('[data-testid="drive-use"]').map((b) => b.text())
    expect(uses).toHaveLength(1)
    expect(uses[0]).toContain('#bee')
  })
})
