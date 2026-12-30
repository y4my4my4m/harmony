import { describe, it, expect, vi, beforeEach } from 'vitest'
import express from 'express'
import supertest from 'supertest'

// Harmony as the reading instance: every read of a remote server's Group,
// channels or members is signed, as a local member where one reads on its
// own behalf and as the instance actor otherwise.

vi.mock('../config/index.js', () => ({
  default: { INSTANCE_DOMAIN: 'harmony.test', VERSION: 'test' },
  config: { INSTANCE_DOMAIN: 'harmony.test' },
}))
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../middleware/errorHandler.js', () => ({
  asyncHandler: (fn: any) => (req: any, res: any, next: any) => fn(req, res, next).catch(next),
}))
vi.mock('../middleware/rateLimit.js', () => ({
  discoveryLimiter: (_req: any, _res: any, next: any) => next(),
}))
vi.mock('../utils/ssrfProtection.js', () => ({
  safeFetch: vi.fn(),
  validateExternalHostname: vi.fn(),
}))
vi.mock('../middleware/auth.js', () => ({
  localProfileIdFromBearer: vi.fn(async (header?: string) =>
    header?.startsWith('Bearer ') ? header.slice(7) : null),
}))
vi.mock('../activitypub/SignatureService.js', () => ({
  SignatureService: { signedApFetch: vi.fn(), verifySignature: vi.fn() },
}))
vi.mock('../activitypub/DeliveryQueue.js', () => ({
  DeliveryQueue: { sendToInbox: vi.fn(async () => undefined) },
}))
vi.mock('../activitypub/ActivityProcessor.js', () => ({
  ActivityProcessor: {
    ensureRemoteUser: vi.fn(async (url: string) => ({ id: 'author-profile', username: 'author', federated_id: url })),
  },
}))

const GROUP = 'https://remote.test/servers/11111111-1111-4111-8111-111111111111'
const REF = 'ref-1'
const CHANNEL = '22222222-2222-4222-8222-222222222222'
const STRAY = '33333333-3333-4333-8333-333333333333'
const LOCAL_CHANNEL = '44444444-4444-4444-8444-444444444444'

let db: Record<string, any[]>
let canViewChannel = true
const writes: Array<{ table: string; op: string; rows: any; filters?: Record<string, unknown> }> = []

function freshDb(): Record<string, any[]> {
  return {
    servers: [
      { id: REF, ap_id: GROUP, is_local_server: false, federation_metadata: {} },
      { id: 'other-ref', ap_id: 'https://elsewhere.test/servers/x', is_local_server: false, federation_metadata: {} },
      { id: 'local-server', ap_id: null, is_local_server: true },
    ],
    channels: [
      { id: CHANNEL, name: 'general', ap_id: `${GROUP}/channels/${CHANNEL}`, is_remote: true, server_id: REF,
        server: { id: REF, ap_id: GROUP, is_local_server: false } },
      { id: STRAY, name: 'stray', ap_id: `https://evil.test/servers/9/channels/${STRAY}`, is_remote: true, server_id: REF,
        server: { id: REF, ap_id: GROUP, is_local_server: false } },
      { id: LOCAL_CHANNEL, name: 'local', ap_id: null, is_remote: false, server_id: 'local-server',
        server: { id: 'local-server', ap_id: null, is_local_server: true } },
    ],
    channel_categories: [],
    user_servers: [
      { server_id: REF, user_id: 'remote-early', status: 'accepted', created_at: '2026-01-01' },
      { server_id: REF, user_id: 'bob', status: 'accepted', created_at: '2026-01-02' },
      { server_id: REF, user_id: 'carol', status: 'accepted', created_at: '2026-01-03' },
      { server_id: REF, user_id: 'pat', status: 'pending', created_at: '2026-01-04' },
      { server_id: REF, user_id: 'bea', status: 'banned', created_at: '2026-01-05' },
    ],
    profiles: [
      { id: 'remote-early', is_local: false },
      { id: 'bob', is_local: true },
      { id: 'carol', is_local: true },
      { id: 'pat', is_local: true },
      { id: 'bea', is_local: true },
      { id: 'alice', is_local: true },
      { id: 'dan', is_local: true, auth_user_id: 'auth-dan', username: 'dan', federated_id: 'https://harmony.test/users/dan' },
    ],
    messages: [
      { id: 'cached-1', channel_id: CHANNEL, content: [{ type: 'text', text: 'cached' }], created_at: '2026-01-01' },
    ],
  }
}

