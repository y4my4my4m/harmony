// Journey: the first open of a forum whose default sort is creation, by a member who never picked
// a sort, reads its posts once: list_forum_posts without p_sort takes the forum's default
// (20261203100002), and the list is drawn by creation. Picking Recent activity reads them again
// under that sort.

import { test, expect, type Page } from '@playwright/test'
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
let member: SpecUser
let server: SeededServer
let forumId = ''

const forumView = (page: Page) => page.getByTestId('forum-view')
const titles = (page: Page) => forumView(page).locator('.forum-post-title')
const row = (page: Page, channelId: string) =>
  page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${channelId}"] .channel-item`)

test.beforeAll(async () => {
  owner = await createUser(admin, 'fdo')
  member = await createUser(admin, 'fdm')
  server = await seedServer(admin, owner, `Sorted ${owner.username}`)
  await addMember(admin, member, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'ideas', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id
  const settings = await admin.from('forum_settings').upsert({ channel_id: forumId, default_sort: 'creation' })
  if (settings.error) throw new Error(`settings: ${settings.error.message}`)

  const client = await userClient(owner)
  const posts: Record<string, string> = {}
  for (const title of ['First idea', 'Second idea']) {
    const { data, error } = await client.rpc('create_forum_post', {
      p_channel_id: forumId, p_title: title, p_tag_ids: [],
      p_message: { content: [{ type: 'text', text: `Body of ${title}` }] },
    })
    if (error) throw new Error(`${title}: ${error.message}`)
    posts[title] = (data as { thread_id: string }).thread_id
  }
  // A later reply makes the first post the most recently active.
  const reply = await client.from('messages').insert({
    channel_id: forumId, thread_id: posts['First idea'], user_id: owner.id,
    content: [{ type: 'text', text: 'A reply to the first idea' }],
  })
  if (reply.error) throw new Error(`reply: ${reply.error.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

test('a forum sorted by creation lists its posts with one read on first open', async ({ page }) => {
  test.setTimeout(120_000)
  const reads: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/rest/v1/rpc/list_forum_posts') && (request.postData() ?? '').includes(forumId)) {
      reads.push(request.postData() ?? '')
    }
  })

  await signIn(page, member)
  await loadApp(page, `/chat/${server.id}/${server.generalChannelId}`, messageList(page))
  await dismissAnnouncements(page)

  await test.step('first open: one read, no sort sent, the posts by creation', async () => {
    await row(page, forumId).click()
    await expect(titles(page)).toHaveText(['Second idea', 'First idea'], { timeout: 30000 })
    await expect(forumView(page).getByTestId('forum-sort')).toHaveValue('creation')
    await page.waitForTimeout(1500)
    expect(reads).toHaveLength(1)
    expect(JSON.parse(reads[0])).not.toHaveProperty('p_sort')
  })

  await test.step('picking Recent activity reads under that sort', async () => {
    const read = page.waitForResponse((r) => r.url().includes('/rest/v1/rpc/list_forum_posts')
      && (r.request().postData() ?? '').includes(forumId))
    await forumView(page).getByTestId('forum-sort').selectOption('activity')
    expect((await read).ok()).toBe(true)
    await expect(titles(page)).toHaveText(['First idea', 'Second idea'], { timeout: 30000 })
    await page.waitForTimeout(1500)
    expect(reads).toHaveLength(2)
    expect(JSON.parse(reads[1])).toMatchObject({ p_sort: 'activity' })
  })
})
