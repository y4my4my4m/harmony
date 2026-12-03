import { describe, expect, it, vi } from 'vitest'

const cfg = vi.hoisted(() => ({ INSTANCE_DOMAIN: 'host.test', APP_URL: 'https://host.test', NODE_ENV: 'test', CORS_ORIGIN: '', ALLOW_FEDERATED_ACTIVITIES: true }))
vi.mock('../../config/index.js', () => ({ default: cfg, config: cfg }))
vi.mock('../../config/supabase.js', () => ({ getSupabaseClient: () => ({}) }))
vi.mock('../../activitypub/DeliveryQueue.js', () => ({ DeliveryQueue: { enqueue: vi.fn() } }))
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const { noticeDeliveries, sendDueActivityNotices } = await import('../notices.js')
import type { NoticeDeps } from '../notices.js'
import type { SessionNotice } from '../federation.js'

const SESSION = 'dddddddd-0000-4000-8000-000000000001'
const MESSAGE = 'aaaaaaaa-0000-4000-8000-000000000001'
const SERVER = 'bbbbbbbb-0000-4000-8000-000000000001'
const CHANNEL = 'cccccccc-0000-4000-8000-000000000001'
const CONVERSATION = 'eeeeeeee-0000-4000-8000-000000000001'

const app = { id: 'drawinphone', name: 'DrawinPhone', builtin: true, version: null, entry_sha: null, min_players: 2, max_players: 16 }
const alice = { id: '11111111-0000-4000-8000-000000000001', username: 'alice', federated_id: null, is_local: true }

function channelNotice(extra: Partial<SessionNotice> = {}): SessionNotice {
  return {
    id: SESSION, context: 'channel', status: 'active', started_at: '2026-12-01T10:00:00Z', ended_at: null,
    conversation_id: null, channel_id: CHANNEL, server_id: SERVER, app,
    message: { id: MESSAGE, created_at: '2026-12-01T10:00:00Z', conversation: null },
    starter: alice, players: [alice], player_count: 1, played: [], played_count: 0,
    conversation: null, channel: { name: 'games', server_name: 'Fun', federates: true },
    ...extra,
  }
}

function dmNotice(type: 'direct' | 'group', participants: SessionNotice['conversation'] extends infer C ? C extends { participants: infer P } ? P : never : never): SessionNotice {
  return {
    ...channelNotice(), context: type, channel_id: null, server_id: null, channel: null,
    conversation_id: CONVERSATION, conversation: { type, participants },
  }
}

function deps(extra: Partial<NoticeDeps> = {}): NoticeDeps & { delivered: any[]; sentRows: Array<[string, boolean]> } {
  const delivered: any[] = []
  const sentRows: Array<[string, boolean]> = []
  return {
    delivered,
    sentRows,
    claim: async () => [],
    notice: async () => null,
    sent: async (id, ended) => { sentRows.push([id, ended]) },
    channelGroups: async () => [
      { instance: 'peer.test', member_ap_ids: ['https://peer.test/users/zed'], shared_inbox: 'https://peer.test/inbox' },
      { instance: 'far.test', member_ap_ids: ['https://far.test/users/yan'] },
    ],
    software: async (host) => (host === 'masto.test' ? 'mastodon' : host === 'unknown.test' ? null : 'harmony'),
    conversationTag: async () => 'tag:host.test,2026:conversation-x',
    deliver: async (d) => { delivered.push(d) },
    enabled: async () => true,
    now: () => 1_800_000_000_000,
    ...extra,
  }
}

