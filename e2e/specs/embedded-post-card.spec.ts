// Journey: fediverse posts embedded in a chat message, and the same PeerTube video on the
// timeline. A channel holds a link to a remote Note and a link to a PeerTube video; each
// shows as the post's card. The viewer follows the video's account, so the video is on the
// home timeline too, drawn by the same post component and player.
//
// The video card plays in place from the Video's HLS playlist, through hls.js (Chromium has no
// native HLS), its poster the thumbnail; the stored file is never fetched. The card carries the
// post's actions: a reply from it is a post answering the video, a favourite and a boost are
// stored against it. Quote opens the quote composer over the chat, the one the timeline
// uses, and the quote is posted from there.
//
// The stack runs no federation backend: the previews are written into message metadata as
// the backend's enrichment writes them, and the remote posts as it stores them
// (e2e/federation/cases/peertube.ts covers that and what reaches the PeerTube instance).
// Media are fixtures routed at the URLs the rows name: e2e/fixtures/peertube-hls under the
// playlist's folder (peertube-video-playback.spec.ts), the 6 s VP9/Opus WebM clip as the stored
// file, and a generated SVG thumbnail.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect, type Locator, type Page } from '@playwright/test'
import {
  adminClient,
  createUser,
  deleteUser,
  messageList,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures')
const CLIP = fs.readFileSync(path.join(FIXTURES, 'clip-6s.webm'))
/** The playlist's folder: master.m3u8, its media playlist and its fragmented MP4. */
const HLS_FILES: Record<string, { type: string; body: Buffer }> = Object.fromEntries(
  ['master.m3u8', 'clip-90.m3u8', 'clip-90-fragmented.mp4'].map((name) => [name, {
    type: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4',
    body: fs.readFileSync(path.join(FIXTURES, 'peertube-hls', name)),
  }]),
)
const THUMBNAIL = '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720"><rect width="1280" height="720" fill="#f1680d"/><circle cx="640" cy="360" r="140" fill="#fff"/></svg>'

const marker = Date.now().toString(36)
const TUBE = 'tube.e2e.test'
const SOCIAL = 'social.e2e.test'
const UUID = crypto.randomUUID()
const WATCH_URL = `https://${TUBE}/w/pt${marker}`
const VIDEO_ID = `https://${TUBE}/videos/watch/${UUID}`
const FILE_URL = `https://${TUBE}/static/streaming-playlists/hls/${UUID}/${UUID}-720-fragmented.webm`
const HLS_DIR = `https://${TUBE}/static/streaming-playlists/hls/${UUID}/`
const PLAYLIST_URL = `${HLS_DIR}master.m3u8`
const THUMBNAIL_URL = `https://${TUBE}/lazy-static/thumbnails/${UUID}.svg`
const NOTE_URL = `https://${SOCIAL}/@ana/${marker}`
const VIDEO_TITLE = `What is PeerTube ${marker}`
const NOTE_TEXT = `a remote note ${marker}`

const admin = adminClient()
let viewer: SpecUser
let server: SeededServer
const account = { id: crypto.randomUUID(), username: `framasoft${marker}` }
const ana = { id: crypto.randomUUID(), username: `ana${marker}` }
const videoPostId = crypto.randomUUID()
const notePostId = crypto.randomUUID()

/** The preview enrichMessageLinkPreviews stores for a fediverse post it imported. */
function preview(url: string, postId: string, author: { username: string }, domain: string, platform: string, text: string) {
  const now = Date.now()
  return {
    cacheKey: `generic:${url}`,
    url,
    normalizedUrl: url,
    provider: 'fediverse-post',
    title: author.username,
    description: text,
    siteName: domain,
    fetchedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30 * 60_000).toISOString(),
    localPostId: postId,
    fediverse: {
      authorName: author.username,
      authorHandle: `@${author.username}@${domain}`,
      authorUrl: `https://${domain}/users/${author.username}`,
      content: `<p>${text}</p>`,
      published: new Date(now - 3600_000).toISOString(),
      sensitive: false,
      platform,
      postUrl: url,
    },
  }
}

