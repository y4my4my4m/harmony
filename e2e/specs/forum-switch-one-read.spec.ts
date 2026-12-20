// Journey: returning to a forum reads its post list once. A member opens beta (its posts enter
// the client's thread index), then alpha, then beta again: the posts of beta the client already
// holds are not taken for new posts against alpha's list, and beta's list is read once, with both
// of its posts listed.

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
const RUN = Date.now().toString(36).slice(-6)
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let forumA = ''
let forumB = ''

const forumView = (page: Page) => page.getByTestId('forum-view')
const cards = (page: Page) => forumView(page).getByTestId('forum-posts').locator('li.forum-post')
const row = (page: Page, channelId: string) =>
  page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${channelId}"] .channel-item`).first()

test.beforeAll(async () => {
  owner = await createUser(admin, 'fsro')
  member = await createUser(admin, 'fsrm')
  server = await seedServer(admin, owner, `Switch reads ${RUN}`)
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
  for (const [channel, title] of [[forumA, `Alpha one ${RUN}`], [forumB, `Beta one ${RUN}`], [forumB, `Beta two ${RUN}`]]) {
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

test('a forum opened again reads its list once', async ({ page }) => {
  test.setTimeout(150_000)
  const reads = { alpha: 0, beta: 0 }
  page.on('request', (request) => {
    if (!request.url().includes('/rest/v1/rpc/list_forum_posts')) return
    const body = request.postData() ?? ''
    if (body.includes(forumA)) reads.alpha += 1
    if (body.includes(forumB)) reads.beta += 1
  })

  await signIn(page, member)
  await loadApp(page, `/chat/${server.id}/${server.generalChannelId}`, messageList(page))
  await dismissAnnouncements(page)

  await test.step('beta, then alpha', async () => {
    await row(page, forumB).click()
    await expect(cards(page)).toHaveCount(2, { timeout: 30000 })
    await row(page, forumA).click()
    await expect(cards(page)).toHaveCount(1, { timeout: 30000 })
    await expect(cards(page)).toHaveAttribute('data-post-name', `Alpha one ${RUN}`)
    await page.waitForTimeout(1500)
  })

  await test.step('beta again: one list read, both posts', async () => {
    const before = reads.beta
    await row(page, forumB).click()
    await expect(cards(page)).toHaveCount(2, { timeout: 30000 })
    await page.waitForTimeout(2000)
    expect(reads.beta - before).toBe(1)
    await expect(cards(page)).toHaveCount(2)
  })
})
