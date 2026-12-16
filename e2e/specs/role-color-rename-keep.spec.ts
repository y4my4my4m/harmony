// Journey: a role saved in Role settings keeps the colour its picker left alone.
//   - the owner holds Painted (hoisted, position 1000, #ff0000), above the seeded Admin role
//     (999, #e74c3c): the owner's name is red in the member list and in chat;
//   - the owner renames Painted and saves: the PATCH carries no colour, the stored colour stays
//     #ff0000, and the member list and chat still draw the name red;
//   - a colour picked in the editor is sent and stored.

import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  assignRole,
  createUser,
  deleteUser,
  messageList,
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
let roleId = ''

const storedRole = async () =>
  (await admin.from('server_roles').select('name, color').eq('id', roleId).single()).data as { name: string; color: string | null }

const chatName = (page: Page) =>
  messageList(page).locator('.message-item').filter({ hasText: `paint check ${RUN}` }).locator('.username')
const memberName = (page: Page) =>
  page.locator('.user-sidebar .user-item').filter({ hasText: owner.displayName }).locator('.user-name')
const colorOf = async (page: Page, locator: ReturnType<typeof chatName>) =>
  locator.first().evaluate((el) => getComputedStyle(el).color)

async function expectRed(page: Page): Promise<void> {
  await expect(chatName(page)).toHaveCount(1, { timeout: 30000 })
  await expect(memberName(page)).toHaveCount(1, { timeout: 30000 })
  await expect.poll(() => colorOf(page, chatName(page)), { timeout: 15000 }).toBe('rgb(255, 0, 0)')
  await expect.poll(() => colorOf(page, memberName(page)), { timeout: 15000 }).toBe('rgb(255, 0, 0)')
}

async function openRoles(page: Page): Promise<void> {
  await page.locator('.channel-sidebar .server-name').click()
  await page.getByRole('menuitem', { name: 'Server settings' }).click()
  await page.locator('#server-settings-sidebar').getByRole('button', { name: 'Roles' }).click()
}

/** Saves the selected role and returns the PATCH body it sent. */
async function saveRole(page: Page): Promise<Record<string, unknown>> {
  const saved = page.waitForResponse(
    (r) => r.url().includes('/rest/v1/server_roles') && r.request().method() === 'PATCH', { timeout: 15000 })
  await page.locator('.editor-footer .save-btn').click()
  const response = await saved
  expect(response.ok()).toBe(true)
  return response.request().postDataJSON() as Record<string, unknown>
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'rcrk')
  server = await seedServer(admin, owner, `Repaint ${RUN}`)
  const role = await admin.from('server_roles')
    .insert({ server_id: server.id, name: `Painted ${RUN}`, color: '#ff0000', hoist: true, position: 1000, permissions: 0 })
    .select('id').single()
  if (role.error || !role.data) throw new Error(`role: ${role.error?.message}`)
  roleId = role.data.id
  await assignRole(admin, server.id, owner, roleId)
  const { error } = await admin.from('messages').insert({
    channel_id: server.generalChannelId,
    user_id: owner.id,
    content: [{ type: 'text', text: `paint check ${RUN}` }],
  })
  if (error) throw new Error(`message: ${error.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
})

test('renaming a role keeps its colour; the member list and chat draw the same colour', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)

  await test.step('the name is red in the member list and in chat', async () => {
    await expectRed(page)
  })

  await test.step('a rename sends no colour and the stored colour stays', async () => {
    await openRoles(page)
    await page.locator('.role-rail .role-pill').filter({ hasText: `Painted ${RUN}` }).click()
    const name = page.locator('.role-editor input[type="text"]').first()
    await expect(name).toHaveValue(`Painted ${RUN}`, { timeout: 15000 })
    await name.fill(`Repainted ${RUN}`)
    const body = await saveRole(page)
    expect(body).toMatchObject({ name: `Repainted ${RUN}` })
    expect(Object.keys(body)).not.toContain('color')
    expect(await storedRole()).toEqual({ name: `Repainted ${RUN}`, color: '#ff0000' })
    await expect(page.locator('.role-rail .role-pill').filter({ hasText: `Repainted ${RUN}` })).toHaveCount(1)
  })

  await test.step('back in the channel, the member list and chat still draw it red', async () => {
    await page.getByRole('button', { name: 'Back', exact: true }).last().click()
    await expectRed(page)
  })

  await test.step('a picked colour is sent and stored', async () => {
    await openRoles(page)
    await page.locator('.role-rail .role-pill').filter({ hasText: `Repainted ${RUN}` }).click()
    const hex = page.locator('.role-editor').getByTestId('color-hex')
    await hex.fill('#00AA00')
    await hex.press('Enter')
    const body = await saveRole(page)
    expect(String(body.color).toLowerCase()).toBe('#00aa00')
    expect((await storedRole()).color?.toLowerCase()).toBe('#00aa00')
  })
})
