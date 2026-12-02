import { describe, it, expect, vi } from 'vitest'

// Bot cards over federation (utils/cardParts.ts, utils/cardUsers.ts): accounts leave as actor
// URLs, a copy keeps cards only of its host's Group speaking for a bot, reduces them as the bot
// gateway does and writes their text itself.

const cfg = vi.hoisted(() => ({ INSTANCE_DOMAIN: 'host.test', PUBLIC_SUPABASE_URL: 'https://db.host.test', SUPABASE_URL: 'http://kong:8000' }))
vi.mock('../config/index.js', () => ({ default: cfg, config: cfg }))

const profiles = vi.hoisted(() => [
  { id: '00000000-0000-4000-8000-0000000000a1', username: 'ann', is_local: true, federated_id: null },
  { id: '00000000-0000-4000-8000-0000000000b2', username: 'bob', is_local: false, federated_id: 'https://member.test/users/bob' },
])
vi.mock('../config/supabase.js', () => {
  const query = () => {
    const filters: [string, unknown][] = []
    const lists: [string, unknown[]][] = []
    const q: any = {
      select: () => q,
      eq: (k: string, v: unknown) => { filters.push([k, v]); return q },
      in: (k: string, v: unknown[]) => { lists.push([k, v]); return q },
      then: (resolve: (r: unknown) => void) => resolve({
        data: profiles.filter((p: any) => filters.every(([k, v]) => p[k] === v) && lists.every(([k, v]) => v.includes(p[k]))),
        error: null,
      }),
    }
    return q
  }
  return { getSupabaseClient: () => ({ from: () => query() }) }
})

// The bot gateway's reducer, by URL: outside this package's rootDir, tsc does not follow it.
const gateway: any = await import(new URL('../../../bot-gateway/src/api/cards.ts', import.meta.url).href)
const { cardPart, cardFallbackText, inboundCardParts, actorUrl, MAX_CARDS } = await import('../utils/cardParts.js')
const { withKnownCardUsers, withCardActors } = await import('../utils/cardUsers.js')
const { inboundRawContent } = await import('../utils/inboundContent.js')
const { channelMessageActivity } = await import('../activitypub/channelMessageActivity.js')
const { getSupabaseClient } = await import('../config/supabase.js')

const ANN = profiles[0].id
const BOB = profiles[1].id
const leaderboard = (user: unknown) => ({
  type: 'card',
  eyebrow: 'Levels',
  title: 'Leaderboard‮',
  media: { kind: 'user', user, ring: 0.5, badge: 'LV 12345678' },
  blocks: [
    { kind: 'ranking', title: 'Top', items: [{ rank: 1, name: 'ann', user, value: '900 XP' }, { rank: 0, name: 'nobody' }] },
    { kind: 'commands', items: [{ name: '/rank', text: 'your rank' }] },
    { kind: 'stats', items: [{ label: 'x'.repeat(80), value: 'y' }] },
    { kind: 'chips', items: [{ text: 'hot', color: 'red' }, { text: 'cold', color: '#00AAFF' }] },
  ],
  footer: 'f'.repeat(400),
  color: '#ff0000',
  script: '<b>',
})

describe('card reduction', () => {
  it('reduces a card as the bot gateway does, accounts aside', () => {
    const noUsers = { ...leaderboard(undefined), media: { kind: 'emoji', emoji: '🏆' } }
    const here = cardPart(noUsers, actorUrl)
    expect(here).toEqual(gateway.cardPart(noUsers))
    expect(cardFallbackText(here!)).toBe(gateway.cardFallbackText(gateway.cardPart(noUsers)!))
  })

  it('takes an account only as an https actor URL', () => {
    const url = 'https://member.test/users/bob'
    expect(cardPart(leaderboard(url), actorUrl)?.media?.user).toBe(url)
    expect(cardPart(leaderboard(BOB), actorUrl)?.media).toBeUndefined()
    expect(cardPart(leaderboard('http://member.test/users/bob'), actorUrl)?.media).toBeUndefined()
    expect(cardPart(leaderboard('https://u:p@member.test/users/bob'), actorUrl)?.media).toBeUndefined()
    expect(cardPart(leaderboard(`https://member.test/${'a'.repeat(2100)}`), actorUrl)?.media).toBeUndefined()
  })
})

