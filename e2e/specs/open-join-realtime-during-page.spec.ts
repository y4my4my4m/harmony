// Journey: a conversation, and a thread in the side panel, opened cold while busy. Their topic joins
// while the first page is read; one message commits between the page's snapshot and the join, and
// another after the join, which realtime delivers before the page answers. The read made once the
// page answers starts at the page's newest message, not at the one realtime delivered: both
// messages show, once each.
//
// Realtime here is none: the e2e stack runs no Realtime server. Steps run the subscription's join
// callback and hand its message_event handler the row, as RealtimeConnectionManager and
// broadcast_message_event do.

import { test, expect, type Page, type Route } from '@playwright/test'
import {
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  messageList,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let conversationId = ''
let threadId = ''
const stamp = Date.now().toString(36)
const THREAD = `Busy ${stamp}`

async function post(target: Record<string, string>, text: string): Promise<Record<string, any>> {
  const { data, error } = await admin.from('messages').insert({ ...target, user_id: owner.id, content: [{ type: 'text', text }] }).select('*').single()
  if (error || !data) throw new Error(`message: ${error?.message}`)
  return data
}

/** Runs a callback of the subscription RealtimeConnectionManager holds for `name`. */
const onTopic = (page: Page, name: string, step: { join?: 'status' | 'gap'; insert?: Record<string, any> }) =>
  page.evaluate(async ({ name, step }) => {
    const served = performance.getEntriesByType('resource').map((e) => e.name)
      .find((n) => n.includes('/src/services/RealtimeConnectionManager.ts'))
    const mod = await import(/* @vite-ignore */ served ?? '/src/services/RealtimeConnectionManager.ts')
    const sub = (mod.realtimeConnectionManager as any).subscriptions.get(name)
    if (!sub) throw new Error(`no subscription ${name}`)
    if (step.join === 'status') sub.config.onStatusChange('connected', name)
    if (step.join === 'gap') void sub.config.onReconnected()
    if (step.insert) {
      const handler = sub.config.broadcasts.find((b: any) => b.event === 'message_event').handler
      await handler({ op: 'INSERT', new: step.insert })
    }
  }, { name, step })

test.beforeAll(async () => {
  owner = await createUser(admin, 'ojro')
  member = await createUser(admin, 'ojrm')
  server = await seedServer(admin, owner, `Busy opens ${owner.username}`)
  const { error: memberError } = await admin.from('user_servers').upsert({ user_id: member.id, server_id: server.id, status: 'accepted' }, { onConflict: 'user_id,server_id' })
  if (memberError) throw new Error(`member: ${memberError.message}`)

  const { data, error } = await admin.from('conversations').insert({ type: 'direct', created_by: member.id }).select('id').single()
  if (error || !data) throw new Error(`conversation: ${error?.message}`)
  conversationId = data.id
  const { error: partError } = await admin.from('conversation_participants').insert([
    { conversation_id: conversationId, user_id: member.id },
    { conversation_id: conversationId, user_id: owner.id },
  ])
  if (partError) throw new Error(`participants: ${partError.message}`)
  await post({ conversation_id: conversationId }, `dm before ${stamp}`)

  const starter = await post({ channel_id: server.generalChannelId }, `starter of ${THREAD}`)
  const made = await (await userClient(owner)).rpc('create_thread', { p_message_id: starter.id, p_name: THREAD })
  if (made.error) throw new Error(`thread: ${made.error.message}`)
  threadId = made.data as string
  await post({ channel_id: server.generalChannelId, thread_id: threadId }, `thread before ${stamp}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a conversation: the message between the page and the join shows beside the realtime one', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, member)
  let releasePage!: () => void
  const pageHeld = new Promise<void>((resolve) => { releasePage = resolve })
  let asked = false
  await page.route('**/rest/v1/rpc/get_message_page', async (route: Route) => {
    if (!(route.request().postData() ?? '').includes(conversationId)) return route.fallback()
    const response = await route.fetch()
    asked = true
    await pageHeld
    await route.fulfill({ response })
  })

  await page.goto(`/dm/${conversationId}`)
  await dismissAnnouncements(page)
  await expect.poll(() => asked, { timeout: 30_000 }).toBe(true)

  const between = `dm between page and join ${stamp}`
  await post({ conversation_id: conversationId }, between)
  await onTopic(page, `dm-conversation-${conversationId}`, { join: 'status' })
  const delivered = `dm after the join ${stamp}`
  const row = await post({ conversation_id: conversationId }, delivered)
  await onTopic(page, `dm-conversation-${conversationId}`, { insert: row })
  releasePage()

  const list = messageList(page)
  await expect(list.getByText(`dm before ${stamp}`)).toHaveCount(1, { timeout: 30_000 })
  await expect(list.getByText(delivered)).toHaveCount(1, { timeout: 15_000 })
  await expect(list.getByText(between)).toHaveCount(1, { timeout: 15_000 })
})

test('a thread in the side panel: the reply between the page and the join shows beside the realtime one', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  let releasePage!: () => void
  const pageHeld = new Promise<void>((resolve) => { releasePage = resolve })
  let asked = false
  await page.route('**/rest/v1/messages?*', async (route: Route) => {
    const url = decodeURIComponent(route.request().url())
    if (route.request().method() !== 'GET' || !url.includes(`thread_id=eq.${threadId}`) || url.includes('created_at=gt.') || asked) return route.fallback()
    const response = await route.fetch()
    asked = true
    await pageHeld
    await route.fulfill({ response })
  })

  const starterRow = messageList(page).getByRole('article').filter({ hasText: `starter of ${THREAD}` }).first()
  await expect(starterRow).toBeVisible({ timeout: 30_000 })
  await starterRow.locator('.thread-indicator').click()
  const panel = page.locator('.thread-panel')
  await expect(panel.locator('.thread-info h3')).toHaveText(THREAD, { timeout: 15_000 })
  await expect.poll(() => asked, { timeout: 30_000 }).toBe(true)

  const between = `reply between page and join ${stamp}`
  await post({ channel_id: server.generalChannelId, thread_id: threadId }, between)
  await onTopic(page, `thread-messages-${threadId}`, { join: 'gap' })
  const delivered = `reply after the join ${stamp}`
  const row = await post({ channel_id: server.generalChannelId, thread_id: threadId }, delivered)
  await onTopic(page, `thread-messages-${threadId}`, { insert: row })
  releasePage()

  const list = panel.locator('[data-testid="message-list"]')
  await expect(list.getByText(`thread before ${stamp}`)).toHaveCount(1, { timeout: 30_000 })
  await expect(list.getByText(delivered)).toHaveCount(1, { timeout: 15_000 })
  await expect(list.getByText(between)).toHaveCount(1, { timeout: 15_000 })
})
