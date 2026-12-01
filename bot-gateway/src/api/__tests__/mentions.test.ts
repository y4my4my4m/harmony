/**
 * Member mentions of a bot's message: the account's name and host come from its profile, whatever
 * the bot sent (a gateway event names an author without a host).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { FakeDb } from '../../__tests__/fakeSupabase.js'

const BOT_ID = '00000000-0000-0000-0000-0000000000b0'
const CHANNEL_ID = '00000000-0000-0000-0000-0000000000c1'
const LOCAL_ALICE = '00000000-0000-0000-0000-0000000000a1'
const REMOTE_ALICE = '00000000-0000-0000-0000-0000000000a2'
const NOBODY = '00000000-0000-0000-0000-0000000000a9'

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn(), config: { bridge: { instanceDomain: 'harmony.test' } } }))

vi.mock('../../config/supabase.js', () => ({ supabase: { rpc: mocks.rpc, from: mocks.from }, config: mocks.config }))

import { resolveMentionParts } from '../messageContent.js'

let db: FakeDb

/** A mention as a bot writes one for an author it knows by id and name only. */
const asLocal = (userId: string, username = 'alice') =>
  ({ type: 'mention', userId, username, domain: 'harmony.test', isLocal: true, displayName: 'Alice' })

const resolve = (parts: unknown[]) => resolveMentionParts(parts as any[], CHANNEL_ID, BOT_ID)

beforeEach(() => {
  mocks.config.bridge.instanceDomain = 'harmony.test'
  db = new FakeDb({
    profiles: [
      { id: LOCAL_ALICE, username: 'alice', domain: 'harmony.test', is_local: true },
      { id: REMOTE_ALICE, username: 'alice', domain: 'elsewhere.test', is_local: false },
    ],
    channels: [{ id: CHANNEL_ID, server_id: 's1' }],
  })
  mocks.from.mockReset()
  mocks.from.mockImplementation((table: string) => db.from(table))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('member mention parts', () => {
  it('names a member of another instance by their own host', async () => {
    expect(await resolve([asLocal(REMOTE_ALICE), { type: 'text', text: ' joined' }])).toEqual([
      { type: 'mention', userId: REMOTE_ALICE, username: 'alice', domain: 'elsewhere.test', isLocal: false, displayName: 'Alice' },
      { type: 'text', text: ' joined' },
    ])
  })

  it('names a member of this instance by its configured host, without a scheme', async () => {
    const sent = { ...asLocal(LOCAL_ALICE), username: 'someone', domain: 'bot-gateway:3002' }
    const stored = [{ ...asLocal(LOCAL_ALICE), domain: 'harmony.test' }]
    expect(await resolve([sent])).toEqual(stored)
    mocks.config.bridge.instanceDomain = 'https://harmony.test/'
    expect(await resolve([sent])).toEqual(stored)
    mocks.config.bridge.instanceDomain = ''
    expect(await resolve([sent])).toEqual(stored)
  })

  it('fills in a mention of an account id alone', async () => {
    expect(await resolve([{ type: 'mention', userId: REMOTE_ALICE.toUpperCase() }])).toEqual([
      { type: 'mention', userId: REMOTE_ALICE, username: 'alice', domain: 'elsewhere.test', isLocal: false },
    ])
  })

  it('leaves other mentions as sent', async () => {
    const parts = [
      asLocal(NOBODY, 'ghost'),
      { type: 'mention', userId: 'unresolved-bob', username: 'bob', domain: 'elsewhere.test', isLocal: false },
      { type: 'mention', username: 'bob', domain: 'elsewhere.test' },
      { type: 'mention', userId: '@sam:matrix.test', username: 'sam', domain: 'matrix.test', isLocal: false, isBridged: true, bridgeSource: 'matrix' },
      { type: 'mention', userId: REMOTE_ALICE, username: 'dana', domain: 'discord.com', isLocal: false, isBridged: true, bridgeSource: 'discord' },
    ]
    db.tables.bridge_remote_optouts = []
    expect(await resolve(parts)).toEqual(parts)
  })

  it('keeps the parts when the lookup fails', async () => {
    db.failures.profiles = { message: 'timeout' }
    expect(await resolve([asLocal(REMOTE_ALICE)])).toEqual([asLocal(REMOTE_ALICE)])
  })

  it('looks each account up once, at most 100 a query', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `00000000-0000-0000-0001-${i.toString(16).padStart(12, '0')}`)
    db.tables.profiles = ids.map((id) => ({ id, username: `u${id.slice(-4)}`, domain: 'elsewhere.test', is_local: false }))
    const out = await resolve([...ids, ...ids].map((id) => asLocal(id)))
    expect(out).toHaveLength(500)
    expect(out.every((p) => p.domain === 'elsewhere.test' && p.isLocal === false)).toBe(true)
    expect(mocks.from.mock.calls.filter(([table]) => table === 'profiles')).toHaveLength(3)
    expect(mocks.from.mock.calls.some(([table]) => table === 'channels')).toBe(false)
  })
})
