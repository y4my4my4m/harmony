// Journey: a link in an announcement opens in a new tab and leaves the app where it is.
// Announcement HTML is authored by an admin; its anchors carry no target, and the browser
// would load such a link over the app.
//
// Covers the pop-up and the past announcements list in settings.
//
// Announcements are instance-wide: this one ends 15 minutes after it starts and is deleted
// afterwards.

import { test, expect, type BrowserContext } from '@playwright/test'
import { adminClient, createUser, deleteUser, signIn, type SpecUser } from './harness'

const admin = adminClient()
let user: SpecUser
let announcementId = ''
const TITLE = `Release notice ${Date.now().toString(36)}`
const NOTES = 'https://notes.e2e.test/releases/tag/v1.9.8'

test.beforeAll(async () => {
  user = await createUser(admin, 'annlk')
  const { data, error } = await admin
    .from('instance_announcements')
    .insert({
      title: TITLE,
      content: `<p>Version 1.9.8 is out.</p><p><a href="${NOTES}">All the changes in 1.9.8</a></p>`,
      is_active: true,
      show_popup: true,
      starts_at: new Date().toISOString(),
      ends_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    })
    .select('id')
    .single()
  if (error || !data) throw new Error(`announcement: ${error?.message}`)
  announcementId = data.id
})

test.afterAll(async () => {
  if (announcementId) await admin.from('instance_announcements').delete().eq('id', announcementId)
  await deleteUser(admin, user)
})

/** The address of the page `act` opens in a new tab. */
async function opens(context: BrowserContext, act: () => Promise<void>): Promise<string> {
  const next = context.waitForEvent('page', { timeout: 15000 })
  await act()
  const popup = await next
  await popup.waitForURL(/e2e\.test/, { timeout: 15000 })
  const url = popup.url()
  await popup.close()
  return url
}

test('an announcement link opens in a new tab; the app stays', async ({ page, context }) => {
  test.setTimeout(120_000)
  await context.route(/^https:\/\/[a-z]+\.e2e\.test\//, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<title>outside</title>outside' }))
  await signIn(page, user)

  const dialog = page.getByRole('dialog', { name: 'Announcements' })
  await expect(dialog).toBeVisible({ timeout: 30000 })
  await expect(dialog.getByRole('heading', { name: TITLE })).toBeVisible()
  const appUrl = page.url()

  await test.step('from the pop-up, by click and by Enter', async () => {
    const link = dialog.getByRole('link', { name: 'All the changes in 1.9.8' })
    expect(await opens(context, () => link.click())).toBe(NOTES)
    expect(page.url()).toBe(appUrl)
    await expect(dialog).toBeVisible()

    await link.focus()
    expect(await opens(context, () => page.keyboard.press('Enter'))).toBe(NOTES)
    expect(page.url()).toBe(appUrl)
    await expect(dialog).toBeVisible()
  })

  await test.step('from past announcements in settings', async () => {
    await dialog.getByTestId('announcement-view-past').click()
    await expect(dialog).toBeHidden()
    const past = page.locator('.announcement-content').getByRole('link', { name: 'All the changes in 1.9.8' })
    await expect(past).toBeVisible({ timeout: 15000 })
    const settingsUrl = page.url()
    expect(await opens(context, () => past.click())).toBe(NOTES)
    expect(page.url()).toBe(settingsUrl)
    await expect(past).toBeVisible()
  })
})
