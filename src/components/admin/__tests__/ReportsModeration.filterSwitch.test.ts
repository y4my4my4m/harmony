// The reports list is the selected filter's: a read of a filter left behind that answers last is
// dropped.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-router')>()),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }))
vi.mock('@/stores/useNotification', () => ({ useNotificationStore: () => ({ preferences: null, updatePreferences: vi.fn() }) }))
vi.mock('@/services/AuthContextService', () => ({ authContextService: { getCurrentProfileId: async () => 'me' } }))
vi.mock('@/services/userDataService', () => ({ userDataService: { ensureUsersLoaded: vi.fn(async () => {}) } }))
vi.mock('@/services/AdminService', () => ({ adminService: {} }))
vi.mock('@/composables/useConfirmDialog', () => ({ useConfirmDialog: () => ({ confirm: vi.fn(), prompt: vi.fn() }) }))

const { reads } = vi.hoisted(() => ({ reads: new Map<string, (value: unknown) => void>() }))
vi.mock('@/services/ReportService', () => ({
  reportService: {
    getReports: vi.fn(({ status }: { status: string | null }) =>
      new Promise((resolve) => reads.set(status ?? 'all', resolve))),
    getPendingReportsCount: vi.fn(async () => 0),
  },
}))

import ReportsModeration from '../ReportsModeration.vue'

enableAutoUnmount(afterEach)

const report = (id: string, status: string) => ({
  id, report_type: 'user', category: 'spam', reason: `reason ${id}`, status, source: 'local',
  reporter_id: 'u1', reporter_username: 'ann', reported_user_id: 'u2', reported_user_username: 'troll',
  reported_user_is_local: true, reported_user_domain: null, created_at: '2026-10-22T00:00:00Z', open_reports_on_target: 1,
  content_snapshot: null,
})

describe('ReportsModeration filter switch', () => {
  it('lists the selected filter when a filter left behind answers last', async () => {
    const w = mount(ReportsModeration, {
      global: { stubs: { Icon: true, EmptyState: true, Avatar: true, DisplayName: true }, mocks: { $t: (k: string) => k } },
    })
    await flushPromises()
    reads.get('pending')?.({ reports: [report('p1', 'pending')], total: 1 })
    await flushPromises()

    const filters = w.findAll('.report-filters .filter-btn')
    await filters.find((b) => b.text() === 'admin.reports.filters.resolved')!.trigger('click')
    await filters.find((b) => b.text() === 'admin.reports.filters.dismissed')!.trigger('click')
    reads.get('dismissed')!({ reports: [report('d1', 'dismissed')], total: 1 })
    await flushPromises()
    reads.get('resolved')!({ reports: [report('r1', 'resolved')], total: 1 })
    await flushPromises()

    const items = w.findAll('.report-item')
    expect(items).toHaveLength(1)
    expect(items[0].text()).toContain('dismissed')
    expect(items[0].text()).not.toContain('resolved')
  })
})