async function must<T>(what: string, query: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await query
  if (error) throw new Error(`${what}: ${error.message}`)
  return data
}

test.beforeAll(async () => {
  viewer = await createUser(admin, 'card')
  server = await seedServer(admin, viewer, `Cards ${viewer.username}`)

  await must('remote profiles', admin.from('profiles').insert([
    {
      id: account.id, username: account.username, display_name: 'Framasoft', domain: TUBE, is_local: false,
      federated_id: `https://${TUBE}/accounts/${account.username}`,
      inbox_url: `https://${TUBE}/accounts/${account.username}/inbox`,
      shared_inbox_url: `https://${TUBE}/inbox`,
    },
    {
      id: ana.id, username: ana.username, display_name: 'Ana', domain: SOCIAL, is_local: false,
      federated_id: `https://${SOCIAL}/users/${ana.username}`,
      inbox_url: `https://${SOCIAL}/users/${ana.username}/inbox`,
    },
  ]))

  await must('follow', admin.from('follows').insert({ follower_id: viewer.id, following_id: account.id, status: 'accepted' }))

  const hourAgo = new Date(Date.now() - 3600_000).toISOString()
  await must('remote posts', admin.from('posts').insert([
    {
      // The row storeRemotePost writes for a PeerTube Video (fromActivityPub asNoteObject).
      id: videoPostId, author_id: account.id, visibility: 'public', is_local: false,
      ap_id: VIDEO_ID, ap_type: 'Video', url: WATCH_URL, created_at: hourAgo,
      content: [
        { type: 'text', text: `${VIDEO_TITLE}\n\nA decentralized video hosting network` },
        { type: 'file', url: FILE_URL, fileType: 'video', mimeType: 'video/webm' },
      ],
      media_attachments: [{
        type: 'Video', mediaType: 'video/webm', url: FILE_URL, description: null,
        width: 1280, height: 720, blurhash: null, focalPoint: null,
        preview_url: THUMBNAIL_URL,
        sources: [
          { url: FILE_URL, mediaType: 'video/webm' },
          { url: PLAYLIST_URL, mediaType: 'application/x-mpegURL' },
        ],
        duration: 6,
      }],
      metadata: { ap_audience: `https://${TUBE}/video-channels/joinpeertube` },
    },
    {
      id: notePostId, author_id: ana.id, visibility: 'public', is_local: false,
      ap_id: `https://${SOCIAL}/users/${ana.username}/statuses/${marker}`, url: NOTE_URL, created_at: hourAgo,
      content: [{ type: 'text', text: NOTE_TEXT }],
    },
  ]))

  const t0 = Date.now() - 60_000
  const message = (label: string, url: string, embed: Record<string, unknown>, at: number) => ({
    channel_id: server.generalChannelId,
    user_id: viewer.id,
    content: [{ type: 'text', text: `${label} ` }, { type: 'url', url }],
    metadata: { embeds: { [url]: embed } },
    created_at: new Date(at).toISOString(),
  })
  await must('messages', admin.from('messages').insert([
    message('notelink', NOTE_URL, preview(NOTE_URL, notePostId, ana, SOCIAL, 'mastodon', NOTE_TEXT), t0),
    message('videolink', WATCH_URL, preview(WATCH_URL, videoPostId, account, TUBE, 'peertube', VIDEO_TITLE), t0 + 1000),
  ]))
})

test.afterAll(async () => {
  await admin.from('follows').delete().eq('follower_id', viewer.id)
  await admin.from('posts').delete().eq('author_id', viewer.id)
  await admin.from('posts').delete().in('id', [videoPostId, notePostId])
  await admin.from('profiles').delete().in('id', [account.id, ana.id])
  await deleteUser(admin, viewer)
})

