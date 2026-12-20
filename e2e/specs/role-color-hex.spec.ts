// Journey: a role colour is hex (server_role_color_checked, 20261216100002).
//   - the server's owner, a MANAGE_ROLES holder, PATCHes a role colour to url(...) through the REST
//     API as a modified client would: refused with 22023, the colour stays;
//   - the same owner sets a hex colour through the same path, and the role editor shows it;
//   - a service-role writer (federation, imports, the bot gateway) giving url(...) stores no colour.

import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  createUser,
  deleteUser,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
const RUN = Date.now().toString(36).slice(-6)
let owner: SpecUser
let server: SeededServer
let roleId = ''

const storedColor = async (id: string) =>
  (await admin.from('server_roles').select('color').eq('id', id).single()).data?.color

async function patchColor(page: Page, token: string, color: string) {
  return page.request.patch(`${process.env.E2E_SUPABASE_URL}/rest/v1/server_roles?id=eq.${roleId}`, {
    headers: {
      apikey: process.env.E2E_SUPABASE_ANON_KEY ?? '',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    data: { color },
  })
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'rcho')
  server = await seedServer(admin, owner, `Role colours ${RUN}`)
  const role = await admin.from('server_roles')
    .insert({ server_id: server.id, name: `Painted ${RUN}`, color: '#336699', position: 1, permissions: 0 })
    .select('id').single()
  if (role.error || !role.data) throw new Error(`role: ${role.error?.message}`)
  roleId = role.data.id
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
})

test('a client write of a non-hex role colour is refused; hex passes; a service write stores none', async ({ page }) => {
  test.setTimeout(120_000)
  const session = (await (await userClient(owner)).auth.getSession()).data.session
  if (!session) throw new Error('no session')

  await test.step('url(...) through PATCH /server_roles is refused and the colour stays', async () => {
    const refused = await patchColor(page, session.access_token, 'url(https://evil.e2e.test/p)')
    expect(refused.status()).toBe(400)
    expect((await refused.json()).code).toBe('22023')
    expect(await storedColor(roleId)).toBe('#336699')
  })

  await test.step('a hex colour through the same path is stored and drawn in the role editor', async () => {
    const stored = await patchColor(page, session.access_token, '#aa5500')
    expect(stored.status()).toBe(200)
    expect(await storedColor(roleId)).toBe('#aa5500')
    await signIn(page, owner)
    await openChannel(page, server.id, server.generalChannelId)
    await page.locator('.channel-sidebar .server-name').click()
    await page.getByRole('menuitem', { name: 'Server settings' }).click()
    await page.locator('#server-settings-sidebar').getByRole('button', { name: 'Roles' }).click()
    const dot = page.locator('.role-rail .role-pill').filter({ hasText: `Painted ${RUN}` }).locator('.role-color')
    await expect(dot).toHaveCount(1, { timeout: 15000 })
    await expect(dot).toHaveCSS('background-color', 'rgb(170, 85, 0)')
  })

  await test.step('a service-role write of url(...) stores no colour', async () => {
    const synced = await admin.from('server_roles')
      .insert({ server_id: server.id, name: `Synced ${RUN}`, color: 'url(https://evil.e2e.test/q)', position: 2, permissions: 0 })
      .select('color').single()
    expect(synced.error).toBeNull()
    expect(synced.data?.color).toBeNull()
  })
})
