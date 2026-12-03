import { describe, expect, it } from 'vitest'
import { readCard, withCardsDrawn } from '../cardParts'
import type { MessagePart } from '@/types/chat'

const USER = '8a1f3b77-0000-4000-8000-000000000001'
const fallback = (text: string) => ({ type: 'text', text, cardFallback: true })
const parts = (...p: unknown[]) => p as MessagePart[]

describe('readCard', () => {
  it('reads a stored card', () => {
    expect(readCard({
      type: 'card', title: 'Leaderboard', media: { kind: 'user', user: USER, ring: 0.5 },
      aside: { value: '#1' },
      blocks: [{ kind: 'ranking', items: [{ rank: 1, name: 'Leon', user: USER, progress: 2 }] }],
    })).toMatchObject({
      title: 'Leaderboard', media: { kind: 'user', user: USER, ring: 0.5 }, aside: { value: '#1' },
      blocks: [{ kind: 'ranking', items: [{ rank: 1, name: 'Leon', user: USER, progress: 1 }] }],
    })
  })

  // Gateways before 1.9.9 store whatever a bot sent.
  it('drops malformed fields instead of throwing', () => {
    expect(readCard({
      type: 'card', title: { toString: 'x' }, text: 'body', color: '#b981f6', media: 'x', aside: 3,
      blocks: [{ kind: 'stats', items: 'x' }, { kind: 'stats', items: [{ label: 1, value: [] }] }, { kind: 'unknown', items: [{}] }, null],
    })).toEqual({
      type: 'card', eyebrow: undefined, title: undefined, text: 'body', media: undefined,
      aside: undefined, blocks: [], footer: undefined,
    })
    expect(readCard({ type: 'card', blocks: {} })).toBeNull()
    expect(readCard({ type: 'text', text: 'x' })).toBeNull()
  })
})

describe('withCardsDrawn', () => {
  const card = { type: 'card', title: 'Mika' }

  it('draws a card in place of its text part, and keeps every other part', () => {
    const shown = withCardsDrawn(parts({ type: 'text', text: 'GG ' }, card, fallback('Mika'), { type: 'text', text: 'after' }), true)
    expect(shown.map((p) => (p as { type: string }).type)).toEqual(['text', 'card', 'text'])
    expect(shown[2]).toEqual({ type: 'text', text: 'after' })
  })

  it('shows the text part when cards are not drawn or the card is unreadable', () => {
    expect(withCardsDrawn(parts(card, fallback('Mika')), false)).toEqual([fallback('Mika')])
    expect(withCardsDrawn(parts({ type: 'card' }, fallback('Mika')), true)).toEqual([fallback('Mika')])
  })

  it('hides a text part only right after a drawn card', () => {
    const shown = withCardsDrawn(parts(fallback('first'), card, { type: 'text', text: 'x' }, fallback('last')), true)
    expect(shown).toContainEqual(fallback('first'))
    expect(shown).toContainEqual(fallback('last'))
  })

  it('returns content without cards unchanged', () => {
    const content = parts({ type: 'text', text: 'x' })
    expect(withCardsDrawn(content, true)).toBe(content)
  })
})
