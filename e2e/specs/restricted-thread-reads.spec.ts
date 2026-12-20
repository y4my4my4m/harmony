// Journey: a thread change in a channel some members cannot view reaches every member of the
// server as ids only, and a member reads the thread back. A member who cannot view the channel
// reads nothing; a thread of a channel the member views, held in the open channel's thread list,
// is read.
//
// Realtime here is FakeRealtime: the e2e stack runs none. It sends the events as
// broadcast_thread_change does on the server's structure topic.

import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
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

const VIEW_CHANNEL = 2

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let hidden = ''
let viewed = ''
const hiddenThread = randomUUID()
const viewedThread = randomUUID()

async function threadIn(channelId: string, id: string, name: string): Promise<void> {
  const { data: parent, error } = await admin.from('messages')
    .insert({ channel_id: channelId, user_id: owner.id, content: [{ type: 'text', text: name }] })
    .select('id').single()
  if (error || !parent) throw new Error(`parent: ${error?.message}`)
  const { error: threadError } = await admin.from('threads').insert({
    id, channel_id: channelId, parent_message_id: parent.id, name, created_by: owner.id,
  })
  if (threadError) throw new Error(`thread: ${threadError.message}`)
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'rtro')
  member = await createUser(admin, 'rtrm')
  server = await seedServer(admin, owner, `Restricted reads ${owner.username}`)
  await addMember(admin, member, server.id)
  hidden = await addChannel(admin, server, 'staff')
  viewed = await addChannel(admin, server, 'lounge')
  const { error } = await admin.from('channel_permission_overrides').insert({
    channel_id: hidden, target_type: 'user', user_id: member.id, allow_permissions: 0, deny_permissions: VIEW_CHANNEL,
  })
  if (error) throw new Error(`override: ${error.message}`)
  await threadIn(hidden, hiddenThread, 'staff thread')
  await threadIn(viewed, viewedThread, 'lounge thread')
})

test.afterAll(async () => {
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a restricted thread event is read back only for a channel the member views', async ({ page }) => {
  test.setTimeout(120_000)
  const fake = await FakeRealtime.attach(page)
  const reads = new Map<string, number>()
  page.on('request', (request) => {
    const url = decodeURIComponent(request.url())
    if (!url.includes('/rest/v1/threads?')) return
    for (const id of [hiddenThread, viewedThread]) {
      if (url.includes(`id=eq.${id}`)) reads.set(id, (reads.get(id) ?? 0) + 1)
    }
  })

  await signIn(page, member)
  const threadList = page.waitForResponse((r) => decodeURIComponent(r.url()).includes('/rest/v1/threads?')
    && decodeURIComponent(r.url()).includes(`channel_id=eq.${viewed}`), { timeout: 30_000 })
  await openChannel(page, server.id, viewed)
  await (await threadList).finished()
  await expect(page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${viewed}"]`)).toHaveCount(1, { timeout: 15_000 })
  await expect(page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${hidden}"]`)).toHaveCount(0)
  const topic = `realtime:server-structure:${server.id}`
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)

  fake.broadcast(topic, 'server_event', { type: 'thread:update', restricted: true, new: { id: hiddenThread, channel_id: hidden }, old: { id: hiddenThread, channel_id: hidden } })
  fake.broadcast(topic, 'server_event', { type: 'thread:update', restricted: true, new: { id: viewedThread, channel_id: viewed }, old: { id: viewedThread, channel_id: viewed } })

  await expect.poll(() => reads.get(viewedThread) ?? 0, { timeout: 10_000 }).toBe(1)
  expect(reads.get(hiddenThread) ?? 0).toBe(0)
})
