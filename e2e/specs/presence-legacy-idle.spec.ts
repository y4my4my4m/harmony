// Journey: the desktop app on an instance without presence-platforms (1.9.9) keeps 1.9.9's idle
// rule (userDataService sendPresence). Such an instance keeps the status of the last heartbeat of
// any of the account's devices: from five minutes after its last input the app beats Away, as a
// 1.9.9 tab does, and at fifteen minutes it sends presence_offline and nothing more until input.
//
//   the app alone                  minute beats of status 1, from five minutes of status 2, then
//                                  presence_offline: alice sees bob away, then offline; a key
//                                  press lists him online at once
//   the app beside bob's browser   the same requests; bob stays online, nothing is published
//
// The app is this page with a stand-in for the Tauri IPC (window.__TAURI_INTERNALS__) and a
// stored instance whose capabilities lack presence-platforms, as /instance-info answers them too.
// The stack is 1.9.10, whose three-argument heartbeat marks an idle device itself: what alice sees
// here holds for either rule of the app; the requests tell them apart. bob's app runs on a paused
// clock the test advances, a minute at a time. The stack runs no Realtime: alice reloads to read
// bob.

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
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

function sql(query: string): string {
  const project = process.env.E2E_PROJECT || 'hme2e'
  const cid = execFileSync('docker', ['ps', '-q',
    '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=db']).toString().trim()
  if (!cid) throw new Error(`no db container for project ${project}`)
  return execFileSync('docker', ['exec', '-i', cid, 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-tAc', query]).toString().trim()
}

/** The app's capabilities (instanceCapabilities KNOWN_CAPABILITIES) without presence-platforms. */
function capabilities(): string[] {
  const source = readFileSync('src/services/instanceCapabilities.ts', 'utf8')
  const list = /KNOWN_CAPABILITIES = \[([\s\S]*?)\] as const/.exec(source)?.[1] ?? ''
  const known = [...list.matchAll(/'([a-z-]+)'/g)].map((m) => m[1])
  if (!known.includes('presence-platforms')) throw new Error('KNOWN_CAPABILITIES not read')
  return known.filter((name) => name !== 'presence-platforms')
}

test.beforeAll(async () => {
  alice = await createUser(admin, 'plia')
  bob = await createUser(admin, 'plib')
  server = await seedServer(admin, alice, 'legacy idle')
  await addMember(admin, bob, server.id)
})

test.afterAll(async () => {
  if (server) await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, alice)
  await deleteUser(admin, bob)
})

/** bob's app: the Tauri IPC answers every command with null; the instance lacks presence-platforms. */
async function appPage(browser: Browser): Promise<Page> {
  const origin = new URL(process.env.BASE_URL || 'http://localhost:5173').origin
  const instance = {
    origin,
    name: 'e2e',
    supabaseUrl: process.env.E2E_SUPABASE_URL,
    supabaseAnonKey: process.env.E2E_SUPABASE_ANON_KEY,
    version: '1.9.9',
    capabilities: capabilities(),
  }
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.route('**/api/federation/instance-info', (route) => route.fulfill({ json: instance }))
  await page.addInitScript((stored) => {
    localStorage.setItem('harmony.instance', JSON.stringify(stored))
    const callbacks = new Map<number, unknown>()
    let next = 1
    ;(window as any).__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
      transformCallback(callback: unknown) {
        const id = next++
        callbacks.set(id, callback)
        return id
      },
      unregisterCallback(id: number) {
        callbacks.delete(id)
      },
      convertFileSrc: (path: string) => path,
      async invoke() {
        return null
      },
    }
  }, instance)
  await page.clock.install()
  await signIn(page, bob)
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000))
  return page
}

/** The app's presence requests: a heartbeat's status, `off` for presence_offline. */
function presenceRequests(page: Page): { take: () => string[] } {
  const seen: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.endsWith('/rpc/presence_offline')) seen.push('off')
    if (!path.endsWith('/rpc/presence_heartbeat')) return
    const body = request.postDataJSON() ?? {}
    seen.push(Object.keys(body).sort().join(',') === 'p_device_id,p_is_mobile,p_status' ? String(body.p_status) : 'other')
  })
  return { take: () => seen.splice(0) }
}

/**
 * Runs the app's clock to half a minute past one of its heartbeats: no heartbeat then falls on
 * fifteen minutes after input there. Start-up waits on timers of the paused clock, and input
 * before it is not tracked.
 */
