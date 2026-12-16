// Journey: a thread's author without Manage Threads edits it from the sidebar (ThreadEditModal).
//   - the dialog offers no Lock (MANAGE_THREADS only, guard_thread_client_write) and a rename
//     saves;
//   - a save the server refuses (a moderator locked the thread meanwhile) shows one error toast and
//     keeps the dialog open with the edit;
//   - the server's owner is offered Lock;
//   - in the thread's and the channel's name field the Enter that commits an input method's
//     conversion saves nothing (Chromium: isComposing; WebKit: keyCode 229 right after
//     compositionend), the channel name being composed is not rewritten, and a plain Enter saves.

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  channelRow,
  createUser,
  deleteUser,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

// The owner's test opens the thread the author's test renamed: one worker, in file order.
test.describe.configure({ mode: 'serial' })

const admin = adminClient()
const RUN = Date.now().toString(36).slice(-6)
let owner: SpecUser
let author: SpecUser
let server: SeededServer
let threadId = ''

const sidebarThread = (page: Page, name: string) => page.locator('.channel-thread-item').filter({ hasText: name })
const editDialog = (page: Page) => page.locator('.modal-container').filter({ has: page.getByTestId('thread-edit-name') })
const errorToasts = (page: Page) => page.locator('.Vue-Toastification__toast').filter({ hasText: 'Could not save the thread' })

async function openEdit(page: Page, name: string): Promise<void> {
  await sidebarThread(page, name).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Edit thread' }).click()
  await expect(editDialog(page)).toHaveCount(1, { timeout: 15000 })
}

/** compositionstart, the text as an input method types it, and the committing keydown Enter. */
async function composeAndCommit(page: Page, selector: string, text: string, engine: 'chromium' | 'webkit'): Promise<void> {
  await page.locator(selector).evaluate((field, args) => {
    const input = field as HTMLInputElement
    input.focus()
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    input.value = args.text
    input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: args.text }))
    if (args.engine === 'chromium') {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: args.text }))
    } else {
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: args.text }))
      const enter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })
      Object.defineProperty(enter, 'keyCode', { value: 229 })
      input.dispatchEvent(enter)
    }
  }, { text, engine })
}

const storedThread = async () =>
  (await admin.from('threads').select('name, locked').eq('id', threadId).single()).data

test.beforeAll(async () => {
  owner = await createUser(admin, 'teao')
  author = await createUser(admin, 'teaa')
  server = await seedServer(admin, owner, `Thread edit ${RUN}`)
  await addMember(admin, author, server.id)
  const client = await userClient(author)
  const { data, error } = await client.rpc('create_channel_thread', {
    p_channel_id: server.generalChannelId, p_name: `Asked ${RUN}`, p_auto_archive_duration: 10080,
  })
  if (error || !data) throw new Error(`thread: ${error?.message}`)
  threadId = data as string
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, author)
})

test('the author renames without a Lock; a refused save says so and keeps the edit', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, author)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(sidebarThread(page, `Asked ${RUN}`)).toHaveCount(1, { timeout: 30000 })

  await test.step('no Lock is offered; a rename saves', async () => {
    await openEdit(page, `Asked ${RUN}`)
    await expect(editDialog(page).getByTestId('thread-edit-lock')).toHaveCount(0)
    await expect(editDialog(page).getByTestId('thread-edit-archive')).toHaveCount(1)
    await editDialog(page).getByTestId('thread-edit-name').fill(`Renamed ${RUN}`)
    const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/rest/v1/threads'))
    await editDialog(page).getByTestId('thread-edit-save').click()
    const response = await saved
    expect(response.ok()).toBe(true)
    expect(JSON.parse(response.request().postData() ?? '{}')).toEqual({ name: `Renamed ${RUN}` })
    await expect(editDialog(page)).toHaveCount(0, { timeout: 15000 })
    expect(await storedThread()).toEqual({ name: `Renamed ${RUN}`, locked: false })
    await expect(errorToasts(page)).toHaveCount(0)
  })

  await test.step('a save refused after a moderator locked the thread shows one error and keeps the edit', async () => {
    await expect(sidebarThread(page, `Renamed ${RUN}`)).toHaveCount(1, { timeout: 15000 })
    await openEdit(page, `Renamed ${RUN}`)
    const ownerClient = await userClient(owner)
    const locked = await ownerClient.from('threads').update({ locked: true }).eq('id', threadId).select('locked').single()
    expect(locked.data?.locked).toBe(true)

    await editDialog(page).getByTestId('thread-edit-name').fill(`Late ${RUN}`)
    const refused = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/rest/v1/threads'))
    await editDialog(page).getByTestId('thread-edit-save').click()
    expect((await refused).ok()).toBe(false)
    await expect(errorToasts(page)).toHaveCount(1, { timeout: 15000 })
    await expect(editDialog(page)).toHaveCount(1)
    await expect(editDialog(page).getByTestId('thread-edit-name')).toHaveValue(`Late ${RUN}`)
    expect(await storedThread()).toEqual({ name: `Renamed ${RUN}`, locked: true })
  })
})

