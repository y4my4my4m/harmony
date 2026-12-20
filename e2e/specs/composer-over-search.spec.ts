// Journey: Quote from a post card inside message search. The search modal stays open under the
// quote composer; the composer is on top, takes the text and posts the quote, and the search is
// there again once it closes.
//
// The stack runs no federation backend: the link preview is written into message metadata as the
// backend's enrichment writes it, and the remote post as it stores it.

import crypto from 'node:crypto'
import { test, expect } from '@playwright/test'
import {
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const marker = Date.now().toString(36)
const SOCIAL = 'social.e2e.test'
const NOTE_URL = `https://${SOCIAL}/@bea/${marker}`
const NOTE_TEXT = `a note found by search ${marker}`
const LABEL = `quotable${marker}`
const COMMENT = `quoted from search ${marker}`

const admin = adminClient()
let viewer: SpecUser
let server: SeededServer
const bea = { id: crypto.randomUUID(), username: `bea${marker}` }
const notePostId = crypto.randomUUID()

async function must<T>(what: string, query: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await query
  if (error) throw new Error(`${what}: ${error.message}`)
  return data
}

test.beforeAll(async () => {
  viewer = await createUser(admin, 'cos')
  server = await seedServer(admin, viewer, `Search cards ${viewer.username}`)

  await must('remote profile', admin.from('profiles').insert({
    id: bea.id, username: bea.username, display_name: 'Bea', domain: SOCIAL, is_local: false,
    federated_id: `https://${SOCIAL}/users/${bea.username}`,
    inbox_url: `https://${SOCIAL}/users/${bea.username}/inbox`,
  }))
  const hourAgo = new Date(Date.now() - 3600_000).toISOString()
  await must('remote post', admin.from('posts').insert({
    id: notePostId, author_id: bea.id, visibility: 'public', is_local: false,
    ap_id: `https://${SOCIAL}/users/${bea.username}/statuses/${marker}`, url: NOTE_URL, created_at: hourAgo,
    content: [{ type: 'text', text: NOTE_TEXT }],
  }))

  // The preview enrichMessageLinkPreviews stores for a fediverse post it imported.
  const now = Date.now()
  await must('message', admin.from('messages').insert({
    channel_id: server.generalChannelId,
    user_id: viewer.id,
    content: [{ type: 'text', text: `${LABEL} ` }, { type: 'url', url: NOTE_URL }],
    metadata: {
      embeds: {
        [NOTE_URL]: {
          cacheKey: `generic:${NOTE_URL}`,
          url: NOTE_URL,
          normalizedUrl: NOTE_URL,
          provider: 'fediverse-post',
          title: bea.username,
          description: NOTE_TEXT,
          siteName: SOCIAL,
          fetchedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 30 * 60_000).toISOString(),
          localPostId: notePostId,
          fediverse: {
            authorName: bea.username,
            authorHandle: `@${bea.username}@${SOCIAL}`,
            authorUrl: `https://${SOCIAL}/users/${bea.username}`,
            content: `<p>${NOTE_TEXT}</p>`,
            published: hourAgo,
            sensitive: false,
            platform: 'mastodon',
            postUrl: NOTE_URL,
          },
        },
      },
    },
    created_at: new Date(now - 60_000).toISOString(),
  }))
})

test.afterAll(async () => {
  await admin.from('posts').delete().eq('author_id', viewer.id)
  await admin.from('posts').delete().eq('id', notePostId)
  await admin.from('profiles').delete().eq('id', bea.id)
  await deleteUser(admin, viewer)
})

async function quotes(): Promise<string[]> {
  const { data, error } = await admin.from('posts').select('content, metadata')
    .eq('author_id', viewer.id).eq('metadata->>reblog_of', notePostId)
  if (error) throw new Error(error.message)
  return (data ?? []).filter((row) => row.metadata?.is_quote === true).map((row) => JSON.stringify(row.content))
}

test('Quote on a post card in message search opens the composer over the search, and the quote posts', async ({ page }) => {
  test.setTimeout(180_000)
  await page.route(`https://${SOCIAL}/**`, (route) => route.fulfill({ status: 404, body: '' }))
  await signIn(page, viewer)
  await page.goto(`/chat/${server.id}/${server.generalChannelId}`)
  await dismissAnnouncements(page)

  await page.locator('.search-btn').click()
  const query = page.locator('.search-query-input')
  await expect(query).toBeVisible({ timeout: 10000 })
  await query.fill(LABEL)
  await query.press('Enter')
  const results = page.locator('.search-results .search-result')
  await expect(results).toHaveCount(1, { timeout: 30000 })
  const card = results.locator('.provider-embed__post')
  await expect(card).toContainText(NOTE_TEXT, { timeout: 30000 })

  await card.getByTestId('post-reblog-btn').click()
  await page.locator('.reblog-dropdown').getByTestId('reblog-option-quote').click()

  const dialog = page.getByRole('dialog', { name: 'Quote post' })
  await expect(dialog).toBeVisible({ timeout: 15000 })
  await expect(dialog.locator('.quote-preview-section')).toContainText(NOTE_TEXT)
  await expect(page.locator('.search-results .search-result')).toHaveCount(1)

  // The composer is what a click reaches: in its window's centre and corners, and over the search
  // beside the window.
  const covered = await dialog.evaluate((el) => {
    const overlay = el.closest('.composer-overlay')!
    const r = el.getBoundingClientRect()
    const points = [
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + 24, r.top + 24],
      [r.right - 24, r.top + 24],
      [r.left + 24, r.bottom - 24],
      [r.right - 24, r.bottom - 24],
      [r.left - 24, r.top + r.height / 2],
    ]
    return points.filter(([x, y]) => !overlay.contains(document.elementFromPoint(x, y))).length
  })
  expect(covered).toBe(0)

  const editor = dialog.locator('[data-testid="compose-post"] .rich-text-editor')
  await editor.click()
  await page.keyboard.type(COMMENT)
  await expect(editor).toContainText(COMMENT)
  await dialog.getByTestId('compose-submit').click()

  await expect(dialog).toBeHidden({ timeout: 30000 })
  await expect.poll(quotes, { timeout: 30000 }).toHaveLength(1)
  expect((await quotes())[0]).toContain(COMMENT)

  // The search is in front again, with its result.
  await expect(page.locator('.search-results .search-result')).toHaveCount(1)
  await query.fill(`${LABEL} again`)
  await expect(query).toHaveValue(`${LABEL} again`)
})
