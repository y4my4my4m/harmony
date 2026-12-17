// Journey: a server template keeps forums and Manage Threads (20261203100003).
//   - the owner exports a server with a forum and three roles: Manage Channels with Manage
//     Threads, Manage Channels alone, Manage Threads alone, and an override granting Manage
//     Threads alone. The file's permission masks hold bits 0 to 31, which every version reads;
//     Manage Threads (bit 32) travels in permissions_high and allow_high;
//   - another user creates a server from the file: it has the forum, each role holds Manage
//     Threads as the source's does, and the role editor shows it so.

import fs from 'fs'
import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  channelRow,
  createUser,
  deleteUser,
  permissionMask,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
const MANAGE_THREADS = 2n ** 32n
const MANAGE_CHANNELS = BigInt(permissionMask(['MANAGE_CHANNELS']))
const BASE = BigInt(permissionMask(['VIEW_CHANNEL', 'SEND_MESSAGES']))
const NAMED = 2n ** 33n - 1n
const ROLES: Record<string, bigint> = {
  Moderators: BASE | MANAGE_CHANNELS | MANAGE_THREADS,
  Helpers: BASE | MANAGE_CHANNELS,
  Keepers: BASE | MANAGE_THREADS,
}
let owner: SpecUser
let importer: SpecUser
let server: SeededServer

const pill = (page: Page, name: string) =>
  page.locator('.role-rail .role-pill')
    .filter({ has: page.locator('.role-pill-name', { hasText: new RegExp(`^${name}$`) }) })
const permToggle = (page: Page, label: string) =>
  page.locator('.perm-row')
    .filter({ has: page.locator('.perm-row-label', { hasText: new RegExp(`^${label}$`) }) })
    .locator('.toggle-switch')

/** Role name -> named permission bits, roles other than @everyone and Admin. */
async function roleBits(serverId: string): Promise<Record<string, string>> {
  const { data } = await admin.from('server_roles').select('name, permissions, is_default, is_admin').eq('server_id', serverId)
  return Object.fromEntries((data ?? []).filter((r) => !r.is_default && !r.is_admin)
    .map((r) => [r.name, (BigInt(r.permissions) & NAMED).toString()]))
}

async function overrideBits(serverId: string): Promise<string[]> {
  const { data } = await admin.from('channel_permission_overrides')
    .select('allow_permissions, deny_permissions, server_roles!inner(name, server_id, is_default), channels!inner(name)')
    .eq('server_roles.server_id', serverId).eq('server_roles.is_default', false)
  return (data ?? []).map((o: any) => `${o.channels.name}/${o.server_roles.name}/${o.allow_permissions}/${o.deny_permissions}`).sort()
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'tmto')
  importer = await createUser(admin, 'tmti')
  server = await seedServer(admin, owner, `Threads template ${owner.username}`)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'help', type: 15, category: general?.category ?? null, description: 'Ask here.' })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  const tag = await admin.from('forum_tags').insert({ channel_id: forum.data.id, name: 'question', moderated: false, position: 0 })
  if (tag.error) throw new Error(`tag: ${tag.error.message}`)
  let position = 3
  for (const [name, permissions] of Object.entries(ROLES)) {
    const role = await admin.from('server_roles')
      .insert({ server_id: server.id, name, position: position++, permissions: permissions.toString() })
      .select('id').single()
    if (role.error || !role.data) throw new Error(`role ${name}: ${role.error?.message}`)
    if (name === 'Helpers') {
      const override = await admin.from('channel_permission_overrides').insert({
        channel_id: server.generalChannelId, target_type: 'role', role_id: role.data.id,
        allow_permissions: MANAGE_THREADS.toString(), deny_permissions: '0',
      })
      if (override.error) throw new Error(`override: ${override.error.message}`)
    }
  }
})

test.afterAll(async () => {
  for (const user of [owner, importer]) {
    if (!user) continue
    await admin.from('servers').delete().eq('owner', user.id)
    await deleteUser(admin, user)
  }
})

