// Journey: a stub thread (federation_status 'stub': opened for a federated message before the
// thread's own activity arrived) is in no thread list: not in the channel sidebar, not in the
// channel's threads list, not from a server-structure event. The event that settles it adds it.
//
// A stub is inserted as federation-backend's threadStubs.ts does: with an ap_id and the 'stub'
// status (trigger_queue_thread_federation keeps no update from setting it). The person holds a
// membership of each thread, so the sidebar, which lists joined threads, would show it.
//
// Realtime is FakeRealtime: the e2e stack runs none. The server-structure events are the rows
// broadcast_thread_change sends for an unrestricted channel.

import crypto from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'
import { FakeRealtime } from './fakeRealtime'

const admin = adminClient()
const RUN = Date.now().toString(36).slice(-6)
let owner: SpecUser
let server: SeededServer
const names = { settled: `Settled ${RUN}`, stub: `Stub ${RUN}`, arriving: `Arriving ${RUN}` }
const ids: Record<keyof typeof names, string> = { settled: '', stub: '', arriving: '' }

async function createThread(name: string): Promise<string> {
  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_channel_thread', {
    p_channel_id: server.generalChannelId, p_name: name, p_auto_archive_duration: 10080,
  })
  if (error || !data) throw new Error(`thread ${name}: ${error?.message}`)
  return data as string
}

async function createStub(name: string): Promise<Record<string, unknown>> {
  const parent = await admin.from('messages').insert({
    channel_id: server.generalChannelId, user_id: owner.id, content: [{ type: 'text', text: `parent of ${name}` }],
  }).select('id').single()
  if (parent.error || !parent.data) throw new Error(`parent ${name}: ${parent.error?.message}`)
  const { data, error } = await admin.from('threads').insert({
    channel_id: server.generalChannelId,
    parent_message_id: parent.data.id,
    name,
    created_by: owner.id,
    ap_id: `https://remote.e2e.test/threads/${crypto.randomUUID()}`,
    federation_status: 'stub',
  }).select('*').single()
  if (error || !data) throw new Error(`stub ${name}: ${error?.message}`)
  expect(data.federation_status).toBe('stub')
  const joined = await admin.from('thread_members').insert({ thread_id: data.id, user_id: owner.id })
  if (joined.error) throw new Error(`stub member: ${joined.error.message}`)
  return data
}

async function settle(id: string): Promise<Record<string, unknown>> {
  const { data, error } = await admin.from('threads').update({ federation_status: 'synced' }).eq('id', id).select('*').single()
  if (error || !data) throw new Error(`settle: ${error?.message}`)
  expect(data.federation_status).not.toBe('stub')
  return data
}

const sidebarThread = (page: Page, name: string) => page.locator('.channel-thread-item').filter({ hasText: name })
const modal = (page: Page) => page.locator('.threads-modal')
const modalThread = (page: Page, name: string) =>
  modal(page).locator('.thread-item').filter({ has: page.locator('.thread-name', { hasText: name }) })

test.beforeAll(async () => {
  owner = await createUser(admin, 'tlso')
  server = await seedServer(admin, owner, `Thread stubs ${RUN}`)
  ids.settled = await createThread(names.settled)
  ids.stub = (await createStub(names.stub)).id as string
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
})

test('a stub thread is in no thread list until the event that settles it', async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:server-structure:${server.id}`
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  await dismissAnnouncements(page)
  await expect.poll(() => fake.joined.has(topic), { timeout: 30000 }).toBe(true)

  await test.step('the sidebar and the channel\'s threads list hold the settled thread only', async () => {
    await expect(sidebarThread(page, names.settled)).toHaveCount(1, { timeout: 15000 })
    await expect(sidebarThread(page, names.stub)).toHaveCount(0)
    await page.locator('.chat-header .threads-btn').click()
    await expect(modal(page)).toBeVisible({ timeout: 15000 })
    await expect(modalThread(page, names.settled)).toHaveCount(1, { timeout: 15000 })
    await expect(modalThread(page, names.stub)).toHaveCount(0)
  })

  await test.step('a stub announced by a server-structure event stays out; its settling adds it', async () => {
    const stub = await createStub(names.arriving)
    ids.arriving = stub.id as string
    fake.broadcast(topic, 'server_event', { type: 'thread:insert', new: stub, old: null })
    fake.broadcast(topic, 'server_event', { type: 'thread:update', new: stub, old: stub })
    await page.waitForTimeout(1000)
    await expect(modalThread(page, names.arriving)).toHaveCount(0)

    const settled = await settle(ids.arriving)
    fake.broadcast(topic, 'server_event', { type: 'thread:update', new: settled, old: stub })
    await expect(modalThread(page, names.arriving)).toHaveCount(1, { timeout: 15000 })
    await expect(modalThread(page, names.stub)).toHaveCount(0)
  })
})
