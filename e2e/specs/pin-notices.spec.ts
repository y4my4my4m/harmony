// Journey: pins of a direct message open from its header, on a phone from the header's menu, and
// a pin posts a notice linking the message and the list, in conversations and channels. A thread
// message's notice is in the channel and opens the thread.
//
// The stack runs no realtime service: a notice is read after a reload.

import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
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
let friend: SpecUser
let server: SeededServer

test.beforeAll(async () => {
  owner = await createUser(admin, 'pna')
  friend = await createUser(admin, 'pnb')
  server = await seedServer(admin, owner, `Notices ${owner.username}`)
})

test.afterAll(async () => {
  await deleteUser(admin, owner)
  await deleteUser(admin, friend)
})

async function seedConversation(texts: string[]): Promise<{ id: string; messageIds: string[] }> {
  const { data, error } = await admin.from('conversations').insert({ type: 'direct', created_by: owner.id }).select('id').single()
  if (error || !data) throw new Error(`conversation: ${error?.message}`)
  const { error: joinError } = await admin.from('conversation_participants')
    .insert([owner, friend].map((user) => ({ conversation_id: data.id, user_id: user.id })))
  if (joinError) throw new Error(`participants: ${joinError.message}`)
  const { data: messages, error: messageError } = await admin.from('messages').insert(texts.map((text, i) => ({
    conversation_id: data.id, user_id: friend.id, content: [{ type: 'text', text }],
    created_at: new Date(Date.now() - (texts.length - i) * 60_000).toISOString(),
  }))).select('id')
  if (messageError || !messages) throw new Error(`messages: ${messageError?.message}`)
  return { id: data.id, messageIds: messages.map((m) => m.id) }
}

async function pinAs(user: SpecUser, messageId: string): Promise<void> {
  const { data, error } = await (await userClient(user)).rpc('pin_message', { p_message_id: messageId })
  if (error || data !== true) throw new Error(`pin: ${error?.message ?? data}`)
}

const openConversation = async (page: Page, id: string) => {
  await loadApp(page, `/dm/${id}`, messageList(page))
  await dismissAnnouncements(page)
}
const pinsButton = (page: Page) => page.locator('.dm-header').getByTestId('pinned-messages-button')
const pinsDialog = (page: Page) => page.getByRole('dialog', { name: 'Pinned messages' })
const notice = (page: Page) => messageList(page).locator('[data-system-type="message_pinned"]')

test('a direct message is pinned, listed from the header, and announced in the chat', async ({ page }) => {
  test.setTimeout(180_000)
  const conversation = await seedConversation(['the door code is 4711', 'see you there'])
  await signIn(page, owner)
  await openConversation(page, conversation.id)
  const row = messageList(page).locator('.message-item').filter({ hasText: 'the door code is 4711' })
  await expect(row).toBeVisible({ timeout: 30000 })
  await expect(pinsButton(page)).toHaveAccessibleName('Pinned messages')

  await test.step('pin from the message menu', async () => {
    await row.click({ button: 'right' })
    await page.getByRole('menu', { name: 'Message options' }).getByRole('menuitem', { name: 'Pin message' }).click()
    await expect(pinsButton(page)).toHaveAccessibleName('1 pinned message', { timeout: 15000 })
  })

  await test.step('the list names who pinned it and jumps to it', async () => {
    await pinsButton(page).click()
    const item = pinsDialog(page).locator('.pinned-message-item')
    await expect(item).toHaveCount(1)
    await expect(item).toContainText('the door code is 4711')
    await expect(item.locator('.pinned-by')).toContainText(owner.username)
    await item.locator('.jump-btn').click()
    await expect(pinsDialog(page)).toHaveCount(0)
    await expect(row).toBeInViewport()
  })

  await test.step('the notice links the message and the list', async () => {
    await openConversation(page, conversation.id)
    await expect(notice(page)).toHaveCount(1, { timeout: 30000 })
    await expect(notice(page)).toContainText('pinned a message. See all pinned messages.')
    await notice(page).getByRole('button', { name: 'a message', exact: true }).click()
    await expect(row).toBeInViewport()
    await notice(page).getByRole('button', { name: 'pinned messages', exact: true }).click()
    await expect(pinsDialog(page).locator('.pinned-message-item')).toHaveCount(1)
  })

  await test.step('unpinned from the list, the notice stays', async () => {
    await pinsDialog(page).locator('.unpin-btn').click()
    await expect(pinsDialog(page).locator('.pinned-message-item')).toHaveCount(0, { timeout: 15000 })
    await page.keyboard.press('Escape')
    await expect(pinsButton(page)).toHaveAccessibleName('Pinned messages')
    await openConversation(page, conversation.id)
    await expect(notice(page)).toHaveCount(1, { timeout: 30000 })
  })
})

