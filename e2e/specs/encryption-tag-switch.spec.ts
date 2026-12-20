// Journey: the composer's encryption tag belongs to the conversation open now. The reader opens
// an encrypted conversation whose encryption read is slow, then an unencrypted one before that
// read answers: the late answer puts no lock on the unencrypted conversation. Opened alone, the
// encrypted conversation shows its tag.

import { test, expect, type Page } from '@playwright/test'
import { adminClient, composer, createUser, deleteUser, dismissAnnouncements, loadApp, type SpecUser, signIn } from './harness'

const admin = adminClient()
let reader: SpecUser
let peer: SpecUser
let encrypted = ''
let plain = ''

async function conversation(name: string): Promise<string> {
  const { data, error } = await admin.from('conversations')
    .insert({ type: 'group', name, created_by: reader.id }).select('id').single()
  if (error || !data) throw new Error(`conversation: ${error?.message}`)
  const joined = await admin.from('conversation_participants').insert([
    { conversation_id: data.id, user_id: reader.id, role: 'admin' },
    { conversation_id: data.id, user_id: peer.id, role: 'member' },
  ])
  if (joined.error) throw new Error(`participants: ${joined.error.message}`)
  const opened = await admin.from('messages')
    .insert({ conversation_id: data.id, user_id: peer.id, content: [{ type: 'text', text: `hello in ${name}` }] })
  if (opened.error) throw new Error(`message: ${opened.error.message}`)
  return data.id
}

test.beforeAll(async () => {
  reader = await createUser(admin, 'etsr')
  peer = await createUser(admin, 'etsp')
  encrypted = await conversation('Locked room')
  plain = await conversation('Open room')
  const { error } = await admin.from('conversation_encryption_settings').insert({ conversation_id: encrypted, encryption_enabled: true })
  if (error) throw new Error(`encryption: ${error.message}`)
})

test.afterAll(async () => {
  for (const id of [encrypted, plain]) if (id) await admin.from('conversations').delete().eq('id', id)
  await deleteUser(admin, reader)
  await deleteUser(admin, peer)
})

const tag = (page: Page) => page.locator('.encryption-status-tag')
const link = (page: Page, id: string) =>
  page.locator(`[data-testid="dm-conversation-item"][data-conversation-id="${id}"] [data-testid="dm-conversation-link"]`)

test('a late encryption answer of the conversation left puts no lock on the one open', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, reader)
  await loadApp(page, '/dm', link(page, plain))
  await dismissAnnouncements(page)

  await test.step('opened alone, the encrypted conversation shows its tag', async () => {
    await link(page, encrypted).click()
    await expect(composer(page)).toBeVisible({ timeout: 30000 })
    await expect(tag(page)).toHaveCount(1, { timeout: 15000 })
    await link(page, plain).click()
    await expect(page).toHaveURL(new RegExp(`/dm/${plain}$`))
    await expect(tag(page)).toHaveCount(0, { timeout: 15000 })
  })

  await test.step('its slow read answers after the unencrypted one is open', async () => {
    // The reader's next read of the encrypted conversation's setting is held 4 s.
    let held = 0
    await page.route('**/rest/v1/conversation_encryption_settings*', async (route) => {
      if (!route.request().url().includes(encrypted)) return route.fallback()
      held++
      await new Promise((resolve) => setTimeout(resolve, 4000))
      await route.fallback()
    })
    await link(page, encrypted).click()
    await expect(page).toHaveURL(new RegExp(`/dm/${encrypted}$`))
    await expect.poll(() => held, { timeout: 10000 }).toBeGreaterThan(0)
    await link(page, plain).click()
    await expect(page).toHaveURL(new RegExp(`/dm/${plain}$`))
    await page.waitForTimeout(6000)
    await expect(tag(page)).toHaveCount(0)
  })
})
