import { describe, it, expect, vi, beforeEach } from 'vitest'
import { peertubeActor, peertubeFixture, peertubeVideo } from './helpers/peertubeVideo.js'

// A fediverse post card names the author its object names only when that account is on the
// object's own host; any other is a claim the host cannot make, and the card names no author.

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

/** Documents by URL; any other URL answers 404. `redirects`: a URL whose answer is served from another. */
function serve(docs: Record<string, unknown>, redirects: Record<string, string> = {}) {
  signedApFetch.mockImplementation(async (asked: string) => {
    const url = redirects[asked] ?? asked
    const doc = docs[url]
    const response = doc
      ? new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/activity+json' } })
      : new Response('', { status: 404 })
    if (url !== asked) Object.defineProperty(response, 'url', { value: url })
    return response
  })
}

const AS = 'https://www.w3.org/ns/activitystreams'
const person = (id: string, name: string) => ({
  '@context': AS, id, type: 'Person', preferredUsername: name.toLowerCase(), name,
  icon: { type: 'Image', url: `${new URL(id).origin}/avatars/${name}.png` },
})
let n = 0
const host = () => `https://site${++n}.test`
/** URLs read for objects, NodeInfo left out. */
const reads = () => signedApFetch.mock.calls.map((c) => c[0] as string).filter((u) => !u.endsWith('/.well-known/nodeinfo'))

beforeEach(() => {
  signedApFetch.mockReset()
  safeFetch.mockReset()
})

