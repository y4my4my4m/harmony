import { describe, it, expect, vi, beforeEach } from 'vitest'

// harmony:forum on channel objects and harmony:appliedTags / harmony:pinned on ChatThread
// (activitypub/forumFederation.ts).

vi.mock('../config/index.js', () => ({
  default: { INSTANCE_DOMAIN: 'host.test', SUPABASE_URL: 'https://host.test', PUBLIC_SUPABASE_URL: 'https://host.test' },
  config: { INSTANCE_DOMAIN: 'host.test' },
}))
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

const {
  applyForumToCopy,
  copyChannelType,
  creatorPostTags,
  forumProperties,
  parseAppliedTags,
  parseForum,
  parsePinned,
  HARMONY_FORUM,
} = await import('../activitypub/forumFederation.js')
const { threadToActivityPub } = await import('../activitypub/ThreadActivityHandler.js')

type Row = Record<string, any>

const SERVER = '00000000-0000-4000-8000-0000000000a1'
const GROUP = `https://host.test/servers/${SERVER}`
const F = '00000000-0000-4000-8000-0000000000c1'
const OTHER = '00000000-0000-4000-8000-0000000000c2'
const T1 = '00000000-0000-4000-8000-0000000000b1'
const T2 = '00000000-0000-4000-8000-0000000000b2'
const T3 = '00000000-0000-4000-8000-0000000000b3'
const E1 = '00000000-0000-4000-8000-0000000000e1'
const COPY_E1 = '00000000-0000-4000-8000-0000000000e9'

let tables: Record<string, Row[]> = {}

/** PostgREST subset forumFederation.ts uses. */
function fake(): any {
  return {
    from(table: string) {
      const filters: Array<(r: Row) => boolean> = []
      let op: 'select' | 'delete' = 'select'
      const rows = () => (tables[table] ??= []).filter((r) => filters.every((f) => f(r)))
      const builder: any = {
        select() { return builder },
        delete() { op = 'delete'; return builder },
        eq(c: string, v: any) { filters.push((r) => r[c] === v); return builder },
        is(c: string, v: any) { filters.push((r) => (r[c] ?? null) === v); return builder },
        in(c: string, vs: any[]) { filters.push((r) => vs.includes(r[c])); return builder },
        order() { return builder },
        or(expr: string) {
          const parts = expr.split(/,(?![^(]*\))/).map((p) => {
            const [col, opName, ...rest] = p.split('.')
            const value = rest.join('.')
            return opName === 'eq'
              ? (r: Row) => r[col] === value
              : (r: Row) => value.slice(1, -1).split(',').includes(r[col])
          })
          filters.push((r) => parts.some((f) => f(r)))
          return builder
        },
        upsert(input: Row | Row[], opts: { onConflict: string }) {
          for (const row of Array.isArray(input) ? input : [input]) {
            const key = opts.onConflict
            const existing = (tables[table] ??= []).find((r) => r[key] === row[key])
            if (existing) Object.assign(existing, row)
            else tables[table].push({ ...row })
          }
          return Promise.resolve({ data: null, error: null })
        },
        then(resolve: any) {
          const matched = rows()
          if (op === 'delete') tables[table] = tables[table].filter((r) => !matched.includes(r))
          return Promise.resolve({ data: matched, error: null }).then(resolve)
        },
      }
      return builder
    },
  }
}

beforeEach(() => {
  tables = {
    channels: [{ id: F, type: 15 }, { id: OTHER, type: 0 }],
    forum_settings: [{ channel_id: F, default_sort: 'creation', default_layout: 'gallery', require_tag: true, default_reaction_emoji: '👍', default_reaction_emoji_id: null }],
    forum_tags: [
      { id: T2, channel_id: F, name: 'solved', moderated: true, emoji: null, emoji_id: E1, position: 1 },
      { id: T1, channel_id: F, name: 'question', moderated: false, emoji: '❓', emoji_id: null, position: 0 },
    ],
    emojis: [{ id: E1, name: 'check', url: 'https://host.test/emojis/check.webp', deleted_at: null }],
  }
})

describe('forumProperties', () => {
  it('describes a forum as harmony:forum, tags in position order, custom emoji as Emoji', async () => {
    const props = await forumProperties(fake(), [F, OTHER], GROUP)
    expect([...props.keys()]).toEqual([F])
    expect(props.get(F)![HARMONY_FORUM]).toEqual({
      sort: 'creation',
      layout: 'gallery',
      requireTag: true,
      defaultReaction: { emoji: '👍' },
      tags: [
        { id: T1, name: 'question', moderated: false, emoji: '❓' },
        {
          id: T2, name: 'solved', moderated: true,
          emoji: { type: 'Emoji', id: `${GROUP}/emojis/${E1}`, name: ':check:', icon: { type: 'Image', url: 'https://host.test/emojis/check.webp' } },
        },
      ],
    })
  })
})

