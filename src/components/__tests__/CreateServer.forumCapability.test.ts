/**
 * Create Server from a template holding a forum: an instance without 'forum-channels' (before
 * 1.9.10) takes channel types 0 and 1 only, so the file is refused before anything is sent.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const store = vi.hoisted(() => ({
  createServer: vi.fn(),
  createServerFromTemplate: vi.fn(),
}))
const capabilities = vi.hoisted(() => ({ forums: false }))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string, arg?: unknown) => (typeof arg === 'number' ? `${key}:${arg}` : key) }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn() }) }))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => store }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: { user: { id: 'user-1' } } }) }))
vi.mock('@/stores/usePublicServers', () => ({ usePublicServersStore: () => ({ markStale: vi.fn() }) }))
vi.mock('@/composables/useOpenServer', () => ({ useOpenServer: () => vi.fn(async () => {}) }))
vi.mock('@/composables/useImageCrop', () => ({ useImageCrop: () => ({ cropImage: vi.fn() }) }))
vi.mock('@/services/instanceCapabilities', () => ({
  hasCapability: (name: string) => name !== 'forum-channels' || capabilities.forums,
}))

import CreateServer from '../CreateServer.vue'

const TEMPLATE = {
  format: 'harmony.server-template',
  version: 1,
  server: { name: 'Help Desk' },
  roles: [{ ref: 'r1', name: 'everyone', position: 0, permissions: '462850', is_default: true }],
  channels: [
    { ref: 'ch1', name: 'welcome', type: 0 },
    { ref: 'ch2', name: 'help', type: 15, forum: { sort: 'activity', tags: [{ name: 'question' }] } },
  ],
}

const global = {
  mocks: { $t: (key: string) => key },
  stubs: { Icon: true, ServerCategoryPicker: true },
}

function pick(wrapper: ReturnType<typeof mount>, contents: string) {
  const input = wrapper.get<HTMLInputElement>('[data-testid="create-server-template-input"]').element
  const file = new File([contents], 'help.harmony-template.json', { type: 'application/json' })
  Object.defineProperty(input, 'files', { value: [file], configurable: true })
  input.dispatchEvent(new Event('change'))
}

beforeEach(() => {
  store.createServer.mockReset()
  store.createServerFromTemplate.mockReset()
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('Create Server from a template with a forum', () => {
  it('refuses the file where the instance has no forums, and sends nothing', async () => {
    capabilities.forums = false
    const wrapper = mount(CreateServer, { global, attachTo: document.body })
    pick(wrapper, JSON.stringify(TEMPLATE))
    await flushPromises()

    expect(wrapper.get('.template-error').text()).toBe('serverTemplate.errors.forumsUnsupported')
    expect(wrapper.find('[data-testid="create-server-template-summary"]').exists()).toBe(false)
    await wrapper.get('[data-testid="create-server-name-input"]').setValue('Help Desk')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(store.createServerFromTemplate).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('takes it where the instance has forums', async () => {
    capabilities.forums = true
    const wrapper = mount(CreateServer, { global, attachTo: document.body })
    pick(wrapper, JSON.stringify(TEMPLATE))
    await flushPromises()

    expect(wrapper.find('.template-error').exists()).toBe(false)
    expect(wrapper.get('[data-testid="create-server-template-summary"]').text()).toContain('serverTemplate.channels:2')
    wrapper.unmount()
  })
})
