// Journey: how long a cold browser start, a first (uncached) server switch, and a cached return
// take to put the conversation's own messages on screen, with the sign-in already persisted. A
// sample's timer stops when the seeded message content is visible, not when a route or an empty
// list renders. Samples and medians are attached to the report; no tight timing bound is asserted,
// because a dev server's first-load module compile and the host's load move the numbers far more
// than the app's own work does.
//
// This measures a browser (Playwright + system Chrome) against the Vite dev server. It is not the
// Tauri native cold launch, which starts a packaged bundle and a native webview instead.

import { test, expect, type BrowserContextOptions, type Page } from '@playwright/test'
import {
  adminClient,
  createUser,
  deleteUser,
  messageList,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

test.skip(!process.env.STARTUP_PERF, 'set STARTUP_PERF=1 to run startup timing samples')

const admin = adminClient()
let me: SpecUser
let first: SeededServer
let second: SeededServer
let firstTexts: string[] = []
let secondTexts: string[] = []

// Fresh-context app loads per measurement. Three keeps a run inside a CI timeout while still
// letting the median ignore one slow sample.
const SAMPLES = 3

test.beforeAll(async () => {
  test.setTimeout(120_000)
  me = await createUser(admin, 'stp')
  first = await seedServer(admin, me, `Startup A ${me.username}`)
  second = await seedServer(admin, me, `Startup B ${me.username}`)
  firstTexts = [1, 2, 3].map((n) => `startup-perf-${me.username}-first-${n}`)
  secondTexts = [1, 2, 3].map((n) => `startup-perf-${me.username}-second-${n}`)

  const seed = async (channelId: string, texts: string[]) => {
    for (const [index, text] of texts.entries()) {
      const { error } = await admin.from('messages').insert({
        channel_id: channelId,
        user_id: me.id,
        content: [{ type: 'text', text }],
        created_at: new Date(Date.now() - (texts.length - index) * 1000).toISOString(),
      })
      if (error) throw new Error(`seed message ${text}: ${error.message}`)
    }
  }
  await seed(first.generalChannelId, firstTexts)
  await seed(second.generalChannelId, secondTexts)
})

test.afterAll(async () => {
  await deleteUser(admin, me)
})

const railEntry = (page: Page, serverId: string) =>
  page
    .getByRole('navigation', { name: 'Servers' })
    .locator(`[data-rail-kind="server"][data-rail-id="${serverId}"]`)

const messagesWith = (page: Page, text: string) =>
  messageList(page).locator('.message-item').filter({ hasText: text })

const messageWith = (page: Page, text: string) => messagesWith(page, text).first()

/** The last seeded message is visible only after the channel's own history rendered. */
async function waitForTexts(page: Page, texts: string[]): Promise<void> {
  await expect(messageWith(page, texts[texts.length - 1])).toBeVisible({ timeout: 60_000 })
  // A loaded list, not a route that painted an empty shell: every seeded line is on screen.
  for (const text of texts) {
    await expect(messageWith(page, text)).toBeVisible({ timeout: 30_000 })
  }
}

/** The other server's history is not left mounted behind the channel just opened. */
async function expectTextsAbsent(page: Page, texts: string[]): Promise<void> {
  for (const text of texts) {
    await expect(messagesWith(page, text)).toHaveCount(0)
  }
}

interface Sample {
  freshNavigationMs: number
  uncachedSwitchMs: number
  cachedReturnMs: number
  profileFetches: number
  suspendedChecks: number
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2)
}

test('fresh navigation, uncached server switch and cached return to visible messages', async ({ browser }, testInfo) => {
  test.setTimeout(300_000)

  // Persist a sign-in once; each sample then starts from a fresh context that carries it, so the
  // sample includes the browser's cold cache, not a login.
  let storageState: BrowserContextOptions['storageState']
  const seeding = await browser.newContext()
  try {
    const seedingPage = await seeding.newPage()
    await signIn(seedingPage, me)
    await seedingPage.goto(`/chat/${first.id}/${first.generalChannelId}`)
    await waitForTexts(seedingPage, firstTexts)
    storageState = await seeding.storageState()
  } finally {
    await seeding.close()
  }

  const samples: Sample[] = []
  for (let i = 0; i < SAMPLES; i++) {
    const context = await browser.newContext({ storageState })
    try {
      const page = await context.newPage()
      const profileUrls: string[] = []
      page.on('request', (request) => {
        const url = request.url()
        if (url.includes('/rest/v1/profiles')) profileUrls.push(url)
      })

      const freshStart = Date.now()
      await page.goto(`/chat/${first.id}/${first.generalChannelId}`)
      await waitForTexts(page, firstTexts)
      const freshNavigationMs = Date.now() - freshStart

      // First uncached switch: the second server's history has never loaded in this context, so
      // this includes its fetch, not a warm client cache.
      const switchStart = Date.now()
      await railEntry(page, second.id).click()
      await expect(page).toHaveURL(new RegExp(`/chat/${second.id}/[^/]+$`), { timeout: 30_000 })
      await waitForTexts(page, secondTexts)
      const uncachedSwitchMs = Date.now() - switchStart
      await expectTextsAbsent(page, firstTexts)

      // Cached return: leave the server, then come back to the channel it remembers.
      const returnStart = Date.now()
      await railEntry(page, first.id).click()
      await waitForTexts(page, firstTexts)
      const cachedReturnMs = Date.now() - returnStart
      await expectTextsAbsent(page, secondTexts)

      samples.push({
        freshNavigationMs,
        uncachedSwitchMs,
        cachedReturnMs,
        profileFetches: profileUrls.filter(
          (url) => url.includes('auth_user_id=eq') && url.includes('select=*'),
        ).length,
        suspendedChecks: profileUrls.filter((url) => url.includes('select=is_suspended')).length,
      })
    } finally {
      await context.close()
    }
  }

  const summary = {
    samples,
    medianFreshNavigationMs: median(samples.map((s) => s.freshNavigationMs)),
    medianUncachedSwitchMs: median(samples.map((s) => s.uncachedSwitchMs)),
    medianCachedReturnMs: median(samples.map((s) => s.cachedReturnMs)),
    medianProfileFetches: median(samples.map((s) => s.profileFetches)),
  }
  console.log(`[startup-perf] ${JSON.stringify(summary)}`)
  await testInfo.attach('startup-perf.json', {
    body: JSON.stringify(summary, null, 2),
    contentType: 'application/json',
  })

  for (const sample of samples) {
    expect(sample.freshNavigationMs).toBeGreaterThan(0)
    expect(sample.uncachedSwitchMs).toBeGreaterThan(0)
    expect(sample.cachedReturnMs).toBeGreaterThan(0)
  }
})
