// Journey: the share dialog's server and channel pickers. The owner picks one server, then
// another while the first server's channels still load; the channel list is the second server's,
// also once the first answer arrives, and Add shares with the channel picked there.
// Slowness is played by page.route() holding the first server's channel read.

import { randomUUID } from 'node:crypto'
import { test, expect, type Route } from '@playwright/test'
import {
  addChannel,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

// page.route() does not see requests the app's service worker makes.
test.use({ serviceWorkers: 'block' })

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)
const HOLD_MS = 4000

const admin = adminClient()
let owner: SpecUser
let first: SeededServer
let second: SeededServer
let fileId: string
let betaId: string

test.beforeAll(async () => {
  owner = await createUser(admin, 'dssw')
  first = await seedServer(admin, owner, `First ${owner.username}`)
  second = await seedServer(admin, owner, `Second ${owner.username}`)
  await addChannel(admin, first, 'alpha-room')
  betaId = await addChannel(admin, second, 'beta-room')

  const client = await userClient(owner)
  const path = `u/${owner.id}/${randomUUID()}.png`
  const { error } = await client.storage.from('message_media').upload(path, PNG, { contentType: 'image/png', metadata: { name: 'harbor.png' } })
  if (error) throw new Error(`upload: ${error.message}`)
  const { data, error: rowError } = await admin.from('drive_files').select('id').eq('path', path).single()
  if (rowError || !data) throw new Error(`drive_files row: ${rowError?.message}`)
  fileId = data.id
})

test.afterAll(async () => {
  await deleteUser(admin, owner)
})

test('a server picked while the previous one loads lists its own channels and shares with them', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, owner)
  await page.getByTestId('rail-drive').click()
  await dismissAnnouncements(page)
  await page.getByTestId('drive-layout-list').click()
  const row = page.getByTestId('drive-items').getByTestId('drive-file').filter({ hasText: 'harbor.png' })
  await expect(row).toBeVisible({ timeout: 30000 })
  await row.click()
  await page.getByTestId('drive-share-open').click()
  const dialog = page.getByTestId('drive-share-dialog')
  await expect(dialog.getByTestId('drive-link-url')).toHaveValue(/\/d\/[A-Za-z0-9_-]{24}$/, { timeout: 15000 })

  let held = false
  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  await page.route((url) => url.pathname.endsWith('/rest/v1/channels'), async (route: Route) => {
    const url = new URL(route.request().url())
    if (held || url.searchParams.get('server_id') !== `eq.${first.id}`) return route.fallback()
    held = true
    const response = await route.fetch()
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS))
    await route.fulfill({ response })
    release()
  })

  const serverPicker = dialog.getByTestId('drive-share-server')
  const channelPicker = dialog.getByTestId('drive-share-channel')
  await serverPicker.selectOption(first.id)
  await serverPicker.selectOption(second.id)
  await expect(channelPicker.locator('option', { hasText: '#beta-room' })).toHaveCount(1, { timeout: 15000 })
  await expect(channelPicker.locator('option', { hasText: '#alpha-room' })).toHaveCount(0)

  await released
  await page.waitForTimeout(1000)
  await expect(serverPicker).toHaveValue(second.id)
  await expect(channelPicker.locator('option', { hasText: '#beta-room' })).toHaveCount(1)
  await expect(channelPicker.locator('option', { hasText: '#alpha-room' })).toHaveCount(0)

  await channelPicker.selectOption({ label: '#beta-room' })
  await dialog.getByTestId('drive-share-add').click()
  const shares = dialog.getByTestId('drive-share-list').locator('li')
  await expect(shares).toHaveCount(1, { timeout: 15000 })
  await expect(shares).toContainText('beta-room')

  const { data: stored, error } = await admin.from('drive_shares').select('scope, target_id').eq('file_id', fileId).neq('scope', 'link')
  if (error) throw new Error(`drive_shares: ${error.message}`)
  expect(stored).toEqual([{ scope: 'channel', target_id: betaId }])
})
