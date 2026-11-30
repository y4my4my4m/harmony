// Journey: play together across two instances (e2e/pair). Alice on a.test starts DrawinPhone in a
// DM with Bob on b.test; b.test receives the notice, Bob joins from it, both play a round on
// a.test's relay with each instance running its own copy of the game, Alice ends it and both
// notices read played. Then Bob starts DrawinPhone in a channel of Alice's server from b.test's
// copy of it; a.test hosts the session and Alice joins it there.
//
// Runs when e2e/pair/pair.sh is up; skipped otherwise. No Realtime: a notice reaches a page that
// loads the conversation after it arrived.

import { test, expect, type FrameLocator, type Page } from '@playwright/test'
import { deleteUser, type SpecUser } from './harness'
import { createUserOn, eventually, openOn, pairInstances, pairUp, remoteProfileOn, type Instance } from './pair'

test.use({ serviceWorkers: 'block' })
test.describe.configure({ mode: 'serial' })
test.skip(!pairUp(), 'the pair is down: run e2e/pair/pair.sh up')

let a: Instance
let b: Instance
let alice: SpecUser
let bob: SpecUser
let bobOnA = ''
let aliceOnB = ''
let dmOnA = ''
let dmOnB = ''
const serverId = crypto.randomUUID()
const channelId = crypto.randomUUID()

async function must<T extends { error: { message: string } | null }>(what: string, result: PromiseLike<T>): Promise<T> {
  const r = await result
  if (r.error) throw new Error(`${what}: ${r.error.message}`)
  return r
}

const game = (page: Page): FrameLocator => page.frameLocator('[data-testid="play-together-frame"]')

async function openActivities(page: Page): Promise<void> {
  await page.getByTestId('composer-attach').click()
  await page.getByTestId('upload-menu-activities').click()
}

async function scribble(page: Page): Promise<void> {
  const box = await game(page).locator('[data-testid="dp-canvas"]').boundingBox()
  if (!box) throw new Error('no canvas')
  const x = box.x + box.width * 0.3
  const y = box.y + box.height * 0.4
  await page.mouse.move(x, y)
  await page.mouse.down()
  for (let i = 1; i <= 12; i++) await page.mouse.move(x + i * 14, y + Math.sin(i) * 30, { steps: 2 })
  await page.mouse.up()
}

async function conversation(on: Instance, creator: string, other: string): Promise<string> {
  const made = await must('dm', on.admin.from('conversations').insert({ type: 'direct', created_by: creator }).select('id').single())
  await must('participants', on.admin.from('conversation_participants').insert([
    { conversation_id: made.data!.id, user_id: creator }, { conversation_id: made.data!.id, user_id: other },
  ]))
  return made.data!.id as string
}

test.beforeAll(async () => {
  ;({ a, b } = pairInstances())
  alice = await createUserOn(a, 'pfa')
  bob = await createUserOn(b, 'pfb')
  bobOnA = await remoteProfileOn(a, b, bob)
  aliceOnB = await remoteProfileOn(b, a, alice)
  for (const on of [a, b]) await must('app on', on.admin.from('activity_apps').update({ enabled: true }).eq('id', 'drawinphone'))
  dmOnA = await conversation(a, alice.id, bobOnA)
  dmOnB = await conversation(b, bob.id, aliceOnB)

  // Alice's server on a.test, Bob a member from b.test; b.test holds a copy of it.
  await must('server', a.admin.from('servers').insert({ id: serverId, name: `Arcade ${alice.username}`, owner: alice.id, is_local_server: true, federation_enabled: true }))
  await must('channel', a.admin.from('channels').insert({ id: channelId, server_id: serverId, name: 'games', type: 0 }))
  await must('members', a.admin.from('user_servers').insert([
    { server_id: serverId, user_id: alice.id, status: 'accepted' },
    { server_id: serverId, user_id: bobOnA, status: 'accepted', member_instance: 'b.test' },
  ]))
  const group = `https://a.test/servers/${serverId}`
  await must('copy', b.admin.from('servers').insert({
    id: serverId, name: `Arcade ${alice.username}`, owner: aliceOnB, is_local_server: false, federation_enabled: true,
    ap_id: group, federation_inbox_url: `${group}/inbox`, federation_domain: 'a.test', host_domain: 'a.test',
  }))
  await must('copy channel', b.admin.from('channels').insert({ id: channelId, server_id: serverId, name: 'games', type: 0, is_remote: true, ap_id: `${group}/channels/${channelId}` }))
  await must('copy member', b.admin.from('user_servers').insert({ server_id: serverId, user_id: bob.id, status: 'accepted', member_instance: 'b.test' }))
})

test.afterAll(async () => {
  test.setTimeout(120_000)
  if (!a || !b) return
  await a.admin.from('servers').delete().eq('id', serverId)
  await b.admin.from('servers').delete().eq('id', serverId)
  for (const [on, id] of [[a, dmOnA], [b, dmOnB]] as const) if (id) await on.admin.from('conversations').delete().eq('id', id)
  if (bobOnA) await a.admin.from('profiles').delete().eq('id', bobOnA)
  if (aliceOnB) await b.admin.from('profiles').delete().eq('id', aliceOnB)
  await deleteUser(a.admin, alice)
  await deleteUser(b.admin, bob)
})

