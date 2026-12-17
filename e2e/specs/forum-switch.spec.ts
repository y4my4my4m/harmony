// Journey: switching from one forum to another while the first forum's post list is still being
// read. The answer of the forum left behind is dropped: the second forum never shows the first
// one's posts, and lists its own once its settings and posts have loaded.
//
// The two reads are held with page.route so that the first forum answers while the second
// forum's settings are in flight.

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
let forumA: string
let forumB: string

const forumView = (page: Page) => page.getByTestId('forum-view')
const titles = (page: Page) => forumView(page).locator('.forum-post-title')
const row = (page: Page, channelId: string) =>
  page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${channelId}"] .channel-item`)

test.beforeAll(async () => {
  owner = await createUser(admin, 'fso')
  member = await createUser(admin, 'fsm')
  server = await seedServer(admin, owner, `Switch ${owner.username}`)
  await addMember(admin, member, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forums = await admin.from('channels').insert([
    { server_id: server.id, name: 'alpha', type: 15, category: general?.category ?? null },
    { server_id: server.id, name: 'beta', type: 15, category: general?.category ?? null },
  ]).select('id, name')
  if (forums.error || forums.data?.length !== 2) throw new Error(`forums: ${forums.error?.message}`)
  forumA = forums.data.find((f) => f.name === 'alpha')!.id
  forumB = forums.data.find((f) => f.name === 'beta')!.id
  const client = await userClient(owner)
  for (const [channel, title] of [[forumA, 'Post of alpha'], [forumB, 'Post of beta']]) {
    const { error } = await client.rpc('create_forum_post', {
      p_channel_id: channel, p_title: title, p_tag_ids: [],
      p_message: { content: [{ type: 'text', text: `Body of ${title}` }] },
    })
    if (error) throw new Error(`${title}: ${error.message}`)
  }
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

test('the forum left behind does not answer into the forum opened next', async ({ page }) => {
  test.setTimeout(150_000)
  let releaseList!: () => void
  const listHeld = new Promise<void>((resolve) => { releaseList = resolve })
  let releaseSettings!: () => void
  const settingsHeld = new Promise<void>((resolve) => { releaseSettings = resolve })
  let listAsked = false
  let settingsAsked = false

  await page.route('**/rest/v1/rpc/list_forum_posts', async (route) => {
    if ((route.request().postData() ?? '').includes(forumA)) {
      listAsked = true
      await listHeld
    }
    await route.continue()
  })
  await page.route('**/rest/v1/forum_settings*', async (route) => {
    if (route.request().url().includes(forumB)) {
      settingsAsked = true
      await settingsHeld
    }
    await route.continue()
  })

  await signIn(page, member)
  await loadApp(page, `/chat/${server.id}/${server.generalChannelId}`, messageList(page))
  await dismissAnnouncements(page)

  await test.step('alpha is opened; its list read is in flight', async () => {
    await row(page, forumA).click()
    await expect(forumView(page)).toBeVisible({ timeout: 30000 })
    await expect.poll(() => listAsked, { timeout: 30000 }).toBe(true)
  })

  await test.step('beta is opened; alpha answers while beta\'s settings load', async () => {
    await row(page, forumB).click()
    await expect.poll(() => settingsAsked, { timeout: 30000 }).toBe(true)
    const answered = page.waitForResponse((r) => r.url().includes('/rpc/list_forum_posts')
      && (r.request().postData() ?? '').includes(forumA), { timeout: 30000 })
    releaseList()
    await (await answered).finished()
    await page.waitForTimeout(1000)
    await expect(titles(page)).toHaveCount(0)
  })

  await test.step('beta lists its own post', async () => {
    releaseSettings()
    await expect(titles(page)).toHaveText(['Post of beta'], { timeout: 30000 })
  })
})
