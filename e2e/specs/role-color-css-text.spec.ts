// Journey: a role colour a service-role writer (a bot through the gateway, federation, an import)
// gives as CSS text is stored as hex (harmony_private.css_color_hex, 20261216100002), and the app
// draws it.
//   - "red", "rgb(0, 128, 0)", "hsl(240, 100%, 50%)" and Discord's integer 16711680 store as hex;
//     url(...) stores no colour;
//   - the owner holds the "red" role above the seeded Admin role: the author name of their message
//     is red in chat, and the role editor draws each converted colour.

import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  grantRole,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
const RUN = Date.now().toString(36).slice(-6)
let owner: SpecUser
let server: SeededServer
let redRole = ''

const written: Array<[string, string, string | null]> = [
  [`Green ${RUN}`, 'rgb(0, 128, 0)', '#008000'],
  [`Blue ${RUN}`, 'hsl(240, 100%, 50%)', '#0000ff'],
  [`Integer ${RUN}`, '16711680', '#ff0000'],
  [`Url ${RUN}`, 'url(https://evil.e2e.test/p)', null],
]

test.beforeAll(async () => {
  owner = await createUser(admin, 'rcss')
  server = await seedServer(admin, owner, `CSS colours ${RUN}`)
  redRole = await grantRole(admin, server.id, owner, { name: `Red ${RUN}`, position: 1000, permissions: ['VIEW_CHANNEL'] })
  const { error } = await admin.from('messages').insert({
    channel_id: server.generalChannelId,
    user_id: owner.id,
    content: [{ type: 'text', text: 'named red' }],
  })
  if (error) throw new Error(`message: ${error.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
})

const authorName = (page: Page) =>
  page.locator('[data-testid="message-list"] .message-item').filter({ hasText: 'named red' }).locator('.username')
const rolePill = (page: Page, name: string) => page.locator('.role-rail .role-pill').filter({ hasText: name })

test('role colours written as CSS text are stored as hex and drawn', async ({ page }) => {
  test.setTimeout(150_000)

  await test.step('a service-role writer stores each colour as hex, url(...) as none', async () => {
    const red = await admin.from('server_roles').update({ color: 'red' }).eq('id', redRole).select('color').single()
    expect(red.error).toBeNull()
    expect(red.data?.color).toBe('#ff0000')
    const rows = await admin.from('server_roles')
      .insert(written.map(([name, color], i) => ({ server_id: server.id, name, color, position: 2 + i, permissions: 0 })))
      .select('name, color')
    expect(rows.error).toBeNull()
    expect(rows.data).toHaveLength(written.length)
    const stored = new Map((rows.data ?? []).map((r) => [r.name as string, r.color as string | null]))
    for (const [name, , want] of written) expect(stored.get(name)).toBe(want)
  })

  await test.step('the owner\'s name is red in chat', async () => {
    await signIn(page, owner)
    await openChannel(page, server.id, server.generalChannelId)
    await dismissAnnouncements(page)
    await expect(authorName(page)).toHaveCount(1, { timeout: 30000 })
    await expect.poll(() => authorName(page).evaluate((el) => getComputedStyle(el).color), { timeout: 15000 })
      .toBe('rgb(255, 0, 0)')
  })

  await test.step('the role editor draws the converted colours', async () => {
    await page.locator('.channel-sidebar .server-name').click()
    await page.getByRole('menuitem', { name: 'Server settings' }).click()
    await page.locator('#server-settings-sidebar').getByRole('button', { name: 'Roles' }).click()
    for (const [name, want] of [[`Red ${RUN}`, 'rgb(255, 0, 0)'], [`Green ${RUN}`, 'rgb(0, 128, 0)'],
                                [`Blue ${RUN}`, 'rgb(0, 0, 255)'], [`Integer ${RUN}`, 'rgb(255, 0, 0)']]) {
      const dot = rolePill(page, name).locator('.role-color')
      await expect(dot).toHaveCount(1, { timeout: 15000 })
      await expect(dot).toHaveCSS('background-color', want)
    }
    await expect(rolePill(page, `Url ${RUN}`)).toHaveCount(1)
  })
})
