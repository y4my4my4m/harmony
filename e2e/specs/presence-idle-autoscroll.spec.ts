// Journey: a message list that scrolls by itself does not keep its reader online. The list of
// an active channel is moved from script every thirty seconds, as the list pinned to its newest
// message moves itself; after five minutes without input the device is idle and its only
// device makes the person Away. A wheel turn on the desktop, and a tap on the phone, are input:
// the device is active again.
//
// The stack runs no Realtime, so no message arrives by itself: the list is scrolled from script,
// which fires the same scroll event. Timers run on a clock the test advances.

import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  createUser,
  deleteUser,
  messageList,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let reader: SpecUser
let server: SeededServer

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'

test.beforeAll(async () => {
  reader = await createUser(admin, 'pias')
  server = await seedServer(admin, reader, `Idle ${reader.username}`)
  // The owner posts: automod spares the owner's bursts.
  const base = Date.now() - 3600_000
  const { error } = await admin.from('messages').insert(Array.from({ length: 60 }, (_, i) => ({
    channel_id: server.generalChannelId,
    user_id: reader.id,
    content: [{ type: 'text', text: `line ${i} of a long conversation` }],
    created_at: new Date(base + i * 30_000).toISOString(),
  })))
  if (error) throw new Error(`seed messages: ${error.message}`)
})

test.afterAll(async () => {
  await deleteUser(admin, reader)
})

// The stack runs no presence_sweep: a device of the test before would stay listed for 150 s.
test.beforeEach(async () => {
  const { error } = await admin.from('presence_devices').delete().eq('profile_id', reader.id)
  if (error) throw new Error(`presence_devices: ${error.message}`)
})

/** The reader's devices as `platform` or `platform:idle`, and the status others are told. */
async function presence(): Promise<string> {
  const { data: devices, error } = await admin.from('presence_devices').select('platform, idle').eq('profile_id', reader.id)
  if (error) throw new Error(`presence_devices: ${error.message}`)
  const { data: row } = await admin.from('user_presence').select('published_status').eq('profile_id', reader.id).maybeSingle()
  return `${(devices ?? []).map((d) => `${d.platform}${d.idle ? ':idle' : ''}`).sort().join(',')} published ${row?.published_status ?? 'none'}`
}

/**
 * Moves the list from script, both ways, and returns how many scroll events it fired; -1 while
 * the list is not laid out tall enough to scroll.
 */
async function scrollByItself(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const root = document.querySelector<HTMLElement>('[data-testid="message-list"]')
    if (!root) return -1
    const around: HTMLElement[] = [root, ...root.querySelectorAll<HTMLElement>('*')]
    for (let up = root.parentElement; up; up = up.parentElement) around.push(up)
    const list = around.find((el) => el.scrollHeight > el.clientHeight + 50 && /auto|scroll/.test(getComputedStyle(el).overflowY))
    if (!list) return -1
    let fired = 0
    const count = () => { fired++ }
    document.addEventListener('scroll', count, { capture: true })
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    list.scrollTop = Math.max(0, list.scrollTop - 40)
    await frame()
    await frame()
    list.scrollTop = list.scrollHeight
    await frame()
    await frame()
    document.removeEventListener('scroll', count, { capture: true })
    return fired
  })
}

/**
 * presence_publish tells others once a second at most, and the stack runs no presence_sweep to
 * publish what it held back: a change right after one would stay unpublished here.
 */
const afterPublish = (page: Page) => page.waitForTimeout(1_200)

/** Six minutes on the page's clock, the list moving every thirty seconds, no input. */
async function sixMinutesOfScrolling(page: Page): Promise<void> {
  await expect.poll(() => scrollByItself(page), { timeout: 30_000 }).toBeGreaterThanOrEqual(1)
  for (let tick = 0; tick < 12; tick++) {
    expect(await scrollByItself(page)).toBeGreaterThanOrEqual(1)
    await page.clock.runFor(30_000)
  }
}

test('on a desktop the list scrolling by itself is not input; a wheel turn is', async ({ page }) => {
  test.setTimeout(240_000)
  await page.clock.install()
  await signIn(page, reader)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(messageList(page).getByText('line 59 of a long conversation')).toBeVisible({ timeout: 30_000 })
  await expect.poll(presence, { timeout: 30_000 }).toBe('web published 1')

  // The pointer rests over the list, where it would be while reading.
  const box = (await messageList(page).boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)

  await sixMinutesOfScrolling(page)
  await expect.poll(presence, { timeout: 30_000 }).toBe('web:idle published 2')

  await afterPublish(page)
  await page.mouse.wheel(0, -200)
  await expect.poll(presence, { timeout: 30_000 }).toBe('web published 1')
})

test('on a phone the list scrolling by itself is not input; a tap is', async ({ browser }) => {
  test.setTimeout(240_000)
  const context = await browser.newContext({ userAgent: IPHONE_UA, viewport: { width: 390, height: 844 }, hasTouch: true })
  const page = await context.newPage()
  await page.clock.install()
  await signIn(page, reader)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(messageList(page).getByText('line 59 of a long conversation')).toBeVisible({ timeout: 30_000 })
  await expect.poll(presence, { timeout: 30_000 }).toBe('mobile published 1')

  await sixMinutesOfScrolling(page)
  await expect.poll(presence, { timeout: 30_000 }).toBe('mobile:idle published 2')

  await afterPublish(page)
  const box = (await messageList(page).boundingBox())!
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
  await expect.poll(presence, { timeout: 30_000 }).toBe('mobile published 1')
  await context.close()
})
