// Journey: a phone whose app the OS suspended in the background shows online as soon as the
// person opens it again, and not before. On resume the page runs its overdue timers, possibly
// before visibilitychange: the idle check leaves the device active (ActivityTracker check), and the
// heartbeat tick sends nothing from a hidden page past its idle time (userDataService
// startHeartbeat). A push that wakes the app in the background publishes nothing, and no idle
// heartbeat goes ahead of the active one, whose publish presence_publish's 1 s limit would hold.
// After pushes in a row one can; the active heartbeat goes again past that limit.
//
// page.clock.fastForward jumps bob's paused clock ten minutes and runs each overdue timer once,
// as a resumed WebView does; visibilitychange follows. The database's clock is real: the lapse of
// the suspended device is written into presence_devices and the sweep run by hand. The stack runs
// no Realtime: presence:update broadcasts are counted as the rows realtime.send writes for the
// server's server-presence topic, and alice reloads to read bob.

import { execFileSync } from 'node:child_process'
import { test, expect, type Browser, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  openChannel,
  signIn,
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

function sql(query: string): string {
  const project = process.env.E2E_PROJECT || 'hme2e'
  const cid = execFileSync('docker', ['ps', '-q',
    '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=db']).toString().trim()
  if (!cid) throw new Error(`no db container for project ${project}`)
  return execFileSync('docker', ['exec', '-i', cid, 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-tAc', query]).toString().trim()
}

test.beforeAll(async () => {
  alice = await createUser(admin, 'phra')
  bob = await createUser(admin, 'phrb')
  server = await seedServer(admin, alice, 'phone resume')
  await addMember(admin, bob, server.id)
})

test.afterAll(async () => {
  if (server) await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, alice)
  await deleteUser(admin, bob)
})

/** Statuses of the presence:update rows written for alice's server about bob, oldest first. */
function broadcasts(): string[] {
  const rows = sql(`SELECT string_agg(payload->>'status', ',' ORDER BY inserted_at) FROM realtime.messages
                     WHERE topic = 'server-presence:${server.id}' AND payload->>'user_id' = '${bob.id}'`)
  return rows ? rows.split(',') : []
}

/** bob as published: `online:status:mobile`. */
const published = () => sql(`SELECT online || ':' || published_status || ':' || published_mobile
                              FROM public.user_presence WHERE profile_id = '${bob.id}'`)

/** p_idle of every presence_heartbeat the page sends. */
function heartbeats(page: Page): { take: () => boolean[] } {
  const seen: boolean[] = []
  page.on('request', (request) => {
    if (!new URL(request.url()).pathname.endsWith('/rpc/presence_heartbeat')) return
    seen.push(request.postDataJSON()?.p_idle === true)
  })
  return { take: () => seen.splice(0) }
}

async function phonePage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ userAgent: IPHONE_UA, viewport: { width: 390, height: 844 }, hasTouch: true })
  const page = await context.newPage()
  await page.clock.install()
  await signIn(page, bob)
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000))
  return page
}

async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate((state) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden ? 'hidden' : 'visible')
}

/** bob's row in alice's member list, read afresh. */
async function bobRow(page: Page) {
  await openChannel(page, server.id, server.generalChannelId)
  const row = page.locator('.user-sidebar .user-item').filter({ hasText: bob.displayName })
  await expect(row).toHaveCount(1, { timeout: 30_000 })
  return row
}

