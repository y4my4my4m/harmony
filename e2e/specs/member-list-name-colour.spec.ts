// Journey: a name has one colour in the member list and in chat, its highest coloured role's, as
// on Discord. Green is hoisted (#00ff00, position 5); Red sits above it, not hoisted (#ff0000,
// position 6).
//   - Hues (a whole list): Painter, online, holds both, is listed under Green, and the name is
//     red in the list and on Painter's message;
//   - Hues Big (400 present members, a windowed list): every other member holds Red too; the
//     rows drawn are red for those and green for the rest, at the top and after a scroll to the
//     end. The colours come from the roles the member pages carry: rows scrolled into view read
//     no member's roles (get_server_member_roles, user_roles).

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  assignRole,
  createUser,
  deleteUser,
  dismissAnnouncements,
  instanceDomain,
  loadApp,
  messageList,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
const RUN = Date.now().toString(36).slice(-6)
const BULK = 400
let viewer: SpecUser
let owner: SpecUser
let painter: SpecUser
let hues: SeededServer
let big: SeededServer
const roles = { hues: { green: '', red: '' }, big: { green: '', red: '' } }

async function insertChunked(table: string, rows: object[], size = 500): Promise<void> {
  for (let i = 0; i < rows.length; i += size) {
    const { error } = await admin.from(table).insert(rows.slice(i, i + size))
    if (error) throw new Error(`${table} insert at ${i}: ${error.message}`)
  }
}

async function seedRoles(serverId: string): Promise<{ green: string; red: string }> {
  const { data, error } = await admin.from('server_roles').insert([
    { server_id: serverId, name: 'Green', color: '#00ff00', hoist: true, position: 5, permissions: 0 },
    { server_id: serverId, name: 'Red', color: '#ff0000', hoist: false, position: 6, permissions: 0 },
  ]).select('id, name')
  if (error || data?.length !== 2) throw new Error(`roles: ${error?.message}`)
  return { green: data.find((r) => r.name === 'Green')!.id, red: data.find((r) => r.name === 'Red')!.id }
}

/** Presence rows as presence_publish leaves them; a device dated ahead outlives presence_sweep. */
async function seedOnline(ids: string[]): Promise<void> {
  const now = new Date().toISOString()
  const ahead = new Date(Date.now() + 24 * 3600_000).toISOString()
  await insertChunked('presence_devices', ids.map((id) => ({ profile_id: id, device_id: 'seed', is_mobile: false, last_seen_at: ahead })))
  await insertChunked('user_presence', ids.map((id) => ({
    profile_id: id, status: 1, online: true, is_mobile: false, last_seen_at: now,
    published_status: 1, published_mobile: false, published_at: now,
  })))
}

/** Member-role reads of a page: per-member role RPCs and user_roles table reads. */
function countRoleReads(page: Page): { memberRoles: number; userRoles: number; memberLists: number; asked: string[] } {
  const counts = { memberRoles: 0, userRoles: 0, memberLists: 0, asked: [] as string[] }
  page.on('request', (request) => {
    if (request.method() === 'OPTIONS' || request.method() === 'HEAD') return
    const url = request.url()
    if (url.includes('/rest/v1/rpc/get_server_member_roles')) {
      counts.memberRoles += 1
      counts.asked.push(request.postData() ?? '')
    }
    if (url.includes('/rest/v1/user_roles')) counts.userRoles += 1
    if (url.includes('/rest/v1/rpc/get_server_member_list')) counts.memberLists += 1
  })
  return counts
}

const memberName = (page: Page, name: string) =>
  page.locator('.user-sidebar .user-item').filter({ hasText: name }).locator('.user-name')
const colorOf = (page: Page, name: string) =>
  memberName(page, name).first().evaluate((el) => getComputedStyle(el).color)
const groupHeaders = (page: Page, title: string) =>
  page.locator('.user-sidebar .group-header').filter({ hasText: title })

