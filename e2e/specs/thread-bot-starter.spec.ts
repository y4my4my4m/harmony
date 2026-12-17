// Journey: a thread started on a bot's message names the bot above its replies, in the thread
// panel and in the full view. The name comes from the user cache (get_bot_authors): the
// thread's read of its parent message embeds no bots row.
//
// The stack runs no bot gateway: rows are written with the service role, as the gateway writes them.

import crypto from 'node:crypto'
import { test, expect, type Page, type Request } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  messageList,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let botId = ''
const starterId = crypto.randomUUID()
const threadId = crypto.randomUUID()
const marker = Date.now().toString(36)
const STARTER = `forecast for today ${marker}`

async function must<T>(what: string, query: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await query
  if (error) throw new Error(`${what}: ${error.message}`)
  return data
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'tbs')
  member = await createUser(admin, 'tbm')
  server = await seedServer(admin, owner, `Bot threads ${owner.username}`)
  await addMember(admin, member, server.id)

  const bot = await must('bot', admin.from('bots')
    .insert({ username: `ody_${owner.username}`.slice(0, 32), display_name: 'Ody Thread', owner_id: owner.id, is_public: false, bot_type: 'bot' })
    .select('id').single())
  botId = (bot as { id: string }).id
  await must('install', admin.from('bot_server_permissions').insert({
    bot_id: botId, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true,
  }))

  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString()
  await must('starter', admin.from('messages').insert({
    id: starterId, channel_id: server.generalChannelId, bot_id: botId,
    content: [{ type: 'text', text: STARTER }], metadata: { bot: true }, created_at: at(10),
  }))
  await must('thread', admin.from('threads').insert({
    id: threadId, channel_id: server.generalChannelId, parent_message_id: starterId, name: `Weather ${marker}`, created_by: owner.id,
  }))
  await must('reply', admin.from('messages').insert({
    channel_id: server.generalChannelId, thread_id: threadId, user_id: owner.id,
    content: [{ type: 'text', text: `thanks ${marker}` }], created_at: at(5),
  }))
})

test.afterAll(async () => {
  if (botId) await admin.from('bots').delete().eq('id', botId)
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

/** Reads of messages that embed a bots row, and the bot ids asked of get_bot_authors. */
function watchReads(page: Page) {
  const embedded: string[] = []
  const asked: string[] = []
  page.on('request', (request: Request) => {
    const url = decodeURIComponent(request.url())
    if (/\/rest\/v1\/messages\?/.test(url) && /bots[!(]/.test(url)) embedded.push(url)
    if (url.includes('/rest/v1/rpc/get_bot_authors')) asked.push(...((request.postDataJSON()?.p_bot_ids ?? []) as string[]))
  })
  return { embedded, asked }
}

test('the full view names the bot that wrote the starter', async ({ page }) => {
  test.setTimeout(120_000)
  const reads = watchReads(page)
  await signIn(page, member)
  await page.goto(`/chat/${server.id}/thread/${threadId}`)
  await dismissAnnouncements(page)

  const starter = page.locator('.thread-full-view').getByTestId('thread-parent-message')
  await expect(starter).toContainText(STARTER, { timeout: 30_000 })
  await expect(starter.locator('.username')).toHaveCount(1)
  await expect(starter.locator('.username')).toHaveText('Ody Thread')
  expect(reads.asked).toContain(botId)
  expect(reads.embedded).toEqual([])
})

test('the thread panel names it too', async ({ page }) => {
  test.setTimeout(120_000)
  const reads = watchReads(page)
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  await dismissAnnouncements(page)

  const row = messageList(page).getByRole('article').filter({ hasText: STARTER }).first()
  await expect(row).toBeVisible({ timeout: 30_000 })
  await row.locator('.thread-indicator').click()
  const starter = page.locator('.thread-panel').getByTestId('thread-parent-message')
  await expect(starter).toContainText(STARTER, { timeout: 30_000 })
  await expect(starter.locator('.username')).toHaveCount(1)
  await expect(starter.locator('.username')).toHaveText('Ody Thread')
  expect(reads.embedded).toEqual([])
})
