// Journey: a reply sent while Realtime held an open thread's topic closed shows once the topic is
// joined again, in the thread panel and on the full thread route, without reopening the thread. So
// do an edit, a delete and a reaction made meanwhile on replies already shown. In a channel that
// withholds Read Message History, replies that arrived while the thread was open stay.
//
// Realtime here is FakeRealtime: the e2e stack runs none. It closes the thread topic as a real
// Realtime does on an expired token; the reply goes to the database meanwhile, so no transport
// delivers it and only the gap fill on the rejoin can show it.

import { randomUUID } from 'node:crypto'
import { test, expect, type Locator, type Page } from '@playwright/test'
import {
  addChannel,
  addMember,
  adminClient,
  createUser,
  deleteUser,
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
const threadId = randomUUID()
const parentId = randomUUID()
const name = `Gap ${Date.now().toString(36)}`
const topic = `realtime:thread-messages-${threadId}`

test.beforeAll(async () => {
  owner = await createUser(admin, 'rtgap')
  server = await seedServer(admin, owner, `Gap ${owner.username}`)
  const { error: parentError } = await admin.from('messages').insert({
    id: parentId, channel_id: server.generalChannelId, user_id: owner.id, content: [{ type: 'text', text: 'gap parent' }],
  })
  if (parentError) throw new Error(`parent: ${parentError.message}`)
  const { error: threadError } = await admin.from('threads').insert({
    id: threadId, channel_id: server.generalChannelId, parent_message_id: parentId, name, created_by: owner.id,
  })
  if (threadError) throw new Error(`thread: ${threadError.message}`)
  await reply('first reply')
})

test.afterAll(async () => {
  await deleteUser(admin, owner)
})

async function reply(text: string): Promise<string> {
  const { data, error } = await admin.from('messages').insert({
    channel_id: server.generalChannelId, thread_id: threadId, user_id: owner.id, content: [{ type: 'text', text }],
  }).select('id').single()
  if (error || !data) throw new Error(`reply: ${error?.message}`)
  return data.id
}

/** Closes the joined thread topic, adds a reply meanwhile, and waits for the rejoin to show it. */
async function replyDuringClose(page: Page, fake: FakeRealtime, list: Locator, text: string): Promise<void> {
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)
  const joinsBefore = fake.joinsOf(topic).length
  fake.closeChannel(topic)
  await reply(text)
  await expect.poll(() => fake.joinsOf(topic).length, { timeout: 30_000 }).toBeGreaterThan(joinsBefore)
  await expect(list.getByText(text)).toBeVisible({ timeout: 15_000 })
}

/** Closes the joined thread topic and changes three replies on screen meanwhile. */
async function changesDuringClose(fake: FakeRealtime, list: Locator, tag: string): Promise<void> {
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)
  const rowOf = (text: string) => list.locator('.message-item').filter({ hasText: text })
  const ids: Record<string, string> = {}
  for (const what of ['keep', 'edit', 'delete']) {
    ids[what] = await reply(`${tag} ${what}`)
    const { data } = await admin.from('messages').select('*').eq('id', ids[what]).single()
    fake.broadcast(topic, 'message_event', { op: 'INSERT', new: data, old: null })
    await expect(rowOf(`${tag} ${what}`)).toHaveCount(1, { timeout: 15_000 })
  }
  const joinsBefore = fake.joinsOf(topic).length
  fake.closeChannel(topic)
  const writes = [
    await admin.from('messages').update({ content: [{ type: 'text', text: `${tag} changed` }], updated_at: new Date().toISOString() }).eq('id', ids.edit),
    await admin.from('messages').update({ is_deleted: true }).eq('id', ids.delete),
    await admin.from('reactions').insert({ message_id: ids.keep, user_id: owner.id, custom_emoji_content: '🎉' }),
  ]
  for (const { error } of writes) if (error) throw new Error(`change: ${error.message}`)
  await expect.poll(() => fake.joinsOf(topic).length, { timeout: 30_000 }).toBeGreaterThan(joinsBefore)
  await expect(rowOf(`${tag} changed`)).toHaveCount(1, { timeout: 15_000 })
  await expect(rowOf(`${tag} edit`)).toHaveCount(0)
  await expect(rowOf(`${tag} delete`)).toHaveCount(0)
  await expect(rowOf(`${tag} keep`).getByTestId('message-reactions').locator('.reaction')).toHaveCount(1, { timeout: 15_000 })
}

