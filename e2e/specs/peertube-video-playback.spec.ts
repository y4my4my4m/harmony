// Journey: PeerTube videos on the home timeline play from their HLS playlist through hls.js
// (Chromium: no native HLS, MediaSource present).
//
// A Framatube-shaped Video is stored with its HLS file first and its playlist second
// (fromActivityPub videoObjectSources). Chromium reads such a fragmented MP4 given by URL to its
// end before the first frame. The PeerTube host here is a local server sending 8 KB/s, so that
// read takes over 10 s; hls.js asks only for the playlists, the init segment and the segments it
// plays, each by a closed byte range, and plays in under 5 s. A video stored with its playlist
// alone plays the same way, and the media viewer plays the playlist too. A playlist that fails
// leaves the thumbnail linked to the video's page.
//
// e2e/fixtures/peertube-hls: 8 s, 160x90 H.264 and AAC, ffmpeg's hls muxer with
// -hls_segment_type fmp4 -hls_flags single_file and 0.2 s segments, PeerTube's layout (ftyp,
// moov, then a sidx pair, moof and mdat per segment). The stack runs no federation backend: the
// remote posts are written as the backend stores them.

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
const THUMBNAIL = '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720"><rect width="1280" height="720" fill="#f1680d"/></svg>'
const BYTES_PER_SECOND = 8_000
const FILE = 'clip-90-fragmented.mp4'

const marker = Date.now().toString(36)
const UUID = crypto.randomUUID()
const admin = adminClient()
let viewer: SpecUser
let server: http.Server
let tube = ''
const account = { id: crypto.randomUUID(), username: `tube${marker}` }
const posts = { split: crypto.randomUUID(), hlsOnly: crypto.randomUUID(), broken: crypto.randomUUID() }
/** Path and Range header of each request for the fragmented file. */
const fileRequests: string[] = []

/** The PeerTube host: the fixture under /static/streaming-playlists/hls/<UUID>/, sent at BYTES_PER_SECOND. */
function serve(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://tube')
  const headers: Record<string, string | number> = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'Range',
    'accept-ranges': 'bytes',
  }
  if (req.method === 'OPTIONS') return res.writeHead(204, headers).end()
  if (url.pathname.startsWith('/lazy-static/thumbnails/')) return res.writeHead(200, { ...headers, 'content-type': 'image/svg+xml' }).end(THUMBNAIL)
  if (url.pathname.startsWith('/w/')) return res.writeHead(200, { 'content-type': 'text/html' }).end('<title>PeerTube</title>')
  const [, dir, name] = /^\/static\/streaming-playlists\/hls\/([^/]+)\/([^/]+)$/.exec(url.pathname) ?? []
  const file = dir === UUID ? FILES[name] : undefined
  if (!file) return res.writeHead(404, headers).end()
  if (name === FILE) fileRequests.push(req.headers.range ?? 'all')

  let start = 0
  let end = file.body.length - 1
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
  if (range) {
    start = Number(range[1])
    end = range[2] ? Math.min(Number(range[2]), end) : end
    headers['content-range'] = `bytes ${start}-${end}/${file.body.length}`
  }
  res.writeHead(range ? 206 : 200, { ...headers, 'content-type': file.type, 'content-length': end - start + 1 })
  const chunk = BYTES_PER_SECOND / 20
  const send = (at: number) => {
    if (res.destroyed) return
    if (at > end) return void res.end()
    res.write(file.body.subarray(at, Math.min(at + chunk, end + 1)))
    setTimeout(() => send(at + chunk), 50)
  }
  send(start)
}

async function must(what: string, query: PromiseLike<{ error: { message: string } | null }>) {
  const { error } = await query
  if (error) throw new Error(`${what}: ${error.message}`)
}

const playlist = (dir: string) => `${tube}/static/streaming-playlists/hls/${dir}/master.m3u8`
const watchUrl = (id: string) => `${tube}/w/${id}`

function videoPost(id: string, minutesAgo: number, title: string, attachment: Record<string, unknown>) {
  return {
    id, author_id: account.id, visibility: 'public', is_local: false,
    ap_id: `${tube}/videos/watch/${id}`, ap_type: 'Video', url: watchUrl(id),
    created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    content: [{ type: 'text', text: title }],
    media_attachments: [{
      type: 'Video', description: null, width: 160, height: 90, blurhash: null, focalPoint: null,
      preview_url: `${tube}/lazy-static/thumbnails/${id}.svg`, duration: 8, ...attachment,
    }],
  }
}

