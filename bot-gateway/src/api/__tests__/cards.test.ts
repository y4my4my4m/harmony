import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/supabase.js', () => ({ supabase: {} }))

import { MAX_FALLBACK, cardFallbackText, cardPart } from '../cards.js'
import { botContentParts } from '../messageContent.js'

const USER = '8a1f3b77-0000-4000-8000-000000000001'

describe('cardPart', () => {
  it('keeps the fields the client reads and drops everything else', () => {
    expect(cardPart({
      type: 'card', color: '#B981F6', background: '#000', eyebrow: 'Level up', title: 'Mika', html: '<script>', url: 'https://x.test',
      media: { kind: 'user', user: USER.toUpperCase(), ring: 1.7, badge: 'Lv 5', src: 'https://x.test/a.png' },
      aside: { value: '#3', label: 'of 4', extra: 1 },
      blocks: [{ kind: 'progress', value: 0.02105, start: '10 / 475 XP', end: 'Level 6', onclick: 'x' }],
      footer: 'Page 1',
    })).toEqual({
      type: 'card', eyebrow: 'Level up', title: 'Mika',
      media: { kind: 'user', user: USER, ring: 1, badge: 'Lv 5' },
      aside: { value: '#3', label: 'of 4' },
      blocks: [{ kind: 'progress', value: 0.021, start: '10 / 475 XP', end: 'Level 6' }],
      footer: 'Page 1',
    })
  })

  it('is null without a title, a text or a block', () => {
    expect(cardPart({ type: 'card' })).toBeNull()
    expect(cardPart({ type: 'card', title: '  ', eyebrow: 'x', footer: 'y', media: { kind: 'server' } })).toBeNull()
    expect(cardPart({ type: 'card', blocks: [{ kind: 'iframe' }, null, { kind: 'stats', items: [{ label: 'no value' }] }] })).toBeNull()
  })

  it('drops malformed accounts, media, items and chip colours', () => {
    expect(cardPart({
      type: 'card', title: 'x', media: { kind: 'user', user: 'me' },
      blocks: [{ kind: 'chips', items: [{ text: 'a', color: 'red;background:url(x)' }, { text: 'b', color: '#0EA5E9' }] }, {
        kind: 'ranking',
        items: [
          { rank: 1, name: 'Leon', user: 'not-a-uuid', progress: Number.NaN },
          { rank: 0, name: 'zero' }, { rank: 2 }, 'text', null,
        ],
      }],
    })).toEqual({
      type: 'card', title: 'x',
      blocks: [{ kind: 'chips', items: [{ text: 'a' }, { text: 'b', color: '#0ea5e9' }] }, { kind: 'ranking', items: [{ rank: 1, name: 'Leon' }] }],
    })
  })

  it('cuts long text at a whole character and strips control and bidi characters', () => {
    const card = cardPart({ type: 'card', title: `${'😀'.repeat(200)}`, footer: 'a‮b\u0007c\nd' })!
    expect([...(card.title as string)]).toHaveLength(160)
    expect((card.title as string).endsWith('😀…')).toBe(true)
    expect(card.footer).toBe('abc d')
  })

  it('bounds blocks and items', () => {
    const card = cardPart({
      type: 'card',
      blocks: Array.from({ length: 30 }, () => ({
        kind: 'ranking', items: Array.from({ length: 100 }, (_, i) => ({ rank: i + 1, name: `m${i}` })),
      })),
    })!
    const blocks = card.blocks as Array<{ items: unknown[] }>
    expect(blocks).toHaveLength(10)
    expect(blocks[0].items).toHaveLength(25)
  })
})

describe('cardFallbackText', () => {
  it('spells out every block', () => {
    expect(cardFallbackText(cardPart({
      type: 'card', eyebrow: 'Town Hall', title: 'Leaderboard', text: 'Top members', aside: { value: '#3', label: 'of 4' },
      blocks: [
        { kind: 'progress', value: 0.5, start: '10 / 20 XP', end: 'Level 2' },
        { kind: 'progress', value: 0.333 },
        { kind: 'stats', items: [{ label: 'Total XP', value: 1160 }, { label: 'Messages', value: '58' }] },
        { kind: 'fields', items: [{ label: 'Owner', value: 'Sumi', user: USER }] },
        { kind: 'ranking', items: [{ rank: 1, name: 'Leon', note: 'Level 10', value: '5,312 XP' }] },
        { kind: 'commands', title: 'Levels', items: [{ name: '/rank', text: 'Show your level' }] },
        { kind: 'chips', title: 'Unlocked', items: [{ text: 'Regular' }, { text: 'Artist' }] },
      ],
      footer: '4 members',
    })!)).toBe([
      'Town Hall · Leaderboard · #3 of 4',
      'Top members',
      '10 / 20 XP · Level 2',
      '33%',
      'Total XP: 1160 · Messages: 58',
      'Owner: Sumi',
      '1. Leon · Level 10 · 5,312 XP',
      'Levels',
      '/rank: Show your level',
      'Unlocked: Regular, Artist',
      '4 members',
    ].join('\n'))
  })

  it('stops at a whole line within the limit', () => {
    const text = cardFallbackText(cardPart({
      type: 'card', title: 'x',
      blocks: [{ kind: 'commands', items: Array.from({ length: 40 }, (_, i) => ({ name: `/command${i}`, text: 'y'.repeat(100) })) }],
    })!)
    expect(text.length).toBeLessThanOrEqual(MAX_FALLBACK)
    expect(text.split('\n').at(-1)).toMatch(/^\/command\d+: y{100}$/)
  })
})

describe('botContentParts cards', () => {
  const card = (title: string) => ({ type: 'card', title })

  it('writes the text part of each card and drops one the bot sent', () => {
    expect(botContentParts([
      { type: 'text', text: 'GG ' },
      card('Mika'),
      { type: 'text', text: 'a text nobody sees', cardFallback: true },
    ])).toEqual([
      { type: 'text', text: 'GG ' },
      { type: 'card', title: 'Mika' },
      { type: 'text', text: '\nMika', cardFallback: true },
    ])
  })

  it('keeps the text of cards and the text around them on separate lines', () => {
    const parts = botContentParts([card('a'), card('b'), { type: 'text', text: 'after' }])
    expect(parts.map((p) => p.text ?? '').join('')).toBe('a\nb\nafter')
  })

  it('is idempotent on content read back from a message', () => {
    const once = botContentParts([card('Mika')])
    expect(botContentParts(once)).toEqual(once)
  })

  it('keeps three cards and drops empty ones', () => {
    const parts = botContentParts([{ type: 'card' }, card('a'), card('b'), card('c'), card('d')])
    expect(parts.filter((p) => p.type === 'card').map((p) => p.title)).toEqual(['a', 'b', 'c'])
    expect(parts).toHaveLength(6)
  })
})
