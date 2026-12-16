import { describe, it, expect, vi, beforeEach } from 'vitest'

// A Drive link in a federated DM (DatabaseListener.ts handleNewDM): a Harmony recipient gets the
// file as an attachment, which it loads from this instance each time; other software, and
// software not known, the link alone, as before 1.9.10.

const cfg = vi.hoisted(() => ({
  INSTANCE_DOMAIN: 'harmony.test',
  PUBLIC_SUPABASE_URL: 'https://db.harmony.test',
  SUPABASE_URL: 'http://kong:8000',
  MEDIA_PUBLIC_BASE_URL: '',
  FEDERATION_MEDIA_SECRET: 'test-secret',
  SUPABASE_SERVICE_ROLE_KEY: 'test-secret',
}))
vi.mock('../config/index.js', () => ({ default: cfg, config: cfg }))
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../activitypub/ActivityProcessor.js', () => ({ ActivityProcessor: {} }))
vi.mock('../services/LinkPreviewService.js', () => ({ linkPreviewService: {} }))
vi.mock('../activitypub/DeliveryQueue.js', () => ({
  DeliveryQueue: { enqueue: vi.fn(async () => undefined) },
}))
const software = vi.hoisted(() => new Map<string, string | null>())
vi.mock('../activitypub/instanceSoftware.js', () => ({
  instanceSoftware: vi.fn(async (host: string) => software.get(host.toLowerCase()) ?? null),
}))

const CONVERSATION = '77777777-0000-4000-8000-000000000007'
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWx'
const LINK = `https://harmony.test/d/${TOKEN}`
const PATH = 'u/00000000-0000-4000-8000-0000000000a1/cat.png'

const SINGLE: Record<string, any> = {
  profiles: { id: 'alice', username: 'alice', is_local: true, domain: 'harmony.test' },
  conversations: { type: 'group' },
  messages: null,
}
const LIST: Record<string, any[]> = {
  conversation_participants: [{ user_id: 'bob' }, { user_id: 'carol' }, { user_id: 'dave' }],
  profiles: [
    { id: 'bob', username: 'bob', domain: 'harmony.example', is_local: false, federated_id: 'https://harmony.example/users/bob', inbox_url: 'https://harmony.example/users/bob/inbox' },
    { id: 'carol', username: 'carol', domain: 'mastodon.example', is_local: false, federated_id: 'https://mastodon.example/users/carol', inbox_url: 'https://mastodon.example/users/carol/inbox' },
    { id: 'dave', username: 'dave', domain: 'unknown.example', is_local: false, federated_id: 'https://unknown.example/users/dave', inbox_url: 'https://unknown.example/users/dave/inbox' },
  ],
}

vi.mock('../config/supabase.js', () => ({
  getSupabaseClient: () => ({
    rpc: (fn: string) => Promise.resolve(fn === 'federation_drive_link_files'
      ? { data: [{ link_token: TOKEN, file_id: 'f1', path: PATH, name: 'cat.png', mime_type: 'image/png', size_bytes: 10 }], error: null }
      : { data: null, error: null }),
    from: (table: string) => {
      const q: any = {
        select: () => q, eq: () => q, neq: () => q, is: () => q, in: () => q, not: () => q,
        order: () => q, limit: () => q, update: () => q,
        single: () => Promise.resolve({ data: SINGLE[table] ?? null, error: null }),
        then: (resolve: any) => resolve({ data: LIST[table] ?? null, error: null }),
      }
      return q
    },
  }),
}))

const { handleNewDM } = await import('../listeners/DatabaseListener.js')
const { DeliveryQueue } = await import('../activitypub/DeliveryQueue.js')
const enqueue = vi.mocked(DeliveryQueue.enqueue)

beforeEach(() => {
  enqueue.mockClear()
  software.clear()
  software.set('harmony.example', 'harmony')
  software.set('mastodon.example', 'mastodon')
})

const dm = (content: unknown[]) => handleNewDM({
  id: '99999999-0000-4000-8000-000000000009', user_id: 'alice', conversation_id: CONVERSATION,
  created_at: '2026-01-01T00:00:00Z', content,
})
const byRecipient = () => new Map(enqueue.mock.calls.map((c) => [new URL(c[1] as string).hostname, (c[0] as any).object]))

describe('a Drive link in a federated DM', () => {
  it('reaches a Harmony recipient as its file; Mastodon and unknown software get the link alone', async () => {
    await dm([{ type: 'text', text: 'look ' }, { type: 'url', url: LINK }])
    const notes = byRecipient()
    expect([...notes.keys()]).toEqual(['harmony.example', 'mastodon.example', 'unknown.example'])

    const harmony = notes.get('harmony.example').attachment
    expect(harmony).toHaveLength(1)
    expect(harmony[0]).toMatchObject({ type: 'Document', mediaType: 'image/png', name: 'cat.png' })
    const url = new URL(harmony[0].url)
    expect(url.pathname).toBe(`/api/federation/media/${PATH}`)
    expect(url.searchParams.get('to')).toBe('harmony.example')

    for (const host of ['mastodon.example', 'unknown.example']) {
      expect(notes.get(host).attachment).toEqual([])
      expect(notes.get(host).content).toContain(LINK)
    }
  })

  it('a DM without a Drive link asks no software', async () => {
    const { instanceSoftware } = await import('../activitypub/instanceSoftware.js')
    vi.mocked(instanceSoftware).mockClear()
    await dm([{ type: 'text', text: 'hello' }])
    expect(instanceSoftware).not.toHaveBeenCalled()
    expect([...byRecipient().values()].map((n) => n.attachment)).toEqual([[], [], []])
  })
})
