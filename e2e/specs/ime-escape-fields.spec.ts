// Journey: the Escape that cancels an input method's conversion stays in the field (Chromium:
// keydown with isComposing; WebKit: keyCode 229 right after compositionend). A plain Escape does
// what it did:
//   - User settings, the display name        stays open; then closes
//   - Server settings, the description       stays open; then closes
//   - the threads list's New thread name     keeps the name; then cancels New thread
//   - the member search                      keeps its text and its result; then clears

import { test, expect, type Locator, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer

test.beforeAll(async () => {
  owner = await createUser(admin, 'ieso')
  member = await createUser(admin, 'iesm')
  server = await seedServer(admin, owner, `Escape ${owner.username.slice(-6)}`)
  await addMember(admin, member, server.id)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

/** Cancels a conversion in `field` with Escape, as Chromium then as WebKit report it. */
async function cancelConversions(page: Page, field: Locator, kept: () => Promise<void>) {
  await field.evaluate((input) => {
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }))
  })
  await page.waitForTimeout(600)
  await kept()
  await field.evaluate((input) => {
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }))
    const escape = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })
    Object.defineProperty(escape, 'keyCode', { value: 229 })
    input.dispatchEvent(escape)
  })
  await page.waitForTimeout(600)
  await kept()
}

test('User settings and Server settings stay open; a plain Escape closes them', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)

  await test.step('User settings', async () => {
    await page.goto('/settings/account')
    await dismissAnnouncements(page)
    const name = page.locator('.user-account-settings').getByRole('textbox', { name: 'Display name' })
    await expect(name).toHaveValue(owner.displayName, { timeout: 30_000 })
    await name.focus()
    await cancelConversions(page, name, async () => {
      await expect(page).toHaveURL(/\/settings\/account$/)
      await expect(name).toHaveCount(1)
    })
    await name.press('Escape')
    await expect(name).toHaveCount(0, { timeout: 15_000 })
    await expect(page).not.toHaveURL(/\/settings/)
  })

  await test.step('Server settings', async () => {
    await page.goto(`/server/${server.id}`)
    const description = page.locator('#server-description')
    await expect(description).toHaveCount(1, { timeout: 30_000 })
    await description.focus()
    await cancelConversions(page, description, async () => {
      await expect(page).toHaveURL(new RegExp(`/server/${server.id}$`))
      await expect(description).toHaveCount(1)
    })
    await description.press('Escape')
    await expect(description).toHaveCount(0, { timeout: 15_000 })
    await expect(page).not.toHaveURL(/\/server\//)
  })
})

test('the New thread name and the member search are kept; a plain Escape cancels and clears', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)

  await test.step('New thread', async () => {
    await page.locator('.chat-header .threads-btn').click()
    const modal = page.locator('.threads-modal')
    await expect(modal).toHaveCount(1, { timeout: 15_000 })
    await modal.locator('.new-thread-btn').click()
    const name = modal.locator('#new-thread-name')
    await name.fill('にほんご')
    await cancelConversions(page, name, async () => {
      await expect(name).toHaveCount(1)
      await expect(name).toHaveValue('にほんご')
    })
    await name.press('Escape')
    await expect(name).toHaveCount(0)
    await expect(modal).toHaveCount(1)
    await modal.getByRole('button', { name: 'Close' }).click()
    await expect(modal).toHaveCount(0, { timeout: 15_000 })
  })

  await test.step('member search', async () => {
    const rows = page.locator('.user-sidebar .user-item')
    await expect(rows).toHaveCount(2, { timeout: 30_000 })
    const search = page.getByTestId('member-search')
    await search.fill(member.username)
    await expect(rows).toHaveCount(1, { timeout: 15_000 })
    await cancelConversions(page, search, async () => {
      await expect(search).toHaveValue(member.username)
      await expect(rows).toHaveCount(1)
    })
    await search.press('Escape')
    await expect(search).toHaveValue('')
    await expect(rows).toHaveCount(2, { timeout: 15_000 })
  })
})
