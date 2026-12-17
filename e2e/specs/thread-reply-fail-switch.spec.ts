// Journey: the side panel moves to another thread while a reply of the first one is out.
// - A reply that fails in the thread still shown comes back to its composer.
// - A reply that fails after the switch leaves the shown thread's composer empty; its text waits in
//   its own thread's draft and is in the composer when that thread is opened again.
// - A GIF answered after the switch shows in its own thread, once, and not in the one shown.
// A reply that fails after its full view is left waits in the thread's draft too. A reply typed in
// another thread while a new one is being created lands in that other thread.

import { test, expect, type Locator, type Page, type Route } from '@playwright/test'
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

const admin = adminClient()
const marker = Date.now().toString(36).slice(-6)
const THREAD_A = `Failing ${marker}`
const THREAD_B = `Elsewhere ${marker}`
let owner: SpecUser
let server: SeededServer
let threadA = ''
let threadB = ''

const panel = (page: Page) => page.locator('.thread-panel')
const editorIn = (scope: Locator) => scope.locator('[data-testid="message-input"] .rich-text-editor')
const textIn = async (scope: Locator) => (await editorIn(scope).innerText()).replace(/ /g, ' ').trim()
const starterRow = (page: Page, name: string) =>
  page.locator('[data-testid="message-list"]').getByRole('article').filter({ hasText: `starter of ${name}` }).first()

async function startThread(name: string): Promise<string> {
  const { data: starter, error } = await admin.from('messages')
    .insert({ channel_id: server.generalChannelId, user_id: owner.id, content: [{ type: 'text', text: `starter of ${name}` }] })
    .select('id').single()
  if (error || !starter) throw new Error(`starter: ${error?.message}`)
  const made = await (await userClient(owner)).rpc('create_thread', { p_message_id: starter.id, p_name: name })
  if (made.error) throw new Error(`thread: ${made.error.message}`)
  const id = made.data as string
  const posted = await admin.from('messages').insert({
    channel_id: server.generalChannelId, thread_id: id, user_id: owner.id, content: [{ type: 'text', text: `first in ${name}` }],
  })
  if (posted.error) throw new Error(posted.error.message)
  return id
}

async function openPanel(page: Page, name: string) {
  const row = starterRow(page, name)
  await expect(row).toBeVisible({ timeout: 30_000 })
  await row.locator('.thread-indicator').click()
  await expect(panel(page).locator('.thread-info h3')).toHaveText(name, { timeout: 15_000 })
  await expect(panel(page).locator('[data-testid="message-list"]').getByText(`first in ${name}`)).toHaveCount(1, { timeout: 30_000 })
}

async function closePanel(page: Page) {
  await panel(page).locator('.back-btn').click()
  await expect(panel(page)).toBeHidden({ timeout: 15_000 })
}

/**
 * Holds the next reply insert into thread A. `fail` answers it with a server error; `pass` stores
 * it and answers with the stored row.
 */
async function holdNextReply(page: Page): Promise<{ sent: Promise<void>; fail: () => void; pass: () => void }> {
  let markSent!: () => void
  const sent = new Promise<void>((resolve) => { markSent = resolve })
  let release!: (stored: boolean) => void
  const held = new Promise<boolean>((resolve) => { release = resolve })
  let taken = false
  await page.route('**/rest/v1/messages*', async (route: Route) => {
    const request = route.request()
    if (taken || request.method() !== 'POST' || !(request.postData() ?? '').includes(threadA)) return route.fallback()
    taken = true
    markSent()
    if (await held) return route.fulfill({ response: await route.fetch() })
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: 'reply refused' }) })
  })
  return { sent, fail: () => release(false), pass: () => release(true) }
}

const GIF_URL = 'https://media.e2e.test/thread-switch.gif'
// A 1x1 GIF.
const GIF = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64')

async function stubGifs(page: Page) {
  const item = { kind: 'gif', id: 'switch-gif', title: 'switch', media_formats: {
    gif: { url: GIF_URL }, gifpreview: { url: GIF_URL }, mp4: { url: GIF_URL }, webm: { url: GIF_URL },
  } }
  await page.route('**/api/federation/gifs/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [item], page: 1, hasNext: false }) }))
  await page.route('https://media.e2e.test/**', (route) => route.fulfill({ status: 200, contentType: 'image/gif', body: GIF }))
}

async function typeAndSend(page: Page, text: string) {
  await editorIn(panel(page)).click()
  await editorIn(panel(page)).pressSequentially(text, { delay: 10 })
  await page.keyboard.press('Enter')
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'trfs')
  server = await seedServer(admin, owner, `Reply switch ${marker}`)
  threadA = await startThread(THREAD_A)
  threadB = await startThread(THREAD_B)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  if (owner) await deleteUser(admin, owner)
})