function query(table: string) {
  const filters: Array<(r: any) => boolean> = []
  const eqs: Record<string, unknown> = {}
  let op: 'select' | 'update' | 'delete' = 'select'
  let updateRows: any
  let returning = false
  const rows = () => (db[table] || []).filter(r => filters.every(f => f(r)))
  const settle = () => {
    if (op === 'update') {
      writes.push({ table, op: 'update', rows: updateRows, filters: { ...eqs } })
      const hit = rows()
      for (const r of hit) Object.assign(r, updateRows)
      return { data: returning ? hit.map(r => ({ id: r.id })) : null, error: null }
    }
    if (op === 'delete') {
      writes.push({ table, op: 'delete', rows: null, filters: { ...eqs } })
      const gone = new Set(rows())
      db[table] = (db[table] || []).filter(r => !gone.has(r))
      return { data: null, error: null }
    }
    return { data: rows(), error: null }
  }
  const q: any = {
    select: () => { if (op === 'update') returning = true; return q },
    eq: (col: string, val: unknown) => { eqs[col] = val; filters.push(r => r[col] === val); return q },
    in: (col: string, vals: unknown[]) => { filters.push(r => vals.includes(r[col])); return q },
    not: (col: string, operator: string, value: unknown) => {
      eqs[`not.${col}.${operator}`] = value
      // cs on a jsonb array of objects: some element holds every key of each wanted object.
      if (operator === 'cs') {
        const wanted = JSON.parse(String(value)) as Array<Record<string, unknown>>
        filters.push(r => !wanted.every(w => (r[col] ?? []).some((part: any) =>
          Object.entries(w).every(([k, v]) => part?.[k] === v))))
      }
      return q
    },
    // Fixture rows are stored in created_at order.
    order: () => q,
    limit: () => q,
    range: () => q,
    maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
    single: () => Promise.resolve(rows()[0] ? { data: rows()[0], error: null } : { data: null, error: { message: 'none' } }),
    update: (r: any) => { op = 'update'; updateRows = r; return q },
    delete: () => { op = 'delete'; return q },
    insert: (r: any) => {
      writes.push({ table, op: 'insert', rows: r })
      ;(db[table] ??= []).push(...(Array.isArray(r) ? r : [r]))
      return Promise.resolve({ error: null })
    },
    // onConflict id, ignoreDuplicates: a row comes back only when inserted.
    upsert: (r: any) => {
      writes.push({ table, op: 'upsert', rows: r })
      const held = r.id !== undefined && (db[table] || []).some(row => row.id === r.id)
      if (!held) (db[table] ??= []).push({ ...r })
      const u: any = { select: () => u, maybeSingle: () => Promise.resolve({ data: held ? null : { id: r.id ?? 'cached' }, error: null }) }
      return u
    },
    then: (resolve: any, reject: any) => Promise.resolve(settle()).then(resolve, reject),
  }
  return q
}

vi.mock('../config/supabase.js', () => ({
  getSupabaseClient: () => ({
    from: query,
    rpc: vi.fn(async (name: string) => ({ data: name === 'can_view_channel' ? canViewChannel : [], error: null })),
  }),
  getSupabaseClientWithAuth: (token: string) => ({
    auth: {
      getUser: async () => (token === 'dan-token'
        ? { data: { user: { id: 'auth-dan' } }, error: null }
        : { data: { user: null }, error: { message: 'invalid' } }),
    },
  }),
}))

const { default: discoveryRouter, ServerDiscoveryService } = await import('../services/ServerDiscoveryService.js')
const { SignatureService } = await import('../activitypub/SignatureService.js')
const { safeFetch } = await import('../utils/ssrfProtection.js')
const { DeliveryQueue } = await import('../activitypub/DeliveryQueue.js')

const signedApFetch = vi.mocked(SignatureService.signedApFetch)
const json = (doc: unknown, status = 200) => new Response(JSON.stringify(doc), { status })

function app() {
  const a = express()
  a.use(express.json())
  a.use('/', discoveryRouter)
  return a
}

beforeEach(() => {
  canViewChannel = true
  db = freshDb()
  writes.length = 0
  signedApFetch.mockReset()
  vi.mocked(safeFetch).mockReset()
})