test('export and import keep forums and Manage Threads', async ({ browser }, testInfo) => {
  test.setTimeout(240_000)
  const saved = testInfo.outputPath(`${server.name}.harmony-template.json`)

  await test.step('the owner exports the template', async () => {
    const context = await browser.newContext()
    const page = await context.newPage()
    await signIn(page, owner)
    await page.goto(`/server/${server.id}?section=advanced`)
    const exportButton = page.locator('[data-testid="server-template-export-btn"]')
    await expect(exportButton).toBeVisible({ timeout: 30000 })
    const download = page.waitForEvent('download')
    await exportButton.click()
    await (await download).saveAs(saved)
    await context.close()

    const template = JSON.parse(fs.readFileSync(saved, 'utf8'))
    const masks = [
      ...template.roles.map((r: any) => r.permissions),
      ...template.channels.flatMap((c: any) => c.overrides.flatMap((o: any) => [o.allow, o.deny])),
    ].map((m: string) => BigInt(m))
    expect(masks.filter((m: bigint) => m >= 2n ** 32n)).toEqual([])
    const high = Object.fromEntries(template.roles.filter((r: any) => r.name in ROLES).map((r: any) => [r.name, r.permissions_high]))
    expect(high).toEqual({ Moderators: MANAGE_THREADS.toString(), Helpers: '0', Keepers: MANAGE_THREADS.toString() })
    const general = template.channels.find((c: any) => c.name === 'general')
    expect(general.overrides.map((o: any) => `${o.allow}+${o.allow_high}/${o.deny}+${o.deny_high}`))
      .toEqual([`0+${MANAGE_THREADS}/0+0`])
    expect(template.channels.filter((c: any) => c.type === 15).map((c: any) => c.name)).toEqual(['help'])
  })

  const context = await browser.newContext()
  const page = await context.newPage()
  let copyId = ''

  await test.step('another user creates a server from the file', async () => {
    await signIn(page, importer)
    await page.locator('[data-testid="empty-create-server"]').click()
    await expect(page.locator('[data-testid="create-server-name-input"]')).toBeVisible({ timeout: 15000 })
    await page.locator('[data-testid="create-server-template-input"]').setInputFiles(saved)
    await expect(page.locator('[data-testid="create-server-template-summary"]')).toContainText('3 roles')
    await page.locator('[data-testid="create-server-name-input"]').fill(`Copy ${importer.username}`)
    await page.locator('[data-testid="create-server-btn"]').click()
    await page.waitForURL(/\/chat\/[0-9a-f-]{36}\/[0-9a-f-]{36}/, { timeout: 30000 })
    copyId = page.url().split('/chat/')[1].split('/')[0]
    expect(copyId).not.toBe(server.id)
    await channelRow(page, 'help').click()
    await expect(page.getByTestId('forum-view').getByTestId('forum-tag-question')).toBeVisible({ timeout: 30000 })
  })

  await test.step('each role holds Manage Threads as the source\'s does', async () => {
    expect(await roleBits(copyId)).toEqual(Object.fromEntries(Object.entries(ROLES).map(([k, v]) => [k, v.toString()])))
    expect(await overrideBits(copyId)).toEqual([`general/Helpers/${MANAGE_THREADS}/0`])
  })

  await test.step('the role editor shows it', async () => {
    await page.goto(`/server/${copyId}?section=roles`)
    await expect(page.locator('.role-rail .role-pill').first()).toBeVisible({ timeout: 30000 })
    for (const [name, bits] of Object.entries(ROLES)) {
      await pill(page, name).click()
      await expect(page.locator('.role-editor h3')).toHaveText(name)
      await page.locator('.editor-tabs .tab-btn').filter({ hasText: 'Permissions' }).click()
      await expect(permToggle(page, 'Manage Threads'))
        .toHaveAttribute('aria-checked', String((bits & MANAGE_THREADS) !== 0n))
      await expect(permToggle(page, 'Manage Channels'))
        .toHaveAttribute('aria-checked', String((bits & MANAGE_CHANNELS) !== 0n))
    }
  })

  await context.close()
})
