/** A card draws its blocks, marks the viewer's own row, and opens accounts it names. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { CardContent } from '@/types/chat'

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key, locale: { value: 'en' } }),
}))

const ME = '8a1f3b77-0000-4000-8000-000000000001'
const LEON = '8a1f3b77-0000-4000-8000-000000000002'

async function render(card: Partial<CardContent>) {
  const { useProfileStore } = await import('@/stores/useProfile')
  useProfileStore().profile = { id: ME } as never
  const { default: BotCard } = await import('../BotCard.vue')
  return mount(BotCard, {
    props: { card: { type: 'card', blocks: [], ...card } as CardContent },
    global: {
      stubs: {
        Avatar: { template: '<i class="avatar" />' },
        ServerIcon: { template: '<i class="server-icon" />' },
        DisplayName: { props: ['fallback'], template: '<b>{{ fallback }}</b>' },
        TwemojiText: { props: ['text'], template: '<span>{{ text }}</span>' },
      },
    },
  })
}

beforeEach(() => setActivePinia(createPinia()))

describe('BotCard', () => {
  it('marks the viewer\'s own row of a ranking, and no other', async () => {
    const w = await render({
      title: 'Leaderboard',
      blocks: [{ kind: 'ranking', items: [{ rank: 1, name: 'Leon', user: LEON, value: '5,312 XP' }, { rank: 4, name: 'Mika', user: ME }, { rank: 5, name: 'No account' }] }],
    })
    const rows = w.findAll('[data-testid="bot-card-rank-row"]')
    expect(rows.map((r) => r.classes('is-you'))).toEqual([false, true, false])
    expect(rows[0].classes()).toContain('podium-1')
    expect(rows[1].text()).toContain('cards.you')
    expect(rows[2].find('button').exists()).toBe(false)
  })

  it('opens the profile of a named account', async () => {
    const w = await render({
      title: 'Mika',
      media: { kind: 'user', user: ME, ring: 0.5 },
      blocks: [
        { kind: 'ranking', items: [{ rank: 1, name: 'Leon', user: LEON }] },
        { kind: 'fields', items: [{ label: 'Owner', value: 'Leon', user: LEON }] },
      ],
    })
    for (const button of w.findAll('button')) await button.trigger('click')
    expect(w.emitted('show-user-profile')?.map((e) => e[0])).toEqual([ME, LEON, LEON])
  })

  it('states progress to assistive technology', async () => {
    const w = await render({ title: 'Mika', blocks: [{ kind: 'progress', value: 0.025, start: '12 / 475 XP', end: 'Level 6' }] })
    const bar = w.get('[role="progressbar"]')
    expect(bar.attributes('aria-valuenow')).toBe('2')
    expect(bar.attributes('aria-valuetext')).toBe('12 / 475 XP, Level 6')
    expect(w.get('section').attributes('aria-label')).toBe('Mika')
  })

  it('renders inline Markdown in text only, without images or raw HTML', async () => {
    const w = await render({
      title: '**not bold**',
      text: '**bold** ![x](https://x.test/a.png) <img src=x onerror=alert(1)>',
    })
    expect(w.get('.card-title').text()).toBe('**not bold**')
    expect(w.get('.card-text').find('strong').exists()).toBe(true)
    expect(w.find('.card-text img').exists()).toBe(false)
  })

  it('takes no colour from the bot', async () => {
    const w = await render({ title: 'x', color: '#b981f6' } as Partial<CardContent>)
    expect(w.get('section').attributes('style')).toBeUndefined()
  })
})
