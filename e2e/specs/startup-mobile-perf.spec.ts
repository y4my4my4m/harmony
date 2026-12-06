// Production-build mobile slow-network startup profiling.
//
// Drives the built bundle (vite preview) with a mobile viewport and CDP network
// emulation (150 ms RTT, 1.6 Mbps down / 750 kbps up) and 4x CPU throttling.
// Every sample records CDP Network timings and a Chrome/Perfetto CPU trace.
// Raw artifacts carry auth headers and Supabase query tokens, so they are kept
// local with restrictive permissions; only sanitized timings are printed.
//
// Not the Tauri native cold launch. A warm PWA relaunch here = same context,
// service worker active and HTTP cache warm; the service worker does not cache
// navigations or JS, so this is honestly a browser HTTP-cache relaunch.
//
// Opt-in: skipped unless MOBILE_PERF=1, so the ordinary journeys run does not
// pick it up. Run it with playwright.mobile-perf.config.ts (see
// docs/startup-performance.md).

import { test, expect, type BrowserContextOptions, type Page } from '@playwright/test'
import fs from 'fs'
import os from 'os'
import path from 'path'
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

test.skip(!process.env.MOBILE_PERF, 'set MOBILE_PERF=1 to run the mobile startup profile')

const OUT = process.env.MOBILE_PERF_OUT || path.join(os.tmpdir(), 'harmony-mobile-perf-raw')
// Only touch the filesystem when opted in: the ordinary journeys run loads this
// file to register the skipped tests, and must not create directories.
if (process.env.MOBILE_PERF) {
  fs.mkdirSync(OUT, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(OUT, 0o700) } catch { /* best effort */ }
}

const admin = adminClient()
let me: SpecUser
let first: SeededServer
let second: SeededServer
let firstTexts: string[] = []
let secondTexts: string[] = []

// Exact CDP network emulation settings (recorded in the report).
const NET = {
  offline: false,
  latency: Number(process.env.MOBILE_PERF_LATENCY ?? 150),
  downloadThroughput: Number(process.env.MOBILE_PERF_DOWN ?? 200_000),
  uploadThroughput: Number(process.env.MOBILE_PERF_UP ?? 93_750),
}
const CPU_RATE = 4
// Chrome trace categories: the V8 CPU profiler samples make the flamegraph.
const TRACE_CATEGORIES = [
  '-*',
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
  'v8',
  'disabled-by-default-v8.cpu_profiler',
  'blink.user_timing',
  'loading',
  'latencyInfo',
].join(',')

const SAMPLES = Number(process.env.MOBILE_PERF_SAMPLES ?? 3)

test.beforeAll(async () => {
  test.setTimeout(180_000)
  me = await createUser(admin, 'smp')
  first = await seedServer(admin, me, `Mobile A ${me.username}`)
  second = await seedServer(admin, me, `Mobile B ${me.username}`)
  firstTexts = [1, 2, 3].map((n) => `mobile-perf-${me.username}-first-${n}`)
  secondTexts = [1, 2, 3].map((n) => `mobile-perf-${me.username}-second-${n}`)
  const seed = async (channelId: string, texts: string[]) => {
    for (const [index, text] of texts.entries()) {
      const { error } = await admin.from('messages').insert({
        channel_id: channelId,
        user_id: me.id,
        content: [{ type: 'text', text }],
        created_at: new Date(Date.now() - (texts.length - index) * 1000).toISOString(),
      })
      if (error) throw new Error(`seed ${text}: ${error.message}`)
    }
  }
  await seed(first.generalChannelId, firstTexts)
  await seed(second.generalChannelId, secondTexts)
})

test.afterAll(async () => {
  await deleteUser(admin, me)
})

const railEntry = (page: Page, serverId: string) =>
  page.locator(`[data-rail-kind="server"][data-rail-id="${serverId}"]`)

/**
 * On mobile the rail is an off-canvas drawer (translateX(-100%)), so Playwright's
 * actionability check refuses a pointer tap on an entry even once the drawer is
 * open. Open the drawer and wait for the target entry to stop sliding, then return
 * that setup cost. Callers time click-to-content separately, so the fixed open
 * delay is not billed to the switch.
 */
