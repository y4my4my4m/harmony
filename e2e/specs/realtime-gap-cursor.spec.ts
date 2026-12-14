// Journey: what a channel or conversation reads when its Realtime topic is joined.
// - The read starts after the newest message realtime or a read delivered. A message the person
//   sent while the topic was down is newer than what others sent meanwhile; theirs still show.
// - The first join reads too: a message committed between the first page and the join shows.
// - A rejoin re-reads the messages on screen: an edit and a delete made during the drop show.
// - A conversation that missed more than one read's worth shows its newest messages.
//
// Realtime here is FakeRealtime, or none: the e2e stack runs no Realtime server. Without one, a
// step runs the subscription's join callback, as RealtimeConnectionManager does on SUBSCRIBED.

import { test, expect, type Page, type Route } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  messageList,
  openChannel,
  seedServer,
  sendMessage,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'
import { FakeRealtime } from './fakeRealtime'

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let conversationId = ''
const stamp = Date.now().toString(36)

async function post(row: Record<string, unknown>): Promise<Record<string, any>> {
  const { data, error } = await admin.from('messages').insert({ user_id: owner.id, ...row }).select('*').single()
  if (error || !data) throw new Error(`message: ${error?.message}`)
  return data
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'rgco')
  member = await createUser(admin, 'rgcm')
  server = await seedServer(admin, owner, `Gap cursor ${owner.username}`)
  await addMember(admin, member, server.id)
  await post({ channel_id: server.generalChannelId, content: [{ type: 'text', text: `general before ${stamp}` }] })

  const { data, error } = await admin.from('conversations').insert({ type: 'direct', created_by: member.id }).select('id').single()
  if (error || !data) throw new Error(`conversation: ${error?.message}`)
  conversationId = data.id
  const { error: partError } = await admin.from('conversation_participants').insert([
    { conversation_id: conversationId, user_id: member.id },
    { conversation_id: conversationId, user_id: owner.id },
  ])
  if (partError) throw new Error(`participants: ${partError.message}`)
  await post({ conversation_id: conversationId, content: [{ type: 'text', text: `dm before ${stamp}` }] })
})

test.afterAll(async () => {
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

/** Runs a join callback of the subscription RealtimeConnectionManager holds for `name`. */
const runJoin = (page: Page, name: string, how: 'reconnected' | 'connected') => page.evaluate(async ({ name, how }) => {
  const served = performance.getEntriesByType('resource').map((e) => e.name)
    .find((n) => n.includes('/src/services/RealtimeConnectionManager.ts'))
  const mod = await import(/* @vite-ignore */ served ?? '/src/services/RealtimeConnectionManager.ts')
  const sub = (mod.realtimeConnectionManager as any).subscriptions.get(name)
  if (!sub) throw new Error(`no subscription ${name}`)
  if (how === 'reconnected') await sub.config.onReconnected()
  else sub.config.onStatusChange('connected', name)
}, { name, how })

async function openConversation(page: Page): Promise<void> {
  await page.goto(`/dm/${conversationId}`)
  await dismissAnnouncements(page)
  await expect(messageList(page).getByText(`dm before ${stamp}`)).toBeVisible({ timeout: 30_000 })
}

test('a channel shows what others sent while its topic was down, past a message sent meanwhile', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  const list = messageList(page)
  await expect(list.getByText(`general before ${stamp}`)).toBeVisible({ timeout: 15_000 })

  const missed = `missed in general ${stamp}`
  await post({ channel_id: server.generalChannelId, content: [{ type: 'text', text: missed }] })
  const mine = `sent while down ${stamp}`
  await sendMessage(page, mine)

  await runJoin(page, `channel-messages-${server.generalChannelId}`, 'reconnected')
  await expect(list.getByText(missed)).toHaveCount(1, { timeout: 10_000 })
  await expect(list.getByText(mine)).toHaveCount(1)
})

test('a conversation shows what the other sent while its topic was down, past a message sent meanwhile', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, member)
  await openConversation(page)
  const list = messageList(page)

  const missed = `missed in dm ${stamp}`
  await post({ conversation_id: conversationId, content: [{ type: 'text', text: missed }] })
  const mine = `dm sent while down ${stamp}`
  await sendMessage(page, mine)

  await runJoin(page, `dm-conversation-${conversationId}`, 'connected')
  await expect(list.getByText(missed)).toHaveCount(1, { timeout: 10_000 })
  await expect(list.getByText(mine)).toHaveCount(1)
})