test('a phone opened after ten minutes suspended sends no idle heartbeat and shows online', async ({ browser, page }) => {
  test.setTimeout(360_000)
  await signIn(page, alice)
  const phone = await phonePage(browser)
  const beats = heartbeats(phone)
  await expect.poll(published, { timeout: 75_000 }).toBe('true:1:true')

  await test.step('ten seconds in the background, then suspended until the device lapses', async () => {
    await setHidden(phone, true)
    await phone.clock.runFor(10_000)
    sql(`UPDATE public.presence_devices SET last_seen_at = now() - interval '200 seconds' WHERE profile_id = '${bob.id}'`)
    sql(`UPDATE public.user_presence SET published_at = now() - interval '2 seconds' WHERE profile_id = '${bob.id}'`)
    sql('SELECT public.presence_sweep()')
    expect(published()).toBe('false:0:false')
  })

  await test.step('opened ten minutes later: one active heartbeat, online with the phone', async () => {
    await phone.waitForTimeout(1_200)
    beats.take()
    const before = broadcasts().length
    await phone.clock.fastForward('10:00')
    await setHidden(phone, false)
    await expect.poll(published, { timeout: 15_000 }).toBe('true:1:true')
    await phone.waitForTimeout(2_000)
    expect(beats.take()).toEqual([false])
    expect(broadcasts().slice(before)).toEqual(['1'])
    const row = await bobRow(page)
    await expect(row.locator('[data-testid="avatar-status-phone"]')).toHaveCount(1)
    await expect(row.locator('.avatar-status.status-away')).toHaveCount(0)
  })

  for (const tap of ['01:00', '10:00']) {
    await test.step(`woken for a push, still offline; opened ${tap} later: one active heartbeat, online`, async () => {
      await setHidden(phone, true)
      await phone.clock.runFor(10_000)
      sql(`UPDATE public.presence_devices SET last_seen_at = now() - interval '200 seconds' WHERE profile_id = '${bob.id}'`)
      sql(`UPDATE public.user_presence SET published_at = now() - interval '2 seconds' WHERE profile_id = '${bob.id}'`)
      sql('SELECT public.presence_sweep()')
      expect(published()).toBe('false:0:false')
      await phone.waitForTimeout(1_200)
      beats.take()
      const before = broadcasts().length
      await phone.clock.fastForward('10:00')
      await phone.clock.runFor(12_000)
      await phone.waitForTimeout(2_000)
      expect(beats.take()).toEqual([])
      expect(published()).toBe('false:0:false')
      await phone.clock.fastForward(tap)
      await setHidden(phone, false)
      await expect.poll(published, { timeout: 15_000 }).toBe('true:1:true')
      await phone.waitForTimeout(2_000)
      expect(beats.take()).toEqual([false])
      expect(broadcasts().slice(before)).toEqual(['1'])
    })
  }

  await test.step('two pushes a minute apart, opened a minute after the last: online within two seconds', async () => {
    await setHidden(phone, true)
    await phone.clock.runFor(10_000)
    sql(`UPDATE public.presence_devices SET last_seen_at = now() - interval '200 seconds' WHERE profile_id = '${bob.id}'`)
    sql(`UPDATE public.user_presence SET published_at = now() - interval '2 seconds' WHERE profile_id = '${bob.id}'`)
    sql('SELECT public.presence_sweep()')
    expect(published()).toBe('false:0:false')
    await phone.waitForTimeout(1_200)
    beats.take()
    for (const asleep of ['10:00', '00:48']) {
      await phone.clock.fastForward(asleep)
      await phone.clock.runFor(12_000)
      await phone.waitForTimeout(1_000)
    }
    expect(beats.take()).toEqual([])
    expect(published()).toBe('false:0:false')
    await phone.clock.fastForward('01:00')
    await setHidden(phone, false)
    await phone.waitForTimeout(1_500)
    await phone.clock.runFor(2_000)
    await expect.poll(published, { timeout: 15_000 }).toBe('true:1:true')
    await phone.waitForTimeout(1_000)
    expect(beats.take().at(-1)).toBe(false)
    expect(published()).toBe('true:1:true')
  })

  await test.step('alice sees bob online with the phone', async () => {
    const row = await bobRow(page)
    await expect(row.locator('[data-testid="avatar-status-phone"]')).toHaveCount(1)
    await expect(row.locator('.avatar-status.status-away')).toHaveCount(0)
  })

  await test.step('two minutes in the background with the app running: idle, away', async () => {
    await setHidden(phone, true)
    await phone.clock.runFor(60_000)
    await phone.waitForTimeout(1_000)
    await phone.clock.runFor(60_000)
    await expect.poll(published, { timeout: 15_000 }).toBe('true:2:false')
    // The request event can reach the test after the row it wrote: poll the capture too.
    const sent: boolean[] = []
    await expect.poll(() => {
      sent.push(...beats.take())
      return sent.filter((idle) => idle).length
    }, { timeout: 5_000 }).toBe(1)
  })

  await test.step('then suspended past the idle window and opened ten minutes later: online at once', async () => {
    sql(`UPDATE public.presence_devices SET last_seen_at = now() - interval '400 seconds' WHERE profile_id = '${bob.id}'`)
    sql(`UPDATE public.user_presence SET published_at = now() - interval '2 seconds' WHERE profile_id = '${bob.id}'`)
    sql('SELECT public.presence_sweep()')
    expect(published()).toBe('false:0:false')
    await phone.waitForTimeout(1_200)
    beats.take()
    const before = broadcasts().length
    await phone.clock.fastForward('10:00')
    await setHidden(phone, false)
    await expect.poll(published, { timeout: 15_000 }).toBe('true:1:true')
    await phone.waitForTimeout(2_000)
    expect(beats.take()).toEqual([false])
    expect(broadcasts().slice(before)).toEqual(['1'])
    const row = await bobRow(page)
    await expect(row.locator('[data-testid="avatar-status-phone"]')).toHaveCount(1)
    await expect(row.locator('.avatar-status.status-away')).toHaveCount(0)
  })

  await phone.context().close()
})
