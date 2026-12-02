/**
 * Card parts of bot messages over federation. A card goes out in harmony:rawContent with its text
 * part after it; every account it names (media `user`, `user` of fields and ranking items) is the
 * account's actor URL, never a row id of the sending instance.
 *
 * A copy keeps cards only of a Note its host's Group sends for a bot (harmony:author kind "bot").
 * Each such card is reduced here as the bot gateway reduces one (bot-gateway/src/api/cards.ts
 * cardPart, cardFallbackText, withCardTextOnOwnLines; messageContent.ts botContentParts) and its
 * text part is written here: search, AutoMod, notifications and previews read the same content the
 * card draws. Any other Note loses its card parts and keeps their text.
 */

/** Cards of one message; later ones are dropped. */
export const MAX_CARDS = 3;
const MAX_BLOCKS = 10;
/** Characters of one fallback text. */
export const MAX_FALLBACK = 1000;
const MAX_ACTOR_URL = 2048;

const COLOR = /^#[0-9a-f]{6}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// C0 and C1 controls, bidi overrides and isolates. Newlines are kept by multiline().
const UNSAFE = /[\p{Cc}‪-‮⁦-⁩]/gu;

type Json = Record<string, any>;
/** Reads an account reference of a card: an id or actor URL, or undefined to leave it out. */
export type UserReader = (v: unknown) => string | undefined;

const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