describe('GET /channels/:id/messages (remote channel proxy)', () => {
  const page = {
    type: 'OrderedCollectionPage',
    orderedItems: [{
      type: 'Note',
      id: 'https://remote.test/messages/55555555-5555-4555-8555-555555555555',
      attributedTo: 'https://remote.test/users/dora',
      content: '<p>hello</p>',
      published: '2026-01-01T00:00:00Z',
    }],
  }

  it('requires a bearer token and fetches nothing without one', async () => {
    const res = await supertest(app()).get(`/channels/${CHANNEL}/messages`)
    expect(res.status).toBe(401)
    expect(signedApFetch).not.toHaveBeenCalled()
    expect(safeFetch).not.toHaveBeenCalled()
  })

  it('signs the fetch as the requesting member and sends no unsigned attempt', async () => {
    signedApFetch.mockResolvedValue(json(page))
    const res = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')

    expect(res.status).toBe(200)
    expect(res.body.source).toBe('remote')
    expect(res.body.messages).toHaveLength(1)
    expect(signedApFetch).toHaveBeenCalledTimes(1)
    const [url, opts] = signedApFetch.mock.calls[0]
    expect(url).toBe(`${GROUP}/channels/${CHANNEL}/messages?page=1`)
    expect(opts?.signAs).toBe('bob')
    expect(safeFetch).not.toHaveBeenCalled()
  })

  it('caches a Note the host marks encrypted as an encrypted row, and flags one cached before', async () => {
    const ID = '66666666-6666-4666-8666-666666666666'
    signedApFetch.mockResolvedValue(json({
      type: 'OrderedCollectionPage',
      orderedItems: [{
        type: 'Note',
        id: `https://remote.test/messages/${ID}`,
        attributedTo: 'https://remote.test/users/dora',
        content: 'fEBp9GBlxXjPksV6f8hVMr99DMNFf1s7voAuhybA',
        published: '2026-01-01T00:00:00Z',
        'harmony:encrypted': true,
      }],
    }))
    writes.length = 0
    const res = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')

    expect(res.status).toBe(200)
    expect(res.body.messages[0].encrypted).toBe(true)
    const cached = writes.find((w) => w.table === 'messages' && w.op === 'upsert')
    expect(cached?.rows).toMatchObject({ id: ID, encrypted: true })
    const flagged = writes.find((w) => w.table === 'messages' && w.op === 'update')
    expect(flagged).toMatchObject({ rows: { encrypted: true }, filters: { id: ID, channel_id: CHANNEL, encrypted: false } })
  })

  it('fills in the files of a row cached without them', async () => {
    const ID = '77777777-7777-4777-8777-777777777777'
    signedApFetch.mockResolvedValue(json({
      type: 'OrderedCollectionPage',
      orderedItems: [{
        type: 'Note',
        id: `https://remote.test/messages/${ID}`,
        attributedTo: 'https://remote.test/users/dora',
        content: '<p>look</p>',
        published: '2026-01-01T00:00:00Z',
        'harmony:rawContent': [
          { type: 'text', text: 'look' },
          { type: 'file', fileType: 'image', url: 'https://remote.test/media/c/x/a.png?to=harmony.test&sig=s', fileName: 'a.png' },
        ],
      }],
    }))
    writes.length = 0
    await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')
    const filled = writes.find((w) => w.table === 'messages' && w.op === 'update')
    expect(filled?.rows.content).toEqual([
      { type: 'text', text: 'look' },
      { type: 'file', fileType: 'image', url: 'https://remote.test/media/c/x/a.png?to=harmony.test&sig=s', fileName: 'a.png' },
    ])
    expect(filled?.filters).toMatchObject({ id: ID, channel_id: CHANNEL, 'not.content.cs': JSON.stringify([{ type: 'file' }]) })
  })

  it('counts the rows it inserts or completes, and returns the cached parts', async () => {
    const HELD = '77777777-7777-4777-8777-777777777777'
    const NEW = '88888888-8888-4888-8888-888888888888'
    const file = { type: 'file', fileType: 'image', url: 'https://remote.test/media/c/x/a.png?to=harmony.test&sig=s', fileName: 'a.png' }
    db.messages.push({ id: HELD, channel_id: CHANNEL, user_id: 'author-profile', content: [{ type: 'text', text: 'look' }], created_at: '2026-01-01' })
    const note = (id: string, parts: any[]) => ({
      type: 'Note',
      id: `https://remote.test/messages/${id}`,
      attributedTo: 'https://remote.test/users/dora',
      content: '<p>look</p>',
      published: '2026-01-01T00:00:00Z',
      'harmony:rawContent': parts,
    })
    // A Response body reads once: a fresh one per fetch.
    signedApFetch.mockImplementation(async () => json({
      type: 'OrderedCollectionPage',
      orderedItems: [note(HELD, [{ type: 'text', text: 'look' }, file]), note(NEW, [file])],
    }))

    const first = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')
    expect(first.body.changed).toBe(2)
    expect(first.body.messages.map((m: any) => m.content)).toEqual([[{ type: 'text', text: 'look' }, file], [file]])

    const again = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')
    expect(again.body.source).toBe('remote')
    expect(again.body.changed).toBe(0)
  })

  it('leaves a row of another author that a Note\'s id names', async () => {
    const HELD = '99999999-9999-4999-8999-999999999999'
    const file = { type: 'file', fileType: 'image', url: 'https://remote.test/x.png', fileName: 'x.png' }
    const held = { id: HELD, channel_id: CHANNEL, user_id: 'someone-else', encrypted: false, content: [{ type: 'text', text: 'mine' }], created_at: '2026-01-01' }
    db.messages.push(held)
    signedApFetch.mockImplementation(async () => json({
      type: 'OrderedCollectionPage',
      orderedItems: [{
        type: 'Note',
        id: `https://elsewhere.test/messages/${HELD}`,
        attributedTo: 'https://elsewhere.test/users/mallory',
        content: 'forged',
        published: '2026-01-01T00:00:00Z',
        'harmony:encrypted': true,
        'harmony:rawContent': [{ type: 'text', text: 'forged' }, file],
      }],
    }))
    const res = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')
    expect(res.status).toBe(200)
    expect(held.content).toEqual([{ type: 'text', text: 'mine' }])
    expect(held.encrypted).toBe(false)
  })

  it('caches a plain Note as a plain row and flags nothing', async () => {
    signedApFetch.mockResolvedValue(json(page))
    writes.length = 0
    await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')
    expect(writes.find((w) => w.table === 'messages' && w.op === 'upsert')?.rows).toMatchObject({ encrypted: false })
    expect(writes.some((w) => w.table === 'messages' && w.op === 'update')).toBe(false)
  })

  it('signs as a pending member: the host holds the membership', async () => {
    signedApFetch.mockResolvedValue(json(page))
    const res = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer pat')
    expect(res.status).toBe(200)
    expect(signedApFetch.mock.calls[0][1]?.signAs).toBe('pat')
  })

  it.each(['alice', 'bea'])('is 404 for %s, who is not a member, without contacting the host', async (user) => {
    const res = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', `Bearer ${user}`)
    expect(res.status).toBe(404)
    expect(signedApFetch).not.toHaveBeenCalled()
  })

  it('is 404 for a local channel', async () => {
    const res = await supertest(app()).get(`/channels/${LOCAL_CHANNEL}/messages`).set('Authorization', 'Bearer bob')
    expect(res.status).toBe(404)
    expect(signedApFetch).not.toHaveBeenCalled()
  })

  it('never signs a fetch to a channel outside its server\'s Group', async () => {
    const res = await supertest(app()).get(`/channels/${STRAY}/messages`).set('Authorization', 'Bearer bob')
    expect(res.status).toBe(404)
    expect(signedApFetch).not.toHaveBeenCalled()
  })

  it.each([401, 403, 404, 410])('passes a %i refusal through as 404, not the local cache', async (status) => {
    signedApFetch.mockResolvedValue(json({}, status))
    const res = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')
    expect(res.status).toBe(404)
    expect(res.body.messages).toBeUndefined()
  })

  it('serves cached rows to an accepted member when the host is down', async () => {
    signedApFetch.mockResolvedValue(json({}, 503))
    const res = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')
    expect(res.status).toBe(200)
    expect(res.body.source).toBe('cache')
    expect(res.body.messages.map((m: any) => m.id)).toEqual(['cached-1'])
  })

  it('serves no cached rows of a channel the member cannot view', async () => {
    signedApFetch.mockResolvedValue(json({}, 503))
    canViewChannel = false
    const res = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')
    expect(res.status).toBe(404)
    expect(res.body.messages).toBeUndefined()
  })

  describe('system notices', () => {
    const NOTICE = '66666666-6666-4666-8666-666666666666'
    const groupNote = (system: unknown) => ({
      type: 'Note',
      id: `https://remote.test/messages/${NOTICE}`,
      attributedTo: GROUP,
      content: 'Dan joined the server',
      published: '2026-01-02T00:00:00Z',
      'harmony:system': system,
    })
    const ensureRemoteUser = async () =>
      vi.mocked((await import('../activitypub/ActivityProcessor.js')).ActivityProcessor['ensureRemoteUser'])

    beforeEach(async () => {
      ;(await ensureRemoteUser()).mockImplementation(async (url: string) =>
        url === 'https://harmony.test/users/dan'
          ? { id: 'dan', username: 'dan', federated_id: url } as any
          : { id: 'author-profile', username: 'author', federated_id: url } as any)
    })

    it('caches the Group\'s join notice as an authorless system row naming the local profile', async () => {
      signedApFetch.mockResolvedValue(json({
        type: 'OrderedCollectionPage',
        orderedItems: [groupNote({ type: 'member_join', subject: 'https://harmony.test/users/dan' })],
      }))
      const res = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')

      expect(res.status).toBe(200)
      expect(res.body.messages).toEqual([expect.objectContaining({
        id: NOTICE,
        is_system: true,
        author: null,
        metadata: expect.objectContaining({ type: 'member_join', subject_id: 'dan' }),
      })])
      const upsert = writes.find(w => w.table === 'messages' && w.op === 'upsert')!
      expect(upsert.rows).toMatchObject({
        id: NOTICE,
        channel_id: CHANNEL,
        is_system: true,
        content: [{ type: 'text', text: 'Dan joined the server' }],
        metadata: { type: 'member_join', subject_id: 'dan', federated: true, ap_id: `https://remote.test/messages/${NOTICE}` },
      })
      expect(upsert.rows.user_id).toBeUndefined()
      expect((await ensureRemoteUser()).mock.calls.map(c => c[0])).not.toContain(GROUP)
    })

    it('caches a pin\'s notice naming the message by its id on the host, none for another instance\'s message not held', async () => {
      const PINNED = '77777777-7777-4777-8777-777777777777'
      const pin = (message: string) => groupNote({ type: 'message_pinned', actor: 'https://harmony.test/users/dan', message })
      for (const [message, id] of [[`https://remote.test/messages/${PINNED}`, PINNED], [`https://third.test/messages/${PINNED}`, undefined]] as const) {
        writes.length = 0
        signedApFetch.mockResolvedValue(json({ type: 'OrderedCollectionPage', orderedItems: [pin(message)] }))
        await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')
        const { metadata } = writes.find(w => w.table === 'messages' && w.op === 'upsert')!.rows
        expect([metadata.type, metadata.actor_id, metadata.message_id]).toEqual(['message_pinned', 'dan', id])
      }
    })

    it('drops a malformed notice from the Group without resolving the Group as a member', async () => {
      signedApFetch.mockResolvedValue(json({
        type: 'OrderedCollectionPage',
        orderedItems: [groupNote({ type: 'automod_alert' }), page.orderedItems[0]],
      }))
      const res = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')

      expect(res.body.messages.map((m: any) => m.content)).toEqual([[{ type: 'text', text: 'hello' }]])
      expect(writes.filter(w => w.op === 'upsert').map(w => w.rows.is_system)).toEqual([undefined])
      expect((await ensureRemoteUser()).mock.calls.map(c => c[0])).not.toContain(GROUP)
    })

    it('keeps a member\'s Note carrying the marker an ordinary message', async () => {
      signedApFetch.mockResolvedValue(json({
        type: 'OrderedCollectionPage',
        orderedItems: [{ ...page.orderedItems[0], 'harmony:system': { type: 'member_join', subject: 'https://harmony.test/users/dan' } }],
      }))
      const res = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer bob')

      expect(res.body.messages[0].is_system).toBeUndefined()
      expect(res.body.messages[0].author).toMatchObject({ id: 'author-profile' })
      const upsert = writes.find(w => w.op === 'upsert')!
      expect(upsert.rows).toMatchObject({ user_id: 'author-profile' })
      expect(upsert.rows.is_system).toBeUndefined()
    })
  })

  it('serves no cached rows to a pending member', async () => {
    signedApFetch.mockRejectedValue(new Error('connect ECONNREFUSED'))
    const res = await supertest(app()).get(`/channels/${CHANNEL}/messages`).set('Authorization', 'Bearer pat')
    expect(res.status).toBe(502)
    expect(res.body.messages).toBeUndefined()
  })
})