describe('activity session notices', () => {
  it('a channel notice is the Group\'s Create to each instance of members who view the channel', async () => {
    const d = deps()
    const out = await noticeDeliveries(channelNotice(), false, d)
    expect(out.map((o) => o.inbox)).toEqual(['https://peer.test/inbox', 'https://far.test/inbox'])
    const { activity, signer } = out[0]
    expect(signer).toEqual({ serverId: SERVER })
    expect(activity).toMatchObject({ type: 'Create', actor: `https://host.test/servers/${SERVER}`, to: ['https://peer.test/users/zed'] })
    expect(activity.object).toMatchObject({
      type: 'Note',
      id: `https://host.test/messages/${MESSAGE}`,
      attributedTo: `https://host.test/servers/${SERVER}`,
      context: `https://host.test/servers/${SERVER}/channels/${CHANNEL}`,
      'harmony:serverId': SERVER,
      'harmony:system': { type: 'activity_started', actor: 'https://host.test/users/alice' },
      'harmony:activitySession': { id: `https://host.test/activities/sessions/${SESSION}`, status: 'active' },
    })
  })

  it('a later send is an Update of the same Note, with its own activity id', async () => {
    const [first] = await noticeDeliveries(channelNotice(), true, deps())
    expect(first.activity.type).toBe('Update')
    expect(first.activity.id).toBe(`https://host.test/servers/${SERVER}/activities/${MESSAGE}/updates/1800000000000`)
    expect(first.activity.object.id).toBe(`https://host.test/messages/${MESSAGE}`)
    expect(first.activity.object.updated).toBeDefined()
  })

  it('the end says activity_ended', async () => {
    const [first] = await noticeDeliveries(channelNotice({ status: 'ended', ended_at: '2026-12-01T10:05:00Z', played: [alice], played_count: 1 }), true, deps())
    expect(first.activity.object['harmony:system'].type).toBe('activity_ended')
    expect(first.activity.object.content).toBe('<p>played DrawinPhone</p>')
  })

  it('a server that does not federate tells nobody', async () => {
    expect(await noticeDeliveries(channelNotice({ channel: { name: 'g', server_name: 'S', federates: false } }), false, deps())).toEqual([])
  })

  it('a DM notice is the starter\'s direct Note to its remote participants on Harmony or unknown software', async () => {
    const out = await noticeDeliveries(dmNotice('direct', [
      alice,
      { id: '22222222-0000-4000-8000-000000000001', username: 'zed', domain: 'peer.test', federated_id: 'https://peer.test/users/zed', is_local: false, inbox_url: 'https://peer.test/users/zed/inbox' },
    ]), false, deps())
    expect(out).toHaveLength(1)
    expect(out[0].inbox).toBe('https://peer.test/users/zed/inbox')
    expect(out[0].signer).toBe(alice.id)
    expect(out[0].activity).toMatchObject({ type: 'Create', actor: 'https://host.test/users/alice', to: ['https://peer.test/users/zed'] })
    expect(out[0].activity.object).toMatchObject({
      attributedTo: 'https://host.test/users/alice', directMessage: true, conversation: 'tag:host.test,2026:conversation-x',
      'harmony:system': { type: 'activity_started' },
    })
    expect(out[0].activity.object['harmony:conversationType']).toBeUndefined()
  })

  it('a group DM names the conversation, its local participants, and skips other software', async () => {
    const out = await noticeDeliveries(dmNotice('group', [
      alice,
      { id: '33333333-0000-4000-8000-000000000001', username: 'carol', domain: 'host.test', federated_id: null, is_local: true },
      { id: '22222222-0000-4000-8000-000000000001', username: 'zed', domain: 'peer.test', federated_id: 'https://peer.test/users/zed', is_local: false },
      { id: '44444444-0000-4000-8000-000000000001', username: 'mo', domain: 'masto.test', federated_id: 'https://masto.test/users/mo', is_local: false },
      { id: '55555555-0000-4000-8000-000000000001', username: 'un', domain: 'unknown.test', federated_id: 'https://unknown.test/users/un', is_local: false, shared_inbox_url: 'https://unknown.test/inbox' },
    ]), false, deps())
    expect(out.map((o) => o.inbox).sort()).toEqual(['https://peer.test/inbox', 'https://unknown.test/inbox'])
    expect(out[0].activity.object).toMatchObject({
      'harmony:conversationType': 'group',
      'harmony:conversationId': CONVERSATION,
      to: ['https://peer.test/users/zed', 'https://unknown.test/users/un', 'https://host.test/users/carol'],
    })
  })

  it('a DM with no participant elsewhere tells nobody', async () => {
    expect(await noticeDeliveries(dmNotice('direct', [alice]), false, deps())).toEqual([])
  })
})

describe('sendDueActivityNotices', () => {
  it('sends each claimed notice and records it, an ended one as gone', async () => {
    const d = deps({
      claim: async () => [{ session_id: SESSION, announced: false }],
      notice: async () => channelNotice({ status: 'ended', ended_at: '2026-12-01T10:05:00Z' }),
    })
    expect(await sendDueActivityNotices(d)).toBe(1)
    expect(d.delivered).toHaveLength(2)
    expect(d.sentRows).toEqual([[SESSION, true]])
  })

  it('with federated activities off, records the notice without sending it', async () => {
    const d = deps({
      claim: async () => [{ session_id: SESSION, announced: false }],
      notice: async () => channelNotice(),
      enabled: async () => false,
    })
    await sendDueActivityNotices(d)
    expect(d.delivered).toEqual([])
    expect(d.sentRows).toEqual([[SESSION, false]])
  })

  it('drops the row of a session that is gone', async () => {
    const d = deps({ claim: async () => [{ session_id: SESSION, announced: true }] })
    await sendDueActivityNotices(d)
    expect(d.sentRows).toEqual([[SESSION, true]])
  })
})
