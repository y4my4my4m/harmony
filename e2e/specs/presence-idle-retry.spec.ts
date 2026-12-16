// Journey: a tab idle past fifteen minutes beats every five minutes (userDataService idleBeatHeld);
// one of those heartbeats that fails goes again a minute later, inside the 390 s an idle device
// stays live (20261205200001), and the five minutes count from the one that landed. bob's network
// refuses one heartbeat; alice, in his server, still sees him away once the retry has landed.
//
// bob's timers run on a paused clock the test advances, a minute at a time. The database's clock
// is real: the time since bob's last heartbeat that landed is written into presence_devices and
// the sweep run by hand. The stack runs no Realtime: alice reloads to read bob.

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
  alice = await createUser(admin, 'pirta')
  bob = await createUser(admin, 'pirtb')
  server = await seedServer(admin, alice, 'idle retry')
  await addMember(admin, bob, server.id)
})

test.afterAll(async () => {
  if (server) await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, alice)
  await deleteUser(admin, bob)
})

/** Each presence_heartbeat the page sends: `idle` or `active`, `x` when the network refused it. */
function heartbeats(page: Page): { take: () => string[]; refuseNext: () => void } {
  const seen: string[] = []
  let refuse = false
  void page.route('**/rest/v1/rpc/presence_heartbeat', (route) => {
    const kind = route.request().postDataJSON()?.p_idle === true ? 'idle' : 'active'
    if (refuse) {
      refuse = false
      seen.push(`${kind}x`)
      return route.abort('failed')
    }
    seen.push(kind)
    return route.continue()
  })
  return { take: () => seen.splice(0), refuseNext: () => { refuse = true } }
}

async function idleMinute(page: Page) {
  await page.clock.runFor(60_000)
  await page.waitForTimeout(300)
}

/** bob as published: `online:status`. */
const published = () => sql(`SELECT online || ':' || published_status FROM public.user_presence
                              WHERE profile_id = '${bob.id}'`)

test('a failed five-minute idle heartbeat goes again a minute later; bob stays away', async ({ browser, page }) => {
  test.setTimeout(300_000)
  await page.clock.install()
  const beats = heartbeats(page)
  await signIn(page, bob)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(messageList(page)).toBeVisible()
  await page.waitForTimeout(2_000)
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000))

  for (let minute = 0; minute < 20; minute++) await idleMinute(page)
  beats.take()

  await test.step('the next five-minute heartbeat is refused; the retry lands a minute later', async () => {
    beats.refuseNext()
    let refused: string[] = []
    for (let minute = 0; minute < 5 && refused.length === 0; minute++) {
      await idleMinute(page)
      refused = beats.take()
    }
    expect(refused).toEqual(['idlex'])
    // The retry's moment, 360 s after bob's last heartbeat that landed: inside the idle window.
    sql(`UPDATE public.presence_devices SET last_seen_at = now() - interval '360 seconds' WHERE profile_id = '${bob.id}'`)
    sql(`UPDATE public.user_presence SET published_at = now() - interval '2 seconds' WHERE profile_id = '${bob.id}'`)
    sql('SELECT public.presence_sweep()')
    expect(published()).toBe('true:2')
    const landed = page.waitForResponse((response) => response.url().endsWith('/rpc/presence_heartbeat'))
    await idleMinute(page)
    expect((await landed).ok()).toBe(true)
    await page.waitForTimeout(300)
    expect(beats.take()).toEqual(['idle'])
    expect(sql(`SELECT bool_and(last_seen_at > now() - interval '30 seconds') FROM public.presence_devices
                 WHERE profile_id = '${bob.id}'`)).toBe('t')
  })

  await test.step('the five minutes count from the retry', async () => {
    for (let minute = 0; minute < 4; minute++) await idleMinute(page)
    expect(beats.take()).toEqual([])
    await idleMinute(page)
    expect(beats.take()).toEqual(['idle'])
  })

  const viewer = await browser.newContext().then((context) => context.newPage())
  await signIn(viewer, alice)
  await openChannel(viewer, server.id, server.generalChannelId)
  const row = viewer.locator('.user-sidebar .user-item').filter({ hasText: bob.displayName })
  await expect(row).toHaveCount(1, { timeout: 30_000 })
  await expect(row.locator('.avatar-status.status-away')).toHaveCount(1)
  await viewer.context().close()
})