test('the server\'s owner is offered Lock', async ({ page }) => {
  test.setTimeout(120_000)
  await admin.from('threads').update({ locked: false }).eq('id', threadId)
  const joined = await admin.from('thread_members').upsert({ thread_id: threadId, user_id: owner.id }, { onConflict: 'thread_id,user_id' })
  if (joined.error) throw new Error(`owner joins: ${joined.error.message}`)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(sidebarThread(page, `Renamed ${RUN}`)).toHaveCount(1, { timeout: 30000 })
  await openEdit(page, `Renamed ${RUN}`)
  await expect(editDialog(page).getByTestId('thread-edit-lock')).toHaveCount(1)
})

test('an Enter that commits a conversion saves no thread or channel name; a plain Enter saves', async ({ page }) => {
  test.setTimeout(150_000)
  const joined = await admin.from('thread_members').upsert({ thread_id: threadId, user_id: owner.id }, { onConflict: 'thread_id,user_id' })
  if (joined.error) throw new Error(`owner joins: ${joined.error.message}`)
  const { data: before } = await admin.from('threads').select('name').eq('id', threadId).single()
  let writes = 0
  page.on('request', (request) => {
    if (request.method() === 'PATCH' && /\/rest\/v1\/(threads|channels)\?/.test(request.url())) writes += 1
  })
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(sidebarThread(page, before!.name)).toHaveCount(1, { timeout: 30000 })

  await test.step('Edit thread: both committing Enters save nothing, a plain Enter saves', async () => {
    await openEdit(page, before!.name)
    await composeAndCommit(page, '[data-testid="thread-edit-name"]', `質問 ${RUN}`, 'chromium')
    await composeAndCommit(page, '[data-testid="thread-edit-name"]', `質問 ${RUN}`, 'webkit')
    await page.waitForTimeout(500)
    expect(writes).toBe(0)
    await expect(editDialog(page)).toHaveCount(1)
    const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/rest/v1/threads'))
    await editDialog(page).getByTestId('thread-edit-name').press('Enter')
    expect((await saved).ok()).toBe(true)
    await expect(editDialog(page)).toHaveCount(0, { timeout: 15000 })
    expect((await storedThread())?.name).toBe(`質問 ${RUN}`)
  })

  await test.step('Edit channel: the name being composed stays; both committing Enters save nothing; a plain Enter saves', async () => {
    writes = 0
    await channelRow(page, 'general').locator('.channel-item').first().click({ button: 'right' })
    await page.locator('.context-menu .context-menu-item').filter({ hasText: 'Edit channel' }).click()
    const dialog = page.getByTestId('channel-edit-dialog')
    await expect(dialog).toHaveCount(1, { timeout: 15000 })
    await composeAndCommit(page, '#channel-name', 'おしらせ', 'chromium')
    await expect(dialog.locator('#channel-name')).toHaveValue('おしらせ')
    await composeAndCommit(page, '#channel-name', 'おしらせ', 'webkit')
    await page.waitForTimeout(500)
    expect(writes).toBe(0)
    await expect(dialog).toHaveCount(1)
    const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/rest/v1/channels'))
    await dialog.locator('#channel-name').press('Enter')
    expect((await saved).ok()).toBe(true)
    await expect(dialog).toHaveCount(0, { timeout: 15000 })
    const { data } = await admin.from('channels').select('name').eq('id', server.generalChannelId).single()
    expect(data?.name).toBe('おしらせ')
  })
})
