/**
 * SignupProviders.vue: one row per sign-in provider with a choice of who gets a new account, and a
 * line saying what that choice does under the instance's registration policy.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import en from '@/locales/en.json'
import type { RegistrationPolicy, SignupProvider } from '@/services/SignupProvidersService'

const { load, save } = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn().mockResolvedValue(undefined) }))

vi.mock('vue-toastification', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: { user: { id: 'admin-1' } } }) }))
vi.mock('@/services/SignupProvidersService', () => ({ loadSignupProviders: load, saveSignupProviders: save }))

import SignupProviders from '@/components/admin/SignupProviders.vue'

const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })
const provider = (id: string, name: string, mode: SignupProvider['signup']['mode'] = 'follow', isPublic = true): SignupProvider =>
  ({ id, name, public: isPublic, signup: { mode, domains: mode === 'domains' ? ['school.test'] : [] } })

let wrapper: VueWrapper | null = null
afterEach(() => { wrapper?.unmount(); wrapper = null })

async function mountCard(providers: SignupProvider[], registration: RegistrationPolicy) {
  load.mockResolvedValueOnce({ providers, registration, switchOn: false })
  wrapper = mount(SignupProviders, { global: { plugins: [i18n] }, attachTo: document.body })
  await flushPromises()
  return wrapper
}

const row = (w: VueWrapper, id: string) => w.get(`[data-testid="signup-provider-${id}"]`)
const effect = (w: VueWrapper, id: string) => row(w, id).get('[data-testid="signup-provider-effect"]')

describe('SignupProviders', () => {
  it('labels each provider\'s choice with its name and says what following registration does now', async () => {
    const w = await mountCard([provider('google', 'Google'), provider('github', 'GitHub')], 'invite')
    const select = row(w, 'google').get('select')
    expect(w.get(`label[for="${select.attributes('id')}"]`).text()).toBe('Google')
    expect(select.findAll('option').map((o) => o.text()))
      .toEqual(['Follow registration', 'Anyone with a Google account', 'Verified addresses at chosen domains'])
    expect(effect(w, 'google').text()).toBe('Registration is invite only: signing in with Google creates no new account.')
    expect(select.attributes('aria-describedby')).toBe(effect(w, 'google').attributes('id'))
  })

  it.each([
    ['open', 'Registration is open: anyone with a Google account can create an account here.'],
    ['closed', 'Registration is closed: signing in with Google creates no new account.'],
    [null, 'Signing in with Google creates an account whenever the sign-up page would.'],
  ] as const)('under registration %s, following it reads as the outcome', async (policy, text) => {
    const w = await mountCard([provider('google', 'Google')], policy)
    expect(effect(w, 'google').text()).toBe(text)
  })

  it('warns that anyone with a public provider\'s account gets one, and lists domains for a domain choice', async () => {
    const w = await mountCard([provider('google', 'Google'), provider('custom:school', 'School SSO', 'follow', false)], 'closed')
    await row(w, 'google').get('select').setValue('open')
    expect(effect(w, 'google').text())
      .toBe('Anyone with a Google account can create an account here, even while registration is closed or invite only.')
    expect(effect(w, 'google').classes()).toContain('sp-warn')

    await row(w, 'custom:school').get('select').setValue('open')
    expect(effect(w, 'custom:school').classes()).not.toContain('sp-warn')

    await row(w, 'google').get('select').setValue('domains')
    expect(effect(w, 'google').text()).toBe('')
    expect(row(w, 'google').find('[data-testid="signup-provider-domain-list"]').exists()).toBe(true)
  })

  it('saves the chosen modes', async () => {
    const w = await mountCard([provider('google', 'Google')], 'closed')
    await row(w, 'google').get('select').setValue('open')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(save).toHaveBeenCalledWith([provider('google', 'Google', 'open')], 'admin-1')
  })
})
