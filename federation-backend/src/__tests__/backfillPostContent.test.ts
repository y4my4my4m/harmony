import { describe, it, expect, vi } from 'vitest'
import type { FetchedDocument } from '../utils/apOrigin.js'
import { captionUrl, chaptersUrl, peertubeFixture, peertubeTracks, peertubeVideo } from './helpers/peertubeVideo.js'

vi.mock('../config/index.js', () => ({
  default: { INSTANCE_DOMAIN: 'harmony.test', VERSION: 'test', NODE_ENV: 'test' },
  config: { INSTANCE_DOMAIN: 'harmony.test' },
}))

const { backfillPostContent, refetchedPost, upgradeStoredVideo } = await import('../activitypub/backfillPostContent.js')

const AUTHOR = 'https://mastodon.test/users/kiwi'
const OTHER = 'https://mastodon.test/users/mallory'
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'

type Row = Record<string, any>

/** posts rows carry `author` as the embedded profile the select names. */
function fakeSupabase(rows: Row[]) {
  return {
    from() {
      const filters: Array<(row: Row) => boolean> = []
      let patch: Row | null = null
      let window: [number, number] = [0, Infinity]
      const builder: any = {
        select() { return builder },
        update(p: Row) { patch = p; return builder },
        eq(col: string, val: any) { filters.push((row) => row[col] === val); return builder },
        not(col: string, op: string, val: any) {
          if (op === 'is' && val === null) filters.push((row) => row[col] != null)
          return builder
        },
        order() { return builder },
        range(from: number, to: number) { window = [from, to]; return builder },
        maybeSingle() {
          const row = rows.find((r) => filters.every((f) => f(r)))
          return Promise.resolve({ data: row ? { ...row } : null, error: null })
        },
        then(resolve: any) {
          const matched = rows.filter((row) => filters.every((f) => f(row)))
          if (patch) {
            // handle_posts_updated_at: a content change stamps updated_at over the value sent.
            matched.forEach((row) => Object.assign(row, patch, 'content' in patch! ? { updated_at: 'now' } : {}))
            return resolve({ data: matched, error: null })
          }
          return resolve({ data: matched.slice(window[0], window[1] + 1), error: null })
        },
      }
      return builder
    },
  } as any
}

const note = (id: string, attributedTo: string, text: string) =>
  ({ id, type: 'Note', attributedTo, to: [PUBLIC], content: `<p>${text}</p>` })

const post = (id: string, apId: string, extra: Row = {}): Row => ({
  id, ap_id: apId, is_local: false, is_deleted: false, updated_at: 'stored', content: [{ type: 'text', text: 'stored' }],
  metadata: {}, author: { federated_id: AUTHOR }, ...extra,
})

function run(rows: Row[], docs: Record<string, FetchedDocument>) {
  return backfillPostContent(fakeSupabase(rows), {
    dryRun: false,
    limit: 0,
    delayMs: 0,
    fetchDoc: async (url) => docs[url] ?? null,
  })
}

const text = (row: Row) => row.content.map((p: any) => p.text ?? '').join('')