test("a message committed between a channel's first page and its join shows", async ({ page }) => {
  test.setTimeout(120_000)
  const fake = await FakeRealtime.attach(page)
  await signIn(page, member)

  const late = `between page and join ${stamp}`
  const hold: { armed: boolean; hit: boolean } = { armed: true, hit: false }
  await page.route('**/rest/v1/rpc/get_message_page', async (route: Route) => {
    if (!hold.armed || !(route.request().postData() ?? '').includes(server.generalChannelId)) return route.fallback()
    hold.armed = false
    const response = await route.fetch()
    await post({ channel_id: server.generalChannelId, content: [{ type: 'text', text: late }] })
    hold.hit = true
    await route.fulfill({ response })
  })

  await openChannel(page, server.id, server.generalChannelId)
  const list = messageList(page)
  await expect(list.getByText(`general before ${stamp}`)).toBeVisible({ timeout: 15_000 })
  expect(hold.hit).toBe(true)
  await expect.poll(() => fake.joined.has(`realtime:channel-messages-${server.generalChannelId}`), { timeout: 15_000 }).toBe(true)
  await expect(list.getByText(late)).toHaveCount(1, { timeout: 10_000 })
})

test('a channel rejoin shows an edit and a delete made while its topic was down', async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  const edited = await post({ channel_id: server.generalChannelId, content: [{ type: 'text', text: `to edit ${stamp}` }] })
  const deleted = await post({ channel_id: server.generalChannelId, content: [{ type: 'text', text: `to delete ${stamp}` }] })
  const topic = `realtime:channel-messages-${server.generalChannelId}`

  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  const list = messageList(page)
  await expect(list.getByText(`to delete ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)

  const joinsBefore = fake.joinsOf(topic).length
  fake.closeChannel(topic)
  const editedText = `edited during the drop ${stamp}`
  const { error: editError } = await admin.from('messages').update({ content: [{ type: 'text', text: editedText }] }).eq('id', edited.id)
  if (editError) throw new Error(`edit: ${editError.message}`)
  const { error: deleteError } = await admin.from('messages').update({ is_deleted: true }).eq('id', deleted.id)
  if (deleteError) throw new Error(`delete: ${deleteError.message}`)
  await expect.poll(() => fake.joinsOf(topic).length, { timeout: 30_000 }).toBeGreaterThan(joinsBefore)

  await expect(list.getByText(editedText)).toHaveCount(1, { timeout: 10_000 })
  await expect(list.getByText(`to edit ${stamp}`)).toHaveCount(0)
  await expect(list.getByText(`to delete ${stamp}`)).toHaveCount(0)
})

test('a conversation that missed more than one read shows its newest messages on the rejoin', async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:dm-conversation-${conversationId}`
  await signIn(page, member)
  await openConversation(page)
  const list = messageList(page)
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)

  const joinsBefore = fake.joinsOf(topic).length
  fake.closeChannel(topic)
  const start = Date.now() - 5_000
  const burst = Array.from({ length: 60 }, (_, i) => ({
    conversation_id: conversationId,
    user_id: owner.id,
    content: [{ type: 'text', text: `burst ${stamp} #${i}` }],
    created_at: new Date(start + i * 50).toISOString(),
  }))
  const { error } = await admin.from('messages').insert(burst)
  if (error) throw new Error(`burst: ${error.message}`)
  await expect.poll(() => fake.joinsOf(topic).length, { timeout: 30_000 }).toBeGreaterThan(joinsBefore)

  await expect(list.getByText(`burst ${stamp} #59`, { exact: true })).toHaveCount(1, { timeout: 15_000 })
})
