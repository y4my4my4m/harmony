// Journey: a pointer resting on a channel row, or on a server whose landing channel it is, loads
// that channel's newest message page ahead of the click. A forum lists its posts in place of that
// page: resting on a forum's row, or on a server that opens on a forum, reads no message page.

import { test, expect, type Page, type Request } from '@playwright/test'
import {
  addChannel,
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let home: SeededServer
let other: SeededServer
let homeForum = ''
let homeText = ''
let otherForum = ''

const row = (page: Page, channelId: string) =>
  page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${channelId}"] .channel-item`)
const railServer = (page: Page, serverId: string) =>
  page.locator(`[data-rail-kind="server"][data-rail-id="${serverId}"]`)

async function forumIn(server: SeededServer, name: string): Promise<string> {
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const { data, error } = await admin.from('channels')
    .insert({ server_id: server.id, name, type: 15, category: general?.category ?? null })
    .select('id').single()
  if (error || !data) throw new Error(`forum: ${error?.message}`)
  return data.id
}

/** get_message_page requests by channel id. */
function countPages(page: Page) {
  const pages = new Map<string, number>()
  page.on('request', (request: Request) => {
    if (!request.url().includes('/rest/v1/rpc/get_message_page')) return
    const body = request.postData() ?? ''
    for (const id of [homeForum, homeText, otherForum]) {
      if (body.includes(id)) pages.set(id, (pages.get(id) ?? 0) + 1)
    }
  })
  return pages
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'fhpo')
  member = await createUser(admin, 'fhpm')
  home = await seedServer(admin, owner, `Hover home ${owner.username}`)
  other = await seedServer(admin, owner, `Hover other ${owner.username}`)
  await addMember(admin, member, home.id)
  await addMember(admin, member, other.id)
  homeForum = await forumIn(home, 'ideas')
  homeText = await addChannel(admin, home, 'chatter')
  otherForum = await forumIn(other, 'proposals')
  const { error } = await admin.from('messages')
    .insert({ channel_id: homeText, user_id: owner.id, content: [{ type: 'text', text: 'chatter before' }] })
  if (error) throw new Error(`message: ${error.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().in('id', [home?.id ?? '', other?.id ?? ''])
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('resting on a forum, or on a server that opens on one, reads no message page', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, member)
  // The other server opens on its forum from now on.
  await loadApp(page, `/chat/${other.id}/${otherForum}`, page.getByTestId('forum-view'))
  await dismissAnnouncements(page)
  await openChannel(page, home.id, home.generalChannelId)
  await expect(row(page, homeForum)).toBeVisible({ timeout: 30_000 })
  await page.waitForTimeout(2_000)
  const pages = countPages(page)

  await test.step('the forum row', async () => {
    await row(page, homeForum).hover()
    await page.waitForTimeout(1_500)
    expect(pages.get(homeForum) ?? 0).toBe(0)
  })

  await test.step('a text channel row reads its page once', async () => {
    await row(page, homeText).hover()
    await expect.poll(() => pages.get(homeText) ?? 0, { timeout: 10_000 }).toBe(1)
  })

  await test.step('a server that opens on its forum', async () => {
    await railServer(page, other.id).hover()
    await page.waitForTimeout(3_000)
    expect(pages.get(otherForum) ?? 0).toBe(0)
  })
})
