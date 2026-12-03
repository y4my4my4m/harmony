// Journey: sending from the /gif strip leaves the composer ready to type, as in Discord. Enter on
// a result reached with Up, or a click on one, sends it, closes the strip and puts focus back in
// the text field, so the next keystrokes write the next message. On touch, a tap right after a
// long-press preview sends the result tapped, whether or not the browser sent a click for the
// long-press release. KLIPY's ad stays on screen beside the spread row while the strip magnifies.
//
// The GIF proxy (/api/federation/gifs) is answered here; media comes from media.gif.test.

import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  composer,
  createUser,
  deleteUser,
  dismissAnnouncements,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let user: SpecUser
// One server per test: a GIF one test sends must not load in another's chat history.
let server: SeededServer

test.beforeAll(async () => {
  user = await createUser(admin, 'giffocus')
})

test.afterAll(async () => {
  await deleteUser(admin, user)
})

const svg = (i: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270"><rect width="100%" height="100%" fill="#345"/><text x="50%" y="50%" text-anchor="middle" font-size="48" fill="#fff">${i}</text></svg>`

const gif = (i: number) => ({
  kind: 'gif',
  id: `g${i}`,
  title: `caption ${i}`,
  media_formats: {
    gif: { url: `https://media.gif.test/full/${i}.svg` },
    gifpreview: { url: `https://media.gif.test/thumb/${i}.svg` },
    mp4: { url: `https://media.gif.test/full/${i}.svg` },
    webm: { url: `https://media.gif.test/full/${i}.svg` },
  },
})

const AD = {
  kind: 'ad',
  id: 'ad:0',
  content: '<div style="width:300px;height:88px;background:#c33;color:#fff;font:20px sans-serif">KLIPY AD</div>',
  width: 300,
  height: 88,
}

async function mockGifs(page: Page, withAd = false) {
  const items: unknown[] = Array.from({ length: 12 }, (_, i) => gif(i))
  if (withAd) items.splice(2, 0, AD)
  await page.route('**/api/federation/gifs/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items, page: 1, hasNext: false }) }),
  )
  await page.route('https://media.gif.test/**', (route) => {
    const i = Number(route.request().url().match(/\/(\d+)\.svg/)?.[1] ?? 0)
    return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svg(i) })
  })
}

const strip = (page: Page) => page.locator('.inline-gif-picker')
const stripTiles = (page: Page) => page.locator('.inline-gif-item')
const dock = (page: Page) => page.getByTestId('gif-dock')

async function start(page: Page, withAd = false) {
  server = await seedServer(admin, user, `Gif focus ${Math.random().toString(36).slice(2, 8)}`)
  await page.setViewportSize({ width: 1280, height: 800 })
  await mockGifs(page, withAd)
  await signIn(page, user)
  await openChannel(page, server.id, server.generalChannelId)
  await dismissAnnouncements(page)
}

async function openStrip(page: Page) {
  await composer(page).click()
  await page.keyboard.type('/gif')
  await expect(page.locator('#auto-suggest-listbox')).toBeVisible({ timeout: 10000 })
  await page.keyboard.press('Enter')
  await expect(stripTiles(page)).toHaveCount(12, { timeout: 15000 })
}

/** Contents of the channel's messages, oldest first. */
async function channelContents(): Promise<string> {
  const { data } = await admin
    .from('messages')
    .select('content, created_at')
    .eq('channel_id', server.generalChannelId)
    .order('created_at', { ascending: true })
  return JSON.stringify((data ?? []).map((row) => row.content))
}

async function expectSent(i: number) {
  await expect.poll(channelContents, { timeout: 15000 }).toContain(`media.gif.test/full/${i}.svg`)
}

