// Journey: a role or override saved by a client before 1.9.10 keeps Manage Threads
// (keep_unnamed_permission_bits, 20261203100001).
//   - a 1.9.9 client saves a role as RoleService.updateRole of v1.9.9 does: one PATCH carrying
//     the mask of the 32 permissions it knows. Bit 32 stays, and the moderator still holds
//     MANAGE_THREADS. An override saved the same way keeps the bit in its allow;
//   - the owner turns Manage Threads off in this client's role editor and saves: the bit is
//     cleared, the client's harmony-permission-bits preference having named it;
//   - an override update carrying the preference replaces the whole allow.

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  assignRole,
  createUser,
  deleteUser,
  permissionMask,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
const MANAGE_THREADS = 2n ** 32n
// What a 1.9.9 client sends for this role: the names it knows, Manage Threads not among them.
const KNOWN = permissionMask(['VIEW_CHANNEL', 'MANAGE_CHANNELS', 'SEND_MESSAGES'])
const ROLE = 'Moderators'
let owner: SpecUser
let moderator: SpecUser
let server: SeededServer
let roleId = ''
let overrideId = ''

const permissionsOf = async () => {
  const { data } = await admin.from('server_roles').select('permissions').eq('id', roleId).single()
  return BigInt(data?.permissions ?? 0)
}
const overrideOf = async () => {
  const { data } = await admin.from('channel_permission_overrides')
    .select('allow_permissions, deny_permissions').eq('id', overrideId).single()
  return `${BigInt(data?.allow_permissions ?? 0)}/${BigInt(data?.deny_permissions ?? 0)}`
}

const pill = (page: Page, name: string) =>
  page.locator('.role-rail .role-pill')
    .filter({ has: page.locator('.role-pill-name', { hasText: new RegExp(`^${name}$`) }) })
const permToggle = (page: Page, label: string) =>
  page.locator('.perm-row')
    .filter({ has: page.locator('.perm-row-label', { hasText: new RegExp(`^${label}$`) }) })
    .locator('.toggle-switch')

test.beforeAll(async () => {
  owner = await createUser(admin, 'pbo')
  moderator = await createUser(admin, 'pbm')
  server = await seedServer(admin, owner, `Bits ${owner.username}`)
  await addMember(admin, moderator, server.id)
  // The role as the upgrade leaves it: Manage Channels with Manage Threads beside it.
  const role = await admin.from('server_roles')
    .insert({ server_id: server.id, name: ROLE, position: 5, permissions: (BigInt(KNOWN) | MANAGE_THREADS).toString() })
    .select('id').single()
  if (role.error || !role.data) throw new Error(`role: ${role.error?.message}`)
  roleId = role.data.id
  await assignRole(admin, server.id, moderator, roleId)
  const override = await admin.from('channel_permission_overrides')
    .insert({
      channel_id: server.generalChannelId, target_type: 'role', role_id: roleId,
      allow_permissions: (4n | MANAGE_THREADS).toString(), deny_permissions: '0',
    })
    .select('id').single()
  if (override.error || !override.data) throw new Error(`override: ${override.error?.message}`)
  overrideId = override.data.id
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, moderator)
})

test('a 1.9.9 client\'s role and override saves leave Manage Threads', async () => {
  const client = await userClient(owner)

  const saved = await client.from('server_roles')
    .update({ name: ROLE, color: '#112233', hoist: false, mentionable: true, permissions: KNOWN })
    .eq('id', roleId).select().single()
  expect(saved.error).toBeNull()
  expect(saved.data?.color).toBe('#112233')
  expect(await permissionsOf()).toBe(BigInt(KNOWN) | MANAGE_THREADS)

  const asModerator = await userClient(moderator)
  const held = await asModerator.rpc('get_user_permissions', {
    p_user_id: moderator.id, p_server_id: server.id, p_channel_id: server.generalChannelId,
  })
  expect(held.error).toBeNull()
  expect((held.data as Record<string, boolean>).MANAGE_THREADS).toBe(true)

  // setChannelOverride before its managed set: both masks written from the names the client knows.
  const override = await client.from('channel_permission_overrides')
    .update({ allow_permissions: '4', deny_permissions: '4096', updated_at: new Date().toISOString() })
    .eq('id', overrideId)
  expect(override.error).toBeNull()
  expect(await overrideOf()).toBe(`${4n | MANAGE_THREADS}/4096`)
})

test('this client\'s role editor turns Manage Threads off', async ({ page }) => {
  test.setTimeout(150_000)
  expect(await permissionsOf()).toBe(BigInt(KNOWN) | MANAGE_THREADS)

  await signIn(page, owner)
  await page.goto(`/server/${server.id}?section=roles`)
  await expect(page.locator('.role-rail .role-pill').first()).toBeVisible({ timeout: 30000 })
  await pill(page, ROLE).click()
  await expect(page.locator('.role-editor h3')).toHaveText(ROLE)
  await page.locator('.editor-tabs .tab-btn').filter({ hasText: 'Permissions' }).click()

  const threads = permToggle(page, 'Manage Threads')
  await expect(threads).toHaveAttribute('aria-checked', 'true')
  await threads.click()
  await expect(threads).toHaveAttribute('aria-checked', 'false')
  const patched = page.waitForResponse(
    (r) => r.url().includes('/rest/v1/server_roles') && r.request().method() === 'PATCH')
  await page.locator('.editor-footer .save-btn').click()
  const response = await patched
  expect(response.ok()).toBe(true)
  expect(response.request().headers().prefer).toContain('harmony-permission-bits=8589934591')
  expect(await permissionsOf()).toBe(BigInt(KNOWN))

  await page.goto(`/server/${server.id}?section=roles`)
  await pill(page, ROLE).click()
  await page.locator('.editor-tabs .tab-btn').filter({ hasText: 'Permissions' }).click()
  await expect(permToggle(page, 'Manage Threads')).toHaveAttribute('aria-checked', 'false')
  await expect(permToggle(page, 'Manage Channels')).toHaveAttribute('aria-checked', 'true')
})

test('an override update naming bit 32 replaces the whole allow', async () => {
  const client = await userClient(owner)
  const updated = await client.from('channel_permission_overrides')
    .update({ allow_permissions: '4', deny_permissions: '0', updated_at: new Date().toISOString() })
    .eq('id', overrideId)
    .setHeader('Prefer', 'harmony-permission-bits=8589934591')
  expect(updated.error).toBeNull()
  expect(await overrideOf()).toBe('4/0')
})
