// Sign-out resets Drive: the account's files, folders, tree and usage leave, and a read of it that
// answers later writes nothing for the next account.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => {
  const pending: Array<{ what: string; resolve: (value: unknown) => void }> = []
  const later = (what: string) => () => new Promise((resolve) => pending.push({ what, resolve }))
  return { pending, later }
})

vi.mock('@/services/drive/driveService', () => ({
  listDriveFiles: vi.fn(h.later('files')),
  listDriveFolders: vi.fn(h.later('folders')),
  getDriveContextTree: vi.fn(h.later('tree')),
  getDriveUsage: vi.fn(h.later('usage')),
  driveAvailable: vi.fn(async () => true),
}))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: null }) }))
vi.mock('@/services/messageMediaUpload', () => ({ startMessageMediaUpload: vi.fn() }))
vi.mock('@/services/privateMedia', () => ({ messageMediaPath: vi.fn() }))

import { useDriveStore } from '../drive'
import { refreshDriveUsage, resetDriveUsage, useDriveUsage } from '@/composables/useDriveUsage'

const answer = (what: string, value: unknown) => {
  const index = h.pending.findIndex((p) => p.what === what)
  h.pending.splice(index, 1)[0].resolve(value)
}
const entry = (id: string) => ({ file: { id, name: `${id}.txt` }, owner: null })

beforeEach(() => {
  setActivePinia(createPinia())
  h.pending.length = 0
  resetDriveUsage()
})

describe('Drive at sign-out', () => {
  it('writes nothing of reads that answer after the reset', async () => {
    const drive = useDriveStore()
    const refreshing = drive.refreshAll()
    await vi.waitFor(() => expect(h.pending.map((p) => p.what).sort()).toEqual(['files', 'folders', 'tree', 'usage']))
    drive.reset()
    resetDriveUsage()
    answer('files', { entries: [entry('a-private')], total: 1 })
    answer('folders', [{ id: 'a-folder', name: 'A', parent_id: null }])
    answer('tree', { servers: [] })
    answer('usage', { used_bytes: 10, quota_bytes: 100, enabled: true })
    await refreshing
    expect(drive.entries).toEqual([])
    expect(drive.folders).toEqual([])
    expect(drive.tree).toBeNull()
    expect(drive.loading).toBe(false)
    expect(useDriveUsage().usage.value).toBeNull()
  })

  it('reads the next account\'s usage at once after the reset', async () => {
    void refreshDriveUsage(true)
    await vi.waitFor(() => expect(h.pending).toHaveLength(1))
    resetDriveUsage()
    const next = refreshDriveUsage()
    await vi.waitFor(() => expect(h.pending).toHaveLength(2))
    answer('usage', { used_bytes: 1, quota_bytes: 100, enabled: true })
    answer('usage', { used_bytes: 2, quota_bytes: 100, enabled: true })
    await next
    expect(useDriveUsage().usage.value?.used_bytes).toBe(2)
  })
})
