/** Cards are drawn for a bot's message only; everyone else's card part shows its text. */
import { describe, it, expect, vi } from 'vitest'
import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key, locale: { value: 'en' } }),
}))

const CONTENT = [
  { type: 'text', text: 'GG Mika' },
  { type: 'card', title: 'Level 5' },
  { type: 'text', text: 'Level up · Level 5', cardFallback: true },
]

async function render(content: unknown[], cards: boolean) {
  setActivePinia(createPinia())
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } })
  const { default: UnifiedMessageContent } = await import('@/components/UnifiedMessageContent.vue')
  const wrapper = shallowMount(UnifiedMessageContent, {
    props: { content, messageId: 'm1', editableContent: '', cards },
    global: { mocks: { $t: (key: string) => key } },
  })
  await flushPromises()
  return wrapper
}

describe('UnifiedMessageContent cards', () => {
  it('draws the card of a bot message and hides its text part', async () => {
    const w = await render(CONTENT, true)
    expect(w.findComponent({ name: 'BotCard' }).props('card')).toMatchObject({ title: 'Level 5' })
    expect(w.text()).toContain('GG Mika')
    expect(w.text()).not.toContain('Level up · Level 5')
  })

  it('shows the text part of a card in a member message', async () => {
    const w = await render(CONTENT, false)
    expect(w.findComponent({ name: 'BotCard' }).exists()).toBe(false)
    expect(w.text()).toContain('Level up · Level 5')
  })
})