/** Requests to the PeerTube host: the playlist folder by byte range, the clip for the file, the thumbnail. */
async function serveTube(page: Page): Promise<string[]> {
  const requested: string[] = []
  await page.route(`https://${TUBE}/**`, (route) => {
    const url = route.request().url()
    requested.push(url)
    const hls = url.startsWith(HLS_DIR) ? HLS_FILES[url.slice(HLS_DIR.length)] : undefined
    if (hls) {
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers()['range'] ?? '')
      const headers = { 'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes' }
      if (!range) return route.fulfill({ status: 200, contentType: hls.type, body: hls.body, headers })
      const start = Number(range[1])
      const end = range[2] ? Math.min(Number(range[2]), hls.body.length - 1) : hls.body.length - 1
      return route.fulfill({
        status: 206, contentType: hls.type, body: hls.body.subarray(start, end + 1),
        headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${hls.body.length}` },
      })
    }
    if (url === FILE_URL) {
      return route.fulfill({ status: 200, contentType: 'video/webm', body: CLIP, headers: { 'Accept-Ranges': 'bytes' } })
    }
    if (url === THUMBNAIL_URL) return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: THUMBNAIL })
    return route.fulfill({ status: 404, body: '' })
  })
  await page.route(`https://${SOCIAL}/**`, (route) => route.fulfill({ status: 404, body: '' }))
  return requested
}

const card = (page: Page, label: string): Locator =>
  messageList(page).locator('.message-item').filter({ hasText: label }).locator('.provider-embed__post')

/** Rows of `posts` the viewer wrote that point at `target` through `column`. */
async function viewerPosts(filter: (query: any) => any) {
  const { data, error } = await filter(admin.from('posts').select('id, content, visibility, in_reply_to, metadata, is_deleted').eq('author_id', viewer.id))
  if (error) throw new Error(error.message)
  return (data ?? []) as Array<Record<string, any>>
}

test.describe.configure({ mode: 'serial' })

test('the PeerTube video plays on the home timeline, in the same player', async ({ page }) => {
  test.setTimeout(180_000)
  const requested = await serveTube(page)
  await signIn(page, viewer)
  await page.goto('/social/home')
  await expect(page.locator('[data-testid="timeline-feed"]')).toBeVisible({ timeout: 30000 })

  const post = page.locator(`[data-testid="post-item"][data-post-id="${videoPostId}"]`)
  await expect(post).toContainText(VIDEO_TITLE, { timeout: 30000 })
  const player = post.getByTestId('post-video')
  await expect(player).toHaveAttribute('poster', THUMBNAIL_URL)
  await expect(player).toHaveAttribute('src', /^blob:/)
  await expect(player.locator('source')).toHaveCount(0)
  await expect(post.locator('video')).toHaveCount(1)

  await post.getByTestId('video-play').click()
  await expect.poll(() => player.evaluate((el: HTMLVideoElement) => el.currentTime), { timeout: 20000 }).toBeGreaterThan(0.3)
  expect(await player.evaluate((el: HTMLVideoElement) => el.videoWidth)).toBe(160)
  expect(requested).toContain(PLAYLIST_URL)
  expect(requested).not.toContain(FILE_URL)
  expect(requested.some((url) => url.includes('/videos/embed/'))).toBe(false)
  await player.evaluate((el: HTMLVideoElement) => el.pause())

  // The timeline offers the same boost menu the card does.
  await post.getByTestId('post-reblog-btn').click()
  const menu = page.locator('.reblog-dropdown')
  await expect(menu.getByTestId('reblog-option-boost')).toBeVisible({ timeout: 10000 })
  await expect(menu.getByTestId('reblog-option-quote')).toBeVisible()
  await page.keyboard.press('Escape')
})

// Quote runs before the boost: a boosted post's button undoes the boost and opens no menu.
test('Quote on an embedded post card opens the quote composer over the chat and posts the quote', async ({ page }) => {
  test.setTimeout(180_000)
  await serveTube(page)
  await signIn(page, viewer)
  await openChannel(page, server.id, server.generalChannelId)
  const chatUrl = page.url()

  const quotesOf = async (postId: string) =>
    (await viewerPosts((q) => q.eq('metadata->>reblog_of', postId))).filter((row) => row.metadata?.is_quote === true)

  const quoteFrom = async (label: string, quotedText: string, comment: string, postId: string) => {
    const post = card(page, label)
    await expect(post).toContainText(quotedText, { timeout: 30000 })
    await post.getByTestId('post-reblog-btn').click()
    const menu = page.locator('.reblog-dropdown')
    await expect(menu).toBeVisible({ timeout: 10000 })
    await menu.getByTestId('reblog-option-quote').click()

    const dialog = page.getByRole('dialog', { name: 'Quote post' })
    await expect(dialog).toBeVisible({ timeout: 15000 })
    await expect(dialog.locator('.quote-preview-section')).toContainText(quotedText)
    expect(page.url()).toBe(chatUrl)

    const editor = dialog.locator('[data-testid="compose-post"] .rich-text-editor')
    await editor.click()
    await page.keyboard.type(comment)
    await dialog.getByTestId('compose-submit').click()

    await expect(dialog).toBeHidden({ timeout: 30000 })
    // An earlier quote's toast may still show.
    await expect(page.locator('.Vue-Toastification__toast--success').filter({ hasText: 'Post published' }).last())
      .toBeVisible({ timeout: 15000 })
    await expect.poll(async () => (await quotesOf(postId)).map((row) => JSON.stringify(row.content)), { timeout: 30000 })
      .toContainEqual(expect.stringContaining(comment))
    expect(page.url()).toBe(chatUrl)
    await expect(messageList(page)).toBeVisible()
  }

  await test.step('a remote Note', async () => {
    await quoteFrom('notelink', NOTE_TEXT, `quoting the note ${marker}`, notePostId)
  })

  await test.step('a PeerTube video', async () => {
    await quoteFrom('videolink', VIDEO_TITLE, `quoting the video ${marker}`, videoPostId)
  })

  await test.step('Escape closes the composer without posting', async () => {
    const before = (await quotesOf(notePostId)).length
    const post = card(page, 'notelink')
    await post.getByTestId('post-reblog-btn').click()
    await page.locator('.reblog-dropdown').getByTestId('reblog-option-quote').click()
    const dialog = page.getByRole('dialog', { name: 'Quote post' })
    await expect(dialog).toBeVisible({ timeout: 15000 })
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden({ timeout: 15000 })
    expect(await quotesOf(notePostId)).toHaveLength(before)
  })
})

test('a PeerTube link is a card that plays the video and takes a reply, a favourite and a boost', async ({ page }) => {
  test.setTimeout(180_000)
  const requested = await serveTube(page)
  await signIn(page, viewer)
  await openChannel(page, server.id, server.generalChannelId)

  const video = card(page, 'videolink')
  const player = video.getByTestId('post-video')

  await test.step('the card is the post, with the video as its media', async () => {
    await expect(video).toContainText(VIDEO_TITLE, { timeout: 30000 })
    await expect(video.locator('.author-handle')).toContainText(`@${account.username}@${TUBE}`)
    await expect(video.locator('.fedi-badge-label')).toHaveText('PeerTube')
    await expect(video.locator('.fedi-source-link__right')).toHaveAttribute('href', WATCH_URL)

    await expect(player).toHaveCount(1)
    await expect(player).toHaveAttribute('poster', THUMBNAIL_URL)
    await expect(player).toHaveAttribute('src', /^blob:/)
    await expect(player.locator('source')).toHaveCount(0)
    // The file part of the content is the gallery's video: no second player, no link card.
    await expect(video.locator('video')).toHaveCount(1)
    await expect(video.locator('.link-embed-card')).toHaveCount(0)
  })

  await test.step('it plays in place, from its playlist', async () => {
    await video.getByTestId('video-play').click()
    await expect.poll(() => player.evaluate((el: HTMLVideoElement) => el.currentTime), { timeout: 20000 }).toBeGreaterThan(0.3)
    expect(await player.evaluate((el: HTMLVideoElement) => el.currentSrc)).toMatch(/^blob:/)
    expect(await player.evaluate((el: HTMLVideoElement) => el.videoWidth)).toBe(160)
    expect(requested).toContain(PLAYLIST_URL)
    expect(requested).not.toContain(FILE_URL)
    expect(requested.some((url) => url.includes('/videos/embed/'))).toBe(false)
    await player.evaluate((el: HTMLVideoElement) => el.pause())
  })

  await test.step('a reply from the card answers the video', async () => {
    await video.getByTestId('post-reply-btn').click()
    const editor = video.locator('[data-testid="compose-post"] .rich-text-editor')
    await expect(editor).toBeVisible({ timeout: 15000 })
    await editor.click()
    await page.keyboard.press('End')
    await page.keyboard.type(`nice one ${marker}`)
    // The card is narrower than the toolbar: its buttons wrap inside it.
    const submit = await video.getByTestId('compose-submit').boundingBox()
    const within = await video.boundingBox()
    expect(submit!.x + submit!.width).toBeLessThanOrEqual(within!.x + within!.width - 8)
    await video.getByTestId('compose-submit').click()

    await expect.poll(async () => (await viewerPosts((q) => q.eq('in_reply_to', videoPostId))).length, { timeout: 30000 }).toBe(1)
    const [reply] = await viewerPosts((q) => q.eq('in_reply_to', videoPostId))
    expect(JSON.stringify(reply.content)).toContain(`nice one ${marker}`)
    expect(reply.visibility).toBe('public')
    await expect(video.getByTestId('post-reply-count')).toHaveText('1', { timeout: 15000 })
    await expect(editor).toBeHidden()
  })

  await test.step('a favourite from the card is stored against the video', async () => {
    const favourite = video.getByTestId('post-favorite-btn')
    await favourite.click()
    await expect(favourite).toHaveAttribute('aria-pressed', 'true', { timeout: 15000 })
    await expect.poll(async () => {
      const { data } = await admin.from('post_interactions').select('interaction_type')
        .eq('post_id', videoPostId).eq('user_id', viewer.id).eq('interaction_type', 'favorite')
      return data?.length ?? 0
    }, { timeout: 30000 }).toBe(1)
  })

  await test.step('a boost from the card is a boost of the video', async () => {
    const boost = video.getByTestId('post-reblog-btn')
    await boost.click()
    const menu = page.locator('.reblog-dropdown')
    await expect(menu).toBeVisible({ timeout: 10000 })
    await expect(menu.getByTestId('reblog-option-quote')).toBeVisible()
    await menu.getByTestId('reblog-option-boost').click()
    await expect(boost).toHaveAttribute('aria-pressed', 'true', { timeout: 15000 })
    await expect.poll(async () => {
      const rows = await viewerPosts((q) => q.eq('metadata->>reblog_of', videoPostId))
      return rows.filter((row) => row.metadata?.is_quote !== true && !row.is_deleted).length
    }, { timeout: 30000 }).toBe(1)
    // The pressed button undoes; it opens no second menu.
    await expect(boost).toHaveAttribute('title', 'Undo boost')
  })

  await test.step('after a reload the card shows the favourite and the boost', async () => {
    await openChannel(page, server.id, server.generalChannelId)
    await expect(video).toContainText(VIDEO_TITLE, { timeout: 30000 })
    await expect(video.getByTestId('post-favorite-btn')).toHaveAttribute('aria-pressed', 'true', { timeout: 15000 })
    await expect(video.getByTestId('post-reblog-btn')).toHaveAttribute('aria-pressed', 'true')
  })
})
