// Journey: a channel or a conversation reopened from its cache, a minute after it was left. Edits,
// deletes and reactions made while it was not open reached no transport; the join of the reopened
// list re-reads the messages on screen. The edit shows, the deleted message is gone, and the new
// reaction has its chip, without a reload.
//
// Realtime here is FakeRealtime: the e2e stack runs none.

import { test, expect, type Page } from '@playwright/test'
import {
  addChannel,
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
  messageList,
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
let alpha = ''
let beta = ''
let withOwner = ''
let elsewhere = ''
const stamp = Date.now().toString(36)
const posted: Record<string, string> = {}

const row = (page: Page, channelId: string) =>
  page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${channelId}"] .channel-item`)
const conversationRow = (page: Page, conversationId: string) =>
  page.locator(`[data-testid="dm-conversation-item"][data-conversation-id="${conversationId}"]`)
const messageRow = (page: Page, text: string) => messageList(page).locator('.message-item').filter({ hasText: text })

async function post(target: { channel_id?: string; conversation_id?: string }, text: string): Promise<void> {
  const { data, error } = await admin.from('messages')
    .insert({ ...target, user_id: owner.id, content: [{ type: 'text', text }] })
    .select('id').single()
  if (error || !data) throw new Error(`message: ${error?.message}`)
  posted[text] = data.id
}

async function conversation(): Promise<string> {
  const { data, error } = await admin.from('conversations').insert({ type: 'direct', created_by: member.id }).select('id').single()
  if (error || !data) throw new Error(`conversation: ${error?.message}`)
  const { error: partError } = await admin.from('conversation_participants').insert([
    { conversation_id: data.id, user_id: member.id },
    { conversation_id: data.id, user_id: owner.id },
  ])
  if (partError) throw new Error(`participants: ${partError.message}`)
  return data.id
}

/** While the list is away: an edit, a delete and a reaction, each a write its topic would carry. */
async function changeWhileAway(prefix: string): Promise<void> {
  const { error: editError } = await admin.from('messages')
    .update({ content: [{ type: 'text', text: `${prefix} edited ${stamp}` }], updated_at: new Date().toISOString() })
    .eq('id', posted[`${prefix} edit me ${stamp}`])
  if (editError) throw new Error(`edit: ${editError.message}`)
  const { error: deleteError } = await admin.from('messages').update({ is_deleted: true }).eq('id', posted[`${prefix} delete me ${stamp}`])
  if (deleteError) throw new Error(`delete: ${deleteError.message}`)
  const { error: reactionError } = await admin.from('reactions')
    .insert({ message_id: posted[`${prefix} keep ${stamp}`], user_id: owner.id, custom_emoji_content: '🎉' })
  if (reactionError) throw new Error(`reaction: ${reactionError.message}`)
}

async function expectChangesShown(page: Page, prefix: string): Promise<void> {
  await expect(messageRow(page, `${prefix} edited ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect(messageRow(page, `${prefix} edit me ${stamp}`)).toHaveCount(0)
  await expect(messageRow(page, `${prefix} delete me ${stamp}`)).toHaveCount(0)
  await expect(messageRow(page, `${prefix} keep ${stamp}`).getByTestId('message-reactions').locator('.reaction')).toHaveCount(1, { timeout: 15_000 })
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'creo')
  member = await createUser(admin, 'crem')
  server = await seedServer(admin, owner, `Return edits ${owner.username}`)
  await addMember(admin, member, server.id)
  alpha = await addChannel(admin, server, 'alpha')
  beta = await addChannel(admin, server, 'beta')
  for (const text of ['keep', 'edit me', 'delete me']) await post({ channel_id: alpha }, `channel ${text} ${stamp}`)
  await post({ channel_id: beta }, `beta ${stamp}`)
  withOwner = await conversation()
  for (const text of ['keep', 'edit me', 'delete me']) await post({ conversation_id: withOwner }, `dm ${text} ${stamp}`)
  elsewhere = await conversation()
  await post({ conversation_id: elsewhere }, `elsewhere ${stamp}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a channel reopened from its cache shows the edit, the delete and the reaction made while away', async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:channel-messages-${alpha}`
  await signIn(page, member)
  await openChannel(page, server.id, alpha)
  await expect(messageRow(page, `channel edit me ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)

  await row(page, beta).click()
  await expect(messageRow(page, `beta ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(false)
  await changeWhileAway('channel')

  const pageReads: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/rest/v1/rpc/get_message_page') && (request.postData() ?? '').includes(alpha)) pageReads.push(request.url())
  })
  await row(page, alpha).click()
  await expectChangesShown(page, 'channel')
  await expect(messageRow(page, `channel keep ${stamp}`)).toHaveCount(1)
  expect(pageReads).toHaveLength(0)
})

test('a conversation reopened from its cache shows the edit, the delete and the reaction made while away', async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:dm-conversation-${withOwner}`
  await signIn(page, member)
  await loadApp(page, `/dm/${withOwner}`, messageList(page))
  await dismissAnnouncements(page)
  await expect(messageRow(page, `dm edit me ${stamp}`)).toHaveCount(1, { timeout: 30_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)

  await conversationRow(page, elsewhere).click()
  await expect(messageRow(page, `elsewhere ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(false)
  await changeWhileAway('dm')

  await conversationRow(page, withOwner).click()
  await expectChangesShown(page, 'dm')
  await expect(messageRow(page, `dm keep ${stamp}`)).toHaveCount(1)
})
