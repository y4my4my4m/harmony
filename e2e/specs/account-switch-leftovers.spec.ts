// Journey: one account signs out and another signs in on the same page, without a reload.
// Nothing of the first account carries over to the second: the draft it left in a conversation
// both are in, the emoji of its private server (picker, `:name` suggestions and the device's emoji
// cache), its frequently used emoji, and its consent to send unencrypted in that encrypted
// conversation.
//
// ann and ben share an encrypted group conversation; neither has encryption keys, so a send there
// asks before it goes out unencrypted. ann alone is in "Ann private", which has a custom emoji.

import crypto from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  composer,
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

// 16x16 opaque PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFUlEQVR42mP8z8AARMQBxlGF1FUIAMJVAf8zYy5CAAAAAElFTkSuQmCC',
  'base64',
)

const admin = adminClient()
const prefix = `sw${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`
const ANN_EMOJI = `${prefix}secret`
const BEN_EMOJI = `${prefix}bens`
const ANN_DRAFT = 'ann draft, never sent'
let ann: SpecUser
let ben: SpecUser
let annServer: SeededServer
let benServer: SeededServer
let groupId = ''
const emojiIds: string[] = []

async function serverEmoji(owner: SpecUser, server: SeededServer, name: string) {
  const { data, error } = await admin.from('emojis')
    .insert({ name, url: `https://emoji.e2e.test/${name}.png`, server_id: server.id, scope: 'server', uploader: owner.id })
    .select('id').single()
  if (error || !data) throw new Error(`emoji ${name}: ${error?.message}`)
  emojiIds.push(data.id)
}

test.beforeAll(async () => {
  ann = await createUser(admin, 'swann')
  ben = await createUser(admin, 'swben')
  annServer = await seedServer(admin, ann, `Ann private ${ann.username.slice(-6)}`)
  benServer = await seedServer(admin, ben, `Ben home ${ben.username.slice(-6)}`)
  await serverEmoji(ann, annServer, ANN_EMOJI)
  await serverEmoji(ben, benServer, BEN_EMOJI)

  const { data, error } = await admin.from('conversations')
    .insert({ type: 'group', name: `Shared ${prefix}`, created_by: ann.id }).select('id').single()
  if (error || !data) throw new Error(`conversation: ${error?.message}`)
  groupId = data.id
  const joined = await admin.from('conversation_participants').insert([
    { conversation_id: groupId, user_id: ann.id, role: 'admin' },
    { conversation_id: groupId, user_id: ben.id, role: 'member' },
  ])
  if (joined.error) throw new Error(`participants: ${joined.error.message}`)
  const opened = await admin.from('messages')
    .insert({ conversation_id: groupId, user_id: ann.id, content: [{ type: 'text', text: 'before encryption' }] })
  if (opened.error) throw new Error(`first message: ${opened.error.message}`)
  const encrypted = await admin.from('conversation_encryption_settings')
    .insert({ conversation_id: groupId, encryption_enabled: true })
  if (encrypted.error) throw new Error(`encryption: ${encrypted.error.message}`)
})

test.afterAll(async () => {
  if (emojiIds.length) await admin.from('emojis').delete().in('id', emojiIds)
  if (groupId) await admin.from('conversations').delete().eq('id', groupId)
  await deleteUser(admin, ann)
  await deleteUser(admin, ben)
})

const sentBy = async (user: SpecUser) => ((await admin.from('messages').select('id')
  .eq('conversation_id', groupId).eq('user_id', user.id)).data ?? []).length - (user === ann ? 1 : 0)

const unencryptedPrompt = (page: Page) => page.getByRole('alertdialog', { name: 'Send DM Unencrypted?' })
const picker = (page: Page) => page.locator('.media-picker-popup').first()
const pickerGroup = (page: Page, name: string) =>
  picker(page).locator('.section-title-collapsible').filter({ hasText: name })
const suggestions = (page: Page, text: string) => page.locator('[role="option"]').filter({ hasText: text })
const frequent = (page: Page, name: string) => picker(page).locator('.frequent-list').getByRole('button', { name, exact: true })

/** Server ids of the device's emoji cache rows (emojiIndexedDBCache). Opens no database that does not exist. */
const deviceEmojiRows = (page: Page) => page.evaluate(async () => {
  const names = (await indexedDB.databases()).map((db) => db.name)
  if (!names.includes('harmony_emoji_cache')) return [] as string[]
  return new Promise<string[]>((resolve) => {
    const open = indexedDB.open('harmony_emoji_cache')
    open.onerror = () => resolve([])
    open.onsuccess = () => {
      const db = open.result
      if (!db.objectStoreNames.contains('server_emojis')) {
        db.close()
        resolve([])
        return
      }
      const keys = db.transaction('server_emojis', 'readonly').objectStore('server_emojis').getAllKeys()
      keys.onsuccess = () => { db.close(); resolve(keys.result.map(String)) }
      keys.onerror = () => { db.close(); resolve([]) }
    }
  })
})

async function openPicker(page: Page) {
  await page.locator('[data-region="composer"]').getByRole('button', { name: /emoji/i }).last().click()
  await expect(picker(page)).toBeVisible({ timeout: 15000 })
}

