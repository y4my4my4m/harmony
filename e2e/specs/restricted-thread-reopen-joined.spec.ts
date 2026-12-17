// Journey: in a channel some members cannot view, a reply reopening an archived thread sends one
// restricted thread:update, ids only. The sidebar reads unarchived threads only, so no list holds
// the thread. A member who has not opened that channel reads its memberships there once, at the
// first such update: a thread of the channel it never joined is not read and stays out of the
// sidebar; the thread it is a member of is read at once and comes back to the sidebar.
//
// Realtime here is FakeRealtime: the e2e stack runs none. It sends the events as
// broadcast_thread_change does on the server's structure topic.

import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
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
let outsider: SpecUser
let server: SeededServer
let staff = ''
const joinedThread = randomUUID()
const otherThread = randomUUID()
const VIEW_CHANNEL = 2
const stamp = Date.now().toString(36)
const JOINED = `rota ${stamp}`
const OTHER = `budget ${stamp}`

const rows = (page: Page) => page.locator('[data-nav-kind="thread"]')

async function archivedThread(id: string, name: string, members: SpecUser[]): Promise<void> {
  const { data: parent, error } = await admin.from('messages')
    .insert({ channel_id: staff, user_id: owner.id, content: [{ type: 'text', text: name }] })
    .select('id').single()
  if (error || !parent) throw new Error(`parent: ${error?.message}`)
  const { error: threadError } = await admin.from('threads').insert({
    id, channel_id: staff, parent_message_id: parent.id, name, created_by: owner.id, archived: true,
    last_message_at: new Date(Date.now() - 3 * 24 * 3600_000).toISOString(),
  })
  if (threadError) throw new Error(`thread: ${threadError.message}`)
  for (const user of members) {
    const { error: memberError } = await admin.from('thread_members').upsert({ thread_id: id, user_id: user.id }, { onConflict: 'thread_id,user_id' })
    if (memberError) throw new Error(`thread member: ${memberError.message}`)
  }
}

async function reply(id: string): Promise<void> {
  const { error } = await admin.from('messages')
    .insert({ channel_id: staff, thread_id: id, user_id: owner.id, content: [{ type: 'text', text: `back on ${stamp}` }] })
  if (error) throw new Error(`reply: ${error.message}`)
  const { data } = await admin.from('threads').select('archived').eq('id', id).single()
  if (data?.archived !== false) throw new Error('the reply left the thread archived')
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'rtjo')
  member = await createUser(admin, 'rtjm')
  outsider = await createUser(admin, 'rtjx')
  server = await seedServer(admin, owner, `Restricted reopen ${owner.username}`)
  await addMember(admin, member, server.id)
  await addMember(admin, outsider, server.id)
  staff = await addChannel(admin, server, 'staff')
  const { error } = await admin.from('channel_permission_overrides').insert({
    channel_id: staff, target_type: 'user', user_id: outsider.id, allow_permissions: 0, deny_permissions: VIEW_CHANNEL,
  })
  if (error) throw new Error(`override: ${error.message}`)
  await archivedThread(joinedThread, JOINED, [owner, member])
  await archivedThread(otherThread, OTHER, [owner])
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  for (const user of [outsider, member, owner]) await deleteUser(admin, user)
})

test('a reply reopening an archived thread the member joined brings it back to the sidebar', async ({ page }) => {
  test.setTimeout(120_000)
  const fake = await FakeRealtime.attach(page)
  const threadReads = new Map<string, number>()
  let membershipReads = 0
  page.on('request', (request) => {
    const url = decodeURIComponent(request.url())
    if (url.includes('/rest/v1/thread_members?') && url.includes(`threads.channel_id=eq.${staff}`)) membershipReads++
    if (!url.includes('/rest/v1/threads?')) return
    for (const id of [joinedThread, otherThread]) {
      if (url.includes(`id=eq.${id}`)) threadReads.set(id, (threadReads.get(id) ?? 0) + 1)
    }
  })

  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  const topic = `realtime:server-structure:${server.id}`
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)
  await page.waitForTimeout(2_000)
  await expect(rows(page)).toHaveCount(0)

  // A thread of the channel the member never joined: the membership read, and no thread read.
  await reply(otherThread)
  fake.broadcast(topic, 'server_event', { type: 'thread:update', restricted: true, new: { id: otherThread, channel_id: staff }, old: { id: otherThread, channel_id: staff } })
  await expect.poll(() => membershipReads, { timeout: 5_000 }).toBe(1)
  await page.waitForTimeout(4_000)
  await expect(rows(page)).toHaveCount(0)
  expect(threadReads.get(otherThread) ?? 0).toBe(0)

  // The thread the member joined: read at once, from the membership read already made.
  await reply(joinedThread)
  fake.broadcast(topic, 'server_event', { type: 'thread:update', restricted: true, new: { id: joinedThread, channel_id: staff }, old: { id: joinedThread, channel_id: staff } })
  await expect(rows(page).filter({ hasText: JOINED })).toHaveCount(1, { timeout: 5_000 })
  await expect(rows(page)).toHaveCount(1)
  expect(threadReads.get(joinedThread) ?? 0).toBe(1)
  expect(membershipReads).toBe(1)
})
