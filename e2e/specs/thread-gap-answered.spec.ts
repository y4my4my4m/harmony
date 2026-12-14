// Journey: what a thread reads when its Realtime topic is joined again. A reply the person sent
// while the topic was down is newer than what others replied meanwhile; theirs still show, on the
// full thread route and in the thread panel.
//
// The e2e stack runs no Realtime server: the step runs the subscription's onReconnected, as
// RealtimeConnectionManager does on SUBSCRIBED after a drop.

import { test, expect, type Locator, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
const RUN = Date.now().toString(36).slice(-6)
let owner: SpecUser
let member: SpecUser
let server: SeededServer
const names = { full: `Gap full ${RUN}`, panel: `Gap panel ${RUN}` }
const ids: Record<keyof typeof names, string> = { full: '', panel: '' }

async function reply(threadId: string, text: string, minutesAgo = 0): Promise<void> {
  const { error } = await admin.from('messages').insert({
    channel_id: server.generalChannelId,
    thread_id: threadId,
    user_id: owner.id,
    content: [{ type: 'text', text }],
    ...(minutesAgo ? { created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString() } : {}),
  })
  if (error) throw new Error(`reply ${text}: ${error.message}`)
}

const rows = (scope: Locator) => scope.locator('[data-testid="message-list"]').getByRole('article')
const rowsWith = (scope: Locator, text: string) =>
  rows(scope).filter({ has: scope.page().locator('[id^="msg-body-"]', { hasText: text }) })

/** Runs onReconnected of the subscription RealtimeConnectionManager holds for `name`. */
const rejoin = (page: Page, name: string) => page.evaluate(async (name) => {
  const served = performance.getEntriesByType('resource').map((e) => e.name)
    .find((n) => n.includes('/src/services/RealtimeConnectionManager.ts'))
  const mod = await import(/* @vite-ignore */ served ?? '/src/services/RealtimeConnectionManager.ts')
  const sub = (mod.realtimeConnectionManager as any).subscriptions.get(name)
  if (!sub) throw new Error(`no subscription ${name}`)
  await sub.config.onReconnected()
}, name)

async function sendReply(scope: Locator, text: string): Promise<void> {
  const editor = scope.locator('[data-testid="message-input"] .rich-text-editor')
  await editor.click()
  await editor.pressSequentially(text, { delay: 10 })
  const answered = scope.page().waitForResponse((r) => r.url().includes('/rest/v1/') && r.request().method() === 'POST'
    && (r.request().postData() ?? '').includes(text))
  await editor.press('Enter')
  expect((await answered).ok()).toBe(true)
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'tgao')
  member = await createUser(admin, 'tgam')
  server = await seedServer(admin, owner, `Thread gaps ${RUN}`)
  await addMember(admin, member, server.id)
  const client = await userClient(owner)
  for (const key of Object.keys(names) as Array<keyof typeof names>) {
    const { data, error } = await client.rpc('create_channel_thread', {
      p_channel_id: server.generalChannelId, p_name: names[key], p_auto_archive_duration: 10080,
    })
    if (error || !data) throw new Error(`thread ${names[key]}: ${error?.message}`)
    ids[key] = data as string
    await reply(ids[key], `${key} holds ${RUN}`, 5)
  }
  for (const id of Object.values(ids)) {
    const joined = await admin.from('thread_members').insert({ thread_id: id, user_id: member.id })
    if (joined.error) throw new Error(`thread member: ${joined.error.message}`)
  }
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

test('the full thread route shows a reply others sent while its topic was down, past one sent meanwhile', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, member)
  await page.goto(`/chat/${server.id}/thread/${ids.full}`)
  await dismissAnnouncements(page)
  const view = page.locator('.thread-full-view')
  await expect(rowsWith(view, `full holds ${RUN}`)).toHaveCount(1, { timeout: 30000 })

  const missed = `full missed ${RUN}`
  await reply(ids.full, missed)
  const mine = `full mine ${RUN}`
  await sendReply(view, mine)
  await expect(rowsWith(view, mine)).toHaveCount(1, { timeout: 15000 })
  await expect(rowsWith(view, missed)).toHaveCount(0)

  await rejoin(page, `thread-messages-${ids.full}`)
  await expect(rowsWith(view, missed)).toHaveCount(1, { timeout: 15000 })
  await expect(rows(view)).toHaveCount(3)
})

test('the thread panel shows a reply others sent while its topic was down, past one sent meanwhile', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  await dismissAnnouncements(page)
  await page.locator('.chat-header .threads-btn').click()
  const modal = page.locator('.threads-modal')
  await expect(modal).toBeVisible({ timeout: 15000 })
  await modal.locator('.thread-item').filter({ has: page.locator('.thread-name', { hasText: names.panel }) }).click()
  const panel = page.locator('.thread-panel')
  await expect(rowsWith(panel, `panel holds ${RUN}`)).toHaveCount(1, { timeout: 30000 })

  const missed = `panel missed ${RUN}`
  await reply(ids.panel, missed)
  const mine = `panel mine ${RUN}`
  await sendReply(panel, mine)
  await expect(rowsWith(panel, mine)).toHaveCount(1, { timeout: 15000 })
  await expect(rowsWith(panel, missed)).toHaveCount(0)

  await rejoin(page, `thread-messages-${ids.panel}`)
  await expect(rowsWith(panel, missed)).toHaveCount(1, { timeout: 15000 })
  await expect(rows(panel)).toHaveCount(3)
})
