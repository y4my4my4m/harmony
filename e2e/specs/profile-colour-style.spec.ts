// Journey: a profile colour reaches style only as a colour value. A remote account's colour
// (harmony:profileColor) is free text; one written as url() paints nothing and loads nothing when
// its profile card opens from the member list, while a hex colour paints the card's banner.

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let viewer: SpecUser
let painted: SpecUser
let plain: SpecUser
let server: SeededServer

const probe = 'https://colour-probe.example'

test.beforeAll(async () => {
  viewer = await createUser(admin, 'pcsv')
  painted = await createUser(admin, 'pcsp')
  plain = await createUser(admin, 'pcsh')
  server = await seedServer(admin, viewer, `Colours ${viewer.username}`)
  await addMember(admin, painted, server.id)
  await addMember(admin, plain, server.id)
  for (const [user, color] of [[painted, `url(${probe}/pixel.png)`], [plain, '#12ab34']] as const) {
    const { error } = await admin.from('profiles').update({ color }).eq('id', user.id)
    if (error) throw new Error(`colour of ${user.username}: ${error.message}`)
  }
})

test.afterAll(async () => {
  for (const user of [plain, painted, viewer]) await deleteUser(admin, user)
})

async function openCard(page: Page, user: SpecUser) {
  await page.locator('.user-sidebar .user-item').filter({ hasText: user.displayName }).first().click()
  const card = page.locator('.profile-modal-content')
  await expect(card).toHaveCount(1, { timeout: 15000 })
  await expect(card).toBeVisible()
  return card
}

const bannerStyle = (page: Page) => page.locator('.profile-modal-content .profile-banner').evaluate((el) => ({
  inline: el.getAttribute('style') ?? '',
  image: getComputedStyle(el).backgroundImage,
  color: getComputedStyle(el).backgroundColor,
}))

test('a profile colour written as url() loads nothing; a hex colour paints the banner', async ({ page }) => {
  test.setTimeout(120_000)
  const probed: string[] = []
  page.on('request', (request) => { if (request.url().startsWith(probe)) probed.push(request.url()) })

  await signIn(page, viewer)
  await openChannel(page, server.id, server.generalChannelId)

  await openCard(page, painted)
  await page.waitForTimeout(1000)
  const refused = await bannerStyle(page)
  expect(refused.inline).not.toContain('url(')
  expect(refused.image).toBe('none')
  expect(probed).toEqual([])
  await page.keyboard.press('Escape')
  await expect(page.locator('.profile-modal-content')).toHaveCount(0, { timeout: 10000 })

  await openCard(page, plain)
  const kept = await bannerStyle(page)
  expect(kept.color).toBe('rgb(18, 171, 52)')
  expect(probed).toEqual([])
})
