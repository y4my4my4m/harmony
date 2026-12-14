// Journey: direct conversation reads racing what happens meanwhile.
// - A message realtime delivers while a conversation's first page is read stays after the page.
// - A conversation opened while an earlier one's read is out stays open when that read returns.
// - An unread count received while the conversation list is read survives the read.
//
// Realtime here is FakeRealtime: the e2e stack runs none. It delivers what Realtime would, a
// message_event on the conversation's topic and a user_event on the person's topic.

import { test, expect, type Page, type Route } from '@playwright/test'
import {
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  messageList,
  signIn,
  type SpecUser,
} from './harness'
import { FakeRealtime } from './fakeRealtime'

const admin = adminClient()
let me: SpecUser
let mate: SpecUser
let first = ''
let second = ''
let third = ''
const stamp = Date.now().toString(36)

async function conversation(text: string): Promise<string> {
  const { data, error } = await admin.from('conversations').insert({ type: 'direct', created_by: me.id }).select('id').single()
  if (error || !data) throw new Error(`conversation: ${error?.message}`)
  const { error: partError } = await admin.from('conversation_participants').insert([
    { conversation_id: data.id, user_id: me.id },
    { conversation_id: data.id, user_id: mate.id },
  ])
  if (partError) throw new Error(`participants: ${partError.message}`)
  await post(data.id, text)
  return data.id
}

async function post(conversationId: string, text: string): Promise<Record<string, any>> {
  const { data, error } = await admin.from('messages')
    .insert({ conversation_id: conversationId, user_id: mate.id, content: [{ type: 'text', text }] })
    .select('*').single()
  if (error || !data) throw new Error(`message: ${error?.message}`)
  return data
}

test.beforeAll(async () => {
  me = await createUser(admin, 'dor')
  mate = await createUser(admin, 'dorm')
  first = await conversation(`first before ${stamp}`)
  second = await conversation(`second before ${stamp}`)
  third = await conversation(`third before ${stamp}`)
})

test.afterAll(async () => {
  await deleteUser(admin, me)
  await deleteUser(admin, mate)
})

/** useDM's list read state, as the page's module serves it. */
const listLoading = (page: Page) => page.evaluate(async () => {
  const served = performance.getEntriesByType('resource').map((e) => e.name)
    .find((n) => n.includes('/src/stores/useDM.ts'))
  const mod = await import(/* @vite-ignore */ served ?? '/src/stores/useDM.ts')
  return (mod.useDMStore() as { loadingConversations: boolean }).loadingConversations
})

const push = (page: Page, path: string) => page.evaluate((to) => {
  const root = document.querySelector('#app') as unknown as {
    __vue_app__: { config: { globalProperties: { $router: { push: (p: string) => Promise<unknown> } } } }
  }
  return root.__vue_app__.config.globalProperties.$router.push(to)
}, path)

test('a message delivered while the first page is read stays after it', async ({ page }) => {
  test.setTimeout(120_000)
  const fake = await FakeRealtime.attach(page)
  await signIn(page, me)

  const hold: { armed: boolean; seen?: () => void; release?: () => void } = { armed: true }
  const seen = new Promise<void>((resolve) => { hold.seen = resolve })
  const released = new Promise<void>((resolve) => { hold.release = resolve })
  await page.route('**/rest/v1/rpc/get_message_page', async (route: Route) => {
    if (!hold.armed || !(route.request().postData() ?? '').includes(first)) return route.fallback()
    hold.armed = false
    const response = await route.fetch()
    hold.seen!()
    await released
    await route.fulfill({ response })
  })

  await page.goto(`/dm/${first}`)
  await seen
  const topic = `realtime:dm-conversation-${first}`
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)
  const live = `delivered during the page ${stamp}`
  const row = await post(first, live)
  fake.broadcast(topic, 'message_event', { op: 'INSERT', new: row, old: null })
  hold.release!()

  const list = messageList(page)
  await expect(list.getByText(`first before ${stamp}`)).toHaveCount(1, { timeout: 30_000 })
  await expect(list.getByText(live)).toHaveCount(1, { timeout: 10_000 })
})

test('a conversation opened while an earlier open reads stays open', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, me)

  const hold: { armed: boolean; seen?: () => void; release?: () => void } = { armed: true }
  const seen = new Promise<void>((resolve) => { hold.seen = resolve })
  const released = new Promise<void>((resolve) => { hold.release = resolve })
  await page.route('**/rest/v1/conversation_participants?**', async (route: Route) => {
    const url = decodeURIComponent(route.request().url())
    if (!hold.armed || !url.includes(`conversation_id=eq.${first}`) || !url.includes('user_id=eq.')) return route.fallback()
    hold.armed = false
    hold.seen!()
    await released
    await route.fallback()
  })

  await page.goto(`/dm/${first}`)
  await dismissAnnouncements(page)
  await seen
  await push(page, `/dm/${second}`)
  const list = messageList(page)
  await expect(list.getByText(`second before ${stamp}`)).toHaveCount(1, { timeout: 30_000 })

  const firstPage = page.waitForRequest(
    (r) => r.url().includes('/rpc/get_message_page') && (r.postData() ?? '').includes(first),
    { timeout: 5_000 },
  ).then(() => true, () => false)
  const firstRead = page.waitForResponse((r) => decodeURIComponent(r.url()).includes(`conversation_id=eq.${first}`) && r.url().includes('/messages?'))
  hold.release!()
  await firstRead

  expect(await firstPage).toBe(false)
  await expect(page).toHaveURL(new RegExp(`/dm/${second}$`))
  await expect(list.getByText(`second before ${stamp}`)).toHaveCount(1)
  await expect(list.getByText(`first before ${stamp}`)).toHaveCount(0)
})

test('an unread count received while the conversation list is read survives the read', async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  await signIn(page, me)
  await page.goto('/dm')
  await dismissAnnouncements(page)
  const row = page.locator(`[data-testid="dm-conversation-item"][data-conversation-id="${third}"]`)
  await expect(row).toHaveCount(1, { timeout: 30_000 })
  await expect(row.locator('.unread-count')).toHaveText('1', { timeout: 15_000 })
  const userTopic = `realtime:user:${me.id}`
  await expect.poll(() => fake.joined.has(userTopic), { timeout: 30_000 }).toBe(true)

  const hold: { armed: boolean; seen?: () => void; release?: () => void } = { armed: true }
  const seen = new Promise<void>((resolve) => { hold.seen = resolve })
  const released = new Promise<void>((resolve) => { hold.release = resolve })
  await page.route('**/rest/v1/rpc/get_user_conversations', async (route: Route) => {
    if (!hold.armed) return route.fallback()
    hold.armed = false
    const response = await route.fetch()
    hold.seen!()
    await released
    await route.fulfill({ response })
  })

  // A rejoin of the person's topic reads the list again.
  fake.closeChannel(userTopic)
  await seen
  await expect.poll(() => fake.joined.has(userTopic), { timeout: 30_000 }).toBe(true)
  await post(third, `counted during the list read ${stamp}`)
  fake.broadcast(userTopic, 'user_event', {
    type: 'unread:change', action: 'upsert', count: { conversation_id: third, unread_messages: 2 },
  })
  await expect(row.locator('.unread-count')).toHaveText('2', { timeout: 10_000 })
  hold.release!()

  await expect.poll(() => listLoading(page), { timeout: 15_000 }).toBe(false)
  await expect(row.locator('.unread-count')).toHaveCount(1)
  await expect(row.locator('.unread-count')).toHaveText('2')
})
