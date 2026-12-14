// Journey: the status a person chooses belongs to the account (20261205200001_presence_platforms.sql).
// bob is signed in on two browsers, desk and laptop.
//
//   Do not disturb on the laptop    the desk keeps checking in and the choice holds; the desk
//                                   shows it after its next heartbeat
//   Invisible on the desk           the laptop shows it after its next heartbeat
//   Away on the laptop              a third browser opening leaves it away
//   an older app (three arguments)  its first heartbeat chooses nothing; later ones with the
//                                   status it showed change nothing; a status changed there is
//                                   taken by the browsers; its away after online marks that
//                                   device idle
//
// The stack runs no Realtime: a browser learns a choice made elsewhere from what its heartbeat
// answers. Each page's timers run on a clock the test advances, one heartbeat a minute.

import { test, expect, type Browser, type Page } from '@playwright/test'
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
let alice: SpecUser
let bob: SpecUser
let server: SeededServer

test.beforeAll(async () => {
  alice = await createUser(admin, 'pasa')
  bob = await createUser(admin, 'pasb')
  server = await seedServer(admin, alice, 'account status')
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

async function devices(): Promise<string[]> {
  const { data, error } = await admin.from('presence_devices').select('device_id, platform, idle').eq('profile_id', bob.id)
  if (error) throw new Error(`presence_devices: ${error.message}`)
  return (data ?? []).map((row) => `${row.device_id === 'old-app' ? 'old-app' : row.platform}${row.idle ? ':idle' : ''}`).sort()
}

interface Device {
  page: Page
  /** Bodies of this browser's presence_heartbeat calls. */
  beats: Array<Record<string, unknown>>
}

async function open(browser: Browser): Promise<Device> {
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.clock.install()
  const beats: Device['beats'] = []
  page.on('request', (request) => {
    if (request.url().endsWith('/rpc/presence_heartbeat')) beats.push(request.postDataJSON() ?? {})
  })
  await signIn(page, bob)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(ownRow(page)).toHaveCount(1, { timeout: 30_000 })
  return { page, beats }
}

/** A minute on this browser's clock: its next heartbeat, answered. */
async function heartbeat(device: Device): Promise<void> {
  const answered = device.page.waitForResponse((r) => r.url().endsWith('/rpc/presence_heartbeat'), { timeout: 30_000 })
  await device.page.clock.runFor(60_000)
  expect((await answered).ok()).toBe(true)
}

const ownRow = (page: Page) => page.locator('.user-sidebar .user-item').filter({ hasText: bob.displayName })

/**
 * presence_publish tells others once a second at most, and the stack runs no presence_sweep to
 * publish what it held back: a change right after one would stay unpublished here.
 */
const afterPublish = () => new Promise((resolve) => setTimeout(resolve, 1_200))

async function choose(device: Device, label: string): Promise<void> {
  await afterPublish()
  await device.page.locator('.user-status-container').click()
  await device.page.locator('.status-option').filter({ hasText: label }).click()
}

test('a status chosen on one device is the account\'s: it holds, and the other devices take it', async ({ browser }) => {
  test.setTimeout(420_000)
  const desk = await open(browser)
  const laptop = await open(browser)
  await expect.poll(devices, { timeout: 30_000 }).toEqual(['web', 'web'])
  await expect.poll(status).toBe('1:1')

  await test.step('Do not disturb on the laptop holds while the desk keeps checking in', async () => {
    await choose(laptop, 'Do not disturb')
    await expect.poll(status, { timeout: 15_000 }).toBe('3:3')
    await expect(ownRow(laptop.page).locator('.avatar-status.status-busy')).toHaveCount(1)

    for (let minute = 0; minute < 3; minute++) {
      await heartbeat(desk)
      expect(await status()).toBe('3:3')
    }
    // The desk shows what the account holds.
    await expect(ownRow(desk.page).locator('.avatar-status.status-busy')).toHaveCount(1)
    await expect(ownRow(desk.page).locator('.avatar-status.status-online')).toHaveCount(0)
  })

  await test.step('Invisible on the desk reaches the laptop with its next heartbeat', async () => {
    await choose(desk, 'Invisible')
    await expect.poll(status, { timeout: 15_000 }).toBe('4:0')
    await heartbeat(laptop)
    expect(await status()).toBe('4:0')
    await expect(ownRow(laptop.page)).toHaveClass(/offline-user/)
    await heartbeat(desk)
    expect(await status()).toBe('4:0')
  })

  await test.step('Away on the laptop stays away when a third browser opens', async () => {
    await choose(laptop, 'Away')
    await expect.poll(status, { timeout: 15_000 }).toBe('2:2')
    const phone = await open(browser)
    await expect.poll(devices, { timeout: 30_000 }).toEqual(['web', 'web', 'web'])
    expect(await status()).toBe('2:2')
    await heartbeat(phone)
    expect(await status()).toBe('2:2')
    await expect(ownRow(phone.page).locator('.avatar-status.status-away')).toHaveCount(1)
    expect(phone.beats.length).toBeGreaterThanOrEqual(2)
    expect(phone.beats.filter((body) => 'p_status' in body)).toEqual([])
    await phone.page.context().close()
  })

  await test.step('an older app: the status it shows is chosen when it changes there', async () => {
    const app = await userClient(bob)
    const beat = async (p_status: number) => {
      await afterPublish()
      const { data, error } = await app.rpc('presence_heartbeat', { p_device_id: 'old-app', p_status, p_is_mobile: true })
      if (error) throw new Error(`old app heartbeat: ${error.message}`)
      return data
    }
    // It opens showing Online: it reads no status from the account, and its first beat chooses nothing.
    expect(await beat(1)).toBe(2)
    expect(await status()).toBe('2:2')
    await heartbeat(laptop)
    await expect(ownRow(laptop.page).locator('.avatar-status.status-away')).toHaveCount(1)

    // Away chosen on the laptop after it: the Online it keeps sending changes nothing.
    await choose(laptop, 'Away')
    await expect.poll(status, { timeout: 15_000 }).toBe('2:2')
    expect(await beat(1)).toBe(2)
    expect(await beat(1)).toBe(2)
    expect(await status()).toBe('2:2')

    // Do not disturb picked in the old app.
    expect(await beat(3)).toBe(3)
    expect(await status()).toBe('3:3')
    await heartbeat(laptop)
    await expect(ownRow(laptop.page).locator('.avatar-status.status-busy')).toHaveCount(1)
    await heartbeat(desk)
    await expect(ownRow(desk.page).locator('.avatar-status.status-busy')).toHaveCount(1)
    expect(await status()).toBe('3:3')

    // Online picked there, then its device idle: away as status 2 marks the device, not the account.
    expect(await beat(1)).toBe(1)
    expect(await beat(2)).toBe(1)
    expect(await status()).toBe('1:1')
    expect((await devices()).filter((d) => d.startsWith('old-app'))).toEqual(['old-app:idle'])
    expect(await beat(1)).toBe(1)
    expect((await devices()).filter((d) => d.startsWith('old-app'))).toEqual(['old-app'])
  })

  // No browser heartbeat carried a status in the whole journey.
  expect(desk.beats.length).toBeGreaterThanOrEqual(6)
  expect([...desk.beats, ...laptop.beats].filter((body) => 'p_status' in body)).toEqual([])

  await desk.page.context().close()
  await laptop.page.context().close()
})