describe('parseForum', () => {
  it('is null without the property', () => {
    expect(parseForum({ type: 'harmony:TextChannel' }, GROUP)).toBeNull()
    expect(copyChannelType({ type: 'harmony:TextChannel' }, GROUP)).toBe(0)
    expect(copyChannelType({ type: 'harmony:VoiceChannel' }, GROUP)).toBe(1)
  })

  it('reads a forum and drops what does not fit', () => {
    const forum = parseForum({
      type: 'harmony:TextChannel',
      [HARMONY_FORUM]: {
        sort: 'creation', layout: 'weird', requireTag: 'yes',
        defaultReaction: { type: 'Emoji', id: `${GROUP}/emojis/${E1}`, name: ':check:' },
        tags: [
          { id: T1, name: '  question  ', emoji: '❓' },
          { id: T1, name: 'duplicate id' },
          { id: T2, name: 'QUESTION' },
          { id: 'not-a-uuid', name: 'bad' },
          { id: T3, name: 'x'.repeat(30), moderated: true, emoji: { type: 'Emoji', id: 'https://elsewhere.test/emojis/1' } },
        ],
      },
    }, GROUP)
    expect(forum).toEqual({
      sort: 'creation',
      layout: 'list',
      requireTag: false,
      defaultReaction: { apId: `${GROUP}/emojis/${E1}` },
      tags: [
        { id: T1, name: 'question', moderated: false, emoji: { unicode: '❓' } },
        { id: T3, name: 'x'.repeat(20), moderated: true, emoji: null },
      ],
    })
    expect(copyChannelType({ [HARMONY_FORUM]: {} }, GROUP)).toBe(15)
  })

  it('keeps at most 20 tags', () => {
    const tags = Array.from({ length: 25 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, name: `t${i}`,
    }))
    expect(parseForum({ [HARMONY_FORUM]: { tags } }, GROUP)!.tags).toHaveLength(20)
  })
})

describe('applyForumToCopy', () => {
  const COPY_SERVER = '00000000-0000-4000-8000-0000000000a9'
  const COPY_F = '00000000-0000-4000-8000-0000000000c9'

  beforeEach(() => {
    tables = {
      forum_settings: [{ channel_id: COPY_F, default_sort: 'activity' }],
      forum_tags: [
        { id: T3, channel_id: COPY_F, name: 'gone', moderated: false },
        { id: T2, channel_id: OTHER, name: 'someone else\'s', moderated: false },
      ],
      emojis: [{ id: COPY_E1, server_id: COPY_SERVER, ap_id: `${GROUP}/emojis/${E1}`, deleted_at: null, ap_removed_at: null }],
    }
  })

  it('stores settings and tags with the host\'s ids, removes unlisted tags, resolves mirrored emoji', async () => {
    await applyForumToCopy(fake(), COPY_F, COPY_SERVER, {
      sort: 'creation', layout: 'gallery', requireTag: true,
      defaultReaction: { apId: `${GROUP}/emojis/${E1}` },
      tags: [
        { id: T1, name: 'question', moderated: false, emoji: { unicode: '❓' } },
        { id: T2, name: 'taken id', moderated: false, emoji: null },
        { id: '00000000-0000-4000-8000-0000000000b4', name: 'solved', moderated: true, emoji: { apId: `${GROUP}/emojis/unknown` } },
      ],
    })
    expect(tables.forum_settings).toEqual([expect.objectContaining({
      channel_id: COPY_F, default_sort: 'creation', default_layout: 'gallery', require_tag: true,
      default_reaction_emoji: null, default_reaction_emoji_id: COPY_E1,
    })])
    const tags = tables.forum_tags.filter((t) => t.channel_id === COPY_F).sort((a, b) => a.position - b.position)
    expect(tags.map((t) => [t.id, t.name, t.emoji, t.emoji_id, t.position])).toEqual([
      [T1, 'question', '❓', null, 0],
      ['00000000-0000-4000-8000-0000000000b4', 'solved', null, null, 2],
    ])
    expect(tables.forum_tags.find((t) => t.id === T2)).toMatchObject({ channel_id: OTHER, name: 'someone else\'s' })
  })
})

describe('post tags on the host', () => {
  const rules = { known: new Set([T1, T2, T3]), moderated: new Set([T2]), requireTag: true }

  it('refuses a moderated tag a member applies, keeps the host\'s on an update', () => {
    expect(creatorPostTags(rules, [T2], [], false)).toEqual({ tags: [], refusal: 'a moderated tag needs MANAGE_THREADS' })
    expect(creatorPostTags(rules, [T1], [T2, T3], false).tags).toEqual([T1, T2])
    expect(creatorPostTags(rules, [T2, T1], [], true)).toEqual({ tags: [T2, T1], refusal: null })
  })

  it('requires a tag where the forum does', () => {
    expect(creatorPostTags(rules, ['00000000-0000-4000-8000-00000000ffff'], [], false).refusal).toBe('this forum requires a tag')
    expect(creatorPostTags({ ...rules, known: new Set() }, [], [], false).refusal).toBeNull()
  })
})

describe('ChatThread', () => {
  it('carries harmony:appliedTags and harmony:pinned', () => {
    const object: any = threadToActivityPub(
      { id: 'x', name: 'post', applied_tags: [T1], pinned: true, created_at: 'now' },
      `${GROUP}/channels/${F}`, 'https://host.test/messages/m', 'https://host.test/users/a',
    )
    expect(object['harmony:appliedTags']).toEqual([T1])
    expect(object['harmony:pinned']).toBe(true)
    expect(parseAppliedTags(object)).toEqual([T1])
    expect(parsePinned(object)).toBe(true)
  })

  it('reads absent properties as unchanged, and at most 5 tags', () => {
    expect(parseAppliedTags({})).toBeUndefined()
    expect(parsePinned({ 'harmony:pinned': 'yes' })).toBeUndefined()
    const many = Array.from({ length: 7 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    expect(parseAppliedTags({ 'harmony:appliedTags': [...many, 'bad'] })).toEqual(many.slice(0, 5))
  })
})
