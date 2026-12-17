// Journey: Server settings of one server, then of another from the rail's server menu. With an
// unsaved edit the switch asks first, as leaving settings does: Cancel keeps the edit and the
// first server. The view is reused for the second server (/server/:serverId): it shows the second
// server's own values, the discarded edit of the first is gone and Save writes nothing of it, and
// Delete asks for the second server's name.

import { test, expect, type Page } from '@playwright/test'
import { adminClient, createUser, deleteUser, dismissAnnouncements, seedServer, signIn, type SeededServer, type SpecUser } from './harness'

const admin = adminClient()
let owner: SpecUser
let alpha: SeededServer
let bravo: SeededServer

test.beforeAll(async () => {
  owner = await createUser(admin, 'sssw')
  alpha = await seedServer(admin, owner, `Alpha ${owner.username.slice(-6)}`)
  bravo = await seedServer(admin, owner, `Bravo ${owner.username.slice(-6)}`)
  for (const [server, description] of [[alpha, 'About alpha'], [bravo, 'About bravo']] as const) {
    const { error } = await admin.from('servers').update({ description }).eq('id', server.id)
    if (error) throw new Error(`description: ${error.message}`)
  }
})

test.afterAll(async () => {
  await deleteUser(admin, owner)
})

const stored = async (id: string) =>
  (await admin.from('servers').select('name, description').eq('id', id).single()).data

const railItem = (page: Page, serverId: string) =>
  page.locator(`[data-rail-kind="server"][data-rail-id="${serverId}"]`)

test('another server\'s settings opened from the rail start from that server', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await page.goto(`/server/${alpha.id}`)
  await dismissAnnouncements(page)
  const description = page.locator('#server-description')
  const save = page.locator('.server-settings-header').getByRole('button', { name: 'Save changes' })
  await expect(description).toHaveValue('About alpha', { timeout: 30000 })

  await test.step('an unsaved edit of the first server', async () => {
    await description.fill('Unsaved alpha edit')
    await expect(save).toBeEnabled()
  })

  const prompt = page.getByRole('alertdialog', { name: 'Discard unsaved changes?' })
  const openBravoSettings = async () => {
    await railItem(page, bravo.id).click({ button: 'right' })
    await page.locator('.rail-menu-item[data-action="settings"]').click()
  }

  await test.step('the switch asks first; Cancel keeps the first server and its edit', async () => {
    await openBravoSettings()
    await expect(prompt).toHaveCount(1, { timeout: 15000 })
    await prompt.getByRole('button', { name: 'Cancel' }).click()
    await expect(prompt).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`/server/${alpha.id}$`))
    await expect(description).toHaveValue('Unsaved alpha edit')
    await expect(save).toBeEnabled()
  })

  await test.step('the second server\'s settings, from its rail menu after Discard, show its own values', async () => {
    await openBravoSettings()
    await expect(prompt).toHaveCount(1, { timeout: 15000 })
    await prompt.getByRole('button', { name: 'Discard changes' }).click()
    await expect(prompt).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`/server/${bravo.id}$`), { timeout: 15000 })
    await expect(description).toHaveValue('About bravo', { timeout: 15000 })
    await expect(page.locator('#server-name')).toHaveValue(bravo.name)
    await expect(save).toBeDisabled()
  })

  await test.step('Save writes the second server\'s edit and nothing of the first', async () => {
    await description.fill('About bravo, edited')
    const request = page.waitForRequest((r) => r.url().includes('/rpc/update_server') && r.method() === 'POST')
    await save.click()
    const body = (await request).postDataJSON() as Record<string, unknown>
    expect(JSON.stringify(body)).not.toContain('alpha')
    await expect(page.getByText('Server updated')).toHaveCount(1, { timeout: 15000 })
    await expect.poll(() => stored(bravo.id)).toEqual({ name: bravo.name, description: 'About bravo, edited' })
    expect(await stored(alpha.id)).toEqual({ name: alpha.name, description: 'About alpha' })
  })

  await test.step('Delete asks for the second server\'s name', async () => {
    await page.getByRole('button', { name: 'Advanced settings' }).click()
    await page.getByTestId('delete-server-open').click()
    const dialog = page.getByRole('alertdialog', { name: 'Delete server' })
    await expect(dialog).toHaveCount(1)
    await expect(dialog.locator('.confirmation-label strong')).toHaveText(bravo.name)
    const input = dialog.getByRole('textbox', { name: /Type the server name to confirm/ })
    const confirm = dialog.getByTestId('delete-server-confirm')
    await input.fill(alpha.name)
    await expect(confirm).toHaveAttribute('aria-disabled', 'true')
    await input.press('Enter')
    await expect(dialog.getByRole('alert')).toHaveCount(1)
    await expect(dialog).toHaveCount(1)
    await input.fill(bravo.name)
    await expect(confirm).not.toHaveAttribute('aria-disabled')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
    expect(await stored(alpha.id)).not.toBeNull()
    expect(await stored(bravo.id)).not.toBeNull()
  })
})
