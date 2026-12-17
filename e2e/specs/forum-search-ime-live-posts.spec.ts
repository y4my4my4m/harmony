// Journey: a forum's search box, its settings draft, and posts opened while a viewer has it open.
//   - the Enter that commits an input method's conversion in the search opens no New Post form
//     (Chromium: isComposing; WebKit: keyCode 229 right after compositionend); a plain Enter
//     opens one;
//   - three posts another member opens draw three cards with no list_forum_posts read after the
//     first, and their first messages come in one read; a resumed server topic reads the
//     settings, the tags and the list once each; under a tag filter a new post reads the
//     filtered list, which keeps the untagged post out;
//   - an edited tag name in Edit channel > Forum survives a switch to General; Escape asks once
//     before dropping it, and Cancel keeps it.
//
// Realtime is FakeRealtime: the e2e stack runs none. The server-structure events are the rows
// broadcast_thread_change sends for an unrestricted channel: thread:insert before the post's first
// message, thread:update once it is counted.

import { test, expect, type Page } from '@playwright/test'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  addMember,
  adminClient,
  channelRow,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'
import { FakeRealtime } from './fakeRealtime'

const admin = adminClient()
const RUN = Date.now().toString(36).slice(-6)
let owner: SpecUser
let viewer: SpecUser
let poster: SpecUser
let server: SeededServer
let posterClient: SupabaseClient
const forums = { live: '', search: '', settings: '' }
let helpTag = ''

const forumView = (page: Page) => page.getByTestId('forum-view')
const openCards = (page: Page) => forumView(page).getByTestId('forum-posts').locator('li.forum-post')
const newPostForms = (page: Page) => forumView(page).getByTestId('forum-new-post')

async function openForum(page: Page, channelId: string): Promise<void> {
  await loadApp(page, `/chat/${server.id}/${channelId}`, forumView(page))
  await dismissAnnouncements(page)
}

async function openPost(channelId: string, title: string, tags: string[] = []): Promise<string> {
  const { data, error } = await posterClient.rpc('create_forum_post', {
    p_channel_id: channelId, p_title: title, p_tag_ids: tags,
    p_message: { content: [{ type: 'text', text: `Body of ${title}` }] },
  })
  if (error) throw new Error(`post ${title}: ${error.message}`)
  return (data as { thread_id: string }).thread_id
}

/** thread:insert as the row stood before its first message, then thread:update with the row now. */
async function announce(fake: FakeRealtime, ids: string[]): Promise<void> {
  const { data, error } = await admin.from('threads').select('*').in('id', ids)
  if (error || data?.length !== ids.length) throw new Error(`threads: ${error?.message}`)
  const topic = `realtime:server-structure:${server.id}`
  const rows = ids.map((id) => data.find((row) => row.id === id)!)
  const inserted = rows.map((row) => ({ ...row, message_count: 0, last_message_id: null, last_message_at: null }))
  for (const row of inserted) fake.broadcast(topic, 'server_event', { type: 'thread:insert', new: row, old: null })
  for (const [i, row] of rows.entries()) {
    fake.broadcast(topic, 'server_event', { type: 'thread:update', new: row, old: inserted[i] })
  }
}