describe('backfillPostContent', () => {
  it('rewrites a post its origin serves at its own id under its author', async () => {
    const id = `${AUTHOR}/statuses/1`
    const rows = [post('p1', id)]
    const totals = await run(rows, { [id]: { doc: note(id, AUTHOR, 'edited'), finalUrl: id } })
    expect(text(rows[0])).toBe('edited')
    expect(totals).toMatchObject({ processed: 1, updated: 1, failed: 0 })
  })

  it('leaves a moderator-deleted post deleted', async () => {
    const id = `${AUTHOR}/statuses/2`
    const rows = [post('p2', id, { is_deleted: true, content: [{ type: 'text', text: '[Deleted]' }] })]
    await run(rows, { [id]: { doc: note(id, AUTHOR, 'removed content'), finalUrl: id } })
    expect(text(rows[0])).toBe('[Deleted]')
  })

  it('refuses a document whose id is another post', async () => {
    const id = `${AUTHOR}/statuses/3`
    const rows = [post('p3', id)]
    const forged = `${AUTHOR}/statuses/999`
    await run(rows, { [id]: { doc: note(forged, AUTHOR, 'forged'), finalUrl: id } })
    expect(text(rows[0])).toBe('stored')
  })

  it('refuses a document served from another URL', async () => {
    const id = `${AUTHOR}/statuses/4`
    const rows = [post('p4', id)]
    await run(rows, { [id]: { doc: note(id, AUTHOR, 'redirected'), finalUrl: 'https://mastodon.test/uploads/x.json' } })
    expect(text(rows[0])).toBe('stored')
  })

  it('refuses a document attributed to another actor', async () => {
    const id = `${AUTHOR}/statuses/5`
    const rows = [post('p5', id)]
    await run(rows, { [id]: { doc: note(id, OTHER, 'hijacked'), finalUrl: id } })
    expect(text(rows[0])).toBe('stored')
  })

  it('refuses a document that is not a post', async () => {
    const id = `${AUTHOR}/statuses/6`
    const rows = [post('p6', id)]
    await run(rows, { [id]: { doc: { id, type: 'Person', content: '<p>actor</p>', attributedTo: AUTHOR }, finalUrl: id } })
    expect(text(rows[0])).toBe('stored')
  })

  it('rewrites the media rows with the content', async () => {
    const id = `${AUTHOR}/statuses/7`
    const rows = [post('p7', id, { media_attachments: [{ type: 'Document', mediaType: 'image/png', url: 'https://files.test/old.png' }] })]
    const doc = { ...note(id, AUTHOR, 'edited'), attachment: [{ type: 'Document', mediaType: 'image/png', url: 'https://files.test/new.png', name: 'a new picture' }] }
    const totals = await run(rows, { [id]: { doc, finalUrl: id } })
    expect(rows[0].media_attachments).toMatchObject([{ url: 'https://files.test/new.png', description: 'a new picture' }])
    expect(totals.updated).toBe(1)
  })

  it('rewrites media alone when the text is the same', async () => {
    const id = `${AUTHOR}/statuses/8`
    const doc = { ...note(id, AUTHOR, 'same'), attachment: [{ type: 'Document', mediaType: 'image/png', url: 'https://files.test/a.png' }] }
    const reread = refetchedPost(id, AUTHOR, { doc, finalUrl: id })!
    const rows = [post('p8', id, { content: reread.content, media_attachments: [] })]
    const totals = await run(rows, { [id]: { doc, finalUrl: id } })
    expect(rows[0].media_attachments).toHaveLength(1)
    expect(totals.updated).toBe(1)
    // A second run finds nothing to write.
    expect((await run(rows, { [id]: { doc, finalUrl: id } })).updated).toBe(0)
  })
})