function cut(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

function line(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string' && typeof v !== 'number') return undefined;
  const text = String(v).replace(/\s+/g, ' ').replace(UNSAFE, '').trim();
  return text ? cut(text, max) : undefined;
}

function multiline(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const text = v.split('\n').map((l) => l.replace(UNSAFE, '')).join('\n').trim();
  return text ? cut(text, max) : undefined;
}

function fraction(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000;
}

const color = (v: unknown): string | undefined => (typeof v === 'string' && COLOR.test(v) ? v.toLowerCase() : undefined);

/** An actor URL: https, no credentials, at most 2048 characters. */
export const actorUrl: UserReader = (v) => {
  if (typeof v !== 'string' || v.length > MAX_ACTOR_URL) return undefined;
  try {
    const url = new URL(v);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
};

const rowId: UserReader = (v) => (typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : undefined);

function defined(o: Json): Json {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

function items(v: unknown, max: number, read: (item: Json) => Json | null): Json[] {
  if (!Array.isArray(v)) return [];
  const out: Json[] = [];
  for (const item of v) {
    if (out.length === max) break;
    const kept = isObject(item) ? read(item) : null;
    if (kept) out.push(kept);
  }
  return out;
}

function media(v: unknown, user: UserReader): Json | undefined {
  if (!isObject(v)) return undefined;
  switch (v.kind) {
    case 'user': {
      const u = user(v.user);
      return u ? defined({ kind: 'user', user: u, ring: fraction(v.ring), badge: line(v.badge, 8) }) : undefined;
    }
    case 'server':
      return { kind: 'server' };
    case 'emoji': {
      const emoji = line(v.emoji, 16);
      return emoji ? { kind: 'emoji', emoji } : undefined;
    }
    default:
      return undefined;
  }
}

function block(v: unknown, user: UserReader): Json | null {
  if (!isObject(v)) return null;
  const list = (kind: string, max: number, read: (item: Json) => Json | null): Json | null => {
    const kept = items(v.items, max, read);
    return kept.length > 0 ? defined({ kind, title: line(v.title, 60), items: kept }) : null;
  };
  switch (v.kind) {
    case 'text': {
      const text = multiline(v.text, 1000);
      return text ? { kind: 'text', text } : null;
    }
    case 'progress': {
      const value = fraction(v.value);
      return value === undefined ? null
        : defined({ kind: 'progress', value, start: line(v.start, 40), end: line(v.end, 40) });
    }
    case 'stats':
      return list('stats', 6, (i) => {
        const label = line(i.label, 40);
        const value = line(i.value, 40);
        return label && value ? { label, value } : null;
      });
    case 'fields':
      return list('fields', 12, (i) => {
        const label = line(i.label, 60);
        const value = line(i.value, 300);
        return label && value ? defined({ label, value, user: user(i.user) }) : null;
      });
    case 'ranking':
      return list('ranking', 25, (i) => {
        const name = line(i.name, 80);
        const rank = typeof i.rank === 'number' && Number.isInteger(i.rank) && i.rank > 0 ? i.rank : undefined;
        return name && rank ? defined({
          rank, name, user: user(i.user), value: line(i.value, 24), note: line(i.note, 24), progress: fraction(i.progress),
        }) : null;
      });
    case 'commands':
      return list('commands', 40, (i) => {
        const name = line(i.name, 60);
        const text = line(i.text, 120);
        return name ? defined({ name, text }) : null;
      });
    case 'chips':
      return list('chips', 10, (i) => {
        const text = line(i.text, 60);
        return text ? defined({ text, color: color(i.color) }) : null;
      });
    default:
      return null;
  }
}

/** A card part reduced to the fields the client reads, or null when nothing is left to draw. */
export function cardPart(part: Json, user: UserReader): Json | null {
  const aside = isObject(part.aside) ? line(part.aside.value, 16) : undefined;
  const blocks = Array.isArray(part.blocks)
    ? part.blocks.map((b: unknown) => block(b, user)).filter((b: Json | null): b is Json => b !== null).slice(0, MAX_BLOCKS)
    : [];
  const card = defined({
    type: 'card',
    eyebrow: line(part.eyebrow, 80),
    title: line(part.title, 160),
    text: multiline(part.text, 1500),
    media: media(part.media, user),
    aside: aside ? defined({ value: aside, label: line(part.aside.label, 24) }) : undefined,
    blocks: blocks.length > 0 ? blocks : undefined,
    footer: line(part.footer, 200),
  });
  return card.title || card.text || card.blocks ? card : null;
}

function blockLines(b: Json): string[] {
  const list = (b.items ?? []) as Json[];
  const heading = typeof b.title === 'string' ? [b.title] : [];
  switch (b.kind) {
    case 'text':
      return [b.text as string];
    case 'progress': {
      const ends = [b.start, b.end].filter(Boolean).join(' · ');
      return [ends || `${Math.floor((b.value as number) * 100)}%`];
    }
    case 'stats':
      return [...heading, list.map((i) => `${i.label}: ${i.value}`).join(' · ')];
    case 'fields':
      return [...heading, ...list.map((i) => `${i.label}: ${i.value}`)];
    case 'ranking':
      return [...heading, ...list.map((i) => `${i.rank}. ${[i.name, i.note, i.value].filter(Boolean).join(' · ')}`)];
    case 'commands':
      return [...heading, ...list.map((i) => [i.name, i.text].filter(Boolean).join(': '))];
    case 'chips':
      return [[...heading, list.map((i) => i.text).join(', ')].join(': ')];
    default:
      return [];
  }
}

/** A reduced card as text, whole lines only, at most MAX_FALLBACK characters. */
export function cardFallbackText(card: Json): string {
  const aside = isObject(card.aside) ? [card.aside.value, card.aside.label].filter(Boolean).join(' ') : '';
  const head = [card.eyebrow, card.title, aside].filter(Boolean).join(' · ');
  const lines = [
    head,
    card.text as string | undefined,
    ...((card.blocks ?? []) as Json[]).flatMap(blockLines),
    card.footer as string | undefined,
  ].filter((l): l is string => !!l);

  let out = '';
  for (const l of lines) {
    const next = out ? `${out}\n${l}` : l;
    if (next.length > MAX_FALLBACK) return out || cut(l, MAX_FALLBACK);
    out = next;
  }
  return out;
}

/** Text readers join parts with nothing between them: a card's text starts and ends on its own line. */
function withCardTextOnOwnLines(parts: any[]): any[] {
  return parts.map((part, i) => {
    if (part?.cardFallback !== true) return part;
    const before = i > 1 ? '\n' : '';
    const after = i + 1 < parts.length && parts[i + 1]?.type !== 'card' ? '\n' : '';
    return before || after ? { ...part, text: `${before}${part.text}${after}` } : part;
  });
}

const isCard = (part: unknown): part is Json => isObject(part) && part.type === 'card';
const isCardText = (part: unknown): part is Json => isObject(part) && part.type === 'text' && part.cardFallback === true;

/**
 * Received content as stored here. With `cards` (a Note of its host's Group for a bot), each card
 * is reduced with its accounts as actor URLs and its text part is written here, the sender's
 * dropped; at most MAX_CARDS. Without, card parts are dropped and their text stays as text.
 */
export function inboundCardParts(content: any[], cards: boolean): any[] {
  if (!Array.isArray(content) || !content.some((p) => isCard(p) || isCardText(p))) return content;
  const out: any[] = [];
  let kept = 0;
  for (const part of content) {
    if (isCard(part)) {
      const card = cards && kept < MAX_CARDS ? cardPart(part, actorUrl) : null;
      if (card) {
        kept++;
        out.push(card, { type: 'text', text: cardFallbackText(card), cardFallback: true });
      }
      continue;
    }
    if (isCardText(part)) {
      if (cards) continue;
      const { cardFallback: _flag, ...text } = part;
      out.push(text);
      continue;
    }
    out.push(part);
  }
  return kept > 0 ? withCardTextOnOwnLines(out) : out;
}

function mapUsers(content: any[], map: (v: unknown) => string | undefined): any[] {
  if (!Array.isArray(content) || !content.some(isCard)) return content;
  return content.map((part) => {
    if (!isCard(part)) return part;
    const card: Json = { ...part };
    if (isObject(card.media) && card.media.kind === 'user') {
      const user = map(card.media.user);
      if (user) card.media = { ...card.media, user };
      else delete card.media;
    }
    if (Array.isArray(card.blocks)) {
      card.blocks = card.blocks.map((b: unknown) => {
        if (!isObject(b) || !Array.isArray(b.items) || !b.items.some((i: unknown) => isObject(i) && 'user' in i)) return b;
        return {
          ...b,
          items: b.items.map((i: unknown) => {
            if (!isObject(i) || !('user' in i)) return i;
            const { user: ref, ...rest } = i;
            const user = map(ref);
            return user ? { ...rest, user } : rest;
          }),
        };
      });
    }
    return card;
  });
}

function cardUsers(content: unknown, read: UserReader): string[] {
  if (!Array.isArray(content)) return [];
  const out = new Set<string>();
  for (const part of content) {
    if (!isCard(part)) continue;
    if (isObject(part.media) && part.media.kind === 'user') {
      const u = read(part.media.user);
      if (u) out.add(u);
    }
    for (const b of Array.isArray(part.blocks) ? part.blocks : []) {
      for (const i of isObject(b) && Array.isArray(b.items) ? b.items : []) {
        const u = isObject(i) ? read(i.user) : undefined;
        if (u) out.add(u);
      }
    }
  }
  return [...out];
}

/** Actor URLs named by the cards of received content. */
export const cardActorUrls = (content: unknown): string[] => cardUsers(content, actorUrl);

/** Row ids named by the cards of stored content. */
export const cardUserIds = (content: unknown): string[] => cardUsers(content, rowId);

/** Received cards with each actor URL as the local profile `profiles` maps it to; others left out. */
export function withLocalCardUsers(content: any[], profiles: Map<string, string>): any[] {
  return mapUsers(content, (v) => {
    const url = actorUrl(v);
    return url ? profiles.get(url) : undefined;
  });
}

/** Stored cards as sent: each row id as the actor URL `actors` maps it to; others left out. */
export function withCardActorUrls(content: any[], actors: Map<string, string>): any[] {
  return mapUsers(content, (v) => {
    const id = rowId(v);
    return id ? actors.get(id) : undefined;
  });
}
