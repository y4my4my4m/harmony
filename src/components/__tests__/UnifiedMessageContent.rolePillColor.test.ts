/**
 * A role pill's background is its colour at 0x1a alpha for #rgb, #rrggbb and #rrggbbaa alike; a
 * non-hex colour draws the default role grey.
 */
import { describe, it, expect, vi } from 'vitest'
import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key, locale: { value: 'en' } }),
}))

async function render(content: unknown[]) {
  setActivePinia(createPinia())
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } })
  const { default: UnifiedMessageContent } = await import('@/components/UnifiedMessageContent.vue')
  const wrapper = shallowMount(UnifiedMessageContent, {
    props: { content, messageId: 'm1', editableContent: '' },
    global: { mocks: { $t: (key: string) => key } },
  })
  await flushPromises()
  return wrapper
}

const pill = (roleName: string, roleColor: string | null) =>
  ({ type: 'role_mention', roleId: `00000000-0000-4000-8000-00000000${roleName.padStart(4, '0').slice(-4)}`, roleName, roleColor })

describe('UnifiedMessageContent role pill colour', () => {
  it('draws the background at alpha 0x1a for every hex form and the grey for a non-hex colour', async () => {
    const w = await render([
      pill('a1', '#abc'),
      { type: 'text', text: ' ' },
      pill('b2', '#336699'),
      { type: 'text', text: ' ' },
      pill('c3', '#11223344'),
      { type: 'text', text: ' ' },
      pill('d4', 'url(https://evil.example/p) /*'),
    ])
    const styles = w.findAll('.role-mention').map((p) => {
      const style = (p.element as HTMLElement).style
      return [style.color, style.backgroundColor]
    })
    expect(styles).toEqual([
      ['#abc', '#aabbcc1a'],
      ['#336699', '#3366991a'],
      ['#11223344', '#1122331a'],
      ['#99AAB5', '#99AAB51a'],
    ])
    expect(w.html()).not.toContain('evil.example')
  })
})
