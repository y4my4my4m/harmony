// Journey: unread state of a forum and of its posts (20261212100003, thread_read_state of
// 20261203100002).
//   - a post opened by someone else marks the forum unread in the reader's sidebar; opening the
//     forum reads it;
//   - the post's card is unread until the reader opens the post;
//   - a reply in the post leaves the forum read and makes the card unread again;
//   - a mention inside a post badges the forum; opening the forum clears the badge and the
//     mention count kept for the server.
//
// No realtime: the reader reloads #general, which refetches get_unread_counts. The author writes
// through PostgREST with their own session, as the composer does.

import { test, expect, type Page } from '@playwright/test'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
let author: SpecUser
let reader: SpecUser
let server: SeededServer
let forumId: string
let authorClient: SupabaseClient
const posts: Record<string, string> = {}

const forumView = (page: Page) => page.getByTestId('forum-view')
const forumRow = (page: Page) =>
  page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${forumId}"] .channel-item`)
const card = (page: Page, key: string) => forumView(page).getByTestId(`forum-post-${posts[key]}`)
const unreadCards = (page: Page) => forumView(page).locator('[data-testid^="forum-post-"][data-unread="true"]')
const panel = (page: Page) => page.locator('.thread-panel')

async function openPost(key: string, title: string): Promise<void> {
  const { data, error } = await authorClient.rpc('create_forum_post', {
    p_channel_id: forumId, p_title: title, p_tag_ids: [],
    p_message: { content: [{ type: 'text', text: `Body of ${title}` }] },
  })
  if (error) throw new Error(`post ${title}: ${error.message}`)
  posts[key] = (data as { thread_id: string }).thread_id
}

async function reply(key: string, content: unknown[]): Promise<void> {
  const { error } = await authorClient.from('messages').insert({
    channel_id: forumId, thread_id: posts[key], user_id: author.id, content,
  })
  if (error) throw new Error(`reply: ${error.message}`)
}

/** A full load of #general; returns once unread counts have been fetched. */
async function openGeneral(page: Page): Promise<void> {
  const counted = page.waitForResponse((r) => r.url().includes('/rpc/get_unread_counts'), { timeout: 30000 })
  await page.goto(`/chat/${server.id}/${server.generalChannelId}`)
  await dismissAnnouncements(page)
  expect((await counted).ok()).toBe(true)
  await expect(forumRow(page)).toBeVisible({ timeout: 30000 })
}

/** Opens the forum from the sidebar. With `read`, waits for its read to land. */
async function openForum(page: Page, read: boolean): Promise<void> {
  const marked = read
    ? page.waitForResponse((r) => r.url().includes('/rpc/mark_channel_as_read')
        && (r.request().postData() ?? '').includes(forumId), { timeout: 30000 })
    : null
  await forumRow(page).click()
  await expect(forumView(page)).toBeVisible({ timeout: 30000 })
  if (marked) expect((await marked).ok()).toBe(true)
}

async function forumCounts(): Promise<{ unread_mentions: number; read: boolean } | null> {
  const { data } = await admin.from('unread_counts')
    .select('unread_mentions, last_read_at').eq('user_id', reader.id).eq('channel_id', forumId).maybeSingle()
  return data ? { unread_mentions: data.unread_mentions, read: data.last_read_at !== null } : null
}

test.beforeAll(async () => {
  author = await createUser(admin, 'fua')
  reader = await createUser(admin, 'fur')
  server = await seedServer(admin, author, `Forum unread ${author.username}`)
  await addMember(admin, reader, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'help', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id
  authorClient = await userClient(author)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, author)
  await deleteUser(admin, reader)
})

