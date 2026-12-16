// Journey: a reply in the full thread view, and in the thread panel, that AutoMod refuses.
// - The text and the reply bar come back; the resend carries the reply reference.
// - The person's own reply, delivered by Realtime after its send answer placed it, is where the
//   next gap read starts.
// - Back to the thread from the channel: the cached replies show, and the thread's topic join is
//   the one read of its replies.
//
// Realtime here is FakeRealtime: the e2e stack runs none.

import { randomUUID } from 'node:crypto'
import { test, expect, type Page, type Request } from '@playwright/test'
import {
  addMember,
  adminClient,
  composer,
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
let owner: SpecUser
let member: SpecUser
let server: SeededServer
const threadId = randomUUID()
const parentId = randomUUID()
const stamp = Date.now().toString(36)
const name = `Plans ${stamp}`
const topic = `realtime:thread-messages-${threadId}`
let target: Record<string, any>

async function reply(text: string, minutesAgo: number): Promise<Record<string, any>> {
  const { data, error } = await admin.from('messages').insert({
    channel_id: server.generalChannelId, thread_id: threadId, user_id: owner.id, content: [{ type: 'text', text }],
    created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  }).select('*').single()
  if (error || !data) throw new Error(`reply: ${error?.message}`)
  return data
}

/** Reply reads of the thread: `after` holds the cursor of a gap read, null for a page read. */
function countThreadReads(page: Page) {
  const reads: Array<string | null> = []
  page.on('request', (request: Request) => {
    const url = decodeURIComponent(request.url())
    if (!url.includes('/rest/v1/messages?') || !url.includes(`thread_id=eq.${threadId}`)) return
    const after = url.match(/created_at=gt\.([^&]+)/)
    reads.push(after ? after[1] : null)
  })
  return reads
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'trto')
  member = await createUser(admin, 'trtm')
  server = await seedServer(admin, owner, `Reply target ${owner.username}`)
  await addMember(admin, member, server.id)
  const asOwner = await userClient(owner)
  const settings = await asOwner.rpc('update_server_automod_settings', {
    p_server_id: server.id,
    p_settings: { enabled: true, exempt_bots: false },
  })
  if (settings.error) throw new Error(`automod settings: ${settings.error.message}`)
  const rule = await asOwner.rpc('upsert_server_automod_rule', {
    p_server_id: server.id,
    p_rule: { name: 'Words', rule_type: 'keyword', config: { keywords: ['forbiddenword'] }, actions: { block: true, alert: false } },
  })
  if (rule.error) throw new Error(`automod rule: ${rule.error.message}`)

  const { error: parentError } = await admin.from('messages').insert({
    id: parentId, channel_id: server.generalChannelId, user_id: owner.id, content: [{ type: 'text', text: `parent ${stamp}` }],
    created_at: new Date(Date.now() - 10 * 60_000).toISOString(),
  })
  if (parentError) throw new Error(`parent: ${parentError.message}`)
  const { error: threadError } = await admin.from('threads').insert({
    id: threadId, channel_id: server.generalChannelId, parent_message_id: parentId, name, created_by: owner.id,
  })
  if (threadError) throw new Error(`thread: ${threadError.message}`)
  target = await reply(`owner reply 1 ${stamp}`, 5)
  await reply(`owner reply 2 ${stamp}`, 4)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a refused reply keeps its reply target; the own reply starts the next gap read; a return reads once', async ({ page }) => {
  test.setTimeout(180_000)
  const fake = await FakeRealtime.attach(page)
  const reads = countThreadReads(page)
  await signIn(page, member)
  await page.goto(`/chat/${server.id}/thread/${threadId}`)
  await dismissAnnouncements(page)
  const view = page.locator('.thread-full-view')
  const list = view.locator('[data-testid="message-list"]')
  await expect(list.getByText(`owner reply 2 ${stamp}`)).toBeVisible({ timeout: 30_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)
  const replyBar = view.locator('.message-input .replyBar')
  const input = composer(page)

  await test.step('AutoMod refuses the reply: the text and the reply bar come back', async () => {
    const row = list.locator('.message-item').filter({ hasText: `owner reply 1 ${stamp}` })
    await row.hover()
    await row.getByRole('button', { name: /reply/i }).first().click()
    await expect(replyBar).toHaveCount(1)
    await input.click()
    await input.pressSequentially(`please forbiddenword ${stamp}`, { delay: 10 })
    await page.keyboard.press('Enter')
    await expect(input).toHaveText(`please forbiddenword ${stamp}`, { timeout: 15_000 })
    await expect(replyBar).toHaveCount(1)
    await expect(list.getByText(`please forbiddenword ${stamp}`)).toHaveCount(0)
  })

  let own: Record<string, any> = {}
  await test.step('the resend carries the reply reference', async () => {
    await input.click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await input.pressSequentially(`fixed answer ${stamp}`, { delay: 10 })
    await page.keyboard.press('Enter')
    const sent = list.locator('.message-item').filter({ hasText: `fixed answer ${stamp}` })
    await expect(sent).toHaveCount(1, { timeout: 15_000 })
    await expect(sent).not.toHaveAttribute('data-message-id', /^temp-/, { timeout: 15_000 })
    await expect(sent.locator('.reply-preview')).toContainText(`owner reply 1 ${stamp}`)
    await expect(replyBar).toHaveCount(0)
    const { data, error } = await admin.from('messages').select('*').eq('thread_id', threadId).eq('user_id', member.id)
    if (error) throw new Error(`own replies: ${error.message}`)
    const answer = data!.filter((m) => (m.content as any[])?.[0]?.text === `fixed answer ${stamp}`)
    expect(answer.map((m) => m.reply_to)).toEqual([target.id])
    own = answer[0]
  })

  await test.step('the own reply delivered by Realtime starts the next gap read', async () => {
    fake.broadcast(topic, 'message_event', { op: 'INSERT', new: own })
    await expect(list.locator('.message-item').filter({ hasText: `fixed answer ${stamp}` })).toHaveCount(1)
    reads.length = 0
    const joinsBefore = fake.joinsOf(topic).length
    fake.closeChannel(topic)
    await expect.poll(() => fake.joinsOf(topic).length, { timeout: 30_000 }).toBeGreaterThan(joinsBefore)
    await expect.poll(() => reads.length, { timeout: 15_000 }).toBe(1)
    expect(reads[0]).not.toBeNull()
    expect(Date.parse(reads[0]!)).toBe(Date.parse(own.created_at))
  })

  await test.step('back from the channel, the cached replies refresh once, on the join', async () => {
    await view.locator('.back-btn').click()
    await expect(page).toHaveURL(new RegExp(`/chat/${server.id}/${server.generalChannelId}`), { timeout: 15_000 })
    await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(false)
    reads.length = 0
    const joinsBefore = fake.joinsOf(topic).length
    await page.goBack()
    await expect(list.getByText(`fixed answer ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
    await expect.poll(() => fake.joinsOf(topic).length, { timeout: 15_000 }).toBe(joinsBefore + 1)
    await expect.poll(() => reads.length, { timeout: 15_000 }).toBe(1)
    await page.waitForTimeout(2_000)
    expect(reads).toEqual([null])
  })
})

test('a refused reply in the thread panel keeps its reply target, and the resend carries it', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  await page.locator('.chat-header .threads-btn').click()
  const modal = page.locator('.threads-modal')
  await expect(modal).toBeVisible({ timeout: 15_000 })
  await modal.locator('.thread-item').filter({ has: page.locator('.thread-name', { hasText: name }) }).click()
  const panel = page.locator('.thread-panel')
  await expect(panel.locator('.thread-info h3')).toHaveText(name, { timeout: 15_000 })
  const list = panel.locator('[data-testid="message-list"]')
  await expect(list.getByText(`owner reply 1 ${stamp}`)).toBeVisible({ timeout: 15_000 })
  const replyBar = panel.locator('.message-input .replyBar')
  const input = panel.locator('[data-testid="message-input"] .rich-text-editor')

  // By id: the reply of the test before quotes the same text.
  const row = list.locator(`.message-item[data-message-id="${target.id}"]`)
  await row.hover()
  await row.getByRole('button', { name: /reply/i }).first().click()
  await expect(replyBar).toHaveCount(1)
  await input.click()
  await input.pressSequentially(`panel forbiddenword ${stamp}`, { delay: 10 })
  await page.keyboard.press('Enter')
  await expect(input).toHaveText(`panel forbiddenword ${stamp}`, { timeout: 15_000 })
  await expect(replyBar).toHaveCount(1)
  await expect(list.getByText(`panel forbiddenword ${stamp}`)).toHaveCount(0)

  await input.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await input.pressSequentially(`panel answer ${stamp}`, { delay: 10 })
  await page.keyboard.press('Enter')
  const sent = list.locator('.message-item').filter({ hasText: `panel answer ${stamp}` })
  await expect(sent).toHaveCount(1, { timeout: 15_000 })
  await expect(sent).not.toHaveAttribute('data-message-id', /^temp-/, { timeout: 15_000 })
  await expect(sent.locator('.reply-preview')).toContainText(`owner reply 1 ${stamp}`)
  await expect(replyBar).toHaveCount(0)
  const { data, error } = await admin.from('messages').select('content, reply_to').eq('thread_id', threadId).eq('user_id', member.id)
  if (error) throw new Error(`own replies: ${error.message}`)
  const answer = data!.filter((m) => (m.content as any[])?.[0]?.text === `panel answer ${stamp}`)
  expect(answer.map((m) => m.reply_to)).toEqual([target.id])
})
