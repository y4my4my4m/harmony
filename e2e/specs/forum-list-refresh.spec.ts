// Journey: a forum's post list after this session missed changes, and the forum's first read.
//   - a post closed and replied to, and a post renamed, while the reader was on another server
//     show closed, unread and renamed when the reader comes back;
//   - Load more lists every post after the oldest loaded post took a reply and a new post was
//     drawn from its thread:insert row;
//   - opening a forum reads its settings and its posts at once and lists once; a sort the viewer
//     picked lists once when the forum opens again;
//   - settings that cannot be read show an error with Retry, and New post waits for them;
//   - a post opened again after a reply is read at once, even when closed right away.
//
// The stack runs no Realtime server. Broadcasts are handed to the page's threads store as
// broadcast_thread_change sends them on server-structure:<server id>.

import { test, expect, type Page } from '@playwright/test'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
  messageList,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let owner: SpecUser
let reader: SpecUser
let server: SeededServer
let elsewhere: SeededServer
let ownerClient: SupabaseClient
const forums: Record<'away' | 'big' | 'first' | 'tagged' | 'reread', string> = {
  away: '', big: '', first: '', tagged: '', reread: '',
}

const forumView = (page: Page) => page.getByTestId('forum-view')
const openCards = (page: Page) => forumView(page).getByTestId('forum-posts').locator('li.forum-post')
const closedCards = (page: Page) => forumView(page).getByTestId('forum-closed-posts').locator('li.forum-post')
const unreadCards = (page: Page) => forumView(page).locator('li.forum-post[data-unread="true"]')
const newPostButton = (page: Page) => forumView(page).getByTestId('forum-new-post-btn')
const panel = (page: Page) => page.locator('.thread-panel')
const forumRow = (page: Page, channelId: string) =>
  page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${channelId}"] .channel-item`)
const serverIcon = (page: Page, target: SeededServer) =>
  page.locator(`[data-rail-kind="server"][data-rail-id="${target.id}"]`)

async function openPost(channelId: string, title: string): Promise<string> {
  const { data, error } = await ownerClient.rpc('create_forum_post', {
    p_channel_id: channelId, p_title: title, p_tag_ids: [],
    p_message: { content: [{ type: 'text', text: `Body of ${title}` }] },
  })
  if (error) throw new Error(`post ${title}: ${error.message}`)
  return (data as { thread_id: string }).thread_id
}

async function reply(channelId: string, threadId: string, text: string): Promise<void> {
  const { error } = await ownerClient.from('messages').insert({
    channel_id: channelId, thread_id: threadId, user_id: owner.id, content: [{ type: 'text', text }],
  })
  if (error) throw new Error(`reply: ${error.message}`)
}

async function threadRow(id: string): Promise<{ last_message_at: string; message_count: number }> {
  const { data, error } = await admin.from('threads').select('last_message_at, message_count').eq('id', id).single()
  if (error || !data) throw new Error(`thread ${id}: ${error?.message}`)
  return data
}

/** A server-structure thread:* broadcast, handed to the threads store. */
async function broadcast(page: Page, event: Record<string, unknown>): Promise<void> {
  await page.evaluate(async (payload) => {
    const app = (document.querySelector('#app') as unknown as {
      __vue_app__: { config: { globalProperties: { $pinia: { _s: Map<string, { applyBroadcast: (e: unknown) => Promise<void> }> } } } }
    }).__vue_app__
    await app.config.globalProperties.$pinia._s.get('threads')!.applyBroadcast(payload)
  }, event)
}