describe('signer selection for background reads', () => {
  it('picks the earliest accepted local member, never a remote or pending one', async () => {
    await expect(ServerDiscoveryService.pickSigningMember(REF)).resolves.toBe('bob')
  })

  it('has no signer for a server without local accepted members', async () => {
    db.user_servers = db.user_servers.filter(m => m.user_id === 'remote-early' || m.status !== 'accepted')
    await expect(ServerDiscoveryService.pickSigningMember(REF)).resolves.toBeNull()
  })

  it('skips the sync, fetching nothing, when no local member can sign', async () => {
    db.user_servers = []
    await ServerDiscoveryService.syncRemoteServer(REF)
    expect(signedApFetch).not.toHaveBeenCalled()
    expect(safeFetch).not.toHaveBeenCalled()
  })

  it('signs the sync as a local member when none is named', async () => {
    signedApFetch.mockResolvedValue(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'R', 'harmony:channels': [] }))
    await ServerDiscoveryService.syncRemoteServer(REF)
    expect(signedApFetch).toHaveBeenCalledTimes(1)
    expect(signedApFetch.mock.calls[0][0]).toBe(GROUP)
    expect(signedApFetch.mock.calls[0][1]?.signAs).toBe('bob')
    expect(safeFetch).not.toHaveBeenCalled()
  })

  it('signs the sync as the named user', async () => {
    signedApFetch.mockResolvedValue(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'R', 'harmony:channels': [] }))
    await ServerDiscoveryService.syncRemoteServer(REF, { asUserId: 'carol' })
    expect(signedApFetch.mock.calls[0][1]?.signAs).toBe('carol')
  })

  it('leaves the reference untouched when the Group answers with the non-member stub', async () => {
    signedApFetch.mockResolvedValue(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'Stub' }))
    await ServerDiscoveryService.syncRemoteServer(REF)
    expect(writes).toEqual([])
  })

  it('leaves the reference untouched when the Group names another id on its host', async () => {
    signedApFetch.mockResolvedValue(json({
      type: 'Group', id: 'https://remote.test/servers/other', inbox: 'https://remote.test/servers/other/inbox',
      name: 'Other', 'harmony:channels': [],
    }))
    await ServerDiscoveryService.syncRemoteServer(REF)
    expect(writes).toEqual([])
  })

  // chatServerType.ts
  it('reads a chat server typed Organization, and no Organization account', async () => {
    signedApFetch.mockResolvedValue(json({ type: 'Organization', id: GROUP, inbox: `${GROUP}/inbox`, name: 'R', 'harmony:type': 'ChatServer' }))
    expect((await ServerDiscoveryService.fetchServerByUrl(GROUP))?.name).toBe('R')

    signedApFetch.mockResolvedValue(json({ type: 'Organization', id: GROUP, inbox: `${GROUP}/inbox`, name: 'Acme' }))
    expect(await ServerDiscoveryService.fetchServerByUrl(GROUP)).toBeNull()
  })

  it('signs a Group fetch as the instance actor when no member is named', async () => {
    signedApFetch.mockResolvedValue(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox` }))
    await ServerDiscoveryService.fetchServerByUrl(GROUP)
    expect(signedApFetch).toHaveBeenCalledTimes(1)
    expect(signedApFetch.mock.calls[0][1]?.signAs).toBeUndefined()
    expect(safeFetch).not.toHaveBeenCalled()
  })

  it('refuses to sign a members fetch off the server\'s host', async () => {
    await ServerDiscoveryService.syncRemoteServerMembers(REF, 'https://evil.test/members', { signAs: 'bob', serverApId: GROUP })
    expect(signedApFetch).not.toHaveBeenCalled()
    expect(safeFetch).not.toHaveBeenCalled()
  })

  it('signs a members fetch on the server\'s host', async () => {
    signedApFetch.mockResolvedValue(json({ orderedItems: [] }))
    await ServerDiscoveryService.syncRemoteServerMembers(REF, `${GROUP}/members`, { signAs: 'bob', serverApId: GROUP })
    expect(signedApFetch.mock.calls[0][0]).toBe(`${GROUP}/members?page=1`)
    expect(signedApFetch.mock.calls[0][1]?.signAs).toBe('bob')
  })

  it('reads every page of the members collection, never a next page on another origin', async () => {
    signedApFetch
      .mockResolvedValueOnce(json({ orderedItems: [], next: `${GROUP}/members?page=2` }))
      .mockResolvedValueOnce(json({ orderedItems: [], next: 'https://evil.test/members?page=3' }))
    await ServerDiscoveryService.syncRemoteServerMembers(REF, `${GROUP}/members`, { signAs: 'bob', serverApId: GROUP })
    expect(signedApFetch.mock.calls.map((c) => c[0])).toEqual([`${GROUP}/members?page=1`, `${GROUP}/members?page=2`])
    expect(signedApFetch.mock.calls[1][1]?.signAs).toBe('bob')
  })
})

describe('POST /servers/join', () => {
  it('reads the joined Group again signed as the joiner, so a private one yields its channels', async () => {
    signedApFetch
      .mockResolvedValueOnce(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'Stub' }))
      .mockResolvedValue(json({
        type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'Full',
        'harmony:channels': [{ id: `${GROUP}/channels/${CHANNEL}`, type: 'harmony:TextChannel', name: 'general' }],
      }))

    const res = await supertest(app())
      .post('/servers/join')
      .set('Authorization', 'Bearer dan-token')
      .send({ serverUrl: GROUP, userId: 'dan', inviteCode: 'CODE' })

    expect(res.status).toBe(200)
    expect(safeFetch).not.toHaveBeenCalled()
    expect(signedApFetch).toHaveBeenCalledTimes(2)
    expect(signedApFetch.mock.calls[0][1]?.signAs).toBeUndefined()
    expect(signedApFetch.mock.calls[1][0]).toBe(GROUP)
    expect(signedApFetch.mock.calls[1][1]?.signAs).toBe('dan')
  })

  it('stores the id of the Join it sends on the membership', async () => {
    signedApFetch.mockResolvedValue(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'Open' }))
    vi.mocked(DeliveryQueue.sendToInbox).mockClear()

    const res = await supertest(app())
      .post('/servers/join')
      .set('Authorization', 'Bearer dan-token')
      .send({ serverUrl: GROUP, userId: 'dan', inviteCode: 'CODE' })

    expect(res.status).toBe(200)
    const sent: any = vi.mocked(DeliveryQueue.sendToInbox).mock.calls[0][1]
    expect(sent.type).toBe('Join')
    const inserted = writes.find(w => w.table === 'user_servers' && w.op === 'insert')
    expect(inserted?.rows).toMatchObject({ server_id: REF, user_id: 'dan', join_activity_id: sent.id })
  })
})

describe('POST /servers/join, refused', () => {
  const REJECT = 'Federation is disabled on this server'

  // The host answers inside the delivery: the inbox stores its Reject, and processing it deletes
  // the membership, before the Join's POST returns.
  function rejectOnDelivery(summary?: string) {
    vi.mocked(DeliveryQueue.sendToInbox).mockImplementationOnce(async (_inbox: string, activity: any) => {
      db.ap_activities = [{
        ap_type: 'Reject',
        actor_ap_id: GROUP,
        activity_data: { type: 'Reject', actor: GROUP, object: activity, ...(summary ? { summary } : {}) },
      }]
      db.user_servers = db.user_servers.filter(r => !(r.server_id === REF && r.user_id === 'dan'))
    })
  }

  it("fails with the Reject's summary and leaves no membership", async () => {
    signedApFetch.mockResolvedValue(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'Closed' }))
    rejectOnDelivery(REJECT)

    const res = await supertest(app())
      .post('/servers/join')
      .set('Authorization', 'Bearer dan-token')
      .send({ serverUrl: GROUP, userId: 'dan', inviteCode: 'CODE' })

    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ code: 'join_rejected', reason: REJECT, error: REJECT })
    expect(db.user_servers.some(r => r.user_id === 'dan')).toBe(false)
  })

  it('fails without a reason when the Reject gives none', async () => {
    signedApFetch.mockResolvedValue(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'Closed' }))
    rejectOnDelivery()

    const res = await supertest(app())
      .post('/servers/join')
      .set('Authorization', 'Bearer dan-token')
      .send({ serverUrl: GROUP, userId: 'dan', inviteCode: 'CODE' })

    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ code: 'join_rejected', reason: null })
  })

  it('refuses a Group that says it takes no members from other instances, before creating or sending anything', async () => {
    // A 1.8.10 host's stub for a server with federation off: no name.
    signedApFetch.mockResolvedValue(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, 'harmony:federationEnabled': false }))
    db.servers = db.servers.filter(r => r.ap_id !== GROUP)
    vi.mocked(DeliveryQueue.sendToInbox).mockClear()

    const res = await supertest(app())
      .post('/servers/join')
      .set('Authorization', 'Bearer dan-token')
      .send({ serverUrl: GROUP, userId: 'dan', inviteCode: 'CODE' })

    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ code: 'join_rejected' })
    expect(writes.filter(w => w.table === 'servers' && w.op === 'insert')).toEqual([])
    expect(DeliveryQueue.sendToInbox).not.toHaveBeenCalled()
  })

  it('does not report a refusal for a membership removed without a Reject of this Join', async () => {
    signedApFetch.mockResolvedValue(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'Open' }))
    // The Group's Remove, processed during this Join, removes the row.
    vi.mocked(DeliveryQueue.sendToInbox).mockImplementationOnce(async () => {
      db.user_servers = db.user_servers.filter(r => !(r.server_id === REF && r.user_id === 'dan'))
    })

    const res = await supertest(app())
      .post('/servers/join')
      .set('Authorization', 'Bearer dan-token')
      .send({ serverUrl: GROUP, userId: 'dan', inviteCode: 'CODE' })

    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'join_unconfirmed' })
    expect(writes.some(w => w.table === 'user_servers' && w.op === 'delete')).toBe(false)
  })

  it('refuses a server this instance blocked, sending and recording nothing', async () => {
    signedApFetch.mockResolvedValue(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'Open' }))
    db.instance_server_blocks = [{ server_id: REF, blocked: true }]
    vi.mocked(DeliveryQueue.sendToInbox).mockClear()

    const res = await supertest(app())
      .post('/servers/join')
      .set('Authorization', 'Bearer dan-token')
      .send({ serverUrl: GROUP, userId: 'dan' })

    expect(res.status).toBe(403)
    expect(res.body).toEqual({ code: 'server_blocked_here', error: 'This server is blocked on harmony.test' })
    expect(DeliveryQueue.sendToInbox).not.toHaveBeenCalled()
    expect(writes.filter(w => w.table === 'user_servers')).toEqual([])
  })

  it('refuses an account this instance keeps out of the server, and only that one', async () => {
    signedApFetch.mockResolvedValue(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'Open' }))
    db.instance_server_blocks = [{ server_id: REF, blocked: false, media_hidden: true }]
    db.instance_server_keepouts = [{ server_id: REF, profile_id: 'dan' }]

    const res = await supertest(app())
      .post('/servers/join')
      .set('Authorization', 'Bearer dan-token')
      .send({ serverUrl: GROUP, userId: 'dan' })

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('kept_out_here')
    expect(writes.filter(w => w.table === 'user_servers')).toEqual([])
  })

  it("ignores another Join's Reject", async () => {
    signedApFetch.mockResolvedValue(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'Open' }))
    db.ap_activities = [{
      ap_type: 'Reject', actor_ap_id: GROUP,
      activity_data: { type: 'Reject', summary: REJECT, object: { id: 'https://harmony.test/users/dan/activities/earlier' } },
    }]

    const res = await supertest(app())
      .post('/servers/join')
      .set('Authorization', 'Bearer dan-token')
      .send({ serverUrl: GROUP, userId: 'dan', inviteCode: 'CODE' })

    expect(res.status).toBe(200)
  })
})

describe('POST /servers/leave', () => {
  it('removes the membership and sends the member\'s Leave to the Group\'s inbox', async () => {
    db.servers.find(r => r.id === REF)!.federation_inbox_url = `${GROUP}/inbox`
    db.user_servers.push({ server_id: REF, user_id: 'dan', status: 'accepted', created_at: '2026-01-06' })
    vi.mocked(DeliveryQueue.sendToInbox).mockClear()

    const res = await supertest(app())
      .post('/servers/leave')
      .set('Authorization', 'Bearer dan-token')
      .send({ serverId: REF, userId: 'dan' })

    expect(res.status).toBe(200)
    expect(db.user_servers.some(r => r.server_id === REF && r.user_id === 'dan')).toBe(false)
    const [inbox, activity, signer] = vi.mocked(DeliveryQueue.sendToInbox).mock.calls[0] as any[]
    expect(inbox).toBe(`${GROUP}/inbox`)
    expect(activity).toMatchObject({ type: 'Leave', actor: 'https://harmony.test/users/dan', object: GROUP })
    expect(signer).toBe('dan')
  })
})

describe('a server blocked on this instance', () => {
  beforeEach(() => {
    db.instance_server_blocks = [{ server_id: REF, blocked: true }]
  })

  it('is not discovered', async () => {
    signedApFetch.mockResolvedValue(json({ type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'Blocked' }))
    const res = await supertest(app()).get('/servers/discover').query({ url: GROUP })
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('server_blocked_here')
  })

  it('is not synced', async () => {
    const res = await supertest(app()).get(`/servers/${REF}/sync`).set('Authorization', 'Bearer bob')
    expect(res.status).toBe(403)
    expect(signedApFetch).not.toHaveBeenCalled()
  })
})

describe('GET /servers/:id/status', () => {
  const closedStub = { type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, 'harmony:federationEnabled': false }
  const open = { type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'Open', 'harmony:federationEnabled': true, 'harmony:channels': [] }

  it('requires a bearer token and fetches nothing without one', async () => {
    const res = await supertest(app()).get(`/servers/${REF}/status`)
    expect(res.status).toBe(401)
    expect(signedApFetch).not.toHaveBeenCalled()
  })

  it('reports a Group closed to other instances, read signed as the member', async () => {
    signedApFetch.mockResolvedValue(json(closedStub))
    const res = await supertest(app()).get(`/servers/${REF}/status`).set('Authorization', 'Bearer bob')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ federationClosed: true })
    expect(signedApFetch.mock.calls[0][0]).toBe(GROUP)
    expect(signedApFetch.mock.calls[0][1]?.signAs).toBe('bob')
    expect(writes).toEqual([])
  })

  it('reports an open Group as open', async () => {
    signedApFetch.mockResolvedValue(json(open))
    const res = await supertest(app()).get(`/servers/${REF}/status`).set('Authorization', 'Bearer bob')
    expect(res.body).toEqual({ federationClosed: false })
  })

  it('does not report a Group it cannot read as closed', async () => {
    signedApFetch.mockResolvedValue(json({ error: 'gone' }, 503))
    const res = await supertest(app()).get(`/servers/${REF}/status`).set('Authorization', 'Bearer bob')
    expect(res.body).toEqual({ federationClosed: false })
  })

  it('answers 404 to a non-member and for a local server, fetching nothing', async () => {
    const stranger = await supertest(app()).get(`/servers/${REF}/status`).set('Authorization', 'Bearer alice')
    expect(stranger.status).toBe(404)
    const pending = await supertest(app()).get(`/servers/${REF}/status`).set('Authorization', 'Bearer pat')
    expect(pending.status).toBe(404)
    const local = await supertest(app()).get('/servers/local-server/status').set('Authorization', 'Bearer bob')
    expect(local.status).toBe(404)
    expect(signedApFetch).not.toHaveBeenCalled()
  })
})

describe('invites of a server with federation off', () => {
  const invite = (federation_enabled: boolean) => ({
    code: 'HALL', expires_at: null, max_uses: null, uses: 0, used: false,
    server: { id: 'hall', name: 'Town Hall', description: 'd', icon: null, banner: null, public: true, rules: [], federation_enabled },
    creator: null,
  })

  it('names nothing of the server to another instance', async () => {
    db.invites = [invite(false)]
    const res = await supertest(app()).get('/invites/HALL')
    expect(res.status).toBe(403)
    expect(res.body).toEqual({
      error: 'This server does not accept members from other instances',
      code: 'federation_disabled',
      federationEnabled: false,
    })
  })

  it('relays the refusal to the joining user', async () => {
    vi.mocked(safeFetch).mockResolvedValueOnce(json({
      error: 'This server does not accept members from other instances',
      code: 'federation_disabled',
      federationEnabled: false,
    }, 403))
    const res = await supertest(app()).post('/invites/resolve').send({ instance: 'remote.test', code: 'HALL' })
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ code: 'federation_disabled', federationEnabled: false })
  })
})

describe('GET /servers/discover, own instance', () => {
  const OWN = '99999999-9999-4999-8999-999999999999'
  it('names a Group of this instance from its row and leaves federationEnabled unsaid', async () => {
    db.servers.push({ id: OWN, name: 'Town Hall', ap_id: null, is_local_server: true })
    const id = `https://harmony.test/servers/${OWN}`
    signedApFetch.mockResolvedValue(json({ type: 'Group', id, inbox: `${id}/inbox`, 'harmony:federationEnabled': false }))
    const res = await supertest(app()).get('/servers/discover').query({ url: id })
    expect(res.status).toBe(200)
    expect(res.body.server).toMatchObject({ name: 'Town Hall', federationEnabled: null })
  })
})