describe('a stored PeerTube Video', () => {
  const F = peertubeFixture('https://tube.test')
  const OTHER_LINK = 'https://blog.test/about-peertube'
  /** The row 1.9.9 stored: title, description and page link as content, the thumbnail as its image, the page previewed. */
  const oldRow = (extra: Row = {}) => post('v1', F.videoUrl, {
    ap_type: 'Video',
    content: [{ type: 'text', text: 'What is PeerTube?' }, { type: 'url', url: F.watchUrl }],
    media_attachments: [{ type: 'Image', mediaType: 'image/jpeg', url: F.thumbnailUrl, description: 'What is PeerTube?' }],
    metadata: { ap_context: 'kept', embeds: { [F.watchUrl]: { url: F.watchUrl, title: 'What is PeerTube?' }, [OTHER_LINK]: { url: OTHER_LINK, title: 'About' } } },
    author: { federated_id: F.accountUrl },
    ...extra,
  })
  const fetched = (extra: Record<string, unknown> = {}): FetchedDocument => ({ doc: peertubeVideo(F, extra), finalUrl: F.videoUrl })

  it('is re-read under its account though attributedTo lists the channel too', () => {
    const reread = refetchedPost(F.videoUrl, F.accountUrl, fetched())
    expect(reread?.media_attachments).toMatchObject([{ type: 'Video', url: F.fragmentUrl(720), preview_url: F.thumbnailUrl }])
    expect(reread?.content.some((part: any) => part.type === 'url')).toBe(false)
    expect(refetchedPost(F.videoUrl, F.channelUrl, fetched())).toBeNull()
  })

  it('is rewritten by the backfill with its playable attachment', async () => {
    const rows = [oldRow()]
    const totals = await run(rows, { [F.videoUrl]: fetched() })
    expect(totals).toMatchObject({ processed: 1, updated: 1, failed: 0 })
    expect(rows[0].media_attachments[0]).toMatchObject({ type: 'Video', duration: 113 })
  })

  it('gets its player from a document read from its ap_id, once', async () => {
    const rows = [oldRow()]
    expect(await upgradeStoredVideo(fakeSupabase(rows), 'v1', fetched())).toBe(true)
    expect(rows[0].media_attachments).toMatchObject([{ type: 'Video', url: F.fragmentUrl(720), sources: [{ url: F.fragmentUrl(720) }, { url: F.playlistUrl }] }])
    expect(rows[0].content.some((part: any) => part.type === 'url')).toBe(false)
    expect(await upgradeStoredVideo(fakeSupabase(rows), 'v1', fetched())).toBe(false)
  })

  it('loses the preview of its page with the page link, and does not read as edited', async () => {
    const rows = [oldRow()]
    await upgradeStoredVideo(fakeSupabase(rows), 'v1', fetched())
    expect(rows[0].metadata).toEqual({ ap_context: 'kept', embeds: { [OTHER_LINK]: { url: OTHER_LINK, title: 'About' } } })
    expect(rows[0].updated_at).toBe('stored')
  })

  it('stored with its player before 1.9.11 gets its captions, storyboard and chapters, its text untouched', async () => {
    const before = refetchedPost(F.videoUrl, F.accountUrl, fetched())!
    const content = [{ type: 'text', text: 'kept as stored' }]
    const rows = [oldRow({ content, media_attachments: before.media_attachments })]
    expect(await upgradeStoredVideo(fakeSupabase(rows), 'v1', fetched(peertubeTracks(F)))).toBe(true)
    expect(rows[0].media_attachments[0]).toMatchObject({
      type: 'Video',
      captions: [{ lang: 'en', url: captionUrl(F, 'en') }, { lang: 'fr', auto: true }],
      storyboard: { tileDuration: 1 },
      chapters_url: chaptersUrl(F),
    })
    expect(rows[0].content).toEqual(content)
    expect(rows[0].metadata).toEqual(oldRow().metadata)
    expect(rows[0].updated_at).toBe('stored')
    expect(await upgradeStoredVideo(fakeSupabase(rows), 'v1', fetched(peertubeTracks(F)))).toBe(false)
  })

  it('with its player and nothing new is not written', async () => {
    const before = refetchedPost(F.videoUrl, F.accountUrl, fetched())!
    const rows = [oldRow({ media_attachments: before.media_attachments })]
    const stored = JSON.stringify(rows[0])
    expect(await upgradeStoredVideo(fakeSupabase(rows), 'v1', fetched())).toBe(false)
    expect(JSON.stringify(rows[0])).toBe(stored)
  })

  it('is left as stored for a live broadcast, a deleted row, another author, another id or a Note', async () => {
    const untouched = async (row: Row, doc: FetchedDocument | null) => {
      const rows = [row]
      const before = JSON.stringify(row)
      expect(await upgradeStoredVideo(fakeSupabase(rows), 'v1', doc)).toBe(false)
      expect(JSON.stringify(rows[0])).toBe(before)
    }
    await untouched(oldRow(), fetched({ isLiveBroadcast: true }))
    await untouched(oldRow({ is_deleted: true }), fetched())
    await untouched(oldRow({ author: { federated_id: 'https://tube.test/accounts/other' } }), fetched())
    await untouched(oldRow(), { doc: peertubeVideo(F), finalUrl: 'https://tube.test/elsewhere.json' })
    await untouched(oldRow({ ap_type: null }), fetched())
    await untouched(oldRow(), { doc: note(F.videoUrl, F.accountUrl, 'not a video'), finalUrl: F.videoUrl })
    await untouched(oldRow(), null)
  })
})
