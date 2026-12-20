// Journey: a channel's Realtime topic has one subscription at a time. The full thread route of a
// channel the chat does not show subscribes that channel's topic for its reactions. Opening the
// channel from there subscribes the chat to the same topic, in place of the thread route's
// subscription, before the thread route's unmount runs. The unmount removes only its own
// subscription: the channel keeps receiving messages live.
//
// Realtime here is FakeRealtime: the e2e stack runs none. It delivers the message as Realtime
// does for a channel insert, a message_event broadcast on the channel's topic.

import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
import {
  addChannel,
  adminClient,
  createUser,
  deleteUser,
  messageList,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'
import { FakeRealtime } from './fakeRealtime'

const admin = adminClient()
let owner: SpecUser
let server: SeededServer
let elsewhere: string
const threadId = randomUUID()
const parentId = randomUUID()
const stamp = Date.now().toString(36)
const threadName = `Owner ${stamp}`

async function post(row: Record<string, unknown>): Promise<Record<string, any>> {
  const { data, error } = await admin.from('messages').insert({ user_id: owner.id, ...row }).select('*').single()
  if (error || !data) throw new Error(`message: ${error?.message}`)
  return data
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'rto')
  server = await seedServer(admin, owner, `Topic owner ${owner.username}`)
  elsewhere = await addChannel(admin, server, 'elsewhere')
  await post({ id: parentId, channel_id: server.generalChannelId, content: [{ type: 'text', text: `general parent ${stamp}` }] })
  await post({ channel_id: elsewhere, content: [{ type: 'text', text: `elsewhere before ${stamp}` }] })
  const { error } = await admin.from('threads').insert({
    id: threadId, channel_id: server.generalChannelId, parent_message_id: parentId, name: threadName, created_by: owner.id,
  })
  if (error) throw new Error(`thread: ${error.message}`)
  await post({ channel_id: server.generalChannelId, thread_id: threadId, content: [{ type: 'text', text: `thread reply ${stamp}` }] })
})

test.afterAll(async () => {
  await deleteUser(admin, owner)
})

const channelItem = (page: Page, id: string) =>
  page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${id}"] .channel-item`)

const push = (page: Page, path: string) => page.evaluate((to) => {
  const root = document.querySelector('#app') as unknown as {
    __vue_app__: { config: { globalProperties: { $router: { push: (p: string) => Promise<unknown> } } } }
  }
  return root.__vue_app__.config.globalProperties.$router.push(to)
}, path)

test("a channel opened from another channel's thread route keeps its live messages", async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:channel-messages-${server.generalChannelId}`
  const list = messageList(page)

  await test.step('open #general, then #elsewhere', async () => {
    await signIn(page, owner)
    await openChannel(page, server.id, server.generalChannelId)
    await expect(list.getByText(`general parent ${stamp}`)).toBeVisible({ timeout: 30_000 })
    await channelItem(page, elsewhere).click()
    await expect(list.getByText(`elsewhere before ${stamp}`)).toBeVisible({ timeout: 15_000 })
  })

  await test.step("open #general's thread: its route joins #general's topic", async () => {
    const joinsBefore = fake.joinsOf(topic).length
    await push(page, `/chat/${server.id}/thread/${threadId}`)
    await expect(page.locator('.thread-full-view').getByText(`thread reply ${stamp}`)).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => fake.joinsOf(topic).length, { timeout: 15_000 }).toBe(joinsBefore + 1)
  })

  await test.step('open #general from the thread route: the chat joins the topic', async () => {
    const joinsBefore = fake.joinsOf(topic).length
    await channelItem(page, server.generalChannelId).click()
    await expect(list.getByText(`general parent ${stamp}`)).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => fake.joinsOf(topic).length, { timeout: 15_000 }).toBe(joinsBefore + 1)
    await expect(page.locator('.thread-full-view')).toHaveCount(0)
  })

  await test.step('a message sent to #general shows live', async () => {
    const text = `live in general ${stamp}`
    const row = await post({ channel_id: server.generalChannelId, content: [{ type: 'text', text }] })
    await expect.poll(() => fake.joined.has(topic), { timeout: 5_000 }).toBe(true)
    fake.broadcast(topic, 'message_event', { op: 'INSERT', new: row, old: null })
    await expect(list.getByText(text)).toHaveCount(1, { timeout: 10_000 })
  })
})
