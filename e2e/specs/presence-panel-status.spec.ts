// Journey: the user panel (bottom left) shows the account's status, whichever device chose it
// (20261205200001_presence_platforms.sql). bob is signed in on two browsers, desk and laptop.
//
//   Do not disturb on the laptop   the desk's panel reads it after the desk's next heartbeat:
//                                  text, dot and avatar mark
//   Online on the desk             the laptop's panel reads it after its next heartbeat
//
// The stack runs no Realtime: a browser learns a choice made elsewhere from what its heartbeat
// answers. Each page's timers run on a clock the test advances, one heartbeat a minute.

import { test, expect, type Browser, type Page } from '@playwright/test'
import { adminClient, createUser, deleteUser, seedServer, openChannel, signIn, type SeededServer, type SpecUser } from './harness'

const admin = adminClient()
let bob: SpecUser
let server: SeededServer

test.beforeAll(async () => {
  bob = await createUser(admin, 'ppsb')
  server = await seedServer(admin, bob, 'panel status')
})

test.afterAll(async () => {
  if (server) await admin.from('servers').delete().eq('id', server.id)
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

async function open(browser: Browser): Promise<Page> {
  const page = await browser.newContext().then((context) => context.newPage())
  await page.clock.install()
  await signIn(page, bob)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(panel(page).locator('.user-status-container')).toHaveCount(1, { timeout: 30_000 })
  return page
}

const panel = (page: Page) => page.locator('[data-region="user"] .user-profile')

/** A minute on this browser's clock: its next heartbeat, answered. */
async function heartbeat(page: Page): Promise<void> {
  const answered = page.waitForResponse((r) => r.url().endsWith('/rpc/presence_heartbeat'), { timeout: 30_000 })
  await page.clock.runFor(60_000)
  expect((await answered).ok()).toBe(true)
}

/** The panel's status text, dot and avatar mark, each drawn once. */
async function expectPanel(page: Page, text: string, mark: string): Promise<void> {
  const p = panel(page)
  await expect(p.locator('.user-status-container .status-text')).toHaveText(text)
  await expect(p.locator(`.user-status-container .status-dot.status-${mark}`)).toHaveCount(1)
  await expect(p.locator('.user-status-container .status-dot')).toHaveCount(1)
  await expect(p.locator(`.avatar-wrapper .avatar-status.status-${mark}`)).toHaveCount(1)
  await expect(p.locator('.avatar-wrapper .avatar-status')).toHaveCount(1)
}

async function choose(page: Page, label: string): Promise<void> {
  // presence_publish tells others once a second at most.
  await new Promise((resolve) => setTimeout(resolve, 1_200))
  await panel(page).locator('.user-status-container').click()
  await panel(page).locator('.status-option').filter({ hasText: label }).click()
}

test('the user panel shows a status chosen on another device', async ({ browser }) => {
  test.setTimeout(240_000)
  const desk = await open(browser)
  const laptop = await open(browser)
  await expect.poll(status, { timeout: 30_000 }).toBe('1:1')
  await expectPanel(desk, 'Online', 'online')
  await expectPanel(laptop, 'Online', 'online')

  await test.step('Do not disturb on the laptop reaches the desk\'s panel', async () => {
    await choose(laptop, 'Do not disturb')
    await expect.poll(status, { timeout: 15_000 }).toBe('3:3')
    await expectPanel(laptop, 'Do not disturb', 'busy')
    await heartbeat(desk)
    await expectPanel(desk, 'Do not disturb', 'busy')
  })

  await test.step('Online on the desk reaches the laptop\'s panel', async () => {
    await choose(desk, 'Online')
    await expect.poll(status, { timeout: 15_000 }).toBe('1:1')
    await expectPanel(desk, 'Online', 'online')
    await heartbeat(laptop)
    await expectPanel(laptop, 'Online', 'online')
  })

  await desk.context().close()
  await laptop.context().close()
})