describe('GET /servers/discover', () => {
  it.each([[true, true], [false, false], [undefined, null]])(
    'reports harmony:federationEnabled %s as federationEnabled %s',
    async (flag, expected) => {
      signedApFetch.mockResolvedValue(json({
        type: 'Group', id: GROUP, inbox: `${GROUP}/inbox`, name: 'G',
        ...(flag === undefined ? {} : { 'harmony:federationEnabled': flag }),
      }))
      const res = await supertest(app()).get('/servers/discover').query({ url: GROUP })
      expect(res.status).toBe(200)
      expect(res.body.server.federationEnabled).toBe(expected)
    },
  )
})

describe('syncRemoteStructure', () => {
  const CAT = '66666666-6666-4666-8666-666666666666'
  const NEW = '77777777-7777-4777-8777-777777777777'
  const TAKEN = '88888888-8888-4888-8888-888888888888'

  it('keeps remote UUIDs, files channels under their category, and skips ids another server holds', async () => {
    db.channels.push({ id: TAKEN, server_id: 'other-ref', ap_id: 'https://elsewhere.test/servers/x/channels/y' })

    await ServerDiscoveryService.syncRemoteStructure(REF, GROUP, [
      { id: `${GROUP}/channels/${CAT}`, type: 'harmony:Category', channelType: 'category', name: 'cat', order: 2 },
      { id: `${GROUP}/channels/${CHANNEL}`, type: 'harmony:TextChannel', name: 'general-renamed', order: 0 },
      { id: `${GROUP}/channels/${NEW}`, type: 'harmony:VoiceChannel', channelType: 'voice', name: 'voice',
        categoryId: CAT, category: `${GROUP}/channels/${CAT}` },
      { id: `${GROUP}/channels/${TAKEN}`, type: 'harmony:TextChannel', name: 'hijack' },
      { id: `https://evil.test/servers/9/channels/${NEW}`, type: 'harmony:TextChannel', name: 'foreign' },
    ])

    const inserts = writes.filter(w => w.op === 'insert')
    const updates = writes.filter(w => w.op === 'update')
    expect(inserts.find(w => w.table === 'channel_categories')?.rows).toMatchObject({ id: CAT, server_id: REF, name: 'cat' })
    expect(updates.find(w => w.table === 'channels')).toMatchObject({
      rows: { name: 'general-renamed', is_remote: true },
      filters: { id: CHANNEL },
    })
    expect(inserts.find(w => w.table === 'channels')?.rows).toMatchObject({
      id: NEW, server_id: REF, name: 'voice', type: 1, category: CAT, ap_id: `${GROUP}/channels/${NEW}`,
    })
    const names = writes.filter(w => w.table === 'channels').map(w => w.rows.name)
    expect(names).not.toContain('hijack')
    expect(names).not.toContain('foreign')
  })
})
