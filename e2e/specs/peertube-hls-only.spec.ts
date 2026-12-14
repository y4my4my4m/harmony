// Journey: a PeerTube video whose playlist keeps sound and picture apart is stored with its HLS
// playlist as its only file (fromActivityPub videoObjectSources). Chromium plays no HLS: the
// home timeline shows the video's thumbnail linked to its page on PeerTube, opening in a new tab,
// and no player; the playlist is never asked for. The stack runs no federation backend: the
// remote post is written as the backend stores it, and the PeerTube host is played by
// page.route().

import crypto from 'node:crypto'
import { test, expect } from '@playwright/test'
import { adminClient, createUser, deleteUser, signIn, type SpecUser } from './harness'

const THUMBNAIL = '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720"><rect width="1280" height="720" fill="#f1680d"/></svg>'

const marker = Date.now().toString(36)
const TUBE = 'tube-hls.e2e.test'
const UUID = crypto.randomUUID()
const WATCH_URL = `https://${TUBE}/w/hls${marker}`
const PLAYLIST_URL = `https://${TUBE}/static/streaming-playlists/hls/${UUID}/master.m3u8`
const THUMBNAIL_URL = `https://${TUBE}/lazy-static/thumbnails/${UUID}.svg`
const TITLE = `Split audio ${marker}`

const admin = adminClient()
let viewer: SpecUser
const account = { id: crypto.randomUUID(), username: `tube${marker}` }
const postId = crypto.randomUUID()

async function must(what: string, query: PromiseLike<{ error: { message: string } | null }>) {
  const { error } = await query
  if (error) throw new Error(`${what}: ${error.message}`)
}

test.beforeAll(async () => {
  viewer = await createUser(admin, 'hlsv')
  await must('remote profile', admin.from('profiles').insert({
    id: account.id, username: account.username, display_name: 'Tube', domain: TUBE, is_local: false,
    federated_id: `https://${TUBE}/accounts/${account.username}`,
    inbox_url: `https://${TUBE}/accounts/${account.username}/inbox`,
  }))
  await must('follow', admin.from('follows').insert({ follower_id: viewer.id, following_id: account.id, status: 'accepted' }))
  await must('remote post', admin.from('posts').insert({
    id: postId, author_id: account.id, visibility: 'public', is_local: false,
    ap_id: `https://${TUBE}/videos/watch/${UUID}`, ap_type: 'Video', url: WATCH_URL,
    created_at: new Date(Date.now() - 600_000).toISOString(),
    content: [{ type: 'text', text: TITLE }],
    media_attachments: [{
      type: 'Video', mediaType: 'application/x-mpegURL', url: PLAYLIST_URL, description: null,
      width: 1280, height: 720, blurhash: null, focalPoint: null, preview_url: THUMBNAIL_URL, duration: 6,
    }],
  }))
})

test.afterAll(async () => {
  await admin.from('posts').delete().eq('id', postId)
  await admin.from('profiles').delete().eq('id', account.id)
  await deleteUser(admin, viewer)
})

test('an HLS-only video shows its thumbnail linked to its page, not a player', async ({ page }) => {
  test.setTimeout(120_000)
  const requested: string[] = []
  // The context's route also serves the post's page in the tab the link opens.
  await page.context().route(`https://${TUBE}/**`, (route) => {
    const url = route.request().url()
    requested.push(url)
    if (url === THUMBNAIL_URL) return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: THUMBNAIL })
    if (url === WATCH_URL) return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>PeerTube</title>' })
    return route.fulfill({ status: 404, body: '' })
  })
  await signIn(page, viewer)
  await page.goto('/social/home')
  await expect(page.locator('[data-testid="timeline-feed"]')).toBeVisible({ timeout: 30000 })

  const post = page.locator(`[data-testid="post-item"][data-post-id="${postId}"]`)
  await expect(post).toContainText(TITLE, { timeout: 30000 })
  const link = post.getByTestId('post-video-link')
  await expect(link).toHaveCount(1)
  await expect(link).toHaveAttribute('href', WATCH_URL)
  await expect(link).toHaveAttribute('target', '_blank')
  await expect(link).toHaveAttribute('aria-label', `Play on ${TUBE}`)
  await expect(link.locator('img')).toHaveAttribute('src', THUMBNAIL_URL)
  await expect(post.locator('video')).toHaveCount(0)
  await expect(post.getByTestId('post-video')).toHaveCount(0)

  const opened = page.waitForEvent('popup')
  await link.click()
  const tab = await opened
  await tab.waitForLoadState()
  expect(tab.url()).toBe(WATCH_URL)
  expect(requested.filter((url) => url === PLAYLIST_URL)).toEqual([])
})
