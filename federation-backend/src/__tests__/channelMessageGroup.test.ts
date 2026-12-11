import { describe, it, expect, vi } from 'vitest'

// A channel message names its server by the Group's id (FEP-1b12 `audience`) and its channel and
// members under that id: the same strings from the host and from a member's instance. A third
// instance's relay check (groupRelay.ts relayRefusal) takes a member instance's Note on them.

const cfg = vi.hoisted(() => ({ INSTANCE_DOMAIN: 'member.test', PUBLIC_SUPABASE_URL: 'https://db.member.test', SUPABASE_URL: 'http://kong:8000' }))
vi.mock('../config/index.js', () => ({ default: cfg, config: cfg }))
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../activitypub/DeliveryQueue.js', () => ({
  DeliveryQueue: { enqueue: vi.fn(), sendToInbox: vi.fn() },
}))

const { channelMessageActivity } = await import('../activitypub/channelMessageActivity.js')
const { relayRefusal } = await import('../activitypub/groupRelay.js')
const { groupIdOf } = await import('../activitypub/groupId.js')

const S = '00000000-0000-4000-8000-000000000001'
const CHANNEL = '00000000-0000-4000-8000-000000000002'
const HOST_GROUP = `https://host.test/servers/${S}`
const COPY = { id: S, name: 'S', ap_id: HOST_GROUP, is_local_server: false }
const HOSTED = { id: S, name: 'S', ap_id: null, is_local_server: true }
const ANN = 'https://member.test/users/ann'

const message = (id = 'row-1') => ({
  id, author: { username: 'ann', federated_id: ANN }, content: [{ type: 'text', text: 'hi' }],
  created_at: '2026-12-11T00:00:00Z', updated_at: '2026-12-11T00:00:00Z', metadata: {},
})
const announce = (group: string, inner: any) => ({ id: `${group}/relays/1`, type: 'Announce', actor: group, object: inner })
const thirdCopy = { id: S, ap_id: HOST_GROUP, is_local_server: false }

describe('groupIdOf', () => {
  it('is the ap_id of a copy and this instance\'s actor URL of a server hosted here', () => {
    expect(groupIdOf(COPY)).toBe(HOST_GROUP)
    expect(groupIdOf(HOSTED)).toBe(`https://member.test/servers/${S}`)
    expect(groupIdOf({ id: S })).toBe(`https://member.test/servers/${S}`)
    expect(groupIdOf({ id: S, ap_id: 'not a url', is_local_server: false })).toBe(`https://member.test/servers/${S}`)
  })
})

describe('channelMessageActivity, server reference', () => {
  it('names a copy\'s server, channel and members under the host\'s Group id', () => {
    const { object, to, id } = channelMessageActivity(message(), COPY, CHANNEL, 'general', 'Create', 'host.test')
    expect(object.audience).toBe(HOST_GROUP)
    expect(object.context).toBe(`${HOST_GROUP}/channels/${CHANNEL}`)
    expect(to).toEqual([`${HOST_GROUP}/members`])
    expect(object['harmony:serverId']).toBe(S)
    // Ids minted here stay on this instance.
    expect(id).toBe(`https://member.test/servers/${S}/activities/row-1`)
    expect(object.id).toBe('https://member.test/messages/row-1')
  })

  it('sends the host\'s server id for a copy stored under another id', () => {
    const copy = { ...COPY, id: '00000000-0000-4000-8000-0000000000ff' }
    const { object } = channelMessageActivity(message(), copy, CHANNEL, 'general', 'Create', 'host.test')
    expect(object['harmony:serverId']).toBe(S)
    expect(object.audience).toBe(HOST_GROUP)
  })

  it('names a server hosted here under this instance\'s Group id', () => {
    const group = `https://member.test/servers/${S}`
    const { object, to } = channelMessageActivity(message(), HOSTED, CHANNEL, 'general', 'Create', 'peer.test')
    expect(object.audience).toBe(group)
    expect(object.context).toBe(`${group}/channels/${CHANNEL}`)
    expect(to).toEqual([`${group}/members`])
    expect(object['harmony:serverId']).toBe(S)
  })
})

describe('relayRefusal, server reference', () => {
  const note = (extra: Record<string, unknown> = {}) => ({
    type: 'Note', id: 'https://member.test/messages/row-9', attributedTo: ANN, content: '<p>hi</p>',
    context: `${HOST_GROUP}/channels/${CHANNEL}`, ...extra,
  })
  const create = (object: any) => ({ id: `${ANN}/activities/9`, type: 'Create', actor: ANN, object })

  it('takes the Note a member\'s instance builds for a copy', () => {
    const built = channelMessageActivity(message(), COPY, CHANNEL, 'general', 'Create', 'host.test')
    expect(relayRefusal(thirdCopy, announce(HOST_GROUP, built), 'third.test')).toBeNull()
  })

  it('takes a Note that names the Group in audience alone', () => {
    expect(relayRefusal(thirdCopy, announce(HOST_GROUP, create(note({ audience: HOST_GROUP }))), 'third.test')).toBeNull()
    expect(relayRefusal(thirdCopy, announce(HOST_GROUP, create(note({ audience: [{ id: HOST_GROUP, type: 'Group' }] }))), 'third.test')).toBeNull()
  })

  it('refuses a Note whose audience is another Group, whatever harmony:serverId says', () => {
    const other = 'https://host.test/servers/00000000-0000-4000-8000-0000000000aa'
    expect(relayRefusal(thirdCopy, announce(HOST_GROUP, create(note({ audience: other, 'harmony:serverId': S }))), 'third.test'))
      .toBe('Note names another server')
  })

  it('refuses a Note that names no server', () => {
    expect(relayRefusal(thirdCopy, announce(HOST_GROUP, create(note())), 'third.test')).toBe('Note names another server')
  })

  // Harmony before 1.9.10 on a member's instance: the channel URL is minted on that instance.
  it('takes the channel URL an older member instance mints on its own host', () => {
    const minted = `https://member.test/servers/${S}/channels/${CHANNEL}`
    expect(relayRefusal(thirdCopy, announce(HOST_GROUP, create(note({ context: minted, 'harmony:serverId': S }))), 'third.test')).toBeNull()
  })

  it('refuses a channel URL on a host that is neither the Group\'s nor the author\'s', () => {
    const elsewhere = `https://elsewhere.test/servers/${S}/channels/${CHANNEL}`
    expect(relayRefusal(thirdCopy, announce(HOST_GROUP, create(note({ context: elsewhere, 'harmony:serverId': S }))), 'third.test'))
      .toBe('Note is not in a channel of the Group')
    const otherServer = `https://member.test/servers/00000000-0000-4000-8000-0000000000aa/channels/${CHANNEL}`
    expect(relayRefusal(thirdCopy, announce(HOST_GROUP, create(note({ context: otherServer, 'harmony:serverId': S }))), 'third.test'))
      .toBe('Note is not in a channel of the Group')
  })
})