async function openForum(page: Page, channelId: string): Promise<void> {
  await loadApp(page, `/chat/${server.id}/${channelId}`, forumView(page))
  await dismissAnnouncements(page)
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'flro')
  reader = await createUser(admin, 'flrr')
  server = await seedServer(admin, owner, `List refresh ${owner.username}`)
  elsewhere = await seedServer(admin, owner, `Elsewhere ${owner.username}`)
  await addMember(admin, reader, server.id)
  await addMember(admin, reader, elsewhere.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const created = await admin.from('channels').insert((Object.keys(forums) as Array<keyof typeof forums>).map((name) => ({
    server_id: server.id, name, type: 15, category: general?.category ?? null,
  }))).select('id, name')
  if (created.error || created.data?.length !== 5) throw new Error(`forums: ${created.error?.message}`)
  for (const row of created.data) forums[row.name as keyof typeof forums] = row.id
  const settings = await admin.from('forum_settings').upsert({ channel_id: forums.tagged, require_tag: true })
  if (settings.error) throw new Error(`settings: ${settings.error.message}`)
  const tags = await admin.from('forum_tags').insert([
    { channel_id: forums.tagged, name: 'question', position: 0 },
    { channel_id: forums.tagged, name: 'idea', position: 1 },
  ]).select('id')
  if (tags.error || !tags.data) throw new Error(`tags: ${tags.error?.message}`)
  ownerClient = await userClient(owner)
  const { error } = await ownerClient.rpc('create_forum_post', {
    p_channel_id: forums.tagged, p_title: 'Tagged post', p_tag_ids: [tags.data[0].id],
    p_message: { content: [{ type: 'text', text: 'Body of the tagged post' }] },
  })
  if (error) throw new Error(`tagged post: ${error.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await admin.from('servers').delete().eq('id', elsewhere?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, reader)
})

test('a post closed, replied to and renamed while the reader was on another server shows so on return', async ({ page }) => {
  test.setTimeout(180_000)
  const first = await openPost(forums.away, 'Asked first')
  const second = await openPost(forums.away, 'Asked second')
  for (const id of [first, second]) {
    const { last_message_at } = await threadRow(id)
    const read = await admin.from('thread_read_state').insert({ user_id: reader.id, thread_id: id, last_read_at: last_message_at })
    if (read.error) throw new Error(`read state: ${read.error.message}`)
  }

  await signIn(page, reader)
  await openForum(page, forums.away)
  await expect(openCards(page)).toHaveCount(2, { timeout: 30000 })
  await expect(unreadCards(page)).toHaveCount(0)

  await test.step('the reader goes to another server; the posts change meanwhile', async () => {
    await serverIcon(page, elsewhere).click()
    await expect(messageList(page)).toBeVisible({ timeout: 30000 })
    await expect(forumView(page)).toHaveCount(0)
    await reply(forums.away, first, 'one more detail')
    const closed = await admin.from('threads').update({ archived: true }).eq('id', first)
    if (closed.error) throw new Error(`close: ${closed.error.message}`)
    const renamed = await admin.from('threads').update({ name: 'Asked second, edited' }).eq('id', second)
    if (renamed.error) throw new Error(`rename: ${renamed.error.message}`)
  })

  await test.step('back on the forum, the list shows the posts as they are', async () => {
    await serverIcon(page, server).click()
    await forumRow(page, forums.away).click()
    await expect(forumView(page)).toBeVisible({ timeout: 30000 })
    await expect(openCards(page).locator('.forum-post-title')).toHaveText(['Asked second, edited'], { timeout: 30000 })
    await forumView(page).getByTestId('forum-closed-toggle').click()
    await expect(closedCards(page)).toHaveCount(1, { timeout: 30000 })
    await expect(closedCards(page)).toHaveAttribute('data-testid', `forum-post-${first}`)
    await expect(closedCards(page)).toHaveAttribute('data-unread', 'true')
    await expect(openCards(page)).toHaveCount(1)
    await expect(unreadCards(page)).toHaveCount(1)
  })
})

test('Load more lists every post after the oldest loaded one took a reply and a new post opened', async ({ page }) => {
  test.setTimeout(300_000)
  const ids: string[] = []
  for (let i = 1; i <= 61; i++) ids.push(await openPost(forums.big, `Post ${String(i).padStart(2, '0')}`))

  await signIn(page, reader)
  await openForum(page, forums.big)
  await expect(openCards(page)).toHaveCount(30, { timeout: 30000 })
  const more = forumView(page).locator('.forum-more')
  // A click that does not scroll: the sentinel under the list reads the next page once in view.
  await more.dispatchEvent('click')
  await expect(openCards(page)).toHaveCount(60, { timeout: 30000 })

  // Post 02, the oldest loaded, takes a reply (thread:update); a new post opens and its
  // thread:insert, sent before its first message, draws it with no list read.
  await reply(forums.big, ids[1], 'a bump')
  const fresh = await openPost(forums.big, 'Post 62')
  let listReads = 0
  page.on('request', (r) => { if (r.url().includes('/rpc/list_forum_posts')) listReads += 1 })
  const { data: bumped } = await admin.from('threads').select('*').eq('id', ids[1]).single()
  await broadcast(page, { type: 'thread:update', new: bumped })
  await broadcast(page, {
    type: 'thread:insert',
    new: { id: fresh, channel_id: forums.big, name: 'Post 62', archived: false, created_at: new Date().toISOString(), message_count: 0 },
  })
  await expect(openCards(page)).toHaveCount(61, { timeout: 30000 })
  await page.waitForTimeout(1000)
  expect(listReads).toBe(0)

  await more.dispatchEvent('click')
  await expect(openCards(page)).toHaveCount(62, { timeout: 30000 })
  await expect(more).toHaveCount(0)
})

test('a forum opens with one list read beside its settings, and again with one under the sort picked', async ({ page }) => {
  test.setTimeout(180_000)
  await openPost(forums.first, 'Only post')
  // A read without the viewer's pick sends no p_sort: list_forum_posts takes the forum's default.
  const sorts: Array<string | undefined> = []
  page.on('request', (request) => {
    if (request.url().includes('/rpc/list_forum_posts') && (request.postData() ?? '').includes(forums.first)) {
      sorts.push((request.postDataJSON() as { p_sort?: string }).p_sort)
    }
  })
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  let settingsAsked = false
  await page.route('**/rest/v1/forum_settings*', async (route) => {
    if (route.request().url().includes(forums.first)) {
      settingsAsked = true
      await held
    }
    await route.continue()
  })

  await signIn(page, reader)
  await loadApp(page, `/chat/${server.id}/${server.generalChannelId}`, messageList(page))
  await dismissAnnouncements(page)

  await test.step('the list is read while the settings are', async () => {
    await forumRow(page, forums.first).click()
    await expect(forumView(page)).toBeVisible({ timeout: 30000 })
    await expect.poll(() => settingsAsked, { timeout: 30000 }).toBe(true)
    await expect.poll(() => sorts.length, { timeout: 30000 }).toBe(1)
    await expect(forumView(page).locator('.forum-loading')).toHaveCount(1)
    await expect(forumView(page).locator('.list-empty')).toHaveCount(0)
    await expect(openCards(page)).toHaveCount(0)
  })

  await test.step('both answer: the post, from one list read', async () => {
    release()
    await expect(openCards(page)).toHaveCount(1, { timeout: 30000 })
    await expect(forumView(page).locator('.forum-loading')).toHaveCount(0)
    expect(sorts).toEqual([undefined])
  })

  await test.step('a sort picked here lists once when the forum opens again', async () => {
    await forumView(page).getByTestId('forum-sort').selectOption('creation')
    await expect.poll(() => sorts, { timeout: 30000 }).toEqual([undefined, 'creation'])
    await forumRow(page, server.generalChannelId).click()
    await expect(messageList(page)).toBeVisible({ timeout: 30000 })
    await forumRow(page, forums.first).click()
    await expect(openCards(page)).toHaveCount(1, { timeout: 30000 })
    await page.waitForTimeout(1500)
    expect(sorts).toEqual([undefined, 'creation', 'creation'])
  })
})

test('settings that cannot be read: an error with Retry, and New post waits for them', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page, reader)
  await page.route('**/rest/v1/forum_tags*', (route) => route.abort())
  await openForum(page, forums.tagged)
  const failure = forumView(page).getByTestId('forum-settings-load-error')
  await expect(failure).toHaveCount(1, { timeout: 30000 })
  await expect(failure).toHaveText('Could not load the forum settings.')
  await expect(openCards(page)).toHaveCount(1, { timeout: 30000 })
  await expect(newPostButton(page)).toBeDisabled()
  await expect(forumView(page).locator('.forum-filter .forum-tag')).toHaveCount(0)

  await page.unroute('**/rest/v1/forum_tags*')
  await forumView(page).getByTestId('forum-settings-retry').click()
  await expect(failure).toHaveCount(0, { timeout: 30000 })
  await expect(forumView(page).locator('.forum-filter .forum-tag')).toHaveCount(2)
  await expect(newPostButton(page)).toBeEnabled()
  await newPostButton(page).click()
  const form = page.getByTestId('forum-new-post')
  await expect(form).toHaveCount(1, { timeout: 15000 })
  await expect(form.locator('.forum-tag-picker .forum-tag')).toHaveCount(2)
  await expect(form.locator('.forum-tag-picker-required')).toHaveCount(1)
})

test('a post opened again after a reply is read at once, even when closed right away', async ({ page }) => {
  test.setTimeout(180_000)
  const id = await openPost(forums.reread, 'Read me again')
  await signIn(page, reader)
  await openForum(page, forums.reread)
  await expect(openCards(page)).toHaveCount(1, { timeout: 30000 })
  const card = forumView(page).getByTestId(`forum-post-${id}`)
  const back = panel(page).locator('.back-btn')

  await test.step('the post is opened and read', async () => {
    await expect(unreadCards(page)).toHaveCount(1)
    const marked = page.waitForResponse((r) => r.url().includes('/rpc/mark_thread_as_read'), { timeout: 30000 })
    await card.locator('.forum-post-open').click()
    expect((await marked).ok()).toBe(true)
    await expect(panel(page)).toBeVisible({ timeout: 15000 })
    await back.click()
    await expect(panel(page)).toBeHidden({ timeout: 15000 })
    await expect(unreadCards(page)).toHaveCount(0)
  })

  const replied = await test.step('a reply arrives while it is closed', async () => {
    await reply(forums.reread, id, 'a reply after the read')
    const row = await threadRow(id)
    await broadcast(page, { type: 'thread:update', new: { id, ...row } })
    await expect(unreadCards(page)).toHaveCount(1)
    return row
  })

  await test.step('opened again and closed at once, the post is read', async () => {
    let marks = 0
    page.on('request', (request) => {
      if (request.url().includes('/rpc/mark_thread_as_read')) marks += 1
    })
    await card.locator('.forum-post-open').click()
    await back.click()
    await expect(panel(page)).toBeHidden({ timeout: 15000 })
    await expect.poll(() => marks, { timeout: 15000 }).toBe(1)
    await expect(unreadCards(page)).toHaveCount(0)
    await expect.poll(async () => {
      const { data } = await admin.from('thread_read_state').select('last_read_at')
        .eq('user_id', reader.id).eq('thread_id', id).single()
      return data ? new Date(data.last_read_at).getTime() >= new Date(replied.last_message_at).getTime() : false
    }, { timeout: 15000 }).toBe(true)
  })
})
