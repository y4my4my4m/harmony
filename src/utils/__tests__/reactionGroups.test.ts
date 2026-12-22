/** The reaction a forum post's card shows, and the rows it is counted from. */
import { describe, expect, it } from 'vitest'
import { cardReaction, reactionGroupOf, sameReactionCounts } from '@/utils/reactionGroups'

const EMOJI = '00000000-0000-4000-8000-0000000000e1'
const group = (emoji: string, count: number, mine = false) =>
  reactionGroupOf({ custom_emoji_content: emoji, emoji_name: emoji, reaction_count: count, current_user_reacted: mine })
const thumb = group('👍', 0)

describe('cardReaction', () => {
  it('shows the most used reaction, whether or not it is the default', () => {
    expect(cardReaction([group('👍', 2), group('🔥', 5), group('🎉', 1)], thumb)?.emoji.content).toBe('🔥')
    expect(cardReaction([group('🔥', 1)], null)?.count).toBe(1)
  })

  it('shows the default on a tie, else the one added first', () => {
    expect(cardReaction([group('🔥', 2), group('👍', 2)], thumb)?.emoji.content).toBe('👍')
    expect(cardReaction([group('👍', 2), group('🔥', 2)], thumb)?.emoji.content).toBe('👍')
    expect(cardReaction([group('🔥', 2), group('🎉', 2)], thumb)?.emoji.content).toBe('🔥')
  })

  it('shows the default at 0 without reactions, and nothing without a default', () => {
    expect(cardReaction([], thumb)).toBe(thumb)
    expect(cardReaction([], null)).toBeNull()
  })

  it('passes over an emoji an admin purged', () => {
    const purged = reactionGroupOf({ custom_emoji_content: ':gone:', reaction_count: 9, emoji_removed: true })
    expect(purged.emoji.removed).toBe(true)
    expect(cardReaction([purged, group('🔥', 1)], thumb)?.emoji.content).toBe('🔥')
    expect(cardReaction([purged], thumb)).toBe(thumb)
  })
})

describe('reactionGroupOf', () => {
  it('reads a server emoji, a bridged one and a character', () => {
    expect(reactionGroupOf({ emoji_id: EMOJI, emoji_name: 'party', emoji_url: 'party.webp', reaction_count: 3 }))
      .toMatchObject({ emoji_id: EMOJI, count: 3, current_user_reacted: false, reactions: [], emoji: { name: 'party', url: 'party.webp', is_native: false } })
    expect(reactionGroupOf({ custom_emoji_content: 'discord:party:12', emoji_url: 'https://tracker.example/p.gif' }).emoji.url)
      .toBe('https://cdn.discordapp.com/emojis/12.png')
    expect(reactionGroupOf({ custom_emoji_content: '👍' })).toMatchObject({ emoji_id: null, emoji: { id: '👍', url: '', is_native: true } })
  })
})

describe('sameReactionCounts', () => {
  it('compares emoji, counts and the viewer\'s own, in any order', () => {
    expect(sameReactionCounts([group('👍', 2), group('🔥', 1)], [group('🔥', 1), group('👍', 2)])).toBe(true)
    expect(sameReactionCounts([group('👍', 2)], [group('👍', 3)])).toBe(false)
    expect(sameReactionCounts([group('👍', 2)], [group('👍', 2, true)])).toBe(false)
    expect(sameReactionCounts([group('👍', 2)], [])).toBe(false)
  })
})
