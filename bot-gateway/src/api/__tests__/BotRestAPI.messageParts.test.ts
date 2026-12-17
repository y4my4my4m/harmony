/**
 * Message parts on the read routes (message_parts, Harmony 1.9.10): content_raw as
 * MESSAGE_CREATE carries it, one signing pass per page, none for deleted or encrypted rows,
 * and the thread_id filter of GET /channels/:id/messages.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import supertest from 'supertest'
import { FakeDb } from '../../__tests__/fakeSupabase.js'

const BOT_ID = '00000000-0000-0000-0000-0000000000b0'
const SERVER_ID = '00000000-0000-0000-0000-00000000005a'
const OWNER_ID = '00000000-0000-0000-0000-0000000000a1'
const GENERAL = '00000000-0000-0000-0000-0000000000c1'
const OTHER = '00000000-0000-0000-0000-0000000000c2'
const THREAD = '00000000-0000-0000-0000-0000000000f1'
const EVERYONE_ROLE = '00000000-0000-0000-0000-0000000000e0'
const msg = (n: number) => `00000000-0000-0000-0000-0000000001${String(n).padStart(2, '0')}`

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn(), createSignedUrls: vi.fn(), createSignedUrl: vi.fn() }))

vi.mock('../../config/supabase.js', () => ({
  supabase: {
    rpc: mocks.rpc,
    from: mocks.from,
    storage: { from: () => ({ createSignedUrls: mocks.createSignedUrls, createSignedUrl: mocks.createSignedUrl }) },
  },
  config: {},
}))

vi.mock('../../auth/BotAuthMiddleware.js', () => ({
  botAuthMiddleware: (req: any, _res: any, next: any) => {
    req.bot = { id: BOT_ID, username: 'ody', scopes: ['bot'] }
    next()
  },
  botRateLimit: (_req: any, _res: any, next: any) => next(),
}))

import { BotRestAPI } from '../BotRestAPI.js'

const room = (name: string, channel = GENERAL) => `c/${channel}/${name}`
const image = (path: string) => ({ type: 'file', fileType: 'image', url: 'https://stale.test/x', path, fileName: path.split('/').pop() })

let db: FakeDb

function seed() {
  db = new FakeDb({
    servers: [{ id: SERVER_ID, owner: OWNER_ID }],
    server_roles: [{ id: EVERYONE_ROLE, server_id: SERVER_ID, name: 'everyone', position: 0, permissions: 122646786, is_default: true, is_admin: false }],
    channels: [{ id: GENERAL, server_id: SERVER_ID, name: 'general', type: 0, order: 0, category: null }],
    channel_permission_overrides: [],
    // Newest first, as the route orders them.
    messages: [
      { id: msg(5), channel_id: GENERAL, thread_id: THREAD, user_id: OWNER_ID, content: [image(room('in-thread.gif'))], metadata: {}, is_deleted: false, created_at: '2026-12-01T00:05:00.000Z' },
      { id: msg(4), channel_id: GENERAL, thread_id: null, user_id: OWNER_ID, content: [image(room('gone.png'))], metadata: {}, is_deleted: true, created_at: '2026-12-01T00:04:00.000Z' },
      { id: msg(3), channel_id: GENERAL, thread_id: null, user_id: OWNER_ID, content: [{ type: 'encrypted', data: 'x' }], encrypted: true, metadata: {}, is_deleted: false, created_at: '2026-12-01T00:03:00.000Z' },
      {
        id: msg(2), channel_id: GENERAL, thread_id: null, user_id: OWNER_ID, metadata: {}, is_deleted: false, created_at: '2026-12-01T00:02:00.000Z',
        content: [
          { type: 'text', text: 'look' },
          image(room('cat.png')),
          { type: 'file', fileType: 'image', url: 'https://elsewhere.test/a.png', path: room('foreign.png', OTHER) },
          { type: 'url', url: 'https://cdn.example.com/dog.jpg', preview: true },
        ],
      },
      { id: msg(1), channel_id: GENERAL, thread_id: null, user_id: OWNER_ID, content: 'legacy text', metadata: {}, is_deleted: false, created_at: '2026-12-01T00:01:00.000Z' },
    ],
    bot_server_permissions: [{
      id: 'install', bot_id: BOT_ID, server_id: SERVER_ID, installed_by: OWNER_ID, installed_at: '2026-10-01T00:00:00.000Z',
      is_active: true, read_messages: true, send_messages: true,
    }],
  })
  mocks.from.mockImplementation((table: string) => db.from(table))
}

function app() {
  const a = express()
  a.use(express.json())
  a.use('/api/v1', new BotRestAPI().router)
  return a
}

const env = { ...process.env }

beforeEach(() => {
  mocks.rpc.mockReset()
  mocks.rpc.mockResolvedValue({ data: null, error: null })
  mocks.createSignedUrls.mockReset()
  mocks.createSignedUrls.mockImplementation(async (paths: string[]) => ({
    data: paths.map((path) => ({ path, signedUrl: `http://kong:8000/storage/v1/object/sign/message_media/${path}?token=t`, error: null })),
    error: null,
  }))
  mocks.createSignedUrl.mockReset()
  mocks.createSignedUrl.mockImplementation(async (path: string) => ({
    data: { signedUrl: `http://kong:8000/storage/v1/render/image/sign/message_media/${path}?token=r` },
    error: null,
  }))
  process.env.SUPABASE_URL = 'http://kong:8000'
  process.env.PUBLIC_URL = 'https://db.harmony.test'
  seed()
})

afterEach(() => {
  process.env = { ...env }
})

const byId = (body: any[]) => new Map(body.map((m) => [m.id, m]))

describe('GET /channels/:id/messages content_raw', () => {
  it('carries the parts with room attachments signed at the public host, in one batch for the page', async () => {
    const res = await supertest(app()).get(`/api/v1/channels/${GENERAL}/messages`)
    expect(res.status).toBe(200)
    const m = byId(res.body)
    expect(m.get(msg(2)).content).toBe('look')
    expect(m.get(msg(2)).content_raw).toEqual([
      { type: 'text', text: 'look' },
      {
        ...image(room('cat.png')),
        url: `https://db.harmony.test/storage/v1/object/sign/message_media/${room('cat.png')}?token=t`,
        render_url: `https://db.harmony.test/storage/v1/render/image/sign/message_media/${room('cat.png')}?token=r`,
      },
      { type: 'file', fileType: 'image', url: 'https://elsewhere.test/a.png', path: room('foreign.png', OTHER) },
      { type: 'url', url: 'https://cdn.example.com/dog.jpg', preview: true },
    ])
    expect(m.get(msg(5)).content_raw[0].url).toBe(`https://db.harmony.test/storage/v1/object/sign/message_media/${room('in-thread.gif')}?token=t`)
    expect(m.get(msg(5)).content_raw[0].render_url).toBeUndefined()
    expect(mocks.createSignedUrls).toHaveBeenCalledTimes(1)
    expect(mocks.createSignedUrls.mock.calls[0][0].sort()).toEqual([room('cat.png'), room('in-thread.gif')].sort())
    expect(mocks.createSignedUrl.mock.calls.map((c) => c[0])).toEqual([room('cat.png')])
  })

  it('gives soft-deleted and encrypted messages no parts, and legacy text one text part', async () => {
    const m = byId((await supertest(app()).get(`/api/v1/channels/${GENERAL}/messages`)).body)
    expect(m.get(msg(4)).content_raw).toEqual([])
    expect(m.get(msg(3)).content_raw).toEqual([])
    expect(m.get(msg(1)).content_raw).toEqual([{ type: 'text', text: 'legacy text' }])
    expect(JSON.stringify(mocks.createSignedUrls.mock.calls)).not.toContain('gone.png')
  })

  it('reads one thread with thread_id, and no message for a thread_id that names no thread', async () => {
    const res = await supertest(app()).get(`/api/v1/channels/${GENERAL}/messages`).query({ thread_id: THREAD })
    expect(res.status).toBe(200)
    expect(res.body.map((m: { id: string }) => m.id)).toEqual([msg(5)])
    const malformed = [
      await supertest(app()).get(`/api/v1/channels/${GENERAL}/messages`).query({ thread_id: 'nope' }),
      await supertest(app()).get(`/api/v1/channels/${GENERAL}/messages`).query({ thread_id: [THREAD, THREAD] }),
    ]
    expect(malformed.map((r) => [r.status, r.body])).toEqual([[200, []], [200, []]])
  })

  it('carries content_raw on GET /messages/:id and the Discord-id lookup', async () => {
    db.rows('messages').find((m) => m.id === msg(2))!.metadata = { discord_message_id: '42' }
    const one = await supertest(app()).get(`/api/v1/messages/${msg(2)}`)
    expect(one.status).toBe(200)
    expect(one.body.content_raw[1].url).toContain('/object/sign/message_media/')
    mocks.rpc.mockImplementation(async (name: string) =>
      ({ data: name === 'bridge_message_by_discord_id' ? msg(2) : null, error: null }))
    const lookup = await supertest(app()).get(`/api/v1/channels/${GENERAL}/messages/lookup`).query({ discord_message_id: '42' })
    expect(lookup.status).toBe(200)
    expect(lookup.body.content_raw[1].render_url).toContain('/render/image/sign/')
  })
})