test.beforeAll(async () => {
  server = http.createServer(serve)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  tube = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  viewer = await createUser(admin, 'ptv')
  await must('remote profile', admin.from('profiles').insert({
    id: account.id, username: account.username, display_name: 'Tube', domain: '127.0.0.1', is_local: false,
    federated_id: `${tube}/accounts/${account.username}`,
    inbox_url: `${tube}/accounts/${account.username}/inbox`,
  }))
  await must('follow', admin.from('follows').insert({ follower_id: viewer.id, following_id: account.id, status: 'accepted' }))
  const fileUrl = `${tube}/static/streaming-playlists/hls/${UUID}/${FILE}`
  await must('posts', admin.from('posts').insert([
    videoPost(posts.split, 10, `Split ${marker}`, {
      mediaType: 'video/mp4', url: fileUrl,
      sources: [{ url: fileUrl, mediaType: 'video/mp4' }, { url: playlist(UUID), mediaType: 'application/x-mpegURL' }],
    }),
    videoPost(posts.hlsOnly, 11, `Playlist ${marker}`, { mediaType: 'application/x-mpegURL', url: playlist(UUID) }),
    videoPost(posts.broken, 12, `Gone ${marker}`, { mediaType: 'application/x-mpegURL', url: playlist('gone') }),
  ]))
})

test.afterAll(async () => {
  await admin.from('posts').delete().in('id', Object.values(posts))
  await admin.from('profiles').delete().eq('id', account.id)
  await deleteUser(admin, viewer)
  await new Promise((resolve) => server.close(resolve))
})

async function timelinePost(page: Page, id: string): Promise<Locator> {
  await signIn(page, viewer)
  await page.goto('/social/home')
  await expect(page.locator('[data-testid="timeline-feed"]')).toBeVisible({ timeout: 30000 })
  const post = page.locator(`[data-testid="post-item"][data-post-id="${id}"]`)
  await expect(post).toBeVisible({ timeout: 30000 })
  await post.scrollIntoViewIfNeeded()
  return post
}

/** Seconds played and frames decoded within `ms`. */
async function plays(video: Locator, ms: number) {
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: ms }).toBeGreaterThan(0.3)
  return video.evaluate((v: HTMLVideoElement) => ({
    width: v.videoWidth,
    frames: v.getVideoPlaybackQuality().totalVideoFrames,
    src: v.currentSrc,
  }))
}

test('a PeerTube video plays from its playlist without reading its whole file', async ({ page }) => {
  test.setTimeout(120_000)
  fileRequests.length = 0
  const post = await timelinePost(page, posts.split)
  const video = post.getByTestId('post-video')
  await expect(video).toHaveAttribute('src', /^blob:/)
  await expect(video.locator('source')).toHaveCount(0)
  // Segments wait for the first play.
  expect(fileRequests).toEqual([])

  await post.getByTestId('video-play').click()
  const played = await plays(video, 5_000)
  expect(played.width).toBe(160)
  expect(played.frames).toBeGreaterThan(0)
  expect(played.src).toMatch(/^blob:/)
  expect(fileRequests.length).toBeGreaterThan(0)
  for (const range of fileRequests) expect(range).toMatch(/^bytes=\d+-\d+$/)

  // The viewer continues it from the playlist.
  await post.getByTestId('video-expand').click()
  const viewerVideo = page.locator('[role="dialog"] video.media-video')
  await expect(viewerVideo).toHaveAttribute('src', /^blob:/)
  const before = await viewerVideo.evaluate((v: HTMLVideoElement) => v.currentTime)
  await expect.poll(() => viewerVideo.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 10_000 }).toBeGreaterThan(before + 0.3)
  expect(await viewerVideo.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBe(160)
})

test('a video stored with its playlist alone plays', async ({ page }) => {
  test.setTimeout(120_000)
  const post = await timelinePost(page, posts.hlsOnly)
  await expect(post.getByTestId('post-video-link')).toHaveCount(0)
  const video = post.getByTestId('post-video')
  await expect(video).toHaveAttribute('src', /^blob:/)
  await post.getByTestId('video-play').click()
  const played = await plays(video, 5_000)
  expect(played.width).toBe(160)
  expect(played.frames).toBeGreaterThan(0)
})

test('a playlist that fails leaves the thumbnail linked to the video page', async ({ page }) => {
  test.setTimeout(120_000)
  const post = await timelinePost(page, posts.broken)
  const link = post.getByTestId('post-video-link')
  await expect(link).toHaveCount(1, { timeout: 15_000 })
  await expect(post.getByTestId('post-video')).toHaveCount(0)
  await expect(link).toHaveAttribute('href', watchUrl(posts.broken))
  await expect(link).toHaveAttribute('target', '_blank')
  await expect(link).toHaveAttribute('aria-label', 'Play on 127.0.0.1')
  await expect(link.locator('img')).toHaveAttribute('src', `${tube}/lazy-static/thumbnails/${posts.broken}.svg`)

  const opened = page.waitForEvent('popup')
  await link.click()
  const tab = await opened
  await tab.waitForLoadState()
  expect(tab.url()).toBe(watchUrl(posts.broken))
})
