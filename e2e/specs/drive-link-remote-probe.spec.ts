// Journey: what a member's page asks the instance that sent a Drive file. A picture it sent is
// loaded, as any picture is, and nothing else is asked while it loads. A document it sent is not
// asked for at all until the member opens it; opening it asks the address with HEAD first. A
// failed answer leaves the file as it was, and the open goes on to the download; the next open
// asks again. A 403 turns the file into its link, and that open downloads nothing. The sending
// instance is played by page.route().

import { test, expect, type Request } from '@playwright/test'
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

const far = 'https://drive-probe.example'
const docLink = `${far}/d/Zx81Lm-pQr7StUvWxYz01aBc`
const photoLink = `${far}/d/Ab12Cd-eFg3HiJkLmNoPqRs4`
const media = (name: string) => `${far}/media/message_media/room/u1/${name}?to=localhost&sig=abc`
// 1x1 PNG.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

test.beforeAll(async () => {
  owner = await createUser(admin, 'drpo')
  member = await createUser(admin, 'drpm')
  server = await seedServer(admin, owner, `Probe ${owner.username}`)
  await addMember(admin, member, server.id)
  const now = Date.now()
  const { error } = await admin.from('messages').insert([
    { channel_id: server.generalChannelId, user_id: owner.id, created_at: new Date(now - 60_000).toISOString(),
      content: [{ type: 'text', text: 'meeting notes' },
        { type: 'file', fileType: 'file', url: media('notes.pdf'), fileName: 'notes.pdf', mimeType: 'application/pdf', driveUrl: docLink }] },
    { channel_id: server.generalChannelId, user_id: owner.id, created_at: new Date(now - 30_000).toISOString(),
      content: [{ type: 'text', text: 'harbour photo' },
        { type: 'file', fileType: 'image', url: media('harbour.png'), fileName: 'harbour.png', mimeType: 'image/png', driveUrl: photoLink }] },
  ])
  if (error) throw new Error(`messages: ${error.message}`)
})

test.afterAll(async () => {
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a sent document is asked for only when opened; a failure is asked again', async ({ page }) => {
  test.setTimeout(90_000)
  const asked: Array<{ method: string; name: string }> = []
  let headAnswers = [503, 403]
  await page.route(`${far}/media/**`, (route) => {
    const request: Request = route.request()
    const name = new URL(request.url()).pathname.split('/').pop() ?? ''
    asked.push({ method: request.method(), name })
    const cors = { 'access-control-allow-origin': '*' }
    if (request.method() === 'HEAD') {
      const status = headAnswers.shift() ?? 403
      return route.fulfill({ status, headers: cors })
    }
    if (name === 'harbour.png') return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'image/png' }, body: PIXEL })
    return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/pdf' }, body: '%PDF-1.4' })
  })
  const downloads: string[] = []
  page.on('download', (download) => downloads.push(download.suggestedFilename()))

  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  const doc = messageList(page).locator('.message-item').filter({ hasText: 'meeting notes' })
  const photo = messageList(page).locator('.message-item').filter({ hasText: 'harbour photo' })
  await expect(photo.locator('img.content-image')).toHaveCount(1, { timeout: 20000 })
  await expect(photo.locator('img.content-image')).toBeVisible()
  await expect(doc.getByTestId('file-attachment-link')).toHaveCount(1)
  await page.waitForTimeout(1500)

  // The picture was loaded, the document not asked for, nothing asked with HEAD.
  expect(asked).toEqual([{ method: 'GET', name: 'harbour.png' }])

  const fetched = () => asked.filter((a) => a.name === 'notes.pdf' && a.method === 'GET').length
  await doc.getByTestId('file-attachment-link').click()
  await expect.poll(fetched, { timeout: 10000 }).toBe(1)
  expect(asked.filter((a) => a.method === 'HEAD').map((a) => a.name)).toEqual(['notes.pdf'])
  await expect(doc.getByTestId('file-attachment-link')).toHaveCount(1)
  await expect(doc.locator(`a[href="${docLink}"]`)).toHaveCount(0)

  await doc.getByTestId('file-attachment-link').click()
  await expect(doc.locator(`a[href="${docLink}"]`)).toHaveCount(1, { timeout: 10000 })
  await expect(doc.getByTestId('file-attachment-link')).toHaveCount(0)
  await page.waitForTimeout(500)
  expect(asked.filter((a) => a.method === 'HEAD').map((a) => a.name)).toEqual(['notes.pdf', 'notes.pdf'])
  expect(fetched()).toBe(1)
  expect(downloads.length).toBeLessThanOrEqual(1)
  headAnswers = []
})