async function openDrawerFor(page: Page, serverId: string): Promise<number> {
  const started = Date.now()
  const entry = railEntry(page, serverId)
  const onScreen = async (): Promise<boolean> => {
    const box = await entry.boundingBox().catch(() => null)
    return !!box && box.x >= 0 && box.width > 0
  }
  if (!(await onScreen())) {
    await page.locator('.mobile-menu-btn').click({ timeout: 5000 }).catch(() => {})
    await expect(entry).toBeVisible({ timeout: 5000 })
  }
  // Wait for the slide to settle (two reads of x agree) instead of a fixed sleep.
  let prev = (await entry.boundingBox())?.x ?? null
  await expect.poll(async () => {
    const x = (await entry.boundingBox())?.x ?? null
    const still = x !== null && prev !== null && Math.abs(x - prev) < 1
    prev = x
    return still
  }, { timeout: 5000, intervals: [50, 50, 100, 100] }).toBe(true)
  return Date.now() - started
}

/** Dispatch the entry's own click; the app's real switch handler still runs. */
async function clickRailEntry(page: Page, serverId: string): Promise<void> {
  await railEntry(page, serverId).evaluate((el) => (el as HTMLElement).click())
}

const messagesWith = (page: Page, text: string) =>
  messageList(page).locator('.message-item').filter({ hasText: text })

async function waitForTexts(page: Page, texts: string[]): Promise<void> {
  await expect(messagesWith(page, texts[texts.length - 1]).first()).toBeVisible({ timeout: 120_000 })
  for (const text of texts) {
    await expect(messagesWith(page, text).first()).toBeVisible({ timeout: 60_000 })
  }
}

/** origin + pathname only: strips Supabase apikey/select query tokens. */
function sanitizeUrl(raw: string): string {
  try {
    const u = new URL(raw)
    return u.origin + u.pathname
  } catch {
    return raw.split('?')[0]
  }
}

interface NetEntry {
  url: string
  type: string
  status: number
  mimeType: string
  fromDiskCache: boolean
  fromServiceWorker: boolean
  transferSize: number
  startMs: number
  responseStartMs: number
  endMs: number
  initiator: string
}

/**
 * Attaches CDP network + CPU throttling, records Network timing events and a
 * CPU trace. Returns a stop() that yields sanitized per-request timings plus
 * the raw trace path.
 */
async function profileContext(
  context: BrowserContextOptions & { page: Page },
  label: string,
): Promise<{
  stop: () => Promise<{ requests: NetEntry[]; longTasks: number[]; tracePath: string; nav: unknown }>
}> {
  const page = context.page
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.emulateNetworkConditions', NET)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE })

  type ReqRec = {
    url: string; type: string; initiator: string; ts: number
    status: number; mimeType: string; fromDiskCache: boolean; fromServiceWorker: boolean
    transferSize: number; responseTs: number; finishTs: number
  }
  const recs = new Map<string, ReqRec>()
  cdp.on('Network.requestWillBeSent', (e) => {
    recs.set(e.requestId, {
      url: e.request.url, type: e.type, initiator: e.initiator?.type || '',
      ts: e.timestamp, status: 0, mimeType: '', fromDiskCache: false,
      fromServiceWorker: false, transferSize: 0, responseTs: 0, finishTs: 0,
    })
  })
  cdp.on('Network.responseReceived', (e) => {
    const r = recs.get(e.requestId)
    if (!r) return
    r.status = e.response.status
    r.mimeType = e.response.mimeType
    r.fromDiskCache = !!e.response.fromDiskCache
    r.fromServiceWorker = !!e.response.fromServiceWorker
    r.responseTs = e.timestamp
  })
  cdp.on('Network.loadingFinished', (e) => {
    const r = recs.get(e.requestId)
    if (!r) return
    r.transferSize = e.encodedDataLength || 0
    r.finishTs = e.timestamp
  })

  const traceChunks: unknown[] = []
  cdp.on('Tracing.dataCollected', (e) => { traceChunks.push(...e.value) })
  const traceDone = new Promise<void>((resolve) => cdp.once('Tracing.tracingComplete', () => resolve()))
  await cdp.send('Tracing.start', { categories: TRACE_CATEGORIES, transferMode: 'ReportEvents' })

  return {
    stop: async () => {
      await cdp.send('Tracing.end')
      await Promise.race([traceDone, new Promise((r) => setTimeout(r, 5000))])
      const tracePath = path.join(OUT, `trace-${label}.json`)
      fs.writeFileSync(tracePath, JSON.stringify({ traceEvents: traceChunks }), { mode: 0o600 })

      // Long tasks observed by the page (before it unloads).
      const longTasks: number[] = await page.evaluate(
        () => (window as any).__mobilePerfLongTasks || [],
      ).catch(() => [])
      const nav = await page.evaluate(() => {
        const n = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
        if (!n) return null
        return {
          responseStart: Math.round(n.responseStart),
          domContentLoaded: Math.round(n.domContentLoadedEventEnd),
          loadEnd: Math.round(n.loadEventEnd),
          duration: Math.round(n.duration),
          transferSize: n.transferSize,
          encodedBodySize: n.encodedBodySize,
        }
      }).catch(() => null)

      const base = Math.min(...[...recs.values()].map((r) => r.ts).filter((t) => t > 0), Number.POSITIVE_INFINITY)
      const requests: NetEntry[] = [...recs.values()]
        .filter((r) => r.url && !r.url.startsWith('data:'))
        .map((r) => ({
          url: sanitizeUrl(r.url),
          type: r.type,
          status: r.status,
          mimeType: r.mimeType,
          fromDiskCache: r.fromDiskCache,
          fromServiceWorker: r.fromServiceWorker,
          transferSize: r.transferSize,
          startMs: Math.round((r.ts - base) * 1000),
          responseStartMs: Math.round((r.responseTs - base) * 1000),
          endMs: Math.round((r.finishTs - base) * 1000),
          initiator: r.initiator,
        }))
        .sort((a, b) => a.startMs - b.startMs)
      return { requests, longTasks, tracePath, nav }
    },
  }
}

