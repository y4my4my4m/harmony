// Journey: presence combined across one account's devices, as Discord shows it
// (20261205200001_presence_platforms.sql). bob signs in on a phone and on a desktop browser;
// alice reads him in her server's member list.
//
//   phone alone                     the phone in place of the dot
//   phone in the background         away after two minutes, with the dot
//   phone and an active browser     online, with the dot
//   "Show when I'm on my phone" off online, with the dot, from the phone alone
//
// The stack runs no Realtime: alice reloads once bob's published state has changed.

import { test, expect, type Browser, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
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

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'

test.beforeAll(async () => {
  alice = await createUser(admin, 'presa')
  bob = await createUser(admin, 'presb')
  server = await seedServer(admin, alice, 'presence platforms')
  await addMember(admin, bob, server.id)
})

test.afterAll(async () => {
  await deleteUser(admin, alice)
  await deleteUser(admin, bob)
})

/** bob as others are told: published status and phone. */
async function published(): Promise<string> {
  const { data, error } = await admin
    .from('user_presence')
    .select('published_status, published_mobile')
    .eq('profile_id', bob.id)
    .maybeSingle()
  if (error) throw new Error(`user_presence: ${error.message}`)
  return data ? `${data.published_status}:${data.published_mobile}` : 'none'
}

async function devices(): Promise<string[]> {
  const { data, error } = await admin
    .from('presence_devices')
    .select('platform, idle')
    .eq('profile_id', bob.id)
  if (error) throw new Error(`presence_devices: ${error.message}`)
  return (data ?? []).map((row) => `${row.platform}${row.idle ? ':idle' : ''}`).sort()
}

/** Waits for bob's published state, then reloads alice's member list and returns bob's row. */
async function bobSeenBy(page: Page, state: string) {
  await expect.poll(published, { timeout: 75_000 }).toBe(state)
  await openChannel(page, server.id, server.generalChannelId)
  const row = page.locator('.user-sidebar .user-item').filter({ hasText: bob.displayName })
  await expect(row).toBeVisible({ timeout: 30_000 })
  return row
}

async function phonePage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ userAgent: IPHONE_UA, viewport: { width: 390, height: 844 }, hasTouch: true })
  const page = await context.newPage()
  await page.clock.install()
  await signIn(page, bob)
  return page
}

async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate((state) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden ? 'hidden' : 'visible')
}

test('bob on his phone, in the background, at his desk, and with the phone turned off', async ({ browser, page }) => {
  test.setTimeout(420_000)
  await signIn(page, alice)

  const phone = await phonePage(browser)
  await expect.poll(devices, { timeout: 30_000 }).toEqual(['mobile'])

  await test.step('from the phone alone, alice sees the phone in place of the dot', async () => {
    const row = await bobSeenBy(page, '1:true')
    await expect(row.locator('[data-testid="avatar-status-phone"]')).toBeVisible()
    await expect(row.locator('.avatar-status.status-online:not(.status-phone)')).toHaveCount(0)
    // The ring is cut out of the picture, not painted, so the row's own colour shows around it.
    const mask = await row.locator('.avatar--phone .avatar-image').evaluate((el) => {
      const style = getComputedStyle(el) as CSSStyleDeclaration & { webkitMaskImage?: string }
      return style.maskImage || style.webkitMaskImage || ''
    })
    expect(mask).toContain('data:image/svg+xml')
    expect(await row.locator('[data-testid="avatar-status-phone"]').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
  })

  await test.step('the phone goes to the background: away after two minutes, without the phone', async () => {
    await setHidden(phone, true)
    await phone.clock.runFor(60_000)
    await phone.waitForTimeout(1_000)
    await phone.clock.runFor(60_000)
    await expect.poll(devices, { timeout: 15_000 }).toEqual(['mobile:idle'])
    const row = await bobSeenBy(page, '2:false')
    await expect(row.locator('.avatar-status.status-away')).toBeVisible()
    await expect(row.locator('[data-testid="avatar-status-phone"]')).toHaveCount(0)
    await expect(row.locator('.avatar--phone')).toHaveCount(0)

    await setHidden(phone, false)
    await expect.poll(devices, { timeout: 15_000 }).toEqual(['mobile'])
    await bobSeenBy(page, '1:true')
  })

  const desk = await browser.newContext().then((context) => context.newPage())
  await test.step('bob at a desktop browser as well: online with the dot', async () => {
    await signIn(desk, bob)
    await expect.poll(devices, { timeout: 30_000 }).toEqual(['mobile', 'web'])
    const row = await bobSeenBy(page, '1:false')
    await expect(row.locator('.avatar-status.status-online')).toBeVisible()
    await expect(row.locator('[data-testid="avatar-status-phone"]')).toHaveCount(0)
  })

  await test.step('bob turns the phone off in Privacy settings and leaves the desk: the dot stays', async () => {
    await desk.goto('/settings/privacy')
    await dismissAnnouncements(desk)
    const toggle = desk.locator('[data-testid="presence-phone-toggle"]')
    await expect(toggle).toHaveAttribute('aria-checked', 'true', { timeout: 30_000 })
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await expect.poll(async () => {
      const { data } = await admin.from('profiles').select('presence_show_mobile').eq('id', bob.id).single()
      return data?.presence_show_mobile
    }, { timeout: 15_000 }).toBe(false)

    await desk.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })))
    await expect.poll(devices, { timeout: 15_000 }).toEqual(['mobile'])
    await desk.context().close()

    const row = await bobSeenBy(page, '1:false')
    await expect(row.locator('.avatar-status.status-online')).toBeVisible()
    await expect(row.locator('[data-testid="avatar-status-phone"]')).toHaveCount(0)
  })

  await test.step('turned back on, the phone shows again without a heartbeat', async () => {
    const bobDb = await userClient(bob)
    const { error } = await bobDb.from('profiles').update({ presence_show_mobile: true }).eq('id', bob.id)
    expect(error).toBeNull()
    const row = await bobSeenBy(page, '1:true')
    await expect(row.locator('[data-testid="avatar-status-phone"]')).toBeVisible()
  })

  await phone.context().close()
})
