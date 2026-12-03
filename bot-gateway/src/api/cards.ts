/**
 * Card parts of bot messages. The client draws a card from its data
 * (src/components/messages/BotCard.vue); the text part written after it carries the same content
 * for readers that draw no cards: search, AutoMod, notifications, previews, other instances,
 * bridges and clients before 1.9.9. A card has no colour of its own: it takes the viewer's theme.
 */
/** Cards of one message; later ones are dropped. */
export const MAX_CARDS = 3
const MAX_BLOCKS = 10
/** Characters of one fallback text. The instance's message length limit counts it. */
export const MAX_FALLBACK = 1000

const COLOR = /^#[0-9a-f]{6}$/i
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// C0 and C1 controls, bidi overrides and isolates. Newlines are kept by multiline().
const UNSAFE = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)

function cut(text: string, max: number): string {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

function line(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string' && typeof v !== 'number') return undefined
  const text = String(v).replace(/\s+/g, ' ').replace(UNSAFE, '').trim()
  return text ? cut(text, max) : undefined
}

function multiline(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const text = v.split('\n').map((l) => l.replace(UNSAFE, '')).join('\n').trim()
  return text ? cut(text, max) : undefined
}

function fraction(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined
  return Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000
}

const uuid = (v: unknown): string | undefined => (typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : undefined)
const color = (v: unknown): string | undefined => (typeof v === 'string' && COLOR.test(v) ? v.toLowerCase() : undefined)

/** The object without undefined values. */
function defined(o: Json): Json {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
}

function items(v: unknown, max: number, read: (item: Json) => Json | null): Json[] {
  if (!Array.isArray(v)) return []
  const out: Json[] = []
  for (const item of v) {
    if (out.length === max) break
    const kept = isObject(item) ? read(item) : null
    if (kept) out.push(kept)
  }
  return out
}

function media(v: unknown): Json | undefined {
  if (!isObject(v)) return undefined
  switch (v.kind) {
    case 'user': {
      const user = uuid(v.user)
      return user ? defined({ kind: 'user', user, ring: fraction(v.ring), badge: line(v.badge, 8) }) : undefined
    }
    case 'server':
      return { kind: 'server' }
    case 'emoji': {
      const emoji = line(v.emoji, 16)
      return emoji ? { kind: 'emoji', emoji } : undefined
    }
    default:
      return undefined
  }
}

function block(v: unknown): Json | null {
  if (!isObject(v)) return null
  const list = (kind: string, max: number, read: (item: Json) => Json | null): Json | null => {
    const kept = items(v.items, max, read)
    return kept.length > 0 ? defined({ kind, title: line(v.title, 60), items: kept }) : null
  }
  switch (v.kind) {
    case 'text': {
      const text = multiline(v.text, 1000)
      return text ? { kind: 'text', text } : null
    }
    case 'progress': {
      const value = fraction(v.value)
      return value === undefined ? null
        : defined({ kind: 'progress', value, start: line(v.start, 40), end: line(v.end, 40) })
    }
    case 'stats':
      return list('stats', 6, (i) => {
        const label = line(i.label, 40)
        const value = line(i.value, 40)
        return label && value ? { label, value } : null
      })
    case 'fields':
      return list('fields', 12, (i) => {
        const label = line(i.label, 60)
        const value = line(i.value, 300)
        const user = uuid(i.user)
        return label && value ? defined({ label, value, user }) : null
      })
    case 'ranking':
      return list('ranking', 25, (i) => {
        const name = line(i.name, 80)
        const rank = typeof i.rank === 'number' && Number.isInteger(i.rank) && i.rank > 0 ? i.rank : undefined
        return name && rank ? defined({
          rank, name, user: uuid(i.user), value: line(i.value, 24), note: line(i.note, 24), progress: fraction(i.progress),
        }) : null
      })
    case 'commands':
      return list('commands', 40, (i) => {
        const name = line(i.name, 60)
        const text = line(i.text, 120)
        return name ? defined({ name, text }) : null
      })
    case 'chips':
      return list('chips', 10, (i) => {
        const text = line(i.text, 60)
        return text ? defined({ text, color: color(i.color) }) : null
      })
    default:
      return null
  }
}

/** A card part reduced to the fields the client reads, or null when nothing is left to draw. */
export function cardPart(part: Json): Json | null {
  const aside = isObject(part.aside) ? line(part.aside.value, 16) : undefined
  const blocks = Array.isArray(part.blocks)
    ? part.blocks.map(block).filter((b): b is Json => b !== null).slice(0, MAX_BLOCKS)
    : []
  const card = defined({
    type: 'card',
    eyebrow: line(part.eyebrow, 80),
    title: line(part.title, 160),
    text: multiline(part.text, 1500),
    media: media(part.media),
    aside: aside ? defined({ value: aside, label: line((part.aside as Json).label, 24) }) : undefined,
    blocks: blocks.length > 0 ? blocks : undefined,
    footer: line(part.footer, 200),
  })
  return card.title || card.text || card.blocks ? card : null
}

function blockLines(b: Json): string[] {
  const list = (b.items ?? []) as Json[]
  const heading = typeof b.title === 'string' ? [b.title] : []
  switch (b.kind) {
    case 'text':
      return [b.text as string]
    case 'progress': {
      const ends = [b.start, b.end].filter(Boolean).join(' · ')
      return [ends || `${Math.floor((b.value as number) * 100)}%`]
    }
    case 'stats':
      return [...heading, list.map((i) => `${i.label}: ${i.value}`).join(' · ')]
    case 'fields':
      return [...heading, ...list.map((i) => `${i.label}: ${i.value}`)]
    case 'ranking':
      return [...heading, ...list.map((i) => `${i.rank}. ${[i.name, i.note, i.value].filter(Boolean).join(' · ')}`)]
    case 'commands':
      return [...heading, ...list.map((i) => [i.name, i.text].filter(Boolean).join(': '))]
    case 'chips':
      return [[...heading, list.map((i) => i.text).join(', ')].join(': ')]
    default:
      return []
  }
}

/** A reduced card as text, whole lines only, at most MAX_FALLBACK characters. */
export function cardFallbackText(card: Json): string {
  const aside = isObject(card.aside) ? [card.aside.value, card.aside.label].filter(Boolean).join(' ') : ''
  const head = [card.eyebrow, card.title, aside].filter(Boolean).join(' · ')
  const lines = [
    head,
    card.text as string | undefined,
    ...((card.blocks ?? []) as Json[]).flatMap(blockLines),
    card.footer as string | undefined,
  ].filter((l): l is string => !!l)

  let out = ''
  for (const l of lines) {
    const next = out ? `${out}\n${l}` : l
    if (next.length > MAX_FALLBACK) return out || cut(l, MAX_FALLBACK)
    out = next
  }
  return out
}

/** The card and the text part standing in for it; none for a card with nothing to draw. */
export function cardWithFallback(part: Json): Json[] {
  const card = cardPart(part)
  return card ? [card, { type: 'text', text: cardFallbackText(card), cardFallback: true }] : []
}

/** Text readers join parts with nothing between them: a card's text starts and ends on its own line. */
export function withCardTextOnOwnLines(parts: any[]): any[] {
  return parts.map((part, i) => {
    if (part?.cardFallback !== true) return part
    const before = i > 1 ? '\n' : ''
    const after = i + 1 < parts.length && parts[i + 1]?.type !== 'card' ? '\n' : ''
    return before || after ? { ...part, text: `${before}${part.text}${after}` } : part
  })
}