test('Alice on a.test and Bob on b.test play DrawinPhone in their DM', async ({ browser }) => {
  test.setTimeout(240_000)
  const pa = await openOn(browser, a, alice)
  const pb = await openOn(browser, b, bob)

  await pa.page.goto(`/dm/${dmOnA}`)
  await openActivities(pa.page)
  await pa.page.getByTestId('play-together-app-drawinphone').click()
  await expect(game(pa.page).getByTestId('dp-lobby')).toBeVisible({ timeout: 30_000 })
  await expect(game(pa.page).getByTestId('dp-player')).toHaveCount(1)

  // a.test tells b.test; b.test holds the session in the DM it shares with Alice.
  const held = await eventually(async () => (await b.admin.from('remote_activity_sessions')
    .select('id, host_domain, status').eq('conversation_id', dmOnB).eq('status', 'active').maybeSingle()).data)
  expect(held.host_domain).toBe('a.test')

  await pb.page.goto(`/dm/${dmOnB}`)
  await expect(pb.page.locator('[data-system-type="activity_started"]')).toHaveCount(1, { timeout: 15_000 })
  await expect(pb.page.getByTestId('activity-system-host')).toHaveText(/a\.test/)
  await pb.page.getByTestId('activity-system-join').click()

  // Bob's own instance runs the game; a.test's relay carries it.
  await expect(game(pb.page).getByTestId('dp-lobby')).toBeVisible({ timeout: 30_000 })
  await expect(pb.page.getByTestId('play-together-hosted-on')).toContainText('a.test')
  await expect(game(pb.page).getByTestId('dp-player')).toHaveCount(2)
  await expect(game(pa.page).getByTestId('dp-player')).toHaveCount(2)

  await game(pa.page).getByTestId('dp-start').click()
  for (const [page, text] of [[pa.page, 'a cat surfing a wave'], [pb.page, 'a robot baking bread']] as const) {
    await game(page).getByTestId('dp-prompt-input').fill(text)
    await game(page).getByTestId('dp-submit').click()
  }
  for (const page of [pa.page, pb.page]) {
    await expect(game(page).getByTestId('dp-canvas')).toBeVisible({ timeout: 20_000 })
    await scribble(page)
    await game(page).getByTestId('dp-submit').click()
  }
  await expect(game(pa.page).getByTestId('dp-album')).toBeVisible({ timeout: 20_000 })
  await expect(game(pb.page).getByTestId('dp-album')).toContainText(/a cat surfing a wave|a robot baking bread/)

  await pa.page.getByTestId('play-together-end').click()
  await expect(pb.page.getByTestId('play-together-status')).toHaveText(/Ended/)
  await pb.page.getByTestId('play-together-leave').click()

  // The end reaches b.test; both notices read played, by two.
  await eventually(async () => (await b.admin.from('remote_activity_sessions').select('status').eq('id', held.id).single()).data?.status === 'ended' || null)
  await pb.page.reload()
  await expect(pb.page.locator('[data-system-type="activity_ended"]')).toHaveCount(1, { timeout: 15_000 })
  await expect(pb.page.locator('[data-system-type="activity_ended"]')).toContainText('2')
  await pa.page.reload()
  await expect(pa.page.locator('[data-system-type="activity_ended"]')).toHaveCount(1, { timeout: 15_000 })
  const row = await must('session', a.admin.from('activity_sessions').select('status, played_by').eq('id', held.id).single())
  expect(row.data!.status).toBe('ended')
  expect((row.data!.played_by as string[]).sort()).toEqual([alice.id, bobOnA].sort())

  await pa.context.close()
  await pb.context.close()
})

test('Bob starts DrawinPhone in a channel of Alice\'s server from b.test\'s copy, and Alice joins on a.test', async ({ browser }) => {
  test.setTimeout(180_000)
  const pb = await openOn(browser, b, bob)
  const pa = await openOn(browser, a, alice)

  await pb.page.goto(`/chat/${serverId}/${channelId}`)
  await openActivities(pb.page)
  await pb.page.getByTestId('play-together-app-drawinphone').click()
  await expect(game(pb.page).getByTestId('dp-lobby')).toBeVisible({ timeout: 30_000 })
  await expect(pb.page.getByTestId('play-together-hosted-on')).toContainText('a.test')

  // a.test hosts it, started by its profile of Bob.
  const session = await eventually(async () => (await a.admin.from('activity_sessions')
    .select('id, started_by, status').eq('channel_id', channelId).eq('status', 'active').maybeSingle()).data)
  expect(session.started_by).toBe(bobOnA)

  await pa.page.goto(`/chat/${serverId}/${channelId}`)
  await pa.page.getByTestId('play-together-join').click()
  await expect(game(pa.page).getByTestId('dp-player')).toHaveCount(2, { timeout: 30_000 })
  await expect(game(pb.page).getByTestId('dp-player')).toHaveCount(2)

  await pb.page.getByTestId('play-together-leave').click()
  await pa.page.getByTestId('play-together-leave').click()
  await pa.context.close()
  await pb.context.close()
})
