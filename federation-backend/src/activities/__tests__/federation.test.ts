import { beforeEach, describe, expect, it, vi } from 'vitest'

const cfg = vi.hoisted(() => ({ INSTANCE_DOMAIN: 'host.test', APP_URL: 'https://host.test', NODE_ENV: 'production', CORS_ORIGIN: '' }))
vi.mock('../../config/index.js', () => ({ default: cfg, config: cfg }))
vi.mock('../../config/supabase.js', () => ({ getSupabaseClient: () => ({}) }))

const { activitySessionObject, forgetHostCatalogs, hostBuiltinVersions, isoDate, noticeText, parseActivitySession, sameSiteOrigin } =
  await import('../federation.js')
import type { SessionNotice } from '../federation.js'

const SESSION = 'dddddddd-0000-4000-8000-000000000001'

function notice(extra: Partial<SessionNotice> = {}): SessionNotice {
  return {
    id: SESSION,
    context: 'direct',
    status: 'active',
    started_at: '2026-12-01T10:00:00Z',
    ended_at: null,
    conversation_id: 'cccccccc-0000-4000-8000-000000000001',
    channel_id: null,
    server_id: null,
    app: { id: 'drawinphone', name: 'DrawinPhone', builtin: true, version: null, entry_sha: null, min_players: 2, max_players: 16 },
    message: { id: 'aaaaaaaa-0000-4000-8000-000000000001', created_at: '2026-12-01T10:00:00Z', conversation: null },
    starter: { username: 'alice', federated_id: null, is_local: true },
    players: [
      { username: 'alice', federated_id: null, is_local: true },
      { username: 'bob', federated_id: 'https://peer.test/users/bob', is_local: false },
    ],
    player_count: 2,
    played: [],
    played_count: 0,
    conversation: null,
    channel: null,
    ...extra,
  }
}

beforeEach(() => {
  cfg.NODE_ENV = 'production'
  forgetHostCatalogs()
})

describe('harmony:activitySession', () => {
  it('names the session, its players by actor id, the relay and the web build on this host', () => {
    const object = activitySessionObject(notice())
    expect(object).toMatchObject({
      type: 'harmony:ActivitySession',
      id: `https://host.test/activities/sessions/${SESSION}`,
      v: 1,
      app: { id: 'drawinphone', builtin: true, version: null, entrySha256: null },
      status: 'active',
      startedBy: 'https://host.test/users/alice',
      players: ['https://host.test/users/alice', 'https://peer.test/users/bob'],
      playerCount: 2,
      relay: { url: 'wss://host.test/api/federation/activities/socket', versions: [1] },
      web: 'https://host.test',
    })
    expect(noticeText(object)).toBe('started DrawinPhone')
  })

  it('says who played once it ends, and names no players then', () => {
    const object = activitySessionObject(notice({
      status: 'ended', ended_at: '2026-12-01T10:05:00Z',
      played: [{ username: 'alice', federated_id: null, is_local: true }], played_count: 3,
    }))
    expect(object).toMatchObject({ status: 'ended', players: [], playerCount: 0, durationSeconds: 300, played: ['https://host.test/users/alice'], playedCount: 3 })
    expect(noticeText(object)).toBe('played DrawinPhone')
  })

  it('gives a package its version and entry SHA-256', () => {
    const sha = 'a'.repeat(64)
    const object = activitySessionObject(notice({ app: { id: 'chess', name: 'Chess', builtin: false, version: '1.2.0', entry_sha: sha, min_players: 2, max_players: 2 } }))
    expect(object.app).toEqual({ id: 'chess', name: 'Chess', builtin: false, version: '1.2.0', entrySha256: sha, minPlayers: 2, maxPlayers: 2 })
  })

  it('reads back what it wrote, bound to the sender\'s host', () => {
    const object = activitySessionObject(notice())
    const parsed = parseActivitySession(JSON.parse(JSON.stringify(object)), 'host.test')
    expect(parsed).toMatchObject({ sessionId: SESSION, players: object.players, relay: object.relay, web: 'https://host.test' })
    expect(parseActivitySession(object, 'other.test')).toBeNull()
  })

  it.each([
    ['a relay on another host', { relay: { url: 'wss://evil.test/socket', versions: [1] } }],
    ['a plain ws relay in production', { relay: { url: 'ws://host.test/api/federation/activities/socket', versions: [1] } }],
    ['a relay with no versions', { relay: { url: 'wss://host.test/api/federation/activities/socket', versions: [] } }],
    ['a package without its entry SHA-256', { app: { id: 'chess', name: 'Chess', builtin: false, minPlayers: 2, maxPlayers: 2 } }],
    ['another federation version', { v: 2 }],
    ['an unknown context', { context: 'stage' }],
  ])('refuses %s', (_name, change) => {
    expect(parseActivitySession({ ...activitySessionObject(notice()), ...change }, 'host.test')).toBeNull()
  })

  it('takes no web build on an unrelated host, and keeps the session', () => {
    const parsed = parseActivitySession({ ...activitySessionObject(notice()), web: 'https://evil.test' }, 'host.test')
    expect(parsed?.sessionId).toBe(SESSION)
    expect(parsed?.web).toBeNull()
  })

  it('takes plain http and ws outside production, for test stacks', () => {
    cfg.NODE_ENV = 'test'
    const object = { ...activitySessionObject(notice()), id: `http://203.0.113.1:4000/activities/sessions/${SESSION}`,
      relay: { url: 'ws://203.0.113.1:4000/api/federation/activities/socket', versions: [1] }, web: 'http://203.0.113.1:4000' }
    expect(parseActivitySession(object, '203.0.113.1:4000')?.sessionId).toBe(SESSION)
  })
})