async function halfMinuteAfterBeat(page: Page, sent: { take: () => string[] }) {
  sent.take()
  for (let second = 0; second <= 60 && sent.take().length === 0; second++) {
    await page.clock.runFor(1_000)
    await page.waitForTimeout(50)
  }
  await page.clock.runFor(30_000)
  await page.waitForTimeout(300)
}

/**
 * The requests of fifteen idle minutes from input half a minute after a heartbeat: fifteen minute
 * beats and the one sent on turning idle, which goes just before or after the beat at 5:30.
 */
function expectFifteenIdleMinutes(sent: string[]) {
  expect(sent.join('')).toMatch(/^1{5,6}2{10,11}$/)
  expect(sent).toHaveLength(16)
}

async function idleMinutes(page: Page, minutes: number) {
  for (let minute = 0; minute < minutes; minute++) {
    await page.clock.runFor(60_000)
    await page.waitForTimeout(300)
  }
}

/** bob as published: `online:status`. */
const published = () => sql(`SELECT online || ':' || published_status FROM public.user_presence
                              WHERE profile_id = '${bob.id}'`)
const devices = () => Number(sql(`SELECT count(*) FROM public.presence_devices WHERE profile_id = '${bob.id}'`))
/** presence:update rows written for alice's server about bob. */
const broadcasts = () => Number(sql(`SELECT count(*) FROM realtime.messages
                                      WHERE topic = 'server-presence:${server.id}' AND payload->>'user_id' = '${bob.id}'`))

/** bob's row in alice's member list, read afresh. */
async function bobRow(page: Page) {
  await openChannel(page, server.id, server.generalChannelId)
  const row = page.locator('.user-sidebar .user-item').filter({ hasText: bob.displayName })
  await expect(row).toHaveCount(1, { timeout: 30_000 })
  return row
}

test('the app idle on an instance without presence-platforms: offline at fifteen minutes alone, online beside a browser', async ({ browser, page }) => {
  test.setTimeout(360_000)
  await signIn(page, alice)
  const app = await appPage(browser)
  const sent = presenceRequests(app)
  await expect.poll(devices, { timeout: 30_000 }).toBe(1)
  await expect.poll(published, { timeout: 30_000 }).toBe('true:1')

  await test.step('alone: Away from five minutes, presence_offline, then nothing until input', async () => {
    await halfMinuteAfterBeat(app, sent)
    await app.keyboard.press('Shift')
    sent.take()
    await idleMinutes(app, 7)
    await expect.poll(published, { timeout: 15_000 }).toBe('true:2')
    const away = await bobRow(page)
    await expect(away.locator('.avatar-status.status-away')).toHaveCount(1)
    await idleMinutes(app, 8)
    expectFifteenIdleMinutes(sent.take())
    await idleMinutes(app, 1)
    expect(sent.take()).toEqual(['off'])
    await expect.poll(published, { timeout: 15_000 }).toBe('false:0')
    expect(devices()).toBe(0)
    const row = await bobRow(page)
    await expect(row.locator('.avatar-status.status-offline')).toHaveCount(1)
    await idleMinutes(app, 5)
    expect(sent.take()).toEqual([])
  })

  await test.step('a key press beats at once and lists bob online', async () => {
    await app.keyboard.press('Shift')
    await expect.poll(() => sent.take().join(' '), { timeout: 15_000 }).toBe('1')
    await expect.poll(published, { timeout: 15_000 }).toBe('true:1')
    const row = await bobRow(page)
    await expect(row.locator('.avatar-status.status-online')).toHaveCount(1)
  })

  await test.step('beside bob\'s active browser: the same requests, nothing published', async () => {
    const desk = await browser.newContext().then((context) => context.newPage())
    await signIn(desk, bob)
    await expect.poll(devices, { timeout: 30_000 }).toBe(2)
    await desk.waitForTimeout(1_500)
    const before = broadcasts()
    await app.keyboard.press('Shift')
    sent.take()
    await idleMinutes(app, 15)
    expectFifteenIdleMinutes(sent.take())
    await idleMinutes(app, 1)
    expect(sent.take()).toEqual(['off'])
    await expect.poll(devices, { timeout: 15_000 }).toBe(1)
    await idleMinutes(app, 2)
    expect(sent.take()).toEqual([])
    expect(published()).toBe('true:1')
    expect(broadcasts() - before).toBe(0)
    const row = await bobRow(page)
    await expect(row.locator('.avatar-status.status-online')).toHaveCount(1)
    await desk.context().close()
  })

  await app.context().close()
})
