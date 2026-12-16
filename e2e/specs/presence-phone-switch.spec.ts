// Journey: a phone that switches to another app and back within 120 s changes nothing others
// see (ActivityTracker HIDDEN_AWAY_AFTER_MS). bob uses the app on his phone; alice shows their
// server's member list. A five-second switch sends no idle heartbeat and publishes nothing; two
// minutes in the background send one idle heartbeat and alice sees bob away.
//
// bob's phone runs on a paused clock the test advances, a minute at a time: a heartbeat waits for
// the one in flight 30 s at most (userDataService PRESENCE_WAIT_MS), and one longer advance would
// spend that wait before the request in flight is answered.
//
// The stack runs no Realtime: presence:update broadcasts are counted as the rows
// realtime.send writes for the server's server-presence topic, and alice reloads to read bob.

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
  alice = await createUser(admin, 'phsa')
  bob = await createUser(admin, 'phsb')
  server = await seedServer(admin, alice, 'phone switch')
  await addMember(admin, bob, server.id)
})

test.afterAll(async () => {
  if (server) await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, alice)
  await deleteUser(admin, bob)
})

/** presence:update rows written for alice's server about bob. */
function broadcasts(): number {
  return Number(sql(`SELECT count(*) FROM realtime.messages
                      WHERE topic = 'server-presence:${server.id}' AND payload->>'user_id' = '${bob.id}'`))
}

async function published(): Promise<string> {
  const { data, error } = await admin
    .from('user_presence')
    .select('published_status, published_mobile, published_at')
    .eq('profile_id', bob.id)
    .maybeSingle()
  if (error) throw new Error(`user_presence: ${error.message}`)
  return data ? `${data.published_status}:${data.published_mobile}` : 'none'
}

async function publishedAt(): Promise<string | null> {
  const { data } = await admin.from('user_presence').select('published_at').eq('profile_id', bob.id).maybeSingle()
  return data?.published_at ?? null
}

async function devices(): Promise<string[]> {
  const { data, error } = await admin.from('presence_devices').select('platform, idle').eq('profile_id', bob.id)
  if (error) throw new Error(`presence_devices: ${error.message}`)
  return (data ?? []).map((row) => `${row.platform}${row.idle ? ':idle' : ''}`).sort()
}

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

test('a phone switching apps for five seconds publishes nothing; two minutes away shows away', async ({ browser, page }) => {
  test.setTimeout(300_000)
  await signIn(page, alice)
  const phone = await phonePage(browser)
  const beats = heartbeats(phone)
  await expect.poll(devices, { timeout: 30_000 }).toEqual(['mobile'])
  await expect.poll(published, { timeout: 75_000 }).toBe('1:true')

  const row = await bobRow(page)
  await expect(row.locator('[data-testid="avatar-status-phone"]')).toHaveCount(1)

  await test.step('five seconds in another app: no idle heartbeat, nothing published', async () => {
    beats.take()
    const sent = broadcasts()
    const at = await publishedAt()
    await setHidden(phone, true)
    await phone.clock.runFor(5_000)
    await setHidden(phone, false)
    await phone.waitForTimeout(3_000)

    expect(beats.take().filter((idle) => idle)).toHaveLength(0)
    expect(broadcasts() - sent).toBe(0)
    expect(await publishedAt()).toBe(at)
    expect(await devices()).toEqual(['mobile'])

    const again = await bobRow(page)
    await expect(again.locator('[data-testid="avatar-status-phone"]')).toHaveCount(1)
    await expect(again.locator('.avatar-status.status-away')).toHaveCount(0)
  })

  await test.step('two minutes in another app: one idle heartbeat, away', async () => {
    beats.take()
    const sent = broadcasts()
    await setHidden(phone, true)
    await phone.clock.runFor(60_000)
    await phone.waitForTimeout(1_000)
    await phone.clock.runFor(60_000)
    await expect.poll(devices, { timeout: 15_000 }).toEqual(['mobile:idle'])
    await expect.poll(published, { timeout: 15_000 }).toBe('2:false')

    expect(beats.take().filter((idle) => idle)).toHaveLength(1)
    expect(broadcasts() - sent).toBe(1)
    const away = await bobRow(page)
    await expect(away.locator('.avatar-status.status-away')).toHaveCount(1)
    await expect(away.locator('[data-testid="avatar-status-phone"]')).toHaveCount(0)
  })

  await phone.context().close()
})
