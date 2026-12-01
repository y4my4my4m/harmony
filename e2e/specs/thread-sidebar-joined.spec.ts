// Journey: the channel sidebar lists the threads an account has joined, as on Discord. A member
// of a thread sees it, also when the server holds many more recently active threads; someone who
// never joined does not. Opened from View all threads, a thread is listed while it is open and
// drops off after. An @mention in a thread reply adds the mentioned member, so the thread is in
// their sidebar from then on.
//
// The live arrival of a mention (user event thread:joined) is covered by unit tests and pgTAP 408:
// this stack runs no Realtime.
//
// Adapted from the journey of harmony#203 (Rudhra Raveendran).

import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  addMember,
  createUser,
  deleteUser,
  dismissAnnouncements,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
const marker = Date.now().toString(36).slice(-6)
const THREAD = `Joined rule ${marker}`
// More than a page of the channel's own thread read (CHANNEL_THREAD_PAGE, 50): the joined thread
// reaches the sidebar through the membership read alone.
const OTHER_THREADS = 55
let owner: SpecUser
let member: SpecUser
let bystander: SpecUser
let server: SeededServer
let threadId = ''

const rows = (page: Page) => page.locator('[data-nav-kind="thread"]')
const row = (page: Page) => rows(page).filter({ hasText: THREAD })

async function membership(user: SpecUser) {
  const { data } = await admin.from('thread_members').select('user_id').eq('thread_id', threadId).eq('user_id', user.id)
  return data?.length ?? 0
}

async function open(page: Page, user: SpecUser) {
  await signIn(page, user)
  await openChannel(page, server.id, server.generalChannelId)
  await dismissAnnouncements(page)
  await expect(page.locator('[data-testid="message-list"]')).toBeVisible({ timeout: 30000 })
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  owner = await createUser(admin, 'tjo')
  member = await createUser(admin, 'tjm')
  bystander = await createUser(admin, 'tjb')
  server = await seedServer(admin, owner, `Joined ${marker}`)
  await addMember(admin, member, server.id)
  await addMember(admin, bystander, server.id)
  const client = await userClient(owner)
  const made = await client.rpc('create_channel_thread', { p_channel_id: server.generalChannelId, p_name: THREAD, p_auto_archive_duration: 1440 })
  if (made.error) throw new Error(made.error.message)
  threadId = made.data as string
  const posted = await admin.from('messages').insert({
    channel_id: server.generalChannelId, thread_id: threadId, user_id: member.id,
    content: [{ type: 'text', text: `in the thread ${marker}` }],
  })
  if (posted.error) throw new Error(posted.error.message)
  expect(await membership(member)).toBe(1)
  expect(await membership(bystander)).toBe(0)

  // Threads nobody but the owner is in, each active after THREAD.
  const starters = await admin.from('messages').insert(Array.from({ length: OTHER_THREADS }, (_, i) => ({
    channel_id: server.generalChannelId,
    user_id: owner.id,
    content: [{ type: 'text', text: `starter ${marker} ${i + 1}` }],
  }))).select('id')
  if (starters.error || !starters.data) throw new Error(`starters: ${starters.error?.message}`)
  const later = Date.now() + 60_000
  const others = await admin.from('threads').insert(starters.data.map((starter, i) => ({
    channel_id: server.generalChannelId,
    parent_message_id: starter.id,
    name: `Other ${marker} ${i + 1}`,
    created_by: owner.id,
    auto_archive_duration: 1440,
    last_message_at: new Date(later + i * 1000).toISOString(),
  })))
  if (others.error) throw new Error(`threads: ${others.error.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  for (const user of [owner, member, bystander]) await deleteUser(admin, user)
})

test('a member sees the thread they joined and none of the others', async ({ page }) => {
  test.setTimeout(120_000)
  await open(page, member)
  await expect(row(page)).toBeVisible({ timeout: 30000 })
  await expect(rows(page)).toHaveCount(1)
})

test('someone who never joined has no thread in the sidebar', async ({ page }) => {
  test.setTimeout(120_000)
  await open(page, bystander)
  await page.waitForTimeout(1500)
  await expect(rows(page)).toHaveCount(0)
})

test('a thread opened from View all threads is listed while open and drops off after', async ({ page }) => {
  test.setTimeout(120_000)
  await open(page, bystander)
  await page.locator('.chat-header .threads-btn').click()
  const modal = page.locator('.threads-modal')
  await modal.locator('.search-box input').fill(THREAD)
  const item = modal.locator('.thread-item').filter({ has: page.locator('.thread-name', { hasText: THREAD }) })
  await expect(item).toBeVisible({ timeout: 15000 })
  await item.click()
  await expect(page.locator('.thread-panel .thread-info h3')).toHaveText(THREAD, { timeout: 15000 })
  await expect(row(page)).toBeVisible({ timeout: 15000 })
  await expect(rows(page)).toHaveCount(1)

  await openChannel(page, server.id, server.generalChannelId)
  await page.waitForTimeout(1500)
  await expect(rows(page)).toHaveCount(0)
  expect(await membership(bystander)).toBe(0)
})

test('an @mention in a thread reply adds the bystander, and the thread is in their sidebar', async ({ page }) => {
  test.setTimeout(120_000)
  const posted = await admin.from('messages').insert({
    channel_id: server.generalChannelId, thread_id: threadId, user_id: member.id,
    content: [
      { type: 'text', text: 'look here ' },
      { type: 'mention', userId: bystander.id, username: bystander.username },
    ],
  })
  if (posted.error) throw new Error(posted.error.message)
  await expect.poll(() => membership(bystander), { timeout: 15000 }).toBe(1)

  await open(page, bystander)
  await expect(row(page)).toBeVisible({ timeout: 30000 })
  await expect(rows(page)).toHaveCount(1)
})
