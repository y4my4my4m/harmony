// Journey: Manage Threads in a category's template. Edit category → Permissions sets Manage
// Threads apart from Manage Channels: the save names every bit the client knows (the
// harmony-permission-bits preference), so set_category_permissions keeps the change
// (20261214100001), and the category's synced channel follows.
//   - Mods holds Manage Channels and Manage Threads in the template; the owner sets Manage
//     Threads to Inherit. The template and the channel keep Manage Channels alone.
//   - The owner allows Manage Threads alone to @everyone. The template and the channel hold it.
//
// Manage Channels is bit 2 (4), Manage Threads bit 32 (4294967296).

import { test, expect, type Locator, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  grantRole,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let owner: SpecUser
let mod: SpecUser
let server: SeededServer
let modsRoleId = ''
let everyoneRoleId = ''
let categoryId = ''
let channelId = ''

const header = (page: Page, name: string) =>
  page.locator('.channel-sidebar .category-header').filter({
    has: page.locator('.category-name').getByText(name, { exact: true }),
  })

/** The template's rows as "<role>:<allow>/<deny>", @everyone named "everyone". */
async function templateOf(): Promise<string[]> {
  const { data, error } = await admin
    .from('channel_category_permission_overrides')
    .select('allow_permissions, deny_permissions, server_roles(name, is_default)')
    .eq('category_id', categoryId)
  expect(error).toBeNull()
  return (data ?? [])
    .map((o: any) => `${o.server_roles?.is_default ? 'everyone' : o.server_roles?.name}:${o.allow_permissions}/${o.deny_permissions}`)
    .sort()
}

/** The synced channel's overrides, as templateOf. */
async function channelOf(): Promise<string[]> {
  const { data, error } = await admin
    .from('channel_permission_overrides')
    .select('allow_permissions, deny_permissions, server_roles(name, is_default)')
    .eq('channel_id', channelId)
  expect(error).toBeNull()
  return (data ?? [])
    .map((o: any) => `${o.server_roles?.is_default ? 'everyone' : o.server_roles?.name}:${o.allow_permissions}/${o.deny_permissions}`)
    .sort()
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'cmo')
  mod = await createUser(admin, 'cmm')
  server = await seedServer(admin, owner, `Threads ${owner.username}`)
  await addMember(admin, mod, server.id)
  modsRoleId = await grantRole(admin, server.id, mod, { name: 'Mods', position: 1, permissions: [] })
  const { data: everyone } = await admin.from('server_roles').select('id').eq('server_id', server.id).eq('is_default', true).single()
  everyoneRoleId = everyone!.id

  const client = await userClient(owner)
  const category = await client.from('channel_categories').insert({ server_id: server.id, name: 'Stage', order: 2 }).select('id').single()
  if (category.error || !category.data) throw new Error(`category: ${category.error?.message}`)
  categoryId = category.data.id
  const row = await admin.from('channel_category_permission_overrides').insert({
    category_id: categoryId, target_type: 'role', role_id: modsRoleId,
    allow_permissions: 4294967300, deny_permissions: 0,
  })
  if (row.error) throw new Error(`template: ${row.error.message}`)
  const created = await client.rpc('create_channel', {
    p_server_id: server.id, p_name: 'stage-chat', p_type: 0, p_category: categoryId, p_private: false, p_allowed_role_ids: [],
  })
  if (created.error) throw new Error(`channel: ${created.error.message}`)
  channelId = (created.data as { id: string }).id
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, mod)
  await deleteUser(admin, owner)
})

async function openPermissions(page: Page): Promise<Locator> {
  await header(page, 'Stage').click({ button: 'right' })
  await page.locator('.context-menu .context-menu-item').filter({ hasText: 'Edit category' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit category' })
  await expect(dialog).toBeVisible({ timeout: 15000 })
  await dialog.getByRole('tab', { name: 'Permissions' }).click()
  const editor = dialog.getByTestId('permission-role-editor')
  await expect(editor.getByRole('heading', { name: 'everyone', exact: true })).toBeVisible({ timeout: 15000 })
  return dialog
}

/** Saves the dialog; returns the Prefer header of the set_category_permissions call. */
async function save(page: Page, dialog: Locator): Promise<string | undefined> {
  const request = page.waitForRequest((r) => r.url().includes('/rest/v1/rpc/set_category_permissions'))
  await dialog.getByRole('button', { name: 'Save changes' }).click()
  const prefer = (await request).headers()['prefer']
  await expect(dialog).toBeHidden({ timeout: 15000 })
  return prefer
}

test('Manage Threads changes apart from Manage Channels in a category template', async ({ page }) => {
  test.setTimeout(150_000)
  expect(await templateOf()).toEqual(['Mods:4294967300/0'])
  expect(await channelOf()).toEqual(['Mods:4294967300/0'])

  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)

  await test.step('Mods: Manage Threads to Inherit, Manage Channels stays', async () => {
    const dialog = await openPermissions(page)
    const editor = dialog.getByTestId('permission-role-editor')
    await editor.locator('.perm-role-pill').filter({ hasText: 'Mods' }).click()
    await expect(editor.getByRole('heading', { name: 'Mods', exact: true })).toBeVisible()
    const threads = editor.getByRole('radiogroup', { name: 'Manage Threads', exact: true })
    await expect(threads.getByRole('radio', { name: 'Allow' })).toHaveAttribute('aria-checked', 'true')
    await threads.getByRole('radio', { name: 'Inherit' }).click()
    await expect(threads.getByRole('radio', { name: 'Inherit' })).toHaveAttribute('aria-checked', 'true')
    expect(await save(page, dialog)).toBe('harmony-permission-bits=8589934591')
    await expect.poll(templateOf, { timeout: 15000 }).toEqual(['Mods:4/0'])
    await expect.poll(channelOf, { timeout: 15000 }).toEqual(['Mods:4/0'])
  })

  await test.step('@everyone: Manage Threads allowed alone', async () => {
    const dialog = await openPermissions(page)
    const editor = dialog.getByTestId('permission-role-editor')
    const threads = editor.getByRole('radiogroup', { name: 'Manage Threads', exact: true })
    await expect(threads.getByRole('radio', { name: 'Inherit' })).toHaveAttribute('aria-checked', 'true')
    await threads.getByRole('radio', { name: 'Allow' }).click()
    expect(await save(page, dialog)).toBe('harmony-permission-bits=8589934591')
    await expect.poll(templateOf, { timeout: 15000 }).toEqual(['Mods:4/0', 'everyone:4294967296/0'])
    await expect.poll(channelOf, { timeout: 15000 }).toEqual(['Mods:4/0', 'everyone:4294967296/0'])
  })

  await test.step('the tab reads both back', async () => {
    const dialog = await openPermissions(page)
    const editor = dialog.getByTestId('permission-role-editor')
    await expect(editor.getByRole('radiogroup', { name: 'Manage Threads', exact: true }).getByRole('radio', { name: 'Allow' }))
      .toHaveAttribute('aria-checked', 'true')
    await editor.locator('.perm-role-pill').filter({ hasText: 'Mods' }).click()
    await expect(editor.getByRole('radiogroup', { name: 'Manage Threads', exact: true }).getByRole('radio', { name: 'Inherit' }))
      .toHaveAttribute('aria-checked', 'true')
    await expect(editor.getByRole('radiogroup', { name: 'Manage Channel', exact: true }).getByRole('radio', { name: 'Allow' }))
      .toHaveAttribute('aria-checked', 'true')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
  })
})
