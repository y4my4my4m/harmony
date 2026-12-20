import { describe, it, expect, vi, beforeEach } from 'vitest'

// Link previews stop reading AP objects of a host name for a while after an AP object read
// there fails (LinkPreviewService apFailedDomains). A NodeInfo read, failed or not, has no say.

vi.mock('../config/index.js', () => ({
  default: { INSTANCE_DOMAIN: 'harmony.test', NODE_ENV: 'test' },
  config: { INSTANCE_DOMAIN: 'harmony.test' },
}))
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../config/supabase.js', () => ({ getSupabaseClient: () => ({}) }))
vi.mock('../services/KlipyService.js', () => ({ fetchKlipyMediaBySlug: vi.fn(async () => null) }))
vi.mock('../services/remoteInvitePreview.js', () => ({ resolveRemoteInvite: vi.fn(async () => ({ status: 'none' })) }))
const signedApFetch = vi.hoisted(() => vi.fn())
vi.mock('../activitypub/SignatureService.js', () => ({ SignatureService: { signedApFetch } }))
const safeFetch = vi.hoisted(() => vi.fn())
vi.mock('../utils/ssrfProtection.js', () => ({
  safeFetch,
  validateExternalUrl: (u: string) => new URL(u),
}))

const { linkPreviewService } = await import('../services/LinkPreviewService.js')

const AS = 'https://www.w3.org/ns/activitystreams'
let n = 0
const host = () => `https://ap${++n}.test`

/** Documents by URL; any other URL answers 404. */
function serve(docs: Record<string, unknown>) {
  signedApFetch.mockImplementation(async (url: string) => {
    const doc = docs[url]
    return doc
      ? new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/activity+json' } })
      : new Response('', { status: 404 })
  })
}
const note = (base: string, id: string) => ({
  '@context': AS, id: `${base}/notes/${id}`, type: 'Note', attributedTo: `${base}/users/ann`, content: `<p>${id}</p>`,
})
const ann = (base: string) => ({ '@context': AS, id: `${base}/users/ann`, type: 'Person', preferredUsername: 'ann', name: 'Ann' })

beforeEach(() => {
  signedApFetch.mockReset()
  safeFetch.mockReset()
})

describe('AP reads of a host after a failure', () => {
  it('a NodeInfo read answered 404 leaves the next post of the host previewed as a post', async () => {
    const base = host()
    serve({ [`${base}/notes/1`]: note(base, '1'), [`${base}/notes/2`]: note(base, '2'), [`${base}/users/ann`]: ann(base) })
    const first = await linkPreviewService.getPreview(`${base}/notes/1`)
    expect(first.provider).toBe('fediverse-post')
    expect(signedApFetch.mock.calls.map((c) => c[0])).toContain(`${base}/.well-known/nodeinfo`)
    const second = await linkPreviewService.getPreview(`${base}/notes/2`)
    expect(second.provider).toBe('fediverse-post')
    expect(second.fediverse?.authorName).toBe('Ann')
  })

  it('an AP object read answered 404 skips the host\'s next AP read', async () => {
    const base = host()
    serve({ [`${base}/notes/2`]: note(base, '2'), [`${base}/users/ann`]: ann(base) })
    await linkPreviewService.getPreview(`${base}/notes/gone`)
    signedApFetch.mockClear()
    const next = await linkPreviewService.getPreview(`${base}/notes/2`)
    expect(next.provider).not.toBe('fediverse-post')
    expect(signedApFetch.mock.calls.map((c) => c[0])).not.toContain(`${base}/notes/2`)
  })
})
