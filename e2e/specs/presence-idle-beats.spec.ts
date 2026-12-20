// Journey: a browser tab left open without input beats once a minute until fifteen minutes after
// its last input, then once every five minutes, idle throughout (userDataService idleBeatHeld).
// The database keeps an idle device live 390 s after its last heartbeat, an active one 150 s
// (20261205200001): alice, in bob's server, sees him away between two of those beats and offline
// once his tab has been silent past 390 s.
//
// bob's timers run on a paused clock the test advances: idle minutes pass in seconds. The page's
// clock stays within an hour of the real one: past it, supabase-js reads every access token the
// auth server issues as expired and refreshes before each request. The database's clock is real,
// so the silence between beats is written into presence_devices and the sweep run by hand. The
// stack runs no Realtime: alice reloads to read bob.

import { execFileSync } from 'node:child_process'
import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  messageList,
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

test.beforeAll(async () => {
  alice = await createUser(admin, 'pidla')
  bob = await createUser(admin, 'pidlb')
  server = await seedServer(admin, alice, 'idle beats')
  await addMember(admin, bob, server.id)
})

test.afterAll(async () => {
  if (server) await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, alice)
  await deleteUser(admin, bob)
})

/** p_idle of every presence_heartbeat the page sends. */
function heartbeats(page: Page): { take: () => boolean[] } {
  const seen: boolean[] = []
  page.on('request', (request) => {
    if (!new URL(request.url()).pathname.endsWith('/rpc/presence_heartbeat')) return
    seen.push(request.postDataJSON()?.p_idle === true)
  })
  return { take: () => seen.splice(0) }
}

async function idleMinutes(page: Page, minutes: number) {
  for (let minute = 0; minute < minutes; minute++) {
    await page.clock.runFor(60_000)
    await page.waitForTimeout(300)
  }
}

/** bob's devices silent for `seconds`, then presence_sweep; bob as published. */
function silentFor(seconds: number): string {
  sql(`UPDATE public.presence_devices SET last_seen_at = now() - interval '${seconds} seconds'
        WHERE profile_id = '${bob.id}'`)
  sql(`UPDATE public.user_presence SET published_at = now() - interval '2 seconds' WHERE profile_id = '${bob.id}'`)
  sql('SELECT public.presence_sweep()')
  return sql(`SELECT online || ':' || published_status FROM public.user_presence WHERE profile_id = '${bob.id}'`)
}

async function bobRow(page: Page) {
  await openChannel(page, server.id, server.generalChannelId)
  const row = page.locator('.user-sidebar .user-item').filter({ hasText: bob.displayName })
  await expect(row).toHaveCount(1, { timeout: 30_000 })
  return row
}

test('idle for fifty minutes: five-minute idle heartbeats after fifteen, away between them', async ({ browser, page }) => {
  test.setTimeout(300_000)
  await page.clock.install()
  const beats = heartbeats(page)
  await signIn(page, bob)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(messageList(page)).toBeVisible()
  await page.waitForTimeout(2_000)
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000))

  await idleMinutes(page, 20)
  beats.take()
  await idleMinutes(page, 25)
  expect(beats.take()).toEqual([true, true, true, true, true])
  const { data: devices } = await admin.from('presence_devices').select('platform, idle').eq('profile_id', bob.id)
  expect(devices).toEqual([{ platform: 'web', idle: true }])

  const viewer = await browser.newContext().then((context) => context.newPage())
  await signIn(viewer, alice)

  await test.step('silent for 300 s between two idle heartbeats: still listed, away', async () => {
    expect(silentFor(300)).toBe('true:2')
    const row = await bobRow(viewer)
    await expect(row.locator('.avatar-status.status-away')).toHaveCount(1)
    await expect(row.locator('.avatar-status.status-offline')).toHaveCount(0)
  })

  await test.step('silent for 400 s: offline', async () => {
    expect(silentFor(400)).toBe('false:0')
    const row = await bobRow(viewer)
    await expect(row.locator('.avatar-status.status-away')).toHaveCount(0)
  })

  await test.step('the next idle heartbeat lists bob again, away', async () => {
    await idleMinutes(page, 5)
    expect(beats.take()).toEqual([true])
    await expect.poll(() => sql(`SELECT online || ':' || published_status FROM public.user_presence
                                  WHERE profile_id = '${bob.id}'`), { timeout: 15_000 }).toBe('true:2')
  })

  await viewer.context().close()
})