test('a reply or a GIF answered after a switch stays with the thread it was sent in', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)

  await test.step('a reply failing in the thread still shown comes back to its composer', async () => {
    await openPanel(page, THREAD_A)
    const refusal = await holdNextReply(page)
    await typeAndSend(page, `kept ${marker}`)
    await refusal.sent
    refusal.fail()
    await expect.poll(() => textIn(panel(page)), { timeout: 15_000 }).toBe(`kept ${marker}`)
    await editorIn(panel(page)).click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.press('Backspace')
    await expect.poll(() => textIn(panel(page))).toBe('')
  })

  await test.step('a reply failing after the switch waits in its own thread\'s draft', async () => {
    const refusal = await holdNextReply(page)
    await typeAndSend(page, `waits in its draft ${marker}`)
    await refusal.sent
    await closePanel(page)
    await openPanel(page, THREAD_B)
    refusal.fail()
    await page.waitForTimeout(2_000)
    await expect.poll(() => textIn(panel(page))).toBe('')
    await expect(panel(page).locator('[data-testid="message-list"]').getByText(`waits in its draft ${marker}`)).toHaveCount(0)

    await closePanel(page)
    await openPanel(page, THREAD_A)
    await expect.poll(() => textIn(panel(page)), { timeout: 15_000 }).toBe(`waits in its draft ${marker}`)
    await editorIn(panel(page)).click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.press('Backspace')
    await expect.poll(() => textIn(panel(page))).toBe('')
  })

  await test.step('a GIF answered after the switch shows in its own thread only', async () => {
    await stubGifs(page)
    const insert = await holdNextReply(page)
    await panel(page).locator('[data-testid="message-input"]').getByTestId('composer-gif').click()
    await page.getByTestId('media-picker').locator('.gif-item').first().click()
    await insert.sent
    await closePanel(page)
    await openPanel(page, THREAD_B)
    insert.pass()
    await page.waitForTimeout(2_000)
    const list = panel(page).locator('[data-testid="message-list"]')
    await expect(list.locator('.message-item')).toHaveCount(1)
    await expect(list.locator(`img[src*="thread-switch"]`)).toHaveCount(0)

    await closePanel(page)
    await openPanel(page, THREAD_A)
    await expect(list.locator('.message-item')).toHaveCount(2, { timeout: 15_000 })
    await expect(list.locator(`img[src*="thread-switch"]`)).toHaveCount(1)
  })
})

test('a reply that fails after its full view is left is in the composer at the next open', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, owner)
  await page.goto(`/chat/${server.id}/thread/${threadA}`)
  await dismissAnnouncements(page)
  const view = page.locator('.thread-full-view')
  await expect(view.locator('[data-testid="message-list"]').getByText(`first in ${THREAD_A}`)).toHaveCount(1, { timeout: 30_000 })
  const refusal = await holdNextReply(page)
  await editorIn(view).click()
  await editorIn(view).pressSequentially(`left before ${marker}`, { delay: 10 })
  await page.keyboard.press('Enter')
  await refusal.sent
  await view.locator('.back-btn').click()
  await expect(view).toHaveCount(0, { timeout: 15_000 })
  refusal.fail()
  await expect(page.locator('.Vue-Toastification__toast')).toHaveCount(1, { timeout: 15_000 })

  await openPanel(page, THREAD_A)
  await expect.poll(() => textIn(panel(page)), { timeout: 15_000 }).toBe(`left before ${marker}`)
  await editorIn(panel(page)).click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Backspace')
})

test('a reply typed in another thread while a new one is created lands in that other thread', async ({ page }) => {
  test.setTimeout(120_000)
  const starter = `new starter ${marker}`
  const { error } = await admin.from('messages')
    .insert({ channel_id: server.generalChannelId, user_id: owner.id, content: [{ type: 'text', text: starter }] })
  if (error) throw new Error(`starter: ${error.message}`)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)

  let create!: () => void
  const held = new Promise<void>((resolve) => { create = resolve })
  await page.route('**/rest/v1/rpc/create_thread', async (route: Route) => {
    await held
    await route.continue()
  })
  const row = page.locator('[data-testid="message-list"]').getByRole('article').filter({ hasText: starter }).first()
  // The list settling under the pointer drops the hovered row's buttons.
  await expect(async () => {
    await page.mouse.move(0, 0)
    await row.hover({ timeout: 2_000 })
    await row.getByRole('button', { name: 'Create thread', exact: true }).click({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
  await expect(panel(page).locator('.draft-hint')).toBeVisible({ timeout: 15_000 })
  await typeAndSend(page, `first reply ${marker}`)
  await expect(panel(page).locator('.draft-hint')).toHaveCount(0, { timeout: 15_000 })

  await closePanel(page)
  await openPanel(page, THREAD_B)
  await typeAndSend(page, `for the other ${marker}`)
  const threadOf = async (text: string) => {
    const { data } = await admin.from('messages').select('thread_id, content').eq('channel_id', server.generalChannelId).not('thread_id', 'is', null)
    return (data ?? []).filter((m) => (m.content as any[])?.[0]?.text === text).map((m) => m.thread_id)
  }
  await expect.poll(() => threadOf(`for the other ${marker}`), { timeout: 15_000 }).toEqual([threadB])
  create()
  await expect.poll(async () => (await threadOf(`first reply ${marker}`)).length, { timeout: 15_000 }).toBe(1)
  expect((await threadOf(`first reply ${marker}`))[0]).not.toBe(threadB)
  await expect(panel(page).locator('[data-testid="message-list"]').getByText(`first reply ${marker}`)).toHaveCount(0)
})
