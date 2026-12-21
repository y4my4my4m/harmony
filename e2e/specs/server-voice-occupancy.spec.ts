// Journey: the rail's speaker on a server while someone is in one of its voice channels, as Discord
// draws it (20261221100001_server_voice_occupancy.sql).
//
// alice owns the server and bob is a member. lounge is open; crew denies View Channel to @everyone,
// so bob cannot see it. bob reads the rail:
//
//   alice in crew         no speaker: bob cannot see the channel
//   alice in lounge       the speaker, "in voice" in the server's name, and hovering lists lounge
//                         with alice, not crew
//   alice gone            no speaker
//
// The stack runs no Realtime: participant rows are written as the app writes them, and bob reloads
// (get_voice_occupancy on start). voice:occupancy, the push between reads, is pgTAP 458.
import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let alice: SpecUser
let bob: SpecUser
let server: SeededServer
const channels = { lounge: '', crew: '' }

async function must<T>(what: string, query: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await query
  if (error) throw new Error(`${what}: ${error.message}`)
  return data
}

test.beforeAll(async () => {
  alice = await createUser(admin, 'vacta')
  bob = await createUser(admin, 'vactb')
  server = await seedServer(admin, alice, 'voice occupancy')
  await addMember(admin, bob, server.id)
  const made = await must('voice channels', admin.from('channels').insert([
    { server_id: server.id, name: 'lounge', type: 1 },
    { server_id: server.id, name: 'crew', type: 1 },
  ]).select('id, name'))
  for (const row of made as Array<{ id: string; name: 'lounge' | 'crew' }>) channels[row.name] = row.id
  const everyone = await must('default role', admin.from('server_roles').select('id').eq('server_id', server.id).eq('is_default', true).single())
  await must('crew override', admin.from('channel_permission_overrides').insert({
    channel_id: channels.crew, target_type: 'role', role_id: (everyone as { id: string }).id, allow_permissions: 0, deny_permissions: 2,
  }))
})

test.afterAll(async () => {
  await admin.from('voice_channel_participants').delete().eq('server_id', server.id)
  await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, alice)
  await deleteUser(admin, bob)
})

async function join(channel: 'lounge' | 'crew') {
  await must(`alice joins ${channel}`, admin.from('voice_channel_participants').insert({
    channel_id: channels[channel], user_id: alice.id, server_id: server.id,
  }))
}

async function leave(channel: 'lounge' | 'crew') {
  await must(`alice leaves ${channel}`, admin.from('voice_channel_participants').delete()
    .eq('channel_id', channels[channel]).eq('user_id', alice.id))
}

const railEntry = (page: Page) => page.locator(`[data-rail-kind="server"][data-rail-id="${server.id}"]`)

async function reloadRail(page: Page) {
  await openChannel(page, server.id, server.generalChannelId)
  await expect(railEntry(page)).toBeVisible({ timeout: 30_000 })
}

test('the rail shows a speaker while someone is in a voice channel bob can see', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, bob)

  await test.step('alice in a channel bob cannot see: no speaker', async () => {
    await join('crew')
    await reloadRail(page)
    await page.waitForResponse((r) => r.url().includes('/rpc/get_voice_occupancy'), { timeout: 15_000 }).catch(() => {})
    await expect(railEntry(page).getByTestId('rail-voice-badge')).toHaveCount(0)
  })

  await test.step('alice in lounge: the speaker, said in the name, and the roster on hover', async () => {
    await join('lounge')
    await reloadRail(page)
    await expect(railEntry(page).getByTestId('rail-voice-badge')).toBeVisible({ timeout: 15_000 })
    await expect(railEntry(page)).toHaveAttribute('aria-label', /in voice/)
    await railEntry(page).hover()
    const roster = page.getByTestId('rail-voice-roster')
    await expect(roster).toBeVisible({ timeout: 10_000 })
    await expect(roster).toContainText('lounge')
    await expect(roster).toContainText(alice.displayName)
    await expect(roster).not.toContainText('crew')
  })

  await test.step('alice gone: no speaker', async () => {
    await leave('lounge')
    await leave('crew')
    await page.mouse.move(600, 400)
    await reloadRail(page)
    await page.waitForResponse((r) => r.url().includes('/rpc/get_voice_occupancy'), { timeout: 15_000 }).catch(() => {})
    await expect(railEntry(page).getByTestId('rail-voice-badge')).toHaveCount(0)
  })
})
