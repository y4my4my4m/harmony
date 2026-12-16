// Journey: a forum lists its posts in place of a message list. Opening it reads no message page;
// its channel-messages topic is joined for its posts' reactions and poll votes only. A text channel
// opened from it, and the forum again after that, load as before.
//
// Realtime here is FakeRealtime: the e2e stack runs none.

import { test, expect, type Page, type Request } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  messageList,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'
import { FakeRealtime } from './fakeRealtime'

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let forum = ''
const stamp = Date.now().toString(36)

const forumView = (page: Page) => page.getByTestId('forum-view')
const row = (page: Page, channelId: string) =>
  page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${channelId}"] .channel-item`)

/** Message reads of `channelId`: newest pages and any other select of its messages. */
function countReads(page: Page, channelId: string) {
  const reads = { pages: 0, selects: 0 }
  page.on('request', (request: Request) => {
    const url = decodeURIComponent(request.url())
    if (url.includes('/rest/v1/rpc/get_message_page') && (request.postData() ?? '').includes(channelId)) reads.pages++
    if (url.includes('/rest/v1/messages?') && url.includes(`channel_id=eq.${channelId}`)) reads.selects++
  })
  return reads
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'foro')
  member = await createUser(admin, 'form')
  server = await seedServer(admin, owner, `Forum reads ${owner.username}`)
  await addMember(admin, member, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const created = await admin.from('channels')
    .insert({ server_id: server.id, name: 'ideas', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (created.error || !created.data) throw new Error(`forum: ${created.error?.message}`)
  forum = created.data.id
  const { error } = await (await userClient(owner)).rpc('create_forum_post', {
    p_channel_id: forum, p_title: `Post ${stamp}`, p_tag_ids: [],
    p_message: { content: [{ type: 'text', text: `Body ${stamp}` }] },
  })
  if (error) throw new Error(`post: ${error.message}`)
  const { error: messageError } = await admin.from('messages')
    .insert({ channel_id: server.generalChannelId, user_id: owner.id, content: [{ type: 'text', text: `general ${stamp}` }] })
  if (messageError) throw new Error(`message: ${messageError.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('opening a forum reads no message page and joins its topic for reactions and votes only', async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  const reads = countReads(page, forum)
  const forumTopic = `realtime:channel-messages-${forum}`
  const generalTopic = `realtime:channel-messages-${server.generalChannelId}`
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(messageList(page).getByText(`general ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(generalTopic), { timeout: 30_000 }).toBe(true)

  await test.step('the forum lists its post; the text channel\'s topic is left', async () => {
    await row(page, forum).click()
    await expect(forumView(page).locator('.forum-post-title')).toHaveCount(1, { timeout: 30_000 })
    await expect.poll(() => fake.joined.has(generalTopic), { timeout: 15_000 }).toBe(false)
    await page.waitForTimeout(2_000)
    expect(reads).toEqual({ pages: 0, selects: 0 })
    expect(fake.joinsOf(forumTopic)).toHaveLength(1)
  })

  await test.step('the text channel loads from the forum, and the forum again reads nothing', async () => {
    await row(page, server.generalChannelId).click()
    await expect(messageList(page).getByText(`general ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
    await expect.poll(() => fake.joined.has(generalTopic), { timeout: 15_000 }).toBe(true)
    expect(fake.joined.has(forumTopic)).toBe(false)
    await row(page, forum).click()
    await expect(forumView(page).locator('.forum-post-title')).toHaveCount(1, { timeout: 30_000 })
    await page.waitForTimeout(2_000)
    expect(reads).toEqual({ pages: 0, selects: 0 })
    expect(fake.joinsOf(forumTopic)).toHaveLength(2)
  })
})
