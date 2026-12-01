import { describe, expect, it, vi } from 'vitest'

const cfg = vi.hoisted(() => ({ INSTANCE_DOMAIN: 'here.test', APP_URL: 'https://here.test', NODE_ENV: 'production', CORS_ORIGIN: '' }))
vi.mock('../../config/index.js', () => ({ default: cfg, config: cfg }))
vi.mock('../../config/supabase.js', () => ({ getSupabaseClient: () => ({}) }))
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const { receiveActivityNotice } = await import('../noticeInbound.js')
import type { InboundDeps } from '../noticeInbound.js'
import type { RemoteSessionInput } from '../remoteSessions.js'

const SESSION = 'dddddddd-0000-4000-8000-000000000001'
const MESSAGE = 'aaaaaaaa-0000-4000-8000-000000000001'
const SERVER = 'bbbbbbbb-0000-4000-8000-000000000001'
const CHANNEL = 'cccccccc-0000-4000-8000-000000000001'
const GROUP = `https://host.test/servers/${SERVER}`
const ALICE = 'https://host.test/users/alice'

function session(context: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'harmony:ActivitySession', id: `https://host.test/activities/sessions/${SESSION}`, v: 1,
    app: { id: 'drawinphone', name: 'DrawinPhone', builtin: true, version: null, entrySha256: null, minPlayers: 2, maxPlayers: 16 },
    context, status: 'active', startedAt: '2026-12-01T10:00:00Z', startedBy: ALICE, players: [ALICE], playerCount: 1,
    relay: { url: 'wss://host.test/api/federation/activities/socket', versions: [1] }, web: 'https://host.test',
    ...extra,
  }
}

function channelNote(extra: Record<string, unknown> = {}) {
  return {
    type: 'Note', id: `https://host.test/messages/${MESSAGE}`, attributedTo: GROUP, context: `${GROUP}/channels/${CHANNEL}`,
    'harmony:serverId': SERVER, 'harmony:system': { type: 'activity_started', actor: ALICE },
    'harmony:activitySession': session('channel'), published: '2026-12-01T10:00:00Z', ...extra,
  }
}

function dmNote(extra: Record<string, unknown> = {}) {
  return {
    type: 'Note', id: `https://host.test/messages/${MESSAGE}`, attributedTo: ALICE, directMessage: true,
    to: ['https://here.test/users/bob'], 'harmony:activitySession': session('direct'), ...extra,
  }
}

function deps(extra: Partial<InboundDeps> = {}): InboundDeps & { stored: RemoteSessionInput[] } {
  const stored: RemoteSessionInput[] = []
  return {
    stored,
    enabled: async () => true,
    groupRefusal: async (actor) => (actor === GROUP ? null : 'not the Group hosting the channel'),
    remoteProfile: async (url) => ({ id: url === ALICE ? 'p-alice' : 'p-other' }),
    localRecipients: async (urls) => (urls.includes('https://here.test/users/bob') ? ['p-bob'] : []),
    allowing: async (_sender, ids) => ids,
    conversation: async () => 'conv-1',
    store: async (input) => { stored.push(input); return 'stored' },
    ...extra,
  }
}

describe('a host\'s activity notice', () => {
  it('in a channel, from the Group hosting it, is stored in the copy', async () => {
    const d = deps()
    expect(await receiveActivityNotice({ type: 'Create', actor: GROUP }, channelNote(), d)).toBe('stored')
    expect(d.stored[0]).toMatchObject({ host: 'host.test', messageId: MESSAGE, target: { channel_id: CHANNEL }, starterId: 'p-alice' })
    expect(d.stored[0].session.sessionId).toBe(SESSION)
  })

  it('takes the Note\'s published time as an ISO time, and leaves out one that is not', async () => {
    for (const [published, createdAt] of [
      ['2026-12-01T12:00:00+02:00', '2026-12-01T10:00:00.000Z'],
      ['-infinity', undefined],
      ['not a date', undefined],
      [1764583200, undefined],
    ] as const) {
      const d = deps()
      expect(await receiveActivityNotice({ actor: GROUP }, channelNote({ published }), d)).toBe('stored')
      expect(d.stored[0].createdAt).toBe(createdAt)
    }
  })

  it('in a channel, from anyone else, is dropped', async () => {
    const d = deps()
    const outcome = await receiveActivityNotice({ type: 'Create', actor: 'https://host.test/servers/other' }, channelNote(), d)
    expect(outcome).toBe('not the Group hosting the channel')
    expect(d.stored).toEqual([])
  })

  it('in a DM, from its starter to a local participant, is stored in the conversation they hold', async () => {
    const d = deps()
    expect(await receiveActivityNotice({ type: 'Update', actor: ALICE }, dmNote(), d)).toBe('stored')
    expect(d.stored[0]).toMatchObject({ target: { conversation_id: 'conv-1' }, starterId: 'p-alice' })
  })

  it.each([
    ['from someone other than its starter', { type: 'Create', actor: 'https://host.test/users/mallory' }, dmNote(), 'a direct notice comes from its starter'],
    ['with no local recipient', { type: 'Create', actor: ALICE }, dmNote({ to: ['https://far.test/users/x'] }), 'no local recipient'],
    ['for a Note on another host', { type: 'Create', actor: ALICE }, dmNote({ id: `https://evil.test/messages/${MESSAGE}` }), `note https://evil.test/messages/${MESSAGE} is not a message on host.test`],
    ['naming a relay elsewhere', { type: 'Create', actor: ALICE },
      dmNote({ 'harmony:activitySession': session('direct', { relay: { url: 'wss://evil.test/socket', versions: [1] } }) }), 'malformed harmony:activitySession'],
  ])('in a DM %s is dropped', async (_name, activity, note, reason) => {
    const d = deps()
    expect(await receiveActivityNotice(activity, note, d)).toBe(reason)
    expect(d.stored).toEqual([])
  })

  it('in a DM never opens a conversation', async () => {
    const d = deps({ conversation: async () => null })
    expect(await receiveActivityNotice({ type: 'Create', actor: ALICE }, dmNote(), d)).toBe('no conversation here')
  })

  it('in a DM is dropped when every recipient refuses DMs from the sender', async () => {
    const d = deps({ allowing: async () => [] })
    expect(await receiveActivityNotice({ type: 'Create', actor: ALICE }, dmNote(), d)).toBe('every recipient refuses DMs from the sender')
  })

  it('is dropped while activities with other instances are off', async () => {
    const d = deps({ enabled: async () => false })
    expect(await receiveActivityNotice({ type: 'Create', actor: GROUP }, channelNote(), d)).toBe('activities from other instances are off')
  })
})