describe('the author of a fediverse post card', () => {
  it('is the account the Note names on its own host', async () => {
    const base = host()
    const noteUrl = `${base}/notes/1`
    serve({
      [noteUrl]: { '@context': AS, id: noteUrl, type: 'Note', attributedTo: `${base}/users/ann`, content: '<p>mine</p>' },
      [`${base}/users/ann`]: person(`${base}/users/ann`, 'Ann'),
    })
    const preview = await linkPreviewService.getPreview(noteUrl)
    expect(preview.provider).toBe('fediverse-post')
    expect(preview.title).toBe('Ann')
    expect(preview.icon).toBe(`${base}/avatars/Ann.png`)
    expect(preview.fediverse).toMatchObject({ authorName: 'Ann', authorHandle: `@ann@${new URL(base).hostname}`, content: '<p>mine</p>' })
  })

  it('is none for a Note naming an account of another host, which is not read', async () => {
    const evil = host()
    const victim = host()
    const noteUrl = `${evil}/notes/1`
    serve({
      [noteUrl]: { '@context': AS, id: noteUrl, type: 'Note', attributedTo: `${victim}/users/vic`, content: '<p>forged</p>' },
      [`${victim}/users/vic`]: person(`${victim}/users/vic`, 'Victim'),
    })
    const preview = await linkPreviewService.getPreview(noteUrl)
    expect(preview.provider).toBe('fediverse-post')
    expect(preview.title).toBe('Unknown')
    expect(preview.icon).toBeUndefined()
    expect(preview.siteName).toBe(new URL(evil).hostname)
    expect(preview.fediverse).toMatchObject({ authorName: 'Unknown', authorHandle: '', authorUrl: noteUrl, content: '<p>forged</p>' })
    expect(preview.fediverse?.authorAvatar).toBeUndefined()
    expect(signedApFetch.mock.calls.map((c) => c[0])).not.toContain(`${victim}/users/vic`)
  })

  it('is none for a page serving a Note whose id is on another host, which does not serve it there', async () => {
    const evil = host()
    const victim = host()
    const pageUrl = `${evil}/notes/1`
    serve({
      [pageUrl]: {
        '@context': AS, id: `${victim}/users/vic/statuses/1`, type: 'Note',
        attributedTo: `${victim}/users/vic`, content: '<p>forged</p>',
      },
      [`${victim}/users/vic`]: person(`${victim}/users/vic`, 'Victim'),
    })
    const preview = await linkPreviewService.getPreview(pageUrl)
    expect(preview.provider).toBe('fediverse-post')
    expect(preview.title).toBe('Unknown')
    expect(preview.icon).toBeUndefined()
    expect(preview.siteName).toBe(new URL(evil).hostname)
    expect(preview.fediverse).toMatchObject({ authorName: 'Unknown', authorHandle: '', content: '<p>forged</p>' })
    expect(reads()).toEqual([pageUrl, `${victim}/users/vic/statuses/1`])
  })

  it('for a page serving a Note whose id is elsewhere, is that of the Note its id serves, with that Note\'s text', async () => {
    const evil = host()
    const victim = host()
    const pageUrl = `${evil}/notes/1`
    const realUrl = `${victim}/users/vic/statuses/1`
    serve({
      [pageUrl]: { '@context': AS, id: realUrl, type: 'Note', attributedTo: `${victim}/users/vic`, content: '<p>forged</p>' },
      [realUrl]: { '@context': AS, id: realUrl, type: 'Note', attributedTo: `${victim}/users/vic`, content: '<p>said by vic</p>' },
      [`${victim}/users/vic`]: person(`${victim}/users/vic`, 'Victim'),
    })
    const preview = await linkPreviewService.getPreview(pageUrl)
    expect(preview.title).toBe('Victim')
    expect(preview.fediverse).toMatchObject({ authorName: 'Victim', content: '<p>said by vic</p>' })
  })

  it('is the account of a post page whose Note has another id on its host, read from that id (Mastodon /@user/<id>)', async () => {
    const base = host()
    const pageUrl = `${base}/@ann/1`
    const noteUrl = `${base}/users/ann/statuses/1`
    const note = { '@context': AS, id: noteUrl, type: 'Note', attributedTo: `${base}/users/ann`, content: '<p>mine</p>' }
    serve({ [pageUrl]: note, [noteUrl]: note, [`${base}/users/ann`]: person(`${base}/users/ann`, 'Ann') })
    const preview = await linkPreviewService.getPreview(pageUrl)
    expect(preview.title).toBe('Ann')
    expect(preview.fediverse).toMatchObject({ authorHandle: `@ann@${new URL(base).hostname}`, content: '<p>mine</p>' })
  })

  it('is the account of a Note served from its own id after a redirect to another host', async () => {
    const short = host()
    const base = host()
    const noteUrl = `${base}/notes/1`
    serve({
      [noteUrl]: { '@context': AS, id: noteUrl, type: 'Note', attributedTo: `${base}/users/ann`, content: '<p>mine</p>' },
      [`${base}/users/ann`]: person(`${base}/users/ann`, 'Ann'),
    }, { [`${short}/x`]: noteUrl })
    const preview = await linkPreviewService.getPreview(`${short}/x`)
    expect(preview.title).toBe('Ann')
    expect(reads()).toEqual([`${short}/x`, `${base}/users/ann`])
  })

  it('is none for a Video naming an account of another host', async () => {
    const f = peertubeFixture(host())
    const victim = host()
    const video = peertubeVideo(f, {
      attributedTo: [{ type: 'Person', id: `${victim}/accounts/vic` }, { type: 'Group', id: f.channelUrl }],
    })
    serve({
      [f.watchUrl]: video,
      [f.videoUrl]: video,
      [`${victim}/accounts/vic`]: person(`${victim}/accounts/vic`, 'Victim'),
      [f.channelUrl]: peertubeActor(f, 'channel', 'PEM'),
    })
    const preview = await linkPreviewService.getPreview(f.watchUrl)
    expect(preview.provider).toBe('fediverse-post')
    expect(preview.title).toBe('Unknown')
    expect(preview.fediverse).toMatchObject({ authorName: 'Unknown', authorHandle: '' })
    expect(signedApFetch.mock.calls.map((c) => c[0])).not.toContain(`${victim}/accounts/vic`)
  })
})