test('a reply sent while the thread topic was closed shows in the thread panel', async ({ page }) => {
  test.setTimeout(120_000)
  const fake = await FakeRealtime.attach(page)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)

  const panel = page.locator('.thread-panel')
  await page.locator('.chat-header .threads-btn').click()
  const modal = page.locator('.threads-modal')
  await expect(modal).toBeVisible({ timeout: 15_000 })
  await modal.locator('.thread-item').filter({ has: page.locator('.thread-name', { hasText: name }) }).click()
  await expect(panel.locator('.thread-info h3')).toHaveText(name, { timeout: 15_000 })
  const list = panel.locator('[data-testid="message-list"]')
  await expect(list.getByText('first reply')).toBeVisible({ timeout: 15_000 })

  await replyDuringClose(page, fake, list, `panel gap ${Date.now()}`)
  await changesDuringClose(fake, list, `panel ${Date.now()}`)
})

test('a reply sent while the thread topic was closed shows on the full thread route', async ({ page }) => {
  test.setTimeout(120_000)
  const fake = await FakeRealtime.attach(page)
  await signIn(page, owner)
  await page.goto(`/chat/${server.id}/thread/${threadId}`)

  const list = page.locator('.thread-full-view [data-testid="message-list"]')
  await expect(list.getByText('first reply')).toBeVisible({ timeout: 30_000 })

  await replyDuringClose(page, fake, list, `route gap ${Date.now()}`)
  await changesDuringClose(fake, list, `route ${Date.now()}`)
})

test('replies that arrived live stay after a reconnect where the channel withholds Read Message History', async ({ page }) => {
  test.setTimeout(120_000)
  const member = await createUser(admin, 'rtgapm')
  try {
    const channelId = await addChannel(admin, server, 'withheld')
    const { data: everyone } = await admin.from('server_roles').select('id').eq('server_id', server.id).eq('is_default', true).single()
    const { error: overrideError } = await admin.from('channel_permission_overrides').insert({
      channel_id: channelId, target_type: 'role', role_id: everyone!.id, allow_permissions: 0, deny_permissions: 1 << 22,
    })
    if (overrideError) throw new Error(`override: ${overrideError.message}`)
    await addMember(admin, member, server.id)
    const { data: started, error: startError } = await admin.from('messages')
      .insert({ channel_id: channelId, user_id: owner.id, content: [{ type: 'text', text: 'withheld parent' }] }).select('id').single()
    if (startError || !started) throw new Error(`parent: ${startError?.message}`)
    const id = randomUUID()
    const { error: threadError } = await admin.from('threads').insert({
      id, channel_id: channelId, parent_message_id: started.id, name: 'Withheld', created_by: owner.id,
    })
    if (threadError) throw new Error(`thread: ${threadError.message}`)

    const fake = await FakeRealtime.attach(page)
    const threadTopic = `realtime:thread-messages-${id}`
    await signIn(page, member)
    await page.goto(`/chat/${server.id}/thread/${id}`)
    const list = page.locator('.thread-full-view [data-testid="message-list"]')
    await expect.poll(() => fake.joined.has(threadTopic), { timeout: 30_000 }).toBe(true)

    const { data: live, error: liveError } = await admin.from('messages')
      .insert({ channel_id: channelId, thread_id: id, user_id: owner.id, content: [{ type: 'text', text: 'seen live' }] }).select('*').single()
    if (liveError || !live) throw new Error(`reply: ${liveError?.message}`)
    fake.broadcast(threadTopic, 'message_event', { op: 'INSERT', new: live, old: null })
    const reply = list.locator('.message-item').filter({ hasText: 'seen live' })
    await expect(reply).toHaveCount(1, { timeout: 15_000 })

    const reread = page.waitForResponse((response) => {
      const url = decodeURIComponent(response.url())
      return url.includes('/rest/v1/messages?select=id,') && url.includes(live.id)
    }, { timeout: 30_000 })
    fake.closeChannel(threadTopic)
    expect(await (await reread).json()).toEqual([])
    await page.waitForTimeout(1_500)
    await expect(reply).toHaveCount(1)
  } finally {
    await deleteUser(admin, member)
  }
})
