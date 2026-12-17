// Journey: a 1.9.9 app (three-argument presence_heartbeat) resuming after its device row went keeps
// the status chosen in a browser (20261205200001_presence_platforms.sql, presence_device_statuses).
//
//   bob's browser picks Do not disturb   the app, opening with Online, chooses nothing
//   the app's own auto-offline            Invisible picked in the browser meanwhile; the app's
//                                         Online on resuming chooses nothing: alice sees bob offline
//   the app backgrounded past 150 s       Do not disturb picked in the browser meanwhile stands
//   a status picked in the app            chosen, also when picked while it was offline
//
// The stack runs no Realtime: the browser learns a choice made elsewhere from what its heartbeat
// answers, and alice reads presence when her page loads. The browser's timers run on a clock the
// test advances, one heartbeat a minute.

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  openChannel,
  signIn,
  userClient,
  type SeededServer,
  seedServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
const APP = 'app-199'
let alice: SpecUser
let bob: SpecUser
let server: SeededServer

test.beforeAll(async () => {
  alice = await createUser(admin, 'plra')
  bob = await createUser(admin, 'plrb')
  server = await seedServer(admin, alice, 'legacy resume')
  await addMember(admin, bob, server.id)
})

test.afterAll(async () => {
  await deleteUser(admin, alice)
  await deleteUser(admin, bob)
})

/** bob's chosen status and the one others are told: `chosen:published`. */
async function status(): Promise<string> {
  const { data, error } = await admin
    .from('user_presence')
    .select('status, published_status')
    .eq('profile_id', bob.id)
    .maybeSingle()
  if (error) throw new Error(`user_presence: ${error.message}`)
  return data ? `${data.status}:${data.published_status}` : 'none'
}

const bobRow = (page: Page) => page.locator('.user-sidebar .user-item').filter({ hasText: bob.displayName })

/** presence_publish tells others once a second at most. */
const afterPublish = () => new Promise((resolve) => setTimeout(resolve, 1_200))

/** A minute on the browser's clock: its next heartbeat, answered. */
async function heartbeat(page: Page): Promise<void> {
  const answered = page.waitForResponse((r) => r.url().endsWith('/rpc/presence_heartbeat'), { timeout: 30_000 })
  await page.clock.runFor(60_000)
  expect((await answered).ok()).toBe(true)
}

async function choose(page: Page, label: string): Promise<void> {
  await afterPublish()
  await page.locator('.user-status-container').click()
  await page.locator('.status-option').filter({ hasText: label }).click()
}

test('a 1.9.9 app resuming with the status it showed leaves the one chosen in the browser', async ({ browser }) => {
  test.setTimeout(300_000)
  const context = await browser.newContext()
  const desk = await context.newPage()
  await desk.clock.install()
  await signIn(desk, bob)
  await openChannel(desk, server.id, server.generalChannelId)
  await expect(bobRow(desk)).toHaveCount(1, { timeout: 30_000 })
  await expect.poll(status, { timeout: 30_000 }).toBe('1:1')

  const app = await userClient(bob)
  const beat = async (p_status: number) => {
    await afterPublish()
    const { data, error } = await app.rpc('presence_heartbeat', { p_device_id: APP, p_status, p_is_mobile: true })
    if (error) throw new Error(`app heartbeat: ${error.message}`)
    return data
  }
  const offline = async () => {
    await afterPublish()
    const { error } = await app.rpc('presence_offline', { p_device_id: APP })
    if (error) throw new Error(`app presence_offline: ${error.message}`)
  }
  const appRows = async () => {
    const { data, error } = await admin.from('presence_devices').select('device_id').eq('profile_id', bob.id).eq('device_id', APP)
    if (error) throw new Error(`presence_devices: ${error.message}`)
    return (data ?? []).length
  }

  await test.step('Do not disturb in the browser; the app opening with Online chooses nothing', async () => {
    await choose(desk, 'Do not disturb')
    await expect.poll(status, { timeout: 15_000 }).toBe('3:3')
    expect(await beat(1)).toBe(3)
    expect(await status()).toBe('3:3')
  })

  await test.step('Invisible in the browser during the app\'s auto-offline holds when the app resumes', async () => {
    await offline()
    expect(await appRows()).toBe(0)
    await choose(desk, 'Invisible')
    await expect.poll(status, { timeout: 15_000 }).toBe('4:0')
    expect(await beat(1)).toBe(4)
    expect(await beat(1)).toBe(4)
    expect(await status()).toBe('4:0')
    await heartbeat(desk)
    await expect(bobRow(desk)).toHaveClass(/offline-user/)

    const viewer = await browser.newContext()
    const page = await viewer.newPage()
    await signIn(page, alice)
    await openChannel(page, server.id, server.generalChannelId)
    await expect(bobRow(page)).toHaveCount(1, { timeout: 30_000 })
    await expect(bobRow(page)).toHaveClass(/offline-user/)
    await expect(bobRow(page).locator('.avatar-status.status-online')).toHaveCount(0)
    await viewer.close()
  })

  await test.step('Do not disturb in the browser while the app sat silent past 150 s holds when it resumes', async () => {
    const aged = await admin.from('presence_devices')
      .update({ last_seen_at: new Date(Date.now() - 151_000).toISOString() })
      .eq('profile_id', bob.id).eq('device_id', APP)
    if (aged.error) throw new Error(`age the app's device: ${aged.error.message}`)
    const swept = await admin.rpc('presence_sweep')
    if (swept.error) throw new Error(`presence_sweep: ${swept.error.message}`)
    expect(await appRows()).toBe(0)
    await choose(desk, 'Do not disturb')
    await expect.poll(status, { timeout: 15_000 }).toBe('3:3')
    expect(await beat(1)).toBe(3)
    expect(await status()).toBe('3:3')
    await heartbeat(desk)
    await expect(bobRow(desk).locator('.avatar-status.status-busy')).toHaveCount(1)
  })

  await test.step('a status picked in the app is chosen, also one picked while it was offline', async () => {
    expect(await beat(4)).toBe(4)
    expect(await status()).toBe('4:0')
    await heartbeat(desk)
    await expect(bobRow(desk)).toHaveClass(/offline-user/)
    await offline()
    expect(await beat(1)).toBe(1)
    expect(await status()).toBe('1:1')
    await heartbeat(desk)
    await expect(bobRow(desk).locator('.avatar-status.status-online')).toHaveCount(1)
  })

  await context.close()
})
