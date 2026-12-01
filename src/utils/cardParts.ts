/**
 * Card parts of bot messages. The bot gateway reduces a card before it is stored
 * (bot-gateway/src/api/cards.ts) and writes the text part standing in for it
 * (`cardFallback: true`) right after it. Only a bot's message draws cards: messages.bot_id is set
 * by the bot API, while the content of a member's message is the member's own.
 */
import type { CardBlock, CardContent, CardItem, CardMedia, MessagePart } from '@/types/chat'

const COLOR = /^#[0-9a-f]{6}$/i
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ITEM_BLOCKS = new Set(['stats', 'fields', 'ranking', 'commands', 'chips'])

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)
const uuid = (v: unknown): string | undefined => (typeof v === 'string' && UUID.test(v) ? v : undefined)
const color = (v: unknown): string | undefined => (typeof v === 'string' && COLOR.test(v) ? v : undefined)
const fraction = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : undefined

function readMedia(v: unknown): CardMedia | undefined {
  if (!isObject(v)) return undefined
  if (v.kind === 'server') return { kind: 'server' }
  if (v.kind === 'emoji') {
    const emoji = text(v.emoji)
    return emoji ? { kind: 'emoji', emoji } : undefined
  }
  const user = v.kind === 'user' ? uuid(v.user) : undefined
  return user ? { kind: 'user', user, ring: fraction(v.ring), badge: text(v.badge) } : undefined
}

function readItem(v: unknown): CardItem | null {
  if (!isObject(v)) return null
  return {
    label: text(v.label),
    value: text(v.value),
    name: text(v.name),
    text: text(v.text),
    note: text(v.note),
    rank: typeof v.rank === 'number' ? v.rank : undefined,
    user: uuid(v.user),
    progress: fraction(v.progress),
    color: color(v.color),
  }
}

/** The field an item of the block cannot be drawn without. */
function drawable(kind: string, item: CardItem): boolean {
  switch (kind) {
    case 'ranking': return !!item.name && item.rank !== undefined
    case 'commands': return !!item.name
    case 'chips': return !!item.text
    default: return !!item.label && !!item.value
  }
}

function readBlock(v: unknown): CardBlock | null {
  if (!isObject(v)) return null
  if (v.kind === 'text') {
    const body = text(v.text)
    return body ? { kind: 'text', text: body } : null
  }
  if (v.kind === 'progress') {
    const value = fraction(v.value)
    return value === undefined ? null : { kind: 'progress', value, start: text(v.start), end: text(v.end) }
  }
  if (typeof v.kind !== 'string' || !ITEM_BLOCKS.has(v.kind) || !Array.isArray(v.items)) return null
  const kind = v.kind
  const items = v.items.map(readItem).filter((i): i is CardItem => i !== null && drawable(kind, i))
  return items.length > 0
    ? { kind: kind as 'stats' | 'fields' | 'ranking' | 'commands' | 'chips', title: text(v.title), items }
    : null
}

/** A stored card part as drawn, or null. Gateways before 1.9.9 store card parts unread. */
export function readCard(part: unknown): CardContent | null {
  if (!isObject(part) || part.type !== 'card') return null
  const aside = isObject(part.aside) ? text(part.aside.value) : undefined
  const blocks = Array.isArray(part.blocks)
    ? part.blocks.map(readBlock).filter((b): b is CardBlock => b !== null)
    : []
  const card: CardContent = {
    type: 'card',
    eyebrow: text(part.eyebrow),
    title: text(part.title),
    text: text(part.text),
    media: readMedia(part.media),
    aside: aside ? { value: aside, label: text((part.aside as Json).label) } : undefined,
    blocks,
    footer: text(part.footer),
  }
  return card.title || card.text || blocks.length > 0 ? card : null
}

const isCard = (part: unknown): boolean => isObject(part) && part.type === 'card'
const isCardFallback = (part: unknown): boolean =>
  isObject(part) && part.type === 'text' && part.cardFallback === true

/**
 * The parts a message draws. With `draw`, each readable card stands without its text part; every
 * other card part is dropped and its text part stays.
 */
export function withCardsDrawn(parts: MessagePart[], draw: boolean): MessagePart[] {
  if (!Array.isArray(parts) || !parts.some(isCard)) return parts
  const out: MessagePart[] = []
  let drawn = false
  for (const part of parts) {
    if (isCard(part)) {
      const card = draw ? readCard(part) : null
      drawn = card !== null
      if (card) out.push(card)
      continue
    }
    const standsIn = drawn && isCardFallback(part)
    drawn = false
    if (!standsIn) out.push(part)
  }
  return out
}
