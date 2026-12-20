// Journey: a Drive file another instance sent for its link, refused to this instance, reads as
// its link. The file part carries driveUrl, the /d/<token> link as written on the sending
// instance; its capability URL answers 403 once the share no longer admits this instance. The
// member sees the link where the picture was, and no broken picture. A file of the same kind
// whose URL loads stays a picture. The sending instance is played by page.route().

import { test, expect } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  messageList,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

// page.route() does not see requests the app's service worker makes.
test.use({ serviceWorkers: 'block' })

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer

const far = 'https://drive-far.example'
const refusedLink = `${far}/d/h5KAj-hPSm5hwCpMfeKM8aZl`
const loadedLink = `${far}/d/Qw3rTy-uIoPaSdFgHjKlZx12`
const media = (name: string) => `${far}/media/message_media/room/u1/${name}?to=localhost&sig=abc`
// 1x1 PNG.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

test.beforeAll(async () => {
  owner = await createUser(admin, 'dro')
  member = await createUser(admin, 'drm')
  server = await seedServer(admin, owner, `Drive ${owner.username}`)
  await addMember(admin, member, server.id)
  const file = (name: string, driveUrl: string) =>
    ({ type: 'file', fileType: 'image', url: media(name), fileName: name, mimeType: 'image/png', driveUrl })
  const now = Date.now()
  const { error } = await admin.from('messages').insert([
    { channel_id: server.generalChannelId, user_id: owner.id, created_at: new Date(now - 60_000).toISOString(),
      content: [{ type: 'text', text: 'unshared photo' }, file('gone.png', refusedLink)] },
    { channel_id: server.generalChannelId, user_id: owner.id, created_at: new Date(now - 30_000).toISOString(),
      content: [{ type: 'text', text: 'shared photo' }, file('kept.png', loadedLink)] },
  ])
  if (error) throw new Error(`messages: ${error.message}`)
})

test.afterAll(async () => {
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a refused Drive file reads as its link; one that loads stays a picture', async ({ page }) => {
  test.setTimeout(90_000)
  // The link's page on the sending instance, opened in a new tab.
  await page.context().route(`${far}/d/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Drive</title>' }))
  await page.route(`${far}/media/**`, (route) => {
    const cors = { 'access-control-allow-origin': '*' }
    if (route.request().url().includes('/gone.png')) return route.fulfill({ status: 403, headers: cors, body: '{"error":"Forbidden"}' })
    return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'image/png' }, body: PIXEL })
  })
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)

  const refused = messageList(page).locator('.message-item').filter({ hasText: 'unshared photo' })
  const kept = messageList(page).locator('.message-item').filter({ hasText: 'shared photo' }).filter({ hasNotText: 'unshared' })
  await expect(refused.locator(`a[href="${refusedLink}"]`)).toHaveCount(1, { timeout: 20000 })
  await expect(refused.locator('a', { hasText: refusedLink })).toHaveCount(1)
  await expect(refused.locator('img.content-image')).toHaveCount(0)
  await expect(refused.locator('.media-container')).toHaveCount(0)

  await expect(kept.locator('img.content-image')).toHaveCount(1)
  await expect(kept.locator(`a[href="${loadedLink}"]`)).toHaveCount(0)

  // An outside link: it opens in a new tab and the app stays.
  const opened = page.waitForEvent('popup')
  await refused.locator(`a[href="${refusedLink}"]`).click()
  const tab = await opened
  await tab.waitForLoadState()
  expect(tab.url()).toBe(refusedLink)
  await expect(page).toHaveURL(new RegExp(server.generalChannelId))
})
