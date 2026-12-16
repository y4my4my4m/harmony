// Journey: an own thread reply that realtime delivers before its send answer, in the side panel and
// in the full view. Realtime placed it: it is delivered, and the next gap read starts at it, not at
// the reply before it.
//
// Realtime here is none: the e2e stack runs no Realtime server. Steps hand the subscription's
// message_event handler the stored row and run its gap callback, as broadcast_message_event and
// RealtimeConnectionManager do.

import { test, expect, type Page, type Route } from '@playwright/test'
import {
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
  messageList,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let owner: SpecUser
let server: SeededServer
const stamp = Date.now().toString(36)
const threads: Record<'panel' | 'full', string> = { panel: '', full: '' }

async function startThread(name: string): Promise<string> {
  const { data: starter, error } = await admin.from('messages')
    .insert({ channel_id: server.generalChannelId, user_id: owner.id, content: [{ type: 'text', text: `starter of ${name}` }] })
    .select('id').single()
  if (error || !starter) throw new Error(`starter: ${error?.message}`)
  const made = await (await userClient(owner)).rpc('create_thread', { p_message_id: starter.id, p_name: name })
  if (made.error) throw new Error(`thread: ${made.error.message}`)
  const id = made.data as string
  const { error: replyError } = await admin.from('messages')
    .insert({ channel_id: server.generalChannelId, thread_id: id, user_id: owner.id, content: [{ type: 'text', text: `earlier in ${name}` }] })
  if (replyError) throw new Error(`reply: ${replyError.message}`)
  return id
}

/** Runs a callback of the subscription RealtimeConnectionManager holds for `name`. */
const onTopic = (page: Page, name: string, step: { gap?: true; insert?: Record<string, any> }) =>
  page.evaluate(async ({ name, step }) => {
    const served = performance.getEntriesByType('resource').map((e) => e.name)
      .find((n) => n.includes('/src/services/RealtimeConnectionManager.ts'))
    const mod = await import(/* @vite-ignore */ served ?? '/src/services/RealtimeConnectionManager.ts')
    const sub = (mod.realtimeConnectionManager as any).subscriptions.get(name)
    if (!sub) throw new Error(`no subscription ${name}`)
    if (step.insert) await sub.config.broadcasts.find((b: any) => b.event === 'message_event').handler({ op: 'INSERT', new: step.insert })
    if (step.gap) await sub.config.onReconnected()
  }, { name, step })

test.beforeAll(async () => {
  owner = await createUser(admin, 'torf')
  server = await seedServer(admin, owner, `Own reply ${owner.username}`)
  threads.panel = await startThread(`Panel ${stamp}`)
  threads.full = await startThread(`Full ${stamp}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
})

for (const view of ['panel', 'full'] as const) {
  test(`${view}: the gap read after an own reply realtime placed first starts at that reply`, async ({ page }) => {
    test.setTimeout(120_000)
    const threadId = threads[view]
    const name = view === 'panel' ? `Panel ${stamp}` : `Full ${stamp}`
    await signIn(page, owner)
    let scope
    if (view === 'panel') {
      await openChannel(page, server.id, server.generalChannelId)
      await messageList(page).getByRole('article').filter({ hasText: `starter of ${name}` }).first().locator('.thread-indicator').click()
      scope = page.locator('.thread-panel')
    } else {
      scope = page.locator('.thread-full-view')
      await loadApp(page, `/chat/${server.id}/thread/${threadId}`, scope)
      await dismissAnnouncements(page)
    }
    const list = scope.locator('[data-testid="message-list"]')
    await expect(list.getByText(`earlier in ${name}`)).toHaveCount(1, { timeout: 30_000 })

    // The insert is stored; its answer waits until realtime has placed the row. No `times`: it
    // counts the thread's own message reads, which fall back here.
    let stored: Record<string, any> | null = null
    let releaseAnswer!: () => void
    const answerHeld = new Promise<void>((resolve) => { releaseAnswer = resolve })
    await page.route('**/rest/v1/messages*', async (route: Route) => {
      const request = route.request()
      if (stored || request.method() !== 'POST' || !(request.postData() ?? '').includes(threadId)) return route.fallback()
      const response = await route.fetch()
      const body = await response.json()
      stored = Array.isArray(body) ? body[0] : body
      await answerHeld
      await route.fulfill({ response, json: body })
    })

    const editor = scope.locator('[data-testid="message-input"] .rich-text-editor')
    await editor.click()
    await editor.pressSequentially(`own ${stamp}`, { delay: 10 })
    await page.keyboard.press('Enter')
    await expect.poll(() => stored, { timeout: 15_000 }).not.toBeNull()
    await onTopic(page, `thread-messages-${threadId}`, { insert: stored! })
    releaseAnswer()
    const own = list.locator('.message-item').filter({ hasText: `own ${stamp}` })
    await expect(own).toHaveCount(1, { timeout: 15_000 })
    await expect(own).not.toHaveAttribute('data-message-id', /^temp-/, { timeout: 15_000 })

    const gapReads: string[] = []
    page.on('request', (request) => {
      const url = decodeURIComponent(request.url())
      if (request.method() === 'GET' && url.includes(`thread_id=eq.${threadId}`) && url.includes('created_at=gt.')) {
        gapReads.push(url.split('created_at=gt.')[1].split('&')[0])
      }
    })
    await onTopic(page, `thread-messages-${threadId}`, { gap: true })
    await expect.poll(() => gapReads.length, { timeout: 15_000 }).toBe(1)
    expect(Date.parse(gapReads[0])).toBe(Date.parse(stored!.created_at))
    await expect(own).toHaveCount(1)
  })
}