describe('inboundCardParts', () => {
  const sent = (card: unknown, text = 'all good, nothing to see') => [
    { type: 'text', text: 'before' }, card, { type: 'text', text, cardFallback: true },
  ]

  it('keeps a bot\'s card reduced, with its text written here and the sender\'s dropped', () => {
    const out = inboundCardParts(sent(leaderboard('https://member.test/users/bob')), true)
    const card = out.find((p: any) => p.type === 'card')
    expect(card.title).toBe('Leaderboard')
    expect(card.color).toBeUndefined()
    expect(card.script).toBeUndefined()
    expect(card.footer.length).toBe(200)
    expect(card.blocks[0].items).toHaveLength(1)
    expect(card.blocks[3].items[0].color).toBeUndefined()
    const text = out.filter((p: any) => p.cardFallback === true)
    expect(text).toHaveLength(1)
    expect(text[0].text).toContain('1. ann · 900 XP')
    expect(JSON.stringify(out)).not.toContain('nothing to see')
  })

  it(`keeps at most ${MAX_CARDS} cards`, () => {
    const four = Array.from({ length: 4 }, (_, i) => ({ type: 'card', title: `card ${i}` }))
    expect(inboundCardParts(four, true).filter((p: any) => p.type === 'card')).toHaveLength(MAX_CARDS)
  })

  it('drops the cards of any other Note and keeps their text as text', () => {
    const out = inboundCardParts(sent(leaderboard('https://member.test/users/bob'), 'the card, as text'), false)
    expect(out.some((p: any) => p.type === 'card')).toBe(false)
    expect(out).toContainEqual({ type: 'text', text: 'the card, as text' })
    expect(inboundRawContent(sent({ type: 'card', title: 'x' }), 'member.test').some((p: any) => p.type === 'card')).toBe(false)
  })
})

describe('card accounts', () => {
  it('maps received actor URLs to profiles known here and leaves the others out', async () => {
    const card = (user: string) => inboundCardParts([leaderboard(user)], true)
    const [bob] = await withKnownCardUsers(card('https://member.test/users/bob'))
    expect(bob.media.user).toBe(BOB)
    expect(bob.blocks[0].items[0].user).toBe(BOB)
    const [ann] = await withKnownCardUsers(card('https://host.test/users/ann'))
    expect(ann.media.user).toBe(ANN)
    const [stranger] = await withKnownCardUsers(card('https://member.test/users/zed'))
    expect(stranger.media).toBeUndefined()
    expect(stranger.blocks[0].items[0]).not.toHaveProperty('user')
    expect(stranger.blocks[0].items[0].name).toBe('ann')
  })

  it('sends accounts as actor URLs, never row ids', async () => {
    const message: any = {
      id: 'row-1', groupAuthor: { kind: 'bot', id: 'b1', name: 'Ody' },
      content: gateway.cardWithFallback(leaderboard(ANN)).concat(gateway.cardWithFallback(leaderboard(BOB))),
      created_at: '2026-12-03T00:00:00Z', updated_at: '2026-12-03T00:00:00Z', metadata: {},
    }
    const unloaded = channelMessageActivity(message, { id: 's1', name: 'S' }, 'c1', 'general', 'Create', 'member.test')
    expect(JSON.stringify(unloaded.object['harmony:rawContent'])).not.toMatch(/0000000000(a1|b2)/)

    await withCardActors(getSupabaseClient(), [message])
    const sentOut = channelMessageActivity(message, { id: 's1', name: 'S' }, 'c1', 'general', 'Create', 'member.test')
    const cards = sentOut.object['harmony:rawContent'].filter((p: any) => p.type === 'card')
    expect(cards.map((c: any) => c.media.user)).toEqual(['https://host.test/users/ann', 'https://member.test/users/bob'])
    expect(JSON.stringify(sentOut.object['harmony:rawContent'])).not.toMatch(/0000000000(a1|b2)/)
  })
})
