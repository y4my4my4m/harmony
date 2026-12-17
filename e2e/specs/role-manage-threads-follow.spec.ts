// Journey: a client before 1.9.10 moves Manage Threads with Manage Channels
// (keep_unnamed_permission_bits, 20261203100001). It knows 32 permissions and sends each role or
// override save as one PATCH carrying their mask, without the harmony-permission-bits preference:
//   - a save that removes Manage Channels from a role removes Manage Threads, and the moderator
//     holds neither, in the role editor of this client too; one that adds it back adds both;
//   - a save that keeps Manage Channels leaves Manage Threads as stored;
//   - an override save moving Manage Channels from allow to deny moves Manage Threads with it.
// No 1.9.9 client runs here: its saves are made as RoleService.updateRole and setChannelOverride
// of v1.9.9 make them.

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
const MANAGE_CHANNELS = BigInt(permissionMask(['MANAGE_CHANNELS']))
const BASE = BigInt(permissionMask(['VIEW_CHANNEL', 'SEND_MESSAGES']))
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
const held = async () => {
  const asModerator = await userClient(moderator)
  const { data, error } = await asModerator.rpc('get_user_permissions', {
    p_user_id: moderator.id, p_server_id: server.id, p_channel_id: null,
  })
  if (error) throw new Error(`get_user_permissions: ${error.message}`)
  const named = data as Record<string, boolean>
  return { channels: named.MANAGE_CHANNELS, threads: named.MANAGE_THREADS }
}
/** RoleService.updateRole of v1.9.9: the whole role, the mask of the 32 permissions it knows. */
const saveAs199 = async (permissions: bigint) => {
  const client = await userClient(owner)
  const { error } = await client.from('server_roles')
    .update({ name: ROLE, color: '#99AAB5', hoist: false, mentionable: true, permissions: permissions.toString() })
    .eq('id', roleId)
  if (error) throw new Error(`save: ${error.message}`)
}

const pill = (page: Page, name: string) =>
  page.locator('.role-rail .role-pill')
    .filter({ has: page.locator('.role-pill-name', { hasText: new RegExp(`^${name}$`) }) })
const permToggle = (page: Page, label: string) =>
  page.locator('.perm-row')
    .filter({ has: page.locator('.perm-row-label', { hasText: new RegExp(`^${label}$`) }) })
    .locator('.toggle-switch')

test.beforeAll(async () => {
  owner = await createUser(admin, 'mtfo')
  moderator = await createUser(admin, 'mtfm')
  server = await seedServer(admin, owner, `Threads follow ${owner.username}`)
  await addMember(admin, moderator, server.id)
  const role = await admin.from('server_roles')
    .insert({ server_id: server.id, name: ROLE, position: 5, permissions: (BASE | MANAGE_CHANNELS | MANAGE_THREADS).toString() })
    .select('id').single()
  if (role.error || !role.data) throw new Error(`role: ${role.error?.message}`)
  roleId = role.data.id
  await assignRole(admin, server.id, moderator, roleId)
  const override = await admin.from('channel_permission_overrides')
    .insert({
      channel_id: server.generalChannelId, target_type: 'role', role_id: roleId,
      allow_permissions: (MANAGE_CHANNELS | MANAGE_THREADS).toString(), deny_permissions: '0',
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

test('a 1.9.9 save removing Manage Channels removes Manage Threads', async ({ page }) => {
  test.setTimeout(150_000)
  await saveAs199(BASE)
  expect(await permissionsOf()).toBe(BASE)
  expect(await held()).toEqual({ channels: false, threads: false })

  await signIn(page, owner)
  await page.goto(`/server/${server.id}?section=roles`)
  await expect(page.locator('.role-rail .role-pill').first()).toBeVisible({ timeout: 30000 })
  await pill(page, ROLE).click()
  await expect(page.locator('.role-editor h3')).toHaveText(ROLE)
  await page.locator('.editor-tabs .tab-btn').filter({ hasText: 'Permissions' }).click()
  await expect(permToggle(page, 'Manage Channels')).toHaveAttribute('aria-checked', 'false')
  await expect(permToggle(page, 'Manage Threads')).toHaveAttribute('aria-checked', 'false')
})

test('one adding it back adds both, and one keeping it keeps Manage Threads as stored', async () => {
  await saveAs199(BASE | MANAGE_CHANNELS)
  expect(await permissionsOf()).toBe(BASE | MANAGE_CHANNELS | MANAGE_THREADS)
  expect(await held()).toEqual({ channels: true, threads: true })

  // This client separates them: Manage Threads off, Manage Channels on.
  const client = await userClient(owner)
  const split = await client.from('server_roles')
    .update({ permissions: (BASE | MANAGE_CHANNELS).toString() })
    .eq('id', roleId)
    .setHeader('Prefer', 'harmony-permission-bits=8589934591')
  expect(split.error).toBeNull()
  expect(await permissionsOf()).toBe(BASE | MANAGE_CHANNELS)

  await saveAs199(BASE | MANAGE_CHANNELS | BigInt(permissionMask(['ADD_REACTIONS'])))
  expect(await permissionsOf()).toBe(BASE | MANAGE_CHANNELS | BigInt(permissionMask(['ADD_REACTIONS'])))
})

test('an override moving Manage Channels from allow to deny moves Manage Threads', async () => {
  const client = await userClient(owner)
  const saved = await client.from('channel_permission_overrides')
    .update({ allow_permissions: '0', deny_permissions: MANAGE_CHANNELS.toString(), updated_at: new Date().toISOString() })
    .eq('id', overrideId)
  expect(saved.error).toBeNull()
  expect(await overrideOf()).toBe(`0/${MANAGE_CHANNELS | MANAGE_THREADS}`)
})