test('the other member sees the notice, with nothing unread and no notification', async ({ page }) => {
  test.setTimeout(120_000)
  const conversation = await seedConversation(['bring the tickets'])
  await pinAs(owner, conversation.messageIds[0])
  const { data: rows } = await admin.from('messages').select('id').eq('conversation_id', conversation.id).eq('is_system', true)
  expect(rows).toHaveLength(1)
  const { count } = await admin.from('notifications').select('id', { count: 'exact', head: true }).eq('data->>message_id', rows![0].id)
  expect(count).toBe(0)

  await signIn(page, friend)
  await openConversation(page, conversation.id)
  await expect(notice(page)).toContainText(owner.username, { timeout: 30000 })
  await expect(pinsButton(page)).toHaveAccessibleName('1 pinned message')
})

test('on a phone the list opens from the header menu', async ({ page }) => {
  test.setTimeout(120_000)
  const conversation = await seedConversation(['platform nine'])
  await pinAs(friend, conversation.messageIds[0])
  await page.setViewportSize({ width: 390, height: 844 })
  await signIn(page, owner)
  await openConversation(page, conversation.id)
  await expect(pinsButton(page)).toBeHidden()
  await page.getByTestId('dm-more').click({ timeout: 30000 })
  const entry = page.getByTestId('dm-menu-pinned')
  await expect(entry).toContainText('Pinned messages (1)')
  await entry.click()
  await expect(pinsDialog(page).locator('.pinned-message-item')).toContainText('platform nine')
})

test('a thread message pinned in a channel is announced there and opens in its thread', async ({ page }) => {
  test.setTimeout(150_000)
  const insert = async (table: string, row: Record<string, unknown>) => {
    const { data, error } = await admin.from(table).insert(row).select('id').single()
    if (error || !data) throw new Error(`${table}: ${error?.message}`)
    return data.id as string
  }
  const text = (value: string) => [{ type: 'text', text: value }]
  const parent = await insert('messages', { channel_id: server.generalChannelId, user_id: owner.id, content: text('launch plan') })
  const thread = await insert('threads', { channel_id: server.generalChannelId, parent_message_id: parent, name: 'Launch', created_by: owner.id })
  const reply = await insert('messages', { channel_id: server.generalChannelId, thread_id: thread, user_id: owner.id, content: text('go at dawn') })
  await pinAs(owner, reply)
  // The thread view takes messageId out of the URL once it has landed.
  const inThread = async () => {
    await expect(page).toHaveURL(new RegExp(`/thread/${thread}`), { timeout: 15000 })
    await expect(page.locator(`[data-message-id="${reply}"]`)).toBeInViewport({ timeout: 30000 })
  }

  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(notice(page)).toContainText('pinned a message', { timeout: 30000 })

  await page.locator('.chat-header').getByTestId('pinned-messages-button').click()
  await expect(pinsDialog(page).locator('.pinned-by')).toContainText(owner.username)
  await pinsDialog(page).locator('.jump-btn').click()
  await inThread()

  await openChannel(page, server.id, server.generalChannelId)
  await notice(page).getByRole('button', { name: 'a message', exact: true }).click()
  await inThread()
})
