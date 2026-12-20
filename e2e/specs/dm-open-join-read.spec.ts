// Journey: a conversation opened cold whose topic joins while its first page is read. A message
// committed between that read and the join reaches neither; the conversation reads it once the
// page answers.
//
// Realtime here is none: the e2e stack runs no Realtime server. A step runs the subscription's
// status callback, as RealtimeConnectionManager does on SUBSCRIBED.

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

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let conversationId = ''
const stamp = Date.now().toString(36)

async function post(text: string): Promise<void> {
  const { error } = await admin.from('messages').insert({ conversation_id: conversationId, user_id: owner.id, content: [{ type: 'text', text }] })
  if (error) throw new Error(`message: ${error.message}`)
}

/** Runs the SUBSCRIBED status callback of the subscription RealtimeConnectionManager holds for `name`. */
const runJoin = (page: Page, name: string) => page.evaluate(async (name) => {
  const served = performance.getEntriesByType('resource').map((e) => e.name)
    .find((n) => n.includes('/src/services/RealtimeConnectionManager.ts'))
  const mod = await import(/* @vite-ignore */ served ?? '/src/services/RealtimeConnectionManager.ts')
  const sub = (mod.realtimeConnectionManager as any).subscriptions.get(name)
  if (!sub) throw new Error(`no subscription ${name}`)
  sub.config.onStatusChange('connected', name)
}, name)

test.beforeAll(async () => {
  owner = await createUser(admin, 'dojo')
  member = await createUser(admin, 'dojm')
  const { data, error } = await admin.from('conversations').insert({ type: 'direct', created_by: member.id }).select('id').single()
  if (error || !data) throw new Error(`conversation: ${error?.message}`)
  conversationId = data.id
  const { error: partError } = await admin.from('conversation_participants').insert([
    { conversation_id: conversationId, user_id: member.id },
    { conversation_id: conversationId, user_id: owner.id },
  ])
  if (partError) throw new Error(`participants: ${partError.message}`)
  await post(`before ${stamp}`)
})

test.afterAll(async () => {
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a message committed between a conversation\'s first page and its join shows', async ({ page }) => {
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

  // The topic joins while the page read is answered from a snapshot taken before the message.
  await runJoin(page, `dm-conversation-${conversationId}`)
  const late = `between page and join ${stamp}`
  await post(late)
  releasePage()

  const list = messageList(page)
  await expect(list.getByText(`before ${stamp}`)).toHaveCount(1, { timeout: 30_000 })
  await expect(list.getByText(late)).toHaveCount(1, { timeout: 15_000 })
})
