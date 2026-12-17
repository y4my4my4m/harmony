// Journey: a webhook in a forum (20261203100002).
//   - the forum's settings offer a Webhooks tab with the forum's hint, and a Copy tag ID button
//     for each saved tag;
//   - a message without thread_name or thread_id is refused with Discord's 220001;
//   - thread_name and applied_tags open a post: it is listed under the webhook's name with its
//     tag, and ?wait=true answers with the post as the message's channel_id;
//   - ?thread_id= posts in that post; a moderated tag is refused.
//
// Posts go to the federation backend's /webhooks/channels route (e2e/specs/backend.ts).

import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  channelRow,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'
import { startBackend, type Backend } from './backend'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
let owner: SpecUser
let server: SeededServer
let backend: Backend
let forumId: string
let hook: { id: string; token: string }
const tagIds: Record<string, string> = {}

const forumView = (page: Page) => page.getByTestId('forum-view')
const postCard = (page: Page, title: string) =>
  forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title', { hasText: title }) })

async function openForum(page: Page) {
  await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
  await dismissAnnouncements(page)
  await expect(forumView(page)).toBeVisible({ timeout: 30000 })
}

async function execute(body: Record<string, unknown>, query = '?wait=true'): Promise<Response> {
  return fetch(`${backend.url}/webhooks/channels/${hook.id}/${hook.token}${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test.beforeAll(async () => {
  test.setTimeout(120_000)
  owner = await createUser(admin, 'fwh')
  server = await seedServer(admin, owner, `Forum hooks ${owner.username}`)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'builds', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id
  const tags = await admin.from('forum_tags').insert([
    { channel_id: forumId, name: 'failed', emoji: '🔴', moderated: false, position: 0 },
    { channel_id: forumId, name: 'triaged', emoji: null, moderated: true, position: 1 },
  ]).select('id, name')
  if (tags.error) throw new Error(`tags: ${tags.error.message}`)
  for (const tag of tags.data ?? []) tagIds[tag.name] = tag.id
  backend = await startBackend()
})

test.afterAll(async () => {
  await backend?.stop()
  await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, owner)
})

test('the owner creates a webhook in the forum\'s settings', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, owner)
  await openForum(page)

  await channelRow(page, 'builds').click({ button: 'right' })
  await page.locator('.context-menu .context-menu-item').filter({ hasText: 'Edit channel' }).click()
  const modal = page.locator('.modal-container').filter({ hasText: 'Edit channel' })
  await expect(modal).toBeVisible({ timeout: 10000 })

  await modal.locator('.modal-tab').filter({ hasText: 'Forum' }).click()
  await expect(modal.getByTestId('forum-settings-tag-copy-id')).toHaveCount(2)

  await modal.locator('.modal-tab').filter({ hasText: 'Webhooks' }).click()
  await expect(modal.getByTestId('webhook-forum-hint')).toContainText('thread_name')
  await modal.getByTestId('webhook-new').click()
  await modal.getByTestId('webhook-name').fill('CI')
  await modal.getByTestId('webhook-submit').click()
  const shown = (await modal.getByTestId('webhook-url').textContent())?.trim() ?? ''
  const match = /\/webhooks\/channels\/([0-9a-f-]{36})\/([^/\s]+)$/.exec(shown)
  if (!match) throw new Error(`no webhook URL in "${shown}"`)
  hook = { id: match[1], token: match[2] }
})

test('thread_name opens a post with its tag; thread_id posts in it', async ({ page }) => {
  test.setTimeout(120_000)

  const bare = await execute({ content: 'no thread' })
  expect(bare.status).toBe(400)
  expect((await bare.json()).code).toBe(220001)

  const moderated = await execute({ content: 'x', thread_name: 'Triaged', applied_tags: [tagIds.triaged] })
  expect(moderated.status).toBe(403)

  const opened = await execute({ content: 'Build 42 failed on linux-x64', thread_name: 'Build 42', applied_tags: [tagIds.failed] })
  expect(opened.status).toBe(200)
  const message = await opened.json()
  const { data: thread } = await admin.from('threads').select('id, applied_tags').eq('channel_id', forumId).eq('name', 'Build 42').single()
  expect(message.channel_id).toBe(thread!.id)
  expect(thread!.applied_tags).toEqual([tagIds.failed])

  expect((await execute({ content: 'Build 43 passed' }, `?thread_id=${thread!.id}`)).status).toBe(204)

  await signIn(page, owner)
  await openForum(page)
  const card = postCard(page, 'Build 42')
  await expect(card.getByTestId('forum-tag-failed')).toBeVisible({ timeout: 30000 })
  await expect(card.locator('.forum-post-author')).toHaveText('CI')
  await card.locator('.forum-post-open').click()
  const list = page.locator('.thread-panel [data-testid="message-list"]')
  await expect(list.getByText('Build 42 failed on linux-x64')).toBeVisible({ timeout: 30000 })
  await expect(list.getByText('Build 43 passed')).toBeVisible()
})