function countReads(page: Page, forumId: string): { lists: number; starters: number } {
  const counts = { lists: 0, starters: 0 }
  page.on('request', (request) => {
    const url = request.url()
    if (url.includes('/rest/v1/rpc/list_forum_posts') && (request.postData() ?? '').includes(forumId)) counts.lists += 1
    if (request.method() === 'GET' && url.includes('/rest/v1/messages?') && url.includes('thread_id=in.')) counts.starters += 1
  })
  return counts
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'fimo')
  viewer = await createUser(admin, 'fimv')
  poster = await createUser(admin, 'fimp')
  server = await seedServer(admin, owner, `Forum live ${RUN}`)
  await addMember(admin, viewer, server.id)
  await addMember(admin, poster, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const created = await admin.from('channels').insert((Object.keys(forums) as Array<keyof typeof forums>).map((name) => ({
    server_id: server.id, name, type: 15, category: general?.category ?? null,
  }))).select('id, name')
  if (created.error || created.data?.length !== 3) throw new Error(`forums: ${created.error?.message}`)
  for (const row of created.data) forums[row.name as keyof typeof forums] = row.id
  const tags = await admin.from('forum_tags').insert([
    { channel_id: forums.live, name: 'help', position: 0 },
    { channel_id: forums.settings, name: 'question', position: 0 },
  ]).select('id, channel_id')
  if (tags.error || !tags.data) throw new Error(`tags: ${tags.error?.message}`)
  helpTag = tags.data.find((tag) => tag.channel_id === forums.live)!.id
  posterClient = await userClient(poster)
  await openPost(forums.live, `Seed ${RUN}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, viewer)
  await deleteUser(admin, poster)
})

test('the Enter that commits a conversion in the forum search opens no New Post form', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, viewer)
  await openForum(page, forums.search)
  const search = forumView(page).getByTestId('forum-search')
  await search.fill('にほんご')

  await test.step('Chromium: keydown Enter while composing', async () => {
    await search.evaluate((input) => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
    })
    await page.waitForTimeout(300)
    await expect(newPostForms(page)).toHaveCount(0)
  })

  await test.step('WebKit: keyCode 229 Enter right after compositionend', async () => {
    await search.evaluate((input) => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '日本語' }))
      const enter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })
      Object.defineProperty(enter, 'keyCode', { value: 229 })
      input.dispatchEvent(enter)
    })
    await page.waitForTimeout(300)
    await expect(newPostForms(page)).toHaveCount(0)
  })

  await test.step('a plain Enter opens New Post with the search as its title', async () => {
    await search.press('Enter')
    await expect(newPostForms(page)).toHaveCount(1, { timeout: 15000 })
    await expect(newPostForms(page).getByTestId('forum-new-post-title')).toHaveValue('にほんご')
  })
})

test('posts opened elsewhere appear with no list read; a filtered list reads its matches', async ({ page }) => {
  test.setTimeout(180_000)
  const fake = await FakeRealtime.attach(page)
  await signIn(page, viewer)
  await openForum(page, forums.live)
  await expect(openCards(page)).toHaveCount(1, { timeout: 30000 })
  await expect.poll(() => fake.joined.has(`realtime:server-structure:${server.id}`), { timeout: 30000 }).toBe(true)
  // Arrivals while the first read runs wait for it; the counts start once it has answered.
  await page.waitForTimeout(1000)
  const reads = countReads(page, forums.live)

  await test.step('three new posts: three cards, no list read, one read of their first messages', async () => {
    const ids = [await openPost(forums.live, `First ${RUN}`), await openPost(forums.live, `Second ${RUN}`),
      await openPost(forums.live, `Third ${RUN}`)]
    await announce(fake, ids)
    await expect(openCards(page)).toHaveCount(4, { timeout: 15000 })
    for (const title of ['First', 'Second', 'Third']) {
      await expect(openCards(page).filter({ hasText: `Body of ${title} ${RUN}` })).toHaveCount(1, { timeout: 15000 })
    }
    await page.waitForTimeout(1500)
    expect(reads.lists).toBe(0)
    expect(reads.starters).toBe(1)
    await expect(forumView(page).locator(`li.forum-post[data-post-name="Second ${RUN}"][data-unread="true"]`)).toHaveCount(1)
  })

  await test.step('a resumed server topic reads the settings, the tags and the list once each', async () => {
    const counts = { settings: 0, tags: 0 }
    page.on('request', (request) => {
      const url = request.url()
      if (url.includes('/rest/v1/forum_settings?') && url.includes(forums.live)) counts.settings += 1
      if (url.includes('/rest/v1/forum_tags?') && url.includes(forums.live)) counts.tags += 1
    })
    const before = reads.lists
    const topic = `realtime:server-structure:${server.id}`
    const joins = fake.joinsOf(topic).length
    fake.closeChannel(topic)
    await expect.poll(() => fake.joinsOf(topic).length, { timeout: 30000 }).toBeGreaterThan(joins)
    await expect.poll(() => reads.lists - before, { timeout: 15000 }).toBe(1)
    await page.waitForTimeout(1500)
    expect(reads.lists - before).toBe(1)
    expect(counts).toEqual({ settings: 1, tags: 1 })
    await expect(openCards(page)).toHaveCount(4)
  })

  await test.step('under a tag filter a new post reads the filtered list: the tagged post alone', async () => {
    const filtered = page.waitForResponse((r) => r.url().includes('/rest/v1/rpc/list_forum_posts')
      && (r.request().postData() ?? '').includes(helpTag))
    await forumView(page).locator('.forum-filter').getByTestId('forum-tag-help').click()
    expect((await filtered).ok()).toBe(true)
    await expect(openCards(page)).toHaveCount(0, { timeout: 15000 })
    const before = reads.lists

    const tagged = await openPost(forums.live, `Tagged ${RUN}`, [helpTag])
    const untagged = await openPost(forums.live, `Untagged ${RUN}`)
    await announce(fake, [tagged, untagged])
    await expect(openCards(page)).toHaveCount(1, { timeout: 15000 })
    await expect(openCards(page)).toHaveAttribute('data-post-name', `Tagged ${RUN}`)
    await page.waitForTimeout(1500)
    expect(reads.lists - before).toBe(1)
  })
})

test('a forum settings draft survives a tab switch, and Escape asks once before dropping it', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  await channelRow(page, 'settings').locator('.channel-item').first().click({ button: 'right' })
  await page.locator('.context-menu .context-menu-item').filter({ hasText: 'Edit channel' }).click()
  const dialog = page.getByTestId('channel-edit-dialog')
  await dialog.getByRole('tab', { name: 'Forum' }).click()
  const name = dialog.getByTestId('forum-settings-tag-name')
  await expect(name).toHaveCount(1, { timeout: 30000 })
  await name.fill('answers')

  await test.step('General and back keeps the edit', async () => {
    await dialog.getByRole('tab', { name: 'General' }).click()
    await expect(dialog.locator('#channel-name')).toBeVisible()
    await dialog.getByRole('tab', { name: 'Forum' }).click()
    await expect(name).toHaveValue('answers')
  })

  await test.step('Escape asks once; Cancel keeps the dialog and the edit', async () => {
    await page.keyboard.press('Escape')
    const discard = page.getByRole('alertdialog', { name: 'Discard changes?' })
    await expect(discard).toHaveCount(1, { timeout: 15000 })
    await discard.getByRole('button', { name: 'Cancel' }).click()
    await expect(discard).toHaveCount(0)
    await expect(dialog).toHaveCount(1)
    await expect(name).toHaveValue('answers')
  })

  await test.step('Escape and Discard close without saving', async () => {
    await page.keyboard.press('Escape')
    const discard = page.getByRole('alertdialog', { name: 'Discard changes?' })
    await discard.getByRole('button', { name: 'Discard' }).click()
    await expect(dialog).toHaveCount(0, { timeout: 15000 })
    const { data } = await admin.from('forum_tags').select('name').eq('channel_id', forums.settings)
    expect(data?.map((tag) => tag.name)).toEqual(['question'])
  })
})
