// Journey: the unread badge on the tab icon of an instance with its own icon. The badge is drawn
// over that icon. Opening Server settings > Stickers reads the instance settings again: the badge
// stays, and after an admin changed the icon it is drawn over the new one. Marking the
// notifications read leaves the icon without a badge.
//
// Each read of the settings put the plain icon back, and the badge was gone until the unread count
// changed.

import { test, expect, type Page } from '@playwright/test'
import { adminClient, createUser, deleteUser, openChannel, seedServer, signIn, type SeededServer, type SpecUser } from './harness'

const BASE_URL = process.env.BASE_URL || 'http://localhost:5173'
const ICONS = { green: '#00ff00', blue: '#0000ff' } as const
type IconName = keyof typeof ICONS

const admin = adminClient()
let reader: SpecUser
let server: SeededServer
let savedIcon: Array<{ config_key: string; config_value: unknown; description: string | null }> = []

async function setIcon(name: IconName): Promise<void> {
  const { error } = await admin.from('instance_config')
    .upsert({ config_key: 'instance_icon', config_value: `${BASE_URL}/e2e-icon-${name}.svg` }, { onConflict: 'config_key' })
  if (error) throw new Error(`instance_icon: ${error.message}`)
}

/** The tab icon as drawn: its colour away from the badge, and whether the red badge is on it. */
async function tabIcon(page: Page): Promise<string> {
  return page.evaluate(async (icons) => {
    const image = new Image()
    image.src = document.querySelector<HTMLLinkElement>('link[rel="icon"][sizes="32x32"]')!.href
    try {
      await image.decode()
    } catch {
      return 'not loaded'
    }
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 32
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    ctx.drawImage(image, 0, 0, 32, 32)
    const { data } = ctx.getImageData(0, 0, 32, 32)
    const at = (28 * 32 + 3) * 4
    const base = `#${[...data.slice(at, at + 3)].map((v) => v.toString(16).padStart(2, '0')).join('')}`
    let red = 0
    for (let i = 0; i < data.length; i += 4) if (data[i] > 180 && data[i + 1] < 120 && data[i + 2] < 120) red++
    const name = Object.entries(icons).find(([, colour]) => colour === base)?.[0] ?? base
    return red > 20 ? `${name} with badge` : name
  }, ICONS)
}

test.beforeAll(async () => {
  const { data, error } = await admin.from('instance_config').select('config_key, config_value, description').eq('config_key', 'instance_icon')
  if (error) throw new Error(`instance_icon: ${error.message}`)
  savedIcon = data ?? []
  reader = await createUser(admin, 'favi')
  server = await seedServer(admin, reader, `Icon ${reader.username}`)
  const { error: insertError } = await admin.from('notifications').insert({
    user_id: reader.id,
    type: 'server_join_rejected',
    data: {
      server: { id: crypto.randomUUID(), name: 'Elsewhere', ap_id: 'https://chat.example/servers/aa' },
      reason: 'Federation is disabled on this server',
    },
  })
  if (insertError) throw new Error(`notification: ${insertError.message}`)
})

test.afterAll(async () => {
  await admin.from('instance_config').delete().eq('config_key', 'instance_icon')
  if (savedIcon.length) await admin.from('instance_config').insert(savedIcon)
  await deleteUser(admin, reader)
})

test('the unread badge stays on the instance icon when the settings are read again', async ({ page }) => {
  test.setTimeout(150_000)
  await page.route('**/e2e-icon-*.svg', (route) => {
    const name = /e2e-icon-(\w+)\.svg/.exec(route.request().url())![1] as IconName
    return route.fulfill({
      contentType: 'image/svg+xml',
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="${ICONS[name]}"/></svg>`,
    })
  })
  await setIcon('green')
  await signIn(page, reader)
  await openChannel(page, server.id, server.generalChannelId)
  await expect.poll(() => tabIcon(page), { timeout: 30_000 }).toBe('green with badge')

  const nav = page.locator('#server-settings-sidebar')
  const openStickers = async () => {
    const settingsRead = page.waitForResponse((response) =>
      response.url().includes('/rest/v1/instance_config') && response.request().method() === 'GET', { timeout: 30_000 })
    await nav.getByRole('button', { name: 'Stickers' }).click()
    await settingsRead
    await expect(page.getByTestId('server-stickers')).toBeVisible({ timeout: 15_000 })
  }

  await test.step('the same icon read again keeps the badge', async () => {
    await page.locator('.channel-sidebar .server-name').click()
    await page.getByRole('menuitem', { name: 'Server settings' }).click()
    await openStickers()
    await page.waitForTimeout(1_000)
    expect(await tabIcon(page)).toBe('green with badge')
  })

  await test.step('a changed icon takes the badge over', async () => {
    await setIcon('blue')
    await nav.getByRole('button', { name: 'Roles' }).click()
    await openStickers()
    await expect.poll(() => tabIcon(page), { timeout: 15_000 }).toBe('blue with badge')
  })

  await test.step('reading the notifications leaves the icon alone', async () => {
    await openChannel(page, server.id, server.generalChannelId)
    await expect.poll(() => tabIcon(page), { timeout: 30_000 }).toBe('blue with badge')
    await page.getByTestId('notification-bell').click()
    await page.getByTestId('notification-mark-read').click()
    await expect.poll(() => tabIcon(page), { timeout: 15_000 }).toBe('blue')
  })
})
