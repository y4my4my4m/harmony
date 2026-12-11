import { describe, it, expect, vi, beforeEach } from 'vitest'
import { peertubeActor, peertubeFixture, peertubeVideo } from './helpers/peertubeVideo.js'

// A PeerTube watch link is a fediverse post card: the Video object read from the link, its
// account as the author, the page a person opens as postUrl.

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

let host = 0
/** Documents by URL; any other URL answers 404. */
function serve(docs: Record<string, unknown>) {
  signedApFetch.mockImplementation(async (url: string) => {
    const doc = docs[url]
    return doc
      ? new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/activity+json; charset=utf-8' } })
      : new Response('', { status: 404 })
  })
}

function instance(extra: Record<string, unknown> = {}) {
  const base = `https://tube${++host}.test`
  const f = peertubeFixture(base)
  const video = peertubeVideo(f, extra)
  serve({
    [f.watchUrl]: video,
    [f.videoUrl]: video,
    [f.accountUrl]: peertubeActor(f, 'account', 'PEM'),
    [`${base}/.well-known/nodeinfo`]: { links: [{ rel: 'http://nodeinfo.diaspora.software/ns/schema/2.0', href: `${base}/nodeinfo/2.0.json` }] },
    [`${base}/nodeinfo/2.0.json`]: { software: { name: 'peertube', version: '7.2.1' } },
  })
  return f
}

beforeEach(() => {
  signedApFetch.mockReset()
  safeFetch.mockReset()
})

describe('PeerTube watch link preview', () => {
  it('is a fediverse post card of the Video, by its account', async () => {
    const f = instance()
    const preview = await linkPreviewService.getPreview(f.watchUrl)

    expect(preview.provider).toBe('fediverse-post')
    expect(preview.failed).toBeUndefined()
    expect(preview.title).toBe('Framasoft')
    expect(preview.description).toContain('What is PeerTube?')
    expect(preview.image).toBe(f.thumbnailUrl)
    expect(preview.icon).toBe(`${f.base}/lazy-static/avatars/framasoft-120.png`)
    expect(preview.fediverse).toMatchObject({
      authorName: 'Framasoft',
      authorHandle: `@framasoft@${new URL(f.base).hostname}`,
      authorUrl: `${f.base}/a/framasoft`,
      platform: 'peertube',
      postUrl: f.watchUrl,
      published: '2018-10-01T10:52:46.396Z',
      sensitive: false,
    })
    expect(preview.fediverse!.attachments).toEqual([
      { url: f.fragmentUrl(720), mediaType: 'video/mp4' },
    ])
    expect(safeFetch).not.toHaveBeenCalled()
  })

  it('reads the /videos/watch/<uuid> form the same way', async () => {
    const f = instance()
    const preview = await linkPreviewService.getPreview(f.videoUrl)
    expect(preview.provider).toBe('fediverse-post')
    expect(preview.fediverse!.postUrl).toBe(f.watchUrl)
  })

  it('reads the channel as no author: the account is first, whatever the order', async () => {
    const base = `https://tube${host + 1}.test`
    const g = peertubeFixture(base)
    const f = instance({ attributedTo: [{ type: 'Group', id: g.channelUrl }, { type: 'Person', id: g.accountUrl }] })
    const preview = await linkPreviewService.getPreview(f.watchUrl)
    expect(preview.fediverse!.authorHandle).toBe(`@framasoft@${new URL(f.base).hostname}`)
    expect(preview.fediverse!.authorUrl).toBe(`${f.base}/a/framasoft`)
  })
})