test('a new post marks the forum unread; the forum and the post are read when opened', async ({ page }) => {
  test.setTimeout(180_000)
  await openPost('first', 'First question')
  await signIn(page, reader)

  await test.step('the forum is unread in the sidebar', async () => {
    await openGeneral(page)
    await expect(forumRow(page)).toHaveClass(/channel-unread/)
    await expect(forumRow(page).locator('.unread-dot')).toHaveCount(1)
  })

  await test.step('opening the forum reads it; the post is still unread', async () => {
    await openForum(page, true)
    await expect(unreadCards(page)).toHaveCount(1, { timeout: 30000 })
    await expect(card(page, 'first')).toHaveAttribute('data-unread', 'true')
    await expect(card(page, 'first').getByTestId('forum-post-unread')).toHaveCount(1)
    await openGeneral(page)
    await expect(forumRow(page)).not.toHaveClass(/channel-unread/)
    await expect(forumRow(page).locator('.unread-dot')).toHaveCount(0)
  })

  await test.step('opening the post reads it', async () => {
    await openForum(page, false)
    await expect(unreadCards(page)).toHaveCount(1, { timeout: 30000 })
    const marked = page.waitForResponse((r) => r.url().includes('/rpc/mark_thread_as_read'), { timeout: 30000 })
    await card(page, 'first').locator('.forum-post-open').click()
    expect((await marked).ok()).toBe(true)
    await expect(panel(page)).toBeVisible({ timeout: 15000 })
    await page.keyboard.press('Escape')
    await expect(panel(page)).toBeHidden({ timeout: 15000 })
    await expect(unreadCards(page)).toHaveCount(0)
    const { data } = await admin.from('thread_read_state').select('thread_id').eq('user_id', reader.id)
    expect(data).toEqual([{ thread_id: posts.first }])
  })

  await test.step('it stays read after a reload', async () => {
    await openGeneral(page)
    await openForum(page, false)
    await expect(card(page, 'first')).toBeVisible({ timeout: 30000 })
    await expect(unreadCards(page)).toHaveCount(0)
  })
})

test('a reply leaves the forum read and makes the post unread; a second post marks the forum', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page, reader)

  await test.step('a reply in the post', async () => {
    await reply('first', [{ type: 'text', text: 'one more detail' }])
    await openGeneral(page)
    await expect(forumRow(page)).not.toHaveClass(/channel-unread/)
    await openForum(page, false)
    await expect(unreadCards(page)).toHaveCount(1, { timeout: 30000 })
    await expect(card(page, 'first')).toHaveAttribute('data-unread', 'true')
  })

  await test.step('a second post', async () => {
    await openPost('second', 'Second question')
    await openGeneral(page)
    await expect(forumRow(page)).toHaveClass(/channel-unread/)
    await openForum(page, true)
    await expect(unreadCards(page)).toHaveCount(2, { timeout: 30000 })
  })
})

test('a mention inside a post badges the forum until the forum is opened', async ({ page }) => {
  test.setTimeout(180_000)
  // A mention raised while a device of the reader shows the forum leaves no notification. The
  // earlier journeys' tabs count as showing it for 150 s after they close (device_view_contexts).
  const cleared = await admin.from('device_view_contexts').delete().eq('user_id', reader.id)
  if (cleared.error) throw new Error(`view contexts: ${cleared.error.message}`)
  await signIn(page, reader)
  await openGeneral(page)
  await reply('second', [
    { type: 'text', text: 'what do you think ' },
    { type: 'mention', userId: reader.id, username: reader.username },
  ])
  await expect.poll(async () => (await forumCounts())?.unread_mentions, { timeout: 15000 }).toBe(1)

  await openGeneral(page)
  await expect(forumRow(page).locator('.notification-badge')).toHaveText('1')
  // A reply does not count toward the forum; the mention alone badges it.
  await expect(forumRow(page)).not.toHaveClass(/channel-unread/)

  await openForum(page, true)
  await expect.poll(async () => (await forumCounts())?.unread_mentions, { timeout: 15000 }).toBe(0)
  await openGeneral(page)
  await expect(forumRow(page).locator('.notification-badge')).toHaveCount(0)
})
