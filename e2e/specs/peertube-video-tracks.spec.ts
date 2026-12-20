// Journey: a PeerTube video's captions, storyboard and chapters in Harmony's player.
//
// The Video is stored as the backend stores it from PeerTube 7 (fromActivityPub
// extractMediaAttachments): its files, `captions` (WebVTT files on the PeerTube host),
// `storyboard` (one image of tiles) and `chapters_url` (the `hasParts` collection). The
// PeerTube host is a local server sending CORS headers, as PeerTube does on every one of
// these files. The stack runs no federation backend.
//
// e2e/fixtures/peertube-hls: 8 s, 160x90, played through hls.js in Chromium.

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect, type Locator, type Page } from '@playwright/test'
import { adminClient, createUser, deleteUser, signIn, type SpecUser } from './harness'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/peertube-hls')
const FILES: Record<string, { type: string; body: Buffer }> = {
  'master.m3u8': { type: 'application/x-mpegURL', body: fs.readFileSync(path.join(FIXTURES, 'master.m3u8')) },
  'clip-90.m3u8': { type: 'application/x-mpegURL', body: fs.readFileSync(path.join(FIXTURES, 'clip-90.m3u8')) },
  'clip-90-fragmented.mp4': { type: 'video/mp4', body: fs.readFileSync(path.join(FIXTURES, 'clip-90-fragmented.mp4')) },
}
const THUMBNAIL = '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="#f1680d"/></svg>'
const CAPTIONS: Record<string, string> = {
  en: 'WEBVTT\n\n00:00.000 --> 00:08.000\nHello from <i>PeerTube</i>\n',
  fr: 'WEBVTT\n\n00:00.000 --> 00:08.000\nBonjour depuis PeerTube\n',
}
// 4 x 2 tiles of 40 x 24 px, one second each: tile n is filled with COLORS[n].
const COLORS = ['#e11d48', '#f59e0b', '#84cc16', '#14b8a6', '#0ea5e9', '#6366f1', '#a855f7', '#ec4899']
const STORYBOARD = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="48">${
  COLORS.map((fill, n) => `<rect x="${(n % 4) * 40}" y="${Math.floor(n / 4) * 24}" width="40" height="24" fill="${fill}"/>`).join('')
}</svg>`
const CHAPTERS = [['Intro', 0, 3], ['Middle', 3, 6], ['Ending', 6, 8]] as const

const marker = Date.now().toString(36)
const UUID = crypto.randomUUID()
const admin = adminClient()
let viewer: SpecUser
let server: http.Server
let tube = ''
const account = { id: crypto.randomUUID(), username: `tracks${marker}` }
const postId = crypto.randomUUID()
/** Paths the PeerTube host was asked for, in order. */
const requests: string[] = []

function serve(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://tube')
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'Range', 'accept-ranges': 'bytes' }
  if (req.method === 'OPTIONS') return res.writeHead(204, headers).end()
  requests.push(url.pathname)
  const send = (type: string, body: string | Buffer) => res.writeHead(200, { ...headers, 'content-type': type }).end(body)
  if (url.pathname.startsWith('/lazy-static/thumbnails/')) return send('image/svg+xml', THUMBNAIL)
  if (url.pathname === '/lazy-static/storyboards/sb.svg') return send('image/svg+xml', STORYBOARD)
  const caption = /^\/lazy-static\/video-captions\/[^/]+-(\w+)\.vtt$/.exec(url.pathname)?.[1]
  if (caption && CAPTIONS[caption]) return send('text/vtt; charset=utf-8', CAPTIONS[caption])
  if (url.pathname === `/videos/watch/${UUID}/chapters`) {
    return send('application/activity+json; charset=utf-8', JSON.stringify({
      '@context': ['https://www.w3.org/ns/activitystreams', { sc: 'http://schema.org/', hasPart: 'sc:hasPart', startOffset: 'sc:startOffset', endOffset: 'sc:endOffset' }],
      id: `${tube}/videos/watch/${UUID}/chapters`,
      hasPart: CHAPTERS.map(([name, startOffset, endOffset]) => ({ name, startOffset, endOffset })),
    }))
  }
  const [, dir, name] = /^\/static\/streaming-playlists\/hls\/([^/]+)\/([^/]+)$/.exec(url.pathname) ?? []
  const file = dir === UUID ? FILES[name] : undefined
  if (!file) return res.writeHead(404, headers).end()
  let start = 0
  let end = file.body.length - 1
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
  const out: Record<string, string | number> = { ...headers, 'content-type': file.type }
  if (range) {
    start = Number(range[1])
    end = range[2] ? Math.min(Number(range[2]), end) : end
    out['content-range'] = `bytes ${start}-${end}/${file.body.length}`
  }
  res.writeHead(range ? 206 : 200, { ...out, 'content-length': end - start + 1 }).end(file.body.subarray(start, end + 1))
}

async function must(what: string, query: PromiseLike<{ error: { message: string } | null }>) {
  const { error } = await query
  if (error) throw new Error(`${what}: ${error.message}`)
}

test.beforeAll(async () => {
  server = http.createServer(serve)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  tube = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  viewer = await createUser(admin, 'ptt')
  await must('remote profile', admin.from('profiles').insert({
    id: account.id, username: account.username, display_name: 'Tube', domain: '127.0.0.1', is_local: false,
    federated_id: `${tube}/accounts/${account.username}`,
    inbox_url: `${tube}/accounts/${account.username}/inbox`,
  }))
  await must('follow', admin.from('follows').insert({ follower_id: viewer.id, following_id: account.id, status: 'accepted' }))
  const hls = `${tube}/static/streaming-playlists/hls/${UUID}`
  const captionUrl = (lang: string) => `${tube}/lazy-static/video-captions/${UUID}-${lang}.vtt`
  await must('post', admin.from('posts').insert({
    id: postId, author_id: account.id, visibility: 'public', is_local: false,
    ap_id: `${tube}/videos/watch/${UUID}`, ap_type: 'Video', url: `${tube}/w/${UUID}`,
    content: [{ type: 'text', text: `Tracks ${marker}` }],
    media_attachments: [{
      type: 'Video', mediaType: 'video/mp4', url: `${hls}/clip-90-fragmented.mp4`,
      description: null, width: 160, height: 90, blurhash: null, focalPoint: null,
      preview_url: `${tube}/lazy-static/thumbnails/${UUID}.svg`, duration: 8,
      sources: [
        { url: `${hls}/clip-90-fragmented.mp4`, mediaType: 'video/mp4' },
        { url: `${hls}/master.m3u8`, mediaType: 'application/x-mpegURL' },
      ],
      captions: [
        { lang: 'en', label: 'English', url: captionUrl('en') },
        { lang: 'fr', label: 'French', url: captionUrl('fr'), auto: true },
      ],
      storyboard: { url: `${tube}/lazy-static/storyboards/sb.svg`, width: 160, height: 48, tileWidth: 40, tileHeight: 24, tileDuration: 1 },
      chapters_url: `${tube}/videos/watch/${UUID}/chapters`,
    }],
  }))
})

test.afterAll(async () => {
  await admin.from('posts').delete().eq('id', postId)
  await admin.from('profiles').delete().eq('id', account.id)
  await deleteUser(admin, viewer)
  await new Promise((resolve) => server.close(resolve))
})

async function timelinePost(page: Page): Promise<Locator> {
  await signIn(page, viewer)
  await page.goto('/social/home')
  await expect(page.locator('[data-testid="timeline-feed"]')).toBeVisible({ timeout: 30000 })
  const post = page.locator(`[data-testid="post-item"][data-post-id="${postId}"]`)
  await expect(post).toBeVisible({ timeout: 30000 })
  await post.scrollIntoViewIfNeeded()
  return post
}

const captionText = (scope: Locator) => scope.getByTestId('video-captions-text')

test('captions: picked from the player, drawn above it, remembered, and in the viewer', async ({ page }) => {
  test.setTimeout(120_000)
  requests.length = 0
  const post = await timelinePost(page)
  const video = post.getByTestId('post-video')
  await expect(video).toHaveAttribute('crossorigin', 'anonymous')
  await expect(video.locator('track')).toHaveCount(2)
  // A caption file is read once a track is picked.
  expect(requests.filter((p) => p.endsWith('.vtt'))).toEqual([])

  await post.getByTestId('video-controls').hover()
  const button = post.getByTestId('video-captions')
  await expect(button).toHaveAttribute('aria-expanded', 'false')
  await button.click()
  const menu = post.getByTestId('video-captions-menu')
  await expect(menu.getByRole('menuitemradio')).toHaveText(['Off', 'English', 'French (auto-generated)'])
  await expect(menu.getByRole('menuitemradio', { name: 'Off' })).toHaveAttribute('aria-checked', 'true')
  await menu.getByRole('menuitemradio', { name: 'English' }).click()
  await expect(menu).toHaveCount(0)
  await expect(button).toBeFocused()

  await post.getByTestId('video-play').click()
  await expect(captionText(post)).toHaveText('Hello from PeerTube', { timeout: 10_000 })
  await expect(captionText(post).locator('i')).toHaveText('PeerTube')
  expect(requests.filter((p) => p.endsWith('.vtt'))).toEqual([`/lazy-static/video-captions/${UUID}-en.vtt`])
  expect(await page.evaluate(() => localStorage.getItem('harmony:video-captions'))).toBe('{"lang":"en"}')

  // C turns them off and on again.
  await post.getByTestId('video-controls').press('c')
  await expect(captionText(post)).toHaveText('')
  await post.getByTestId('video-controls').press('c')
  await expect(captionText(post)).toHaveText('Hello from PeerTube')

  // The viewer continues with the same language.
  await post.getByTestId('video-expand').click()
  const dialog = page.locator('[role="dialog"]')
  await expect(dialog.locator('video.media-video track')).toHaveCount(2)
  await expect(captionText(dialog)).toHaveText('Hello from PeerTube', { timeout: 10_000 })
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  // A later visit starts with them on.
  await page.reload()
  const again = page.locator(`[data-testid="post-item"][data-post-id="${postId}"]`)
  await expect(again).toBeVisible({ timeout: 30000 })
  await again.scrollIntoViewIfNeeded()
  await again.getByTestId('video-controls').hover()
  await expect(again.getByTestId('video-captions')).toHaveClass(/hv-btn--on/)
  await again.getByTestId('video-play').click()
  await expect(captionText(again)).toHaveText('Hello from PeerTube', { timeout: 10_000 })
})

test('the caption menu closes on Escape, keeps focus in the player, and leaves the viewer open', async ({ page }) => {
  test.setTimeout(120_000)
  const post = await timelinePost(page)
  await post.getByTestId('video-controls').hover()
  await post.getByTestId('video-expand').click()
  const dialog = page.locator('[role="dialog"]')
  await expect(dialog.locator('video.media-video')).toBeVisible()
  await dialog.getByTestId('video-controls').hover()
  await dialog.getByTestId('video-captions').click()
  const menu = dialog.getByTestId('video-captions-menu')
  await expect(menu).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await expect(menu.getByRole('menuitemradio', { name: 'English' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('video-captions')).toBeFocused()
})

test('storyboard and chapters: the seek tip shows the frame and the chapter of the time pointed at', async ({ page }) => {
  test.setTimeout(120_000)
  requests.length = 0
  const post = await timelinePost(page)
  const chaptersPath = `/videos/watch/${UUID}/chapters`
  expect(requests).not.toContain(chaptersPath)
  expect(requests).not.toContain('/lazy-static/storyboards/sb.svg')

  await post.getByTestId('video-controls').hover()
  await post.getByTestId('video-play').click()
  // 3 s and 6 s of 8: marks at 37.5 % and 75 %.
  const marks = post.getByTestId('video-chapter-mark')
  await expect(marks).toHaveCount(2, { timeout: 10_000 })
  expect(await marks.evaluateAll((els) => els.map((el) => (el as HTMLElement).style.left))).toEqual(['37.5%', '75%'])
  expect(requests.filter((p) => p === chaptersPath)).toHaveLength(1)
  await post.getByTestId('video-play').click()

  const seek = post.getByTestId('video-seek')
  const box = (await seek.boundingBox())!
  // 4.5 s: the Middle chapter and tile 4 (row 1, column 0).
  await page.mouse.move(box.x + box.width * (4.5 / 8), box.y + box.height / 2)
  const tile = post.getByTestId('video-storyboard')
  await expect(tile).toBeVisible()
  await expect(post.getByTestId('video-tip-chapter')).toHaveText('Middle')
  const style = await tile.evaluate((el) => ({ image: el.style.backgroundImage, position: el.style.backgroundPosition, width: el.offsetWidth }))
  expect(style.image).toContain('/lazy-static/storyboards/sb.svg')
  const scale = style.width / 40
  expect(style.position).toBe(`0px ${-24 * scale}px`)

  await page.mouse.move(box.x + box.width * (7.5 / 8), box.y + box.height / 2)
  await expect(post.getByTestId('video-tip-chapter')).toHaveText('Ending')
  expect(await tile.evaluate((el) => el.style.backgroundPosition)).toBe(`${-120 * scale}px ${-24 * scale}px`)
  expect(requests.filter((p) => p === '/lazy-static/storyboards/sb.svg')).toHaveLength(1)

  await page.mouse.move(box.x + box.width * (1 / 8), box.y + box.height / 2)
  await expect(post.getByTestId('video-tip-chapter')).toHaveText('Intro')

  // The position a screen reader hears names its chapter.
  await seek.focus()
  await page.keyboard.press('Home')
  await expect(seek).toHaveAttribute('aria-valuetext', '0:00 of 0:08, Intro')
  await page.keyboard.press('5')
  await expect(seek).toHaveAttribute('aria-valuetext', '0:04 of 0:08, Middle')
})
