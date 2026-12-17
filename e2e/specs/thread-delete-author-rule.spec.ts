// Journey: who deletes a thread (threads_delete_authorized, 20261203100001). Its author deletes it
// while it is unlocked and every message in it is the author's; MANAGE_THREADS and the server's
// owner delete any thread.
//   - the author of a thread holding another member's reply sees no Delete in the full thread view;
//   - a reply that reached the server but not the author's view: the author's delete is refused,
//     the author is told why, and the thread stays on screen;
//   - a locked thread offers its author no Delete;
//   - the author deletes a thread of their own messages;
//   - the server's owner deletes the thread holding the other member's reply.

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let shared = ''

const REFUSAL = 'Only a moderator can delete this thread: it is locked, or someone else has replied in it.'
const text = (value: string) => [{ type: 'text', text: value }]
const fullView = (page: Page) => page.locator('.thread-full-view')
const shown = (page: Page, value: string) => fullView(page).locator('.message-item').filter({ hasText: value })
const refusals = (page: Page) => page.locator('.Vue-Toastification__toast--error').filter({ hasText: REFUSAL })
const deleteItem = (page: Page) => fullView(page).locator('.options-dropdown .option-item').filter({ hasText: 'Delete thread' })

/** A standalone thread by `author` holding `messages`, each [writer, text]. */
async function thread(author: SpecUser, name: string, messages: Array<[SpecUser, string]>): Promise<string> {
  const asAuthor = await userClient(author)
  const { data: id, error } = await asAuthor.rpc('create_channel_thread', {
    p_channel_id: server.generalChannelId, p_name: name, p_auto_archive_duration: 1440,
  })
  if (error || !id) throw new Error(`thread ${name}: ${error?.message}`)
  for (const [writer, value] of messages) {
    const sent = await (await userClient(writer)).from('messages').insert({
      channel_id: server.generalChannelId, thread_id: id, user_id: writer.id, content: text(value),
    })
    if (sent.error) throw new Error(`message in ${name}: ${sent.error.message}`)
  }
  return id as string
}

async function openThread(page: Page, user: SpecUser, id: string, first: string) {
  await signIn(page, user)
  await page.goto(`/chat/${server.id}/thread/${id}`)
  await dismissAnnouncements(page)
  await expect(shown(page, first)).toHaveCount(1, { timeout: 30_000 })
  await fullView(page).locator('.options-btn').click()
}

async function confirmDelete(page: Page) {
  await deleteItem(page).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(confirm).toBeHidden()
}

async function threadRows(id: string): Promise<number> {
  const { count, error } = await admin.from('threads').select('id', { count: 'exact', head: true }).eq('id', id)
  if (error) throw new Error(`threads: ${error.message}`)
  return count ?? -1
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'tdao')
  member = await createUser(admin, 'tdam')
  server = await seedServer(admin, owner, `Thread delete rule ${owner.username}`)
  await addMember(admin, member, server.id)
})

test.afterAll(async () => {
  if (server) await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

test('the author of a thread holding another member\'s reply is offered no Delete', async ({ page }) => {
  test.setTimeout(120_000)
  shared = await thread(member, 'Shared thread', [[member, 'the author opens the topic'], [owner, 'the owner answers']])
  await openThread(page, member, shared, 'the author opens the topic')

  await expect(shown(page, 'the owner answers')).toHaveCount(1)
  await expect(fullView(page).locator('.options-dropdown .option-item').filter({ hasText: 'Mute thread' })).toHaveCount(1)
  await expect(deleteItem(page)).toHaveCount(0)
})

test('a delete sent before another member\'s reply reached the view is refused and says why', async ({ page }) => {
  test.setTimeout(120_000)
  const late = await thread(member, 'Late reply thread', [[member, 'asked alone']])
  await openThread(page, member, late, 'asked alone')
  // The stack runs no Realtime server: the reply reaches the database, not this view.
  const answered = await (await userClient(owner)).from('messages').insert({
    channel_id: server.generalChannelId, thread_id: late, user_id: owner.id, content: text('answered meanwhile'),
  })
  if (answered.error) throw new Error(`reply: ${answered.error.message}`)

  await confirmDelete(page)

  await expect(refusals(page)).toHaveCount(1, { timeout: 15_000 })
  expect(await threadRows(late)).toBe(1)
  await expect(shown(page, 'asked alone')).toHaveCount(1)
  expect(new URL(page.url()).pathname).toBe(`/chat/${server.id}/thread/${late}`)
})

test('a locked thread offers its author no Delete', async ({ page }) => {
  test.setTimeout(120_000)
  const locked = await thread(member, 'Locked thread', [[member, 'said before the lock']])
  const lock = await admin.from('threads').update({ locked: true }).eq('id', locked)
  if (lock.error) throw new Error(`lock: ${lock.error.message}`)
  await openThread(page, member, locked, 'said before the lock')

  await expect(fullView(page).locator('.options-dropdown .option-item').filter({ hasText: 'Mute thread' })).toHaveCount(1)
  await expect(deleteItem(page)).toHaveCount(0)
})

test('the author deletes a thread of their own messages', async ({ page }) => {
  test.setTimeout(120_000)
  const own = await thread(member, 'Own thread', [[member, 'only mine here'], [member, 'still mine']])
  await openThread(page, member, own, 'only mine here')

  await confirmDelete(page)

  await expect.poll(() => threadRows(own), { timeout: 15_000 }).toBe(0)
  await expect(refusals(page)).toHaveCount(0)
})

test('the server\'s owner deletes the thread holding the other member\'s reply', async ({ page }) => {
  test.setTimeout(120_000)
  await openThread(page, owner, shared, 'the author opens the topic')

  await confirmDelete(page)

  await expect.poll(() => threadRows(shared), { timeout: 15_000 }).toBe(0)
  await expect(refusals(page)).toHaveCount(0)
  const { count } = await admin.from('messages').select('id', { count: 'exact', head: true }).eq('thread_id', shared)
  expect(count).toBe(0)
})
