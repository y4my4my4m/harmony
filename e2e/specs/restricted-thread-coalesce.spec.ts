// Journey: replies in a channel some members cannot view send its thread one restricted
// thread:update each, ids only, to every online member of the server.
// - A member who holds the thread reads it at once, and once more for the rest of a burst.
// - A reply reopening an archived thread no read holds is read at once where the channel's thread
//   list is shown; a member who shows no list of the channel reads none.
// - A new thread is held nowhere yet: its restricted insert is read at once in a channel the
//   member views, and not in one the member cannot view.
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

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let lounge = ''
let attic = ''
const heldThread = randomUUID()
const unheldThread = randomUUID()
const archivedThread = randomUUID()
const newThread = randomUUID()
const hiddenThread = randomUUID()
let vault = ''
const VIEW_CHANNEL = 2
const stamp = Date.now().toString(36)

async function threadIn(channelId: string, id: string, name: string, archived = false): Promise<void> {
  const { data: parent, error } = await admin.from('messages')
    .insert({ channel_id: channelId, user_id: owner.id, content: [{ type: 'text', text: name }] })
    .select('id').single()
  if (error || !parent) throw new Error(`parent: ${error?.message}`)
  const { error: threadError } = await admin.from('threads').insert({
    id, channel_id: channelId, parent_message_id: parent.id, name, created_by: owner.id, archived,
  })
  if (threadError) throw new Error(`thread: ${threadError.message}`)
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'rtco')
  member = await createUser(admin, 'rtcm')
  server = await seedServer(admin, owner, `Restricted burst ${owner.username}`)
  await addMember(admin, member, server.id)
  lounge = await addChannel(admin, server, 'lounge')
  attic = await addChannel(admin, server, 'attic')
  vault = await addChannel(admin, server, 'vault')
  const { error } = await admin.from('channel_permission_overrides').insert({
    channel_id: vault, target_type: 'user', user_id: member.id, allow_permissions: 0, deny_permissions: VIEW_CHANNEL,
  })
  if (error) throw new Error(`override: ${error.message}`)
  await threadIn(lounge, heldThread, `lounge thread ${stamp}`)
  await threadIn(attic, unheldThread, `attic thread ${stamp}`)
  await threadIn(vault, hiddenThread, `vault thread ${stamp}`)
  await threadIn(lounge, archivedThread, `archived lounge thread ${stamp}`, true)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('restricted thread events are read at once where a list shows the thread or its channel, and nowhere else', async ({ page }) => {
  test.setTimeout(120_000)
  const fake = await FakeRealtime.attach(page)
  const reads = new Map<string, number>()
  page.on('request', (request) => {
    const url = decodeURIComponent(request.url())
    if (!url.includes('/rest/v1/threads?')) return
    for (const id of [heldThread, unheldThread, archivedThread, newThread, hiddenThread]) {
      if (url.includes(`id=eq.${id}`)) reads.set(id, (reads.get(id) ?? 0) + 1)
    }
  })

  await signIn(page, member)
  // The open channel's thread list holds the lounge thread.
  await openChannel(page, server.id, lounge)
  await expect(page.locator('[data-testid="message-list"]').getByText(`lounge thread ${stamp}`, { exact: true }).first()).toBeVisible({ timeout: 15_000 })
  const topic = `realtime:server-structure:${server.id}`
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)
  await page.waitForTimeout(2_000)
  reads.clear()

  for (let i = 0; i < 10; i++) {
    for (const [id, channelId] of [[heldThread, lounge], [unheldThread, attic]]) {
      fake.broadcast(topic, 'server_event', { type: 'thread:update', restricted: true, new: { id, channel_id: channelId }, old: { id, channel_id: channelId } })
    }
    await page.waitForTimeout(100)
  }

  await expect.poll(() => reads.get(heldThread) ?? 0, { timeout: 15_000 }).toBe(2)
  await page.waitForTimeout(5_000)
  expect(reads.get(heldThread) ?? 0).toBe(2)
  expect(reads.get(unheldThread) ?? 0).toBe(0)

  // A reply reopens the archived lounge thread; the open channel's list shows lounge.
  const { error: reopenError } = await admin.from('threads').update({ archived: false }).eq('id', archivedThread)
  if (reopenError) throw new Error(`reopen: ${reopenError.message}`)
  fake.broadcast(topic, 'server_event', { type: 'thread:update', restricted: true, new: { id: archivedThread, channel_id: lounge }, old: { id: archivedThread, channel_id: lounge } })
  await expect.poll(() => reads.get(archivedThread) ?? 0, { timeout: 1_500 }).toBe(1)

  // A thread created now in the open channel, and one in a channel the member cannot view.
  await threadIn(lounge, newThread, `new lounge thread ${stamp}`)
  fake.broadcast(topic, 'server_event', { type: 'thread:insert', restricted: true, new: { id: newThread, channel_id: lounge }, old: null })
  fake.broadcast(topic, 'server_event', { type: 'thread:insert', restricted: true, new: { id: hiddenThread, channel_id: vault }, old: null })
  await expect.poll(() => reads.get(newThread) ?? 0, { timeout: 1_500 }).toBe(1)
  await page.waitForTimeout(4_000)
  expect(reads.get(newThread) ?? 0).toBe(1)
  expect(reads.get(hiddenThread) ?? 0).toBe(0)
})