test('Enter on a /gif result sends it and the next keystrokes write the next message', async ({ page }) => {
  test.setTimeout(120_000)
  await start(page)
  await openStrip(page)

  await test.step('Up, Right, Enter sends the second result and closes the strip', async () => {
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowRight')
    await expect(page.locator('[data-gif-tile="g1"]')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(strip(page)).toHaveCount(0)
    await expectSent(1)
  })

  await test.step('focus is back in the composer', async () => {
    await expect(composer(page)).toBeFocused()
  })

  await test.step('typing at once writes and sends the next message', async () => {
    await page.keyboard.type('right after the gif')
    await expect(composer(page)).toContainText('right after the gif')
    await page.keyboard.press('Enter')
    await expect.poll(channelContents, { timeout: 15000 }).toContain('right after the gif')
    const contents = await channelContents()
    expect(contents.indexOf('media.gif.test/full/1.svg')).toBeLessThan(contents.indexOf('right after the gif'))
  })
})

test('a click on a /gif result sends it and leaves focus in the composer', async ({ page }) => {
  test.setTimeout(120_000)
  await start(page)
  await openStrip(page)

  await stripTiles(page).nth(4).click()
  await expect(strip(page)).toHaveCount(0)
  await expectSent(4)
  await expect(composer(page)).toBeFocused()
  await page.keyboard.type('typed after the click')
  await expect(composer(page)).toContainText('typed after the click')
})

// Chrome sends a click for a long-press release; iOS Safari sends none. The second run drops that
// click at the window, before the strip sees it.
for (const releaseClick of [true, false]) {
  test(`a tap right after a long-press preview sends the result tapped (release click: ${releaseClick ? 'sent' : 'none'})`, async ({ page }) => {
    test.setTimeout(120_000)
    await start(page)
    await openStrip(page)
    const cdp = await page.context().newCDPSession(page)
    const centre = async (i: number) => {
      const b = (await stripTiles(page).nth(i).boundingBox())!
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
    }

    await test.step('a long-press magnifies a result; its release sends nothing', async () => {
      const held = await centre(5)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [held] })
      await expect(page.locator('.gif-dock-tile.focus')).toHaveAttribute('data-dock-tile', 'g5', { timeout: 3000 })
      if (!releaseClick) {
        await page.evaluate(() => {
          const w = window as unknown as { releaseClickDropped?: boolean }
          window.addEventListener('click', (event) => {
            event.stopImmediatePropagation()
            event.preventDefault()
            w.releaseClickDropped = true
          }, { capture: true, once: true })
        })
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      if (!releaseClick) await page.waitForFunction(() => (window as unknown as { releaseClickDropped?: boolean }).releaseClickDropped === true)
    })

    await test.step('a tap at once sends the result under it', async () => {
      const tapped = await centre(3)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [tapped] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await expect(strip(page)).toHaveCount(0)
      await expectSent(3)
      expect(await channelContents()).not.toContain('media.gif.test/full/5.svg')
    })
  })
}

test('the ad stays on screen beside the spread row while the strip magnifies', async ({ page }) => {
  test.setTimeout(120_000)
  await start(page, true)
  await openStrip(page)
  const ad = page.locator('.inline-gif-grid .gif-ad-slot')
  await expect(ad.locator('iframe')).toBeVisible({ timeout: 10000 })
  const rest = (await ad.boundingBox())!

  // The result left of the ad: its growth pushes the ad right.
  const b = (await stripTiles(page).nth(1).boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 4 })
  await expect(page.locator('.gif-dock-tile.focus')).toHaveAttribute('data-dock-tile', 'g1', { timeout: 3000 })
  await expect.poll(async () => (await page.locator('.gif-dock-tile.focus').boundingBox())!.height, { timeout: 3000 }).toBeGreaterThan(150)
  await page.waitForTimeout(250)

  await expect(page.locator('.inline-gif-grid')).toHaveClass(/docked/)
  await expect(page.locator('.gif-dock-slot:not(.gif-dock-attribution)')).toHaveCount(0)
  // Opacity of the ad as drawn: its own times its ancestors'.
  expect(await ad.evaluate((el) => {
    let opacity = 1
    for (let node: Element | null = el; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity)
    return opacity
  })).toBe(1)
  const moved = (await ad.boundingBox())!
  expect(moved.x).toBeGreaterThan(rest.x + 20)
  expect(moved.y).toBeCloseTo(rest.y, 0)

  // Beside the magnified tiles, under none of them.
  const tiles = await page.locator('.gif-dock-tile').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()))
  for (const t of tiles) {
    const overlap = Math.min(t.right, moved.x + moved.width) - Math.max(t.left, moved.x)
    expect(overlap).toBeLessThanOrEqual(1)
  }

  await page.mouse.move(640, 150)
  await expect(dock(page)).toHaveCount(0)
  await expect.poll(async () => (await ad.boundingBox())!.x).toBeCloseTo(rest.x, 0)
})