async function openGroup(page: Page) {
  // Its name carries the unread count once there is one.
  await page.getByRole('button', { name: /^Direct messages/ }).first().click()
  await page.locator(`[data-testid="dm-conversation-item"][data-conversation-id="${groupId}"] [data-testid="dm-conversation-link"]`).click()
  await expect(page).toHaveURL(new RegExp(`/dm/${groupId}$`), { timeout: 15000 })
  await expect(composer(page)).toBeVisible({ timeout: 30000 })
}

test('the next account on the same page gets nothing of the one that signed out', async ({ page }) => {
  test.setTimeout(240_000)
  await page.route('https://emoji.e2e.test/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }))

  await signIn(page, ann)
  await openChannel(page, annServer.id, annServer.generalChannelId)

  await test.step('ann: her private server\'s emoji in the picker and in suggestions', async () => {
    await openPicker(page)
    await expect(pickerGroup(page, annServer.name)).toHaveCount(1, { timeout: 15000 })
    await page.keyboard.press('Escape')
    await expect(picker(page)).toHaveCount(0)
    await composer(page).click()
    await page.keyboard.type(`:${prefix}`)
    await expect(suggestions(page, ANN_EMOJI)).toHaveCount(1, { timeout: 15000 })
    await page.keyboard.press('Escape')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await expect.poll(() => deviceEmojiRows(page), { timeout: 15000 }).toContain(annServer.id)
  })

  await test.step('ann: an emoji she picks is among her frequently used', async () => {
    await openPicker(page)
    await picker(page).getByRole('textbox', { name: 'Search emoji' }).fill('octopus')
    await picker(page).getByRole('button', { name: 'octopus', exact: true }).first().click()
    if (await picker(page).count()) await page.keyboard.press('Escape')
    await expect(picker(page)).toHaveCount(0)
    await openPicker(page)
    await expect(frequent(page, 'octopus')).toHaveCount(1, { timeout: 15000 })
    await page.keyboard.press('Escape')
    await expect(picker(page)).toHaveCount(0)
    await composer(page).click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
  })

  await test.step('ann: consents to send unencrypted, then leaves a draft', async () => {
    await openGroup(page)
    await composer(page).click()
    await composer(page).pressSequentially('ann sends this', { delay: 10 })
    await page.keyboard.press('Enter')
    await expect(unencryptedPrompt(page)).toHaveCount(1, { timeout: 15000 })
    await unencryptedPrompt(page).getByRole('button', { name: 'Send DM unencrypted' }).click()
    await expect.poll(() => sentBy(ann), { timeout: 30000 }).toBe(1)

    await composer(page).click()
    await composer(page).pressSequentially(ANN_DRAFT, { delay: 10 })
    // Stored 500 ms after the last keystroke.
    await page.waitForTimeout(1000)
  })

  await test.step('ann signs out; ben signs in on the same page', async () => {
    await page.evaluate(() => { (window as unknown as { __samePage: boolean }).__samePage = true })
    await page.locator('[data-region="user"]').getByRole('button', { name: 'Settings' }).click()
    await page.getByRole('button', { name: 'Log out' }).click()
    await expect(page).toHaveURL(/\/login/, { timeout: 30000 })
    await expect.poll(() => deviceEmojiRows(page), { timeout: 15000 }).not.toContain(annServer.id)
    await page.locator('[data-testid="auth-email"]').fill(ben.email)
    await page.locator('[data-testid="auth-password"]').fill(ben.password)
    await page.locator('[data-testid="auth-submit"]').click()
    await page.waitForURL(/\/chat/, { timeout: 30000 })
    await dismissAnnouncements(page)
    expect(await page.evaluate(() => (window as unknown as { __samePage?: boolean }).__samePage)).toBe(true)
  })

  await test.step('ben: no emoji of ann\'s private server in the picker or suggestions', async () => {
    await page.locator(`[data-rail-kind="server"][data-rail-id="${benServer.id}"]`).click()
    await expect(messageList(page)).toBeVisible({ timeout: 30000 })
    await openPicker(page)
    await expect(pickerGroup(page, benServer.name)).toHaveCount(1, { timeout: 15000 })
    await expect(pickerGroup(page, annServer.name)).toHaveCount(0)
    await expect(frequent(page, 'octopus')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(picker(page)).toHaveCount(0)
    await composer(page).click()
    await page.keyboard.type(`:${prefix}`)
    await expect(suggestions(page, BEN_EMOJI)).toHaveCount(1, { timeout: 15000 })
    await expect(suggestions(page, ANN_EMOJI)).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    expect(await deviceEmojiRows(page)).not.toContain(annServer.id)
  })

  await test.step('ben: the shared conversation holds no draft of ann\'s, and a send asks him', async () => {
    await openGroup(page)
    await expect(composer(page)).toHaveText('')
    await expect(composer(page).getByText(ANN_DRAFT)).toHaveCount(0)

    await composer(page).click()
    await composer(page).pressSequentially('ben sends this', { delay: 10 })
    await page.keyboard.press('Enter')
    await expect(unencryptedPrompt(page)).toHaveCount(1, { timeout: 15000 })
    await unencryptedPrompt(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(unencryptedPrompt(page)).toHaveCount(0)
    await page.waitForTimeout(1000)
    expect(await sentBy(ben)).toBe(0)
  })
})
