// Journey: an unsaved encryption edit in Server settings survives a section switch (#228).
//
// ServerEncryptionSettings sits in KeepAlive under Privacy settings: an edit there keeps
// Save changes enabled on Overview, saves from Overview, and counts for the leave prompt.
// Before, opening another section unmounted it: the edit was gone and Save changes disabled.

import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
let owner: SpecUser
let server: SeededServer

const REQUIRED = 'Required for every voice channel'

async function voiceMode(): Promise<string | null> {
  const { data } = await admin.from('server_encryption_settings')
    .select('voice_encryption_mode').eq('server_id', server.id).maybeSingle()
  return data?.voice_encryption_mode ?? null
}

async function openPrivacy(page: Page) {
  await page.goto(`/server/${server.id}?section=privacy`)
  await dismissAnnouncements(page)
  const group = page.getByRole('radiogroup', { name: 'Voice & video encryption' })
  await expect(group).toBeVisible({ timeout: 30000 })
  return group
}

const section = (page: Page, name: string) =>
  page.getByTestId('server-settings-nav').getByRole('button', { name, exact: true })

test.beforeAll(async () => {
  owner = await createUser(admin, 'skao')
  server = await seedServer(admin, owner, `Encryption keepalive ${owner.username}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, owner)
})

test('an encryption edit saves from Overview', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, owner)
  const group = await openPrivacy(page)
  await group.locator('label').filter({ hasText: REQUIRED }).click()
  await expect(group.getByRole('radio', { name: REQUIRED })).toBeChecked()

  await section(page, 'Overview').click()
  await expect(section(page, 'Overview')).toHaveAttribute('aria-current', 'page')
  const save = page.getByRole('button', { name: 'Save changes' }).first()
  await expect(save).toBeEnabled()

  const saved = page.waitForResponse((r) => r.url().includes('/server_encryption_settings') && r.request().method() === 'POST')
  await save.click()
  expect((await saved).status()).toBeLessThan(300)
  await expect(page.getByText('Server updated').first()).toBeVisible({ timeout: 15000 })
  await expect.poll(voiceMode).toBe('required')

  await section(page, 'Privacy settings').click()
  await expect(page.getByRole('radiogroup', { name: 'Voice & video encryption' })
    .getByRole('radio', { name: REQUIRED })).toBeChecked()
})

test('the leave prompt counts an edit made in another section, and keeping it keeps the edit', async ({ page }) => {
  test.setTimeout(120_000)
  await admin.from('server_encryption_settings').update({ voice_encryption_mode: 'disabled' }).eq('server_id', server.id)
  await signIn(page, owner)
  const group = await openPrivacy(page)
  await expect(group.getByRole('radio', { name: 'Per channel' })).toBeChecked()
  await group.locator('label').filter({ hasText: REQUIRED }).click()

  await section(page, 'Overview').click()
  await page.keyboard.press('Escape')
  const prompt = page.getByRole('alertdialog', { name: 'Discard unsaved changes?' })
  await expect(prompt).toBeVisible({ timeout: 10000 })
  await prompt.getByRole('button', { name: 'Cancel' }).click()
  await expect(prompt).toBeHidden()

  await section(page, 'Privacy settings').click()
  await expect(page.getByRole('radiogroup', { name: 'Voice & video encryption' })
    .getByRole('radio', { name: REQUIRED })).toBeChecked()

  await page.keyboard.press('Escape')
  await expect(prompt).toBeVisible({ timeout: 10000 })
  await prompt.getByRole('button', { name: 'Discard changes' }).click()
  await expect(page).not.toHaveURL(/section=privacy/, { timeout: 15000 })
  expect(await voiceMode()).toBe('disabled')
})