test.beforeAll(async () => {
  test.setTimeout(300_000)
  owner = await createUser(admin, 'mlco')
  viewer = await createUser(admin, 'mlcv')
  painter = await createUser(admin, 'mlcp')
  hues = await seedServer(admin, owner, `Hues ${RUN}`)
  big = await seedServer(admin, owner, `Hues Big ${RUN}`)
  await addMember(admin, viewer, hues.id)
  await addMember(admin, painter, hues.id)
  await addMember(admin, viewer, big.id)
  roles.hues = await seedRoles(hues.id)
  roles.big = await seedRoles(big.id)
  await assignRole(admin, hues.id, painter, roles.hues.green)
  await assignRole(admin, hues.id, painter, roles.hues.red)
  const { error } = await admin.from('messages').insert({
    channel_id: hues.generalChannelId,
    user_id: painter.id,
    content: [{ type: 'text', text: `hue check ${RUN}` }],
  })
  if (error) throw new Error(`message: ${error.message}`)

  const domain = await instanceDomain(admin)
  const profiles = Array.from({ length: BULK }, (_, i) => {
    const n = String(i).padStart(4, '0')
    return { username: `hb${RUN}${n}`, display_name: `Hue ${RUN} ${n}`, is_local: true, domain }
  })
  const { data: bulk, error: bulkError } = await admin.from('profiles').insert(profiles).select('id, display_name')
  if (bulkError || bulk?.length !== BULK) throw new Error(`profiles: ${bulkError?.message}`)
  const ordered = bulk.sort((a, b) => a.display_name.localeCompare(b.display_name))
  await insertChunked('user_servers', ordered.map((p) => ({ user_id: p.id, server_id: big.id, status: 'accepted' })))
  await insertChunked('user_roles', ordered.flatMap((p, i) => [
    { user_id: p.id, role_id: roles.big.green, server_id: big.id },
    ...(i % 2 === 0 ? [{ user_id: p.id, role_id: roles.big.red, server_id: big.id }] : []),
  ]))
  await seedOnline([painter.id, ...ordered.map((p) => p.id)])
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', hues?.id ?? '')
  await admin.from('servers').delete().eq('id', big?.id ?? '')
  await admin.from('profiles').delete().like('username', `hb${RUN}%`)
  await deleteUser(admin, painter)
  await deleteUser(admin, viewer)
  await deleteUser(admin, owner)
})

test('a member listed under a hoisted role has the colour of a higher role, in the list and in chat', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, viewer)
  const reads = countRoleReads(page)
  await openChannel(page, hues.id, hues.generalChannelId)

  const author = messageList(page).locator('.message-item').filter({ hasText: `hue check ${RUN}` }).locator('.username')
  await expect(author).toHaveCount(1, { timeout: 30000 })
  await expect(memberName(page, painter.displayName)).toHaveCount(1, { timeout: 30000 })
  await expect(groupHeaders(page, 'Green')).toHaveCount(1)
  await expect.poll(() => author.evaluate((el) => getComputedStyle(el).color), { timeout: 15000 }).toBe('rgb(255, 0, 0)')
  await expect.poll(() => colorOf(page, painter.displayName), { timeout: 15000 }).toBe('rgb(255, 0, 0)')
  await page.waitForTimeout(2000)
  console.log(`[member-list-name-colour] Hues role reads ${JSON.stringify(reads)}`)
  // Roles asked before the member page answers are read in one batch, on 025ccbaa6 too.
  expect(reads.memberRoles).toBeLessThanOrEqual(1)
})

test('a windowed list of 400 colours its rows from the member pages, with no read of their roles', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, viewer)
  const reads = countRoleReads(page)
  await loadApp(page, `/chat/${big.id}/${big.generalChannelId}`, messageList(page))
  await dismissAnnouncements(page)

  await expect(groupHeaders(page, 'Green')).toHaveCount(1, { timeout: 30000 })
  await expect(groupHeaders(page, 'Green')).toContainText(`${BULK}`)
  await expect(memberName(page, `Hue ${RUN} 0000`)).toHaveCount(1, { timeout: 30000 })
  await expect(memberName(page, `Hue ${RUN} 0001`)).toHaveCount(1, { timeout: 30000 })
  await expect.poll(() => colorOf(page, `Hue ${RUN} 0000`), { timeout: 15000 }).toBe('rgb(255, 0, 0)')
  await expect.poll(() => colorOf(page, `Hue ${RUN} 0001`), { timeout: 15000 }).toBe('rgb(0, 255, 0)')
  await page.waitForTimeout(2000)
  // Roles asked before the member page answers are read in one batch (20 members), on
  // 025ccbaa6 too; the names drawn add no read.
  expect(reads.memberRoles).toBeLessThanOrEqual(1)
  expect(reads.userRoles).toBeLessThanOrEqual(1)
  const opened = { ...reads, asked: reads.asked.length }

  await test.step('rows scrolled into view take their colours from their pages: no role read', async () => {
    await page.locator('.user-sidebar .user-groups').evaluate((el) => { el.scrollTop = el.scrollHeight })
    await expect(memberName(page, `Hue ${RUN} 0399`)).toHaveCount(1, { timeout: 30000 })
    await expect(memberName(page, `Hue ${RUN} 0398`)).toHaveCount(1, { timeout: 30000 })
    await expect.poll(() => colorOf(page, `Hue ${RUN} 0398`), { timeout: 15000 }).toBe('rgb(255, 0, 0)')
    await expect.poll(() => colorOf(page, `Hue ${RUN} 0399`), { timeout: 15000 }).toBe('rgb(0, 255, 0)')
    await page.waitForTimeout(2000)
    console.log(`[member-list-name-colour] Hues Big role reads ${JSON.stringify({ opened, scrolled: { ...reads, asked: reads.asked.length } })}`)
    expect(reads.memberRoles).toBe(opened.memberRoles)
    expect(reads.userRoles).toBe(opened.userRoles)
  })
})
