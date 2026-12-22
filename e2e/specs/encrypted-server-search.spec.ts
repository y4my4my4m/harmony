// Journey: message search in a server that requires encryption reads every channel of it. A member
// who opened only #general finds a word in #general, in a forum's post and in a voice channel's
// chat: the server stores no text for the three, so the last two come from the history this device
// reads (useEncryptedSearch). in: with the forum finds its post alone, and the result opens it. A
// search made before the keys unlock says so, and finds the three by itself once they do.

import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  messageList,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'
import { setUpEncryption } from './encryption'

const admin = adminClient()
const GENERAL = 'Bought more celadon today'
const POST = 'The celadon needs a slower cooldown'
const CALL = 'Who left the celadon by the door'
let writer: SpecUser
let reader: SpecUser
let server: SeededServer
let threadId = ''
let readerContext: BrowserContext

const dialog = (page: Page) => page.getByRole('dialog', { name: 'Search messages' })
const input = (page: Page) => dialog(page).locator('.search-query-input')
const results = (page: Page) => dialog(page).locator('.search-result')

async function addTyped(name: string, type: number): Promise<string> {
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const { data, error } = await admin.from('channels')
    .insert({ server_id: server.id, name, type, category: general?.category ?? null })
    .select('id').single()
  if (error || !data) throw new Error(`channel ${name}: ${error?.message}`)
  return data.id as string
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000)
  writer = await createUser(admin, 'essw')
  reader = await createUser(admin, 'essr')
  server = await seedServer(admin, writer, `Sealed ${writer.username.slice(-6)}`)
  await addMember(admin, reader, server.id)
  const forumId = await addTyped('workshop', 15)
  const voiceId = await addTyped('workshop call', 1)
  const policy = await admin.from('server_encryption_settings')
    .upsert({ server_id: server.id, encryption_mode: 'required' }, { onConflict: 'server_id' })
  if (policy.error) throw new Error(`policy: ${policy.error.message}`)

  // The reader's keys exist before the writer shares sessions with them.
  readerContext = await browser.newContext()
  const readerPage = await readerContext.newPage()
  await signIn(readerPage, reader)
  await setUpEncryption(readerPage, reader)
  await readerPage.close()

  const writerContext = await browser.newContext()
  const writerPage = await writerContext.newPage()
  await signIn(writerPage, writer)
  await setUpEncryption(writerPage, writer)
  const sealed = await writerPage.evaluate(async ({ recipients, messages }) => {
    const served = performance.getEntriesByType('resource').map((e) => e.name)
      .find((name) => name.includes('/src/services/encryption/MegolmMessageEncryptionService.ts'))
    const url = served ?? '/src/services/encryption/MegolmMessageEncryptionService.ts'
    const service = (await import(/* @vite-ignore */ url)).megolmMessageEncryptionService as any
    const out: Array<{ content: unknown; encryption_metadata: unknown }> = []
    for (const [room, text] of messages) out.push(await service.encryptMessage([{ type: 'text', text }], room, recipients))
    return out.map(({ content, encryption_metadata }) => ({ content, encryption_metadata, encrypted: true }))
  }, {
    recipients: [writer.id, reader.id],
    messages: [[server.generalChannelId, GENERAL], [forumId, POST], [voiceId, CALL]] as Array<[string, string]>,
  })
  await writerContext.close()
  expect(JSON.stringify(sealed)).not.toContain('celadon')

  const post = await (await userClient(writer)).rpc('create_forum_post', {
    p_channel_id: forumId, p_title: 'Kiln times', p_tag_ids: [], p_message: sealed[1],
  })
  if (post.error || !post.data?.thread_id) throw new Error(`create_forum_post: ${post.error?.message}`)
  threadId = post.data.thread_id as string
  const { error } = await admin.from('messages').insert([
    { ...sealed[0], channel_id: server.generalChannelId, user_id: writer.id },
    { ...sealed[2], channel_id: voiceId, user_id: writer.id },
  ])
  if (error) throw new Error(`messages: ${error.message}`)
})

test.afterAll(async () => {
  await readerContext?.close().catch(() => {})
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, writer)
  await deleteUser(admin, reader)
})

test('an encrypted forum post and voice channel chat are found on this device', async () => {
  test.setTimeout(180_000)
  const page = await readerContext.newPage()
  await openChannel(page, server.id, server.generalChannelId)
  // The keys are unlocked once the message reads.
  await expect(messageList(page).getByRole('article').filter({ hasText: GENERAL })).toBeVisible({ timeout: 60_000 })
  await page.locator('.search-btn').click()
  await expect(input(page)).toBeVisible({ timeout: 10_000 })

  await test.step('the whole server: one result per channel', async () => {
    await input(page).fill('celadon')
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('encrypted-search-progress'))
      .toHaveText('Searched every encrypted message you can read.', { timeout: 60_000 })
    await expect(results(page)).toHaveCount(3, { timeout: 15_000 })
    for (const text of [GENERAL, POST, CALL]) await expect(results(page).filter({ hasText: text })).toHaveCount(1)
    await expect(results(page).locator('[title="End-to-end encrypted"]')).toHaveCount(3)
  })

  await test.step('in: the forum: its post alone', async () => {
    await input(page).fill('in:worksh')
    const options = dialog(page).locator('.search-popover').getByRole('option')
    await expect(options).toHaveCount(1)
    await options.click()
    await input(page).pressSequentially('celadon')
    await page.keyboard.press('Enter')
    await expect(results(page)).toHaveCount(1, { timeout: 30_000 })
    await expect(results(page)).toContainText(POST)
  })

  await test.step('the result opens the post', async () => {
    await results(page).click()
    await expect(page).toHaveURL(new RegExp(`/chat/${server.id}/thread/${threadId}`), { timeout: 15_000 })
    await expect(page.locator('.thread-full-view').getByRole('article').filter({ hasText: POST })).toBeVisible({ timeout: 30_000 })
  })
})

test('a search made before the keys unlock runs once they do', async () => {
  test.setTimeout(180_000)
  const page = await readerContext.newPage()
  // The unlock on load reads this device's row before it opens the keys.
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route(/\/rest\/v1\/user_devices/, async (route) => {
    await held
    await route.continue()
  })
  await openChannel(page, server.id, server.generalChannelId)
  await page.locator('.search-btn').click()
  await input(page).fill('celadon')
  await page.keyboard.press('Enter')
  const status = page.getByTestId('encrypted-search-progress')
  await expect(status).toHaveText('Unlock encryption to search encrypted messages.', { timeout: 30_000 })
  await expect(results(page)).toHaveCount(0)

  release()
  await expect(status).toHaveText('Searched every encrypted message you can read.', { timeout: 60_000 })
  await expect(results(page)).toHaveCount(3, { timeout: 15_000 })
})
