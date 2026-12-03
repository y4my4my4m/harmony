// Journey: an announcement's image sits between its title and its text, in the pop-up and in
// the past announcements list in settings.
//
// Announcements are instance-wide: this one ends 15 minutes after it starts and is deleted
// afterwards.

import { test, expect, type Locator } from '@playwright/test'
import { adminClient, createUser, deleteUser, signIn, type SpecUser } from './harness'

const admin = adminClient()
let user: SpecUser
let announcementId = ''
const TITLE = `Banner notice ${Date.now().toString(36)}`
const TEXT = 'Version 1.9.9 is out.'
const IMAGE = 'https://img.e2e.test/banner.png'
// A 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

test.beforeAll(async () => {
  user = await createUser(admin, 'annim')
  const { data, error } = await admin
    .from('instance_announcements')
    .insert({
      title: TITLE,
      content: `<p>${TEXT}</p>`,
      image_url: IMAGE,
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

/** Title, image, text from top to bottom, none overlapping. */
async function expectImageBetween(card: Locator) {
  const image = card.locator('img.announcement-image')
  await expect(image).toBeVisible({ timeout: 15000 })
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true)
  const title = (await card.getByRole('heading', { name: TITLE }).boundingBox())!
  const picture = (await image.boundingBox())!
  const text = (await card.locator('.announcement-content').boundingBox())!
  expect(picture.height).toBeGreaterThan(20)
  expect(picture.y).toBeGreaterThanOrEqual(title.y + title.height - 1)
  expect(text.y).toBeGreaterThanOrEqual(picture.y + picture.height - 1)
}

test('the image shows above the text, under the title', async ({ page, context }, testInfo) => {
  test.setTimeout(120_000)
  await context.route(IMAGE, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }))
  await signIn(page, user)

  const dialog = page.getByRole('dialog', { name: 'Announcements' })
  await expect(dialog).toBeVisible({ timeout: 30000 })

  await test.step('in the pop-up', async () => {
    const card = dialog.locator('.announcement-card').filter({ hasText: TITLE })
    await expect(card.locator('.announcement-content')).toHaveText(TEXT)
    await expectImageBetween(card)
    await testInfo.attach('popup', { body: await dialog.screenshot(), contentType: 'image/png' })
  })

  await test.step('in past announcements', async () => {
    await dialog.getByTestId('announcement-view-past').click()
    await expect(dialog).toBeHidden()
    const card = page.locator('.announcement-card').filter({ hasText: TITLE })
    await expect(card).toBeVisible({ timeout: 15000 })
    await expectImageBetween(card)
  })
})