describe('the app name of a session from another host', () => {
  const nameOf = (name: string) => {
    const object = activitySessionObject(notice())
    return parseActivitySession({ ...object, app: { ...object.app, name } }, 'host.test')?.app.name
  }

  it('keeps 60 code points, as char_length counts them in the database', () => {
    const emoji = '\u{1F3B2}'.repeat(60)
    expect(nameOf(emoji)).toBe(emoji)
    expect(nameOf(`${emoji}!`)).toBe(emoji)
  })

  it('never splits a surrogate pair at the limit', () => {
    const name = nameOf(`${'a'.repeat(59)}\u{1F3B2}\u{1F3B2}`)!
    expect(name).toBe(`${'a'.repeat(59)}\u{1F3B2}`)
    expect(name.isWellFormed()).toBe(true)
  })

  it('replaces a lone surrogate the host sent, which jsonb refuses', () => {
    expect(nameOf('Chess \uD83C')).toBe('Chess \uFFFD')
  })

  it('is trimmed, and refused when nothing is left', () => {
    expect(nameOf('  Chess  ')).toBe('Chess')
    expect(nameOf('   ')).toBeUndefined()
  })
})

describe('isoDate', () => {
  it.each([
    ['2026-12-01T10:00:00Z', '2026-12-01T10:00:00.000Z'],
    ['2026-12-01T10:00:00+02:00', '2026-12-01T08:00:00.000Z'],
    ['Tue, 01 Dec 2026 10:00:00 GMT', '2026-12-01T10:00:00.000Z'],
    ['yesterday', null],
    ['-infinity', null],
    ['infinity', null],
    ['+010000-01-01T00:00:00Z', null],
    ['-000001-01-01T00:00:00Z', null],
    ['0000-01-01T00:00:00Z', null],
    ['', null],
    [12345, null],
    [null, null],
  ])('%s', (value, expected) => {
    expect(isoDate(value)).toBe(expected)
  })
})

describe('sameSiteOrigin', () => {
  it.each([
    ['https://host.test/x', 'https://host.test'],
    ['https://app.host.test', 'https://app.host.test'],
    ['https://test', null],
    ['https://evil.test', null],
  ])('%s', (value, expected) => {
    expect(sameSiteOrigin(value, 'host.test')).toBe(expected)
  })

  it('takes a parent domain of the host', () => {
    expect(sameSiteOrigin('https://example.org', 'chat.example.org')).toBe('https://example.org')
  })
})

describe('hostBuiltinVersions', () => {
  it('reads the built-ins\' versions from the host\'s catalog, once per 10 minutes', async () => {
    const fetchImpl = vi.fn(async (_url: string) => new Response(JSON.stringify({ v: 1, apps: [{ id: 'drawinphone', version: '1.0.0' }, { id: 'BAD', version: 'x' }] })))
    expect(await hostBuiltinVersions('https://host.test', fetchImpl as any)).toEqual(new Map([['drawinphone', '1.0.0']]))
    await hostBuiltinVersions('https://host.test', fetchImpl as any)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0][0]).toBe('https://host.test/activities/index.json')
  })

  it('is null when the catalog cannot be read', async () => {
    expect(await hostBuiltinVersions('https://down.test', (async () => { throw new Error('refused') }) as any)).toBeNull()
  })
})