/** Installs a longtask observer; call before navigation. */
async function installLongTaskObserver(page: Page): Promise<void> {
  await page.addInitScript(() => {
    ;(window as any).__mobilePerfLongTasks = []
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) (window as any).__mobilePerfLongTasks.push(Math.round(e.duration))
      }).observe({ entryTypes: ['longtask'] })
    } catch { /* unsupported */ }
  })
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2)
}

async function writeJson(name: string, data: unknown): Promise<void> {
  fs.writeFileSync(path.join(OUT, name), JSON.stringify(data, null, 2), { mode: 0o600 })
}

test('mobile production profiling', async ({ browser }, testInfo) => {
  test.setTimeout(600_000)

  // Persist sign-in once (localStorage token); each fresh context carries it.
  let storageState: BrowserContextOptions['storageState']
  {
    const seeding = await browser.newContext()
    try {
      const p = await seeding.newPage()
      await signIn(p, me)
      await p.goto(`/chat/${first.id}/${first.generalChannelId}`)
      await waitForTexts(p, firstTexts)
      storageState = await seeding.storageState()
    } finally {
      await seeding.close()
    }
  }

  const report: Record<string, unknown> = {
    settings: {
      network: NET,
      cpuThrottleRate: CPU_RATE,
      viewport: 'iPhone 13 (390x844, dsf 3)',
      note: 'fresh context = no SW, empty HTTP cache; warm = same context, SW active, HTTP cache warm',
    },
  }

  // ---- Case 1: fresh navigation, empty cache, 3 samples ----
  const fresh: Array<Record<string, unknown>> = []
  for (let i = 0; i < SAMPLES; i++) {
    const context = await browser.newContext({ ...devicesLike, storageState })
    try {
      const page = await context.newPage()
      await installLongTaskObserver(page)
      const prof = await profileContext({ page }, `fresh-${i}`)
      const t0 = Date.now()
      await page.goto(`/chat/${first.id}/${first.generalChannelId}`)
      await waitForTexts(page, firstTexts)
      const ms = Date.now() - t0
      const { requests, longTasks, tracePath, nav } = await prof.stop()
      if (i === 0) await page.screenshot({ path: path.join(OUT, 'fresh-0.png') })
      fresh.push({ ms, nav, longTasks, requests, tracePath })
      console.log(`[mobile-perf] fresh#${i} ${ms}ms requests=${requests.length} longTasks=${longTasks.length}`)
    } finally {
      await context.close()
    }
  }
  report.freshNavigation = fresh
  await writeJson('mobile-perf-report.partial.json', report)

  // ---- Case 2: uncached server switch + cached return (fresh context) ----
  const switchSamples: Array<Record<string, unknown>> = []
  for (let i = 0; i < SAMPLES; i++) {
    const context = await browser.newContext({ ...devicesLike, storageState })
    try {
      const page = await context.newPage()
      await installLongTaskObserver(page)
      // Cold load for the switch context, before CDP throttling attaches. Reported
      // separately and NOT counted as switch work (the dedicated fresh case is the
      // throttled cold-load number).
      const coldStart = Date.now()
      await page.goto(`/chat/${first.id}/${first.generalChannelId}`)
      await waitForTexts(page, firstTexts)
      const coldLoadMs = Date.now() - coldStart
      const prof = await profileContext({ page }, `switch-${i}`)
      // Drawer open+slide is UI setup, excluded from the switch time and reported as setupMs.
      const openSetupMs = await openDrawerFor(page, second.id)
      const t0 = Date.now()
      await clickRailEntry(page, second.id)
      await expect(page).toHaveURL(new RegExp(`/chat/${second.id}/[^/]+$`), { timeout: 60_000 })
      await waitForTexts(page, secondTexts)
      const ms = Date.now() - t0
      const { requests, longTasks, tracePath, nav } = await prof.stop()
      const returnSetupMs = await openDrawerFor(page, first.id)
      const returnStart = Date.now()
      await clickRailEntry(page, first.id)
      await waitForTexts(page, firstTexts)
      const returnMs = Date.now() - returnStart
      switchSamples.push({ ms, returnMs, openSetupMs, returnSetupMs, coldLoadMs, nav, longTasks, requests, tracePath })
      console.log(`[mobile-perf] switch#${i} ${ms}ms return=${returnMs}ms setup=${openSetupMs}/${returnSetupMs} coldLoad=${coldLoadMs}`)
    } finally {
      await context.close()
    }
  }
  report.serverSwitch = switchSamples
  await writeJson('mobile-perf-report.partial.json', report)

  // ---- Case 3: warm PWA relaunch (same context, SW active) ----
  const warm: Array<Record<string, unknown>> = []
  {
    const context = await browser.newContext({ ...devicesLike, storageState })
    try {
      const page = await context.newPage()
      await installLongTaskObserver(page)
      // Warm-up load: registers SW, fills HTTP cache.
      await page.goto(`/chat/${first.id}/${first.generalChannelId}`)
      await waitForTexts(page, firstTexts)
      // Wait for the SW to activate and control this page.
      await page.waitForFunction(
        () => !!(navigator.serviceWorker && navigator.serviceWorker.controller),
        undefined,
        { timeout: 30_000 },
      ).catch(() => {})

      for (let i = 0; i < SAMPLES; i++) {
        const p2 = await context.newPage()
        try {
          await installLongTaskObserver(p2)
          const prof = await profileContext({ page: p2 }, `warm-${i}`)
          const t0 = Date.now()
          await p2.goto(`/chat/${first.id}/${first.generalChannelId}`)
          await waitForTexts(p2, firstTexts)
          const ms = Date.now() - t0
          const { requests, longTasks, tracePath, nav } = await prof.stop()
          const controlled = await p2.evaluate(() => !!(navigator.serviceWorker && navigator.serviceWorker.controller)).catch(() => false)
          warm.push({ ms, controlled, nav, longTasks, requests, tracePath })
          console.log(`[mobile-perf] warm#${i} ${ms}ms controlled=${controlled}`)
        } finally {
          await p2.close()
        }
      }
    } finally {
      await context.close()
    }
  }
  report.warmRelaunch = warm

  report.medians = {
    freshNavigationMs: median(fresh.map((s) => s.ms as number)),
    serverSwitchMs: median(switchSamples.map((s) => s.ms as number)),
    cachedReturnMs: median(switchSamples.map((s) => s.returnMs as number)),
    warmRelaunchMs: median(warm.map((s) => s.ms as number)),
  }
  console.log(`[mobile-perf] MEDIANS ${JSON.stringify(report.medians)}`)
  await writeJson('mobile-perf-report.json', report)
  await testInfo.attach('mobile-perf-report.json', {
    body: JSON.stringify(report, null, 2),
    contentType: 'application/json',
  })
})

// iPhone 13 viewport/UA/touch, without depending on device descriptors at runtime.
const devicesLike = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
}
