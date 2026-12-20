/**
 * UserManagement.vue: the list is the selected filter's; a read of a filter left behind that
 * answers last is dropped.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import en from '@/locales/en.json'

const moderateUser = vi.fn(async () => {})
const getAdminInstanceStats = vi.fn()
const getUsers = vi.fn()

vi.mock('@/services/AdminService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/AdminService')>()
  return {
    ...actual,
    adminService: {
      getAdminInstanceStats: (...args: unknown[]) => getAdminInstanceStats(...args),
      getUsers: (...args: unknown[]) => getUsers(...args),
      moderateUser: (...args: unknown[]) => moderateUser(...args),
    },
  }
})
const routeState = vi.hoisted(() => ({ query: {} as Record<string, string | undefined>, replace: [] as unknown[] }))
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(async (to: unknown) => { routeState.replace.push(to) }) }),
  useRoute: () => routeState,
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: { user: { id: 'admin-auth' } } }) }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profile: { id: 'admin', is_admin: true } }) }))
vi.mock('@/services/instanceCapabilities', () => ({ hasCapability: () => false }))
vi.mock('@/services/userDataService', () => ({ userDataService: { ensureUsersLoaded: vi.fn(async () => {}) } }))
vi.mock('@/composables/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true), prompt: vi.fn(async () => 'spam') }),
}))

async function stub(name: string) {
  const { defineComponent, h } = await import('vue')
  return { default: defineComponent({ name, render: () => h('span') }) }
}
vi.mock('@/components/common/Icon.vue', () => stub('Icon'))
vi.mock('@/components/common/Avatar.vue', () => stub('Avatar'))
vi.mock('@/components/DisplayName.vue', () => stub('DisplayName'))
vi.mock('../CopyIdButton.vue', () => stub('CopyIdButton'))
vi.mock('../UploadLimitDialog.vue', () => stub('UploadLimitDialog'))

import UserManagement from '../UserManagement.vue'

enableAutoUnmount(afterEach)

const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })

const SNAPSHOT = {
  computed_at: '2026-11-24T07:00:00+00:00', age_seconds: 30, refreshing_elsewhere: false, approximate: [],
  users_total: 100, users_local: 40, users_federated: 60, users_suspended: 3, users_new_24h: 2,
}
const MEMBER = {
  id: 'p1', username: 'spammer', display_name: 'Spammer', created_at: '2026-11-20T00:00:00Z', is_local: true,
  is_admin: false, is_moderator: false, is_suspended: false, force_sensitive: false, is_silenced: false,
  postCount: 0, serverCount: 0, handle: '@spammer',
}

beforeEach(() => {
  getAdminInstanceStats.mockReset()
  getAdminInstanceStats.mockImplementation(async () => null)
  getUsers.mockReset()
  routeState.query = {}
  routeState.replace = []
})

describe('UserManagement filter switch', () => {
  it('lists the selected filter when a filter left behind answers last', async () => {
    const reads = new Map<string, (value: unknown) => void>()
    getUsers.mockImplementation((_limit: number, _offset: number, opts: { filter: string }) =>
      new Promise((resolve) => reads.set(opts.filter, resolve)))
    const w = mount(UserManagement, { global: { plugins: [i18n] } })
    await flushPromises()
    reads.get('all')!({ users: [{ ...MEMBER, id: 'a1', username: 'everyone', handle: '@everyone' }], total: 1 })
    await flushPromises()

    await w.find('[data-testid="user-filter-federated"]').trigger('click')
    await w.find('[data-testid="user-filter-local"]').trigger('click')
    await flushPromises()
    reads.get('local')!({ users: [{ ...MEMBER, id: 'l1', username: 'localone', handle: '@localone' }], total: 1 })
    await flushPromises()
    reads.get('federated')!({ users: [{ ...MEMBER, id: 'f1', username: 'farone', handle: '@farone@far.example', is_local: false }], total: 1 })
    await flushPromises()

    const rows = w.findAll('.user-item')
    expect(rows).toHaveLength(1)
    expect(rows[0].text()).toContain('localone')
  })
})
