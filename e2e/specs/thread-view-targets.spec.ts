// Journey: the thread views keep each answer with its own thread.
//   - a reply whose mention is still being looked up when the full thread route moves to another
//     thread is stored in the thread it was typed in, and shows there only;
//   - a reply committed between a thread's first read and the first join of its topic shows, on
//     the full thread route of a thread the client does not hold and in the thread panel;
//   - an older page asked for in one thread stays out of the thread opened before it answers;
//   - a rename AutoMod blocks shows the block notice also when the name this client holds is
//     stale.
//
// Realtime is FakeRealtime where a topic must reach SUBSCRIBED: the e2e stack runs none, and the
// fake delivers no broadcast, so a reply inserted meanwhile reaches the page only by a read.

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
import { FakeRealtime } from './fakeRealtime'

const admin = adminClient()
const RUN = Date.now().toString(36).slice(-6)
let owner: SpecUser
let member: SpecUser
let server: SeededServer
const names = {
  first: `Target one ${RUN}`,
  second: `Target two ${RUN}`,
  closed: `Gap closed ${RUN}`,
  panel: `Gap panel ${RUN}`,
  rename: `Rename me ${RUN}`,
  long: `Long thread ${RUN}`,
  short: `Short thread ${RUN}`,
}
const ids: Record<keyof typeof names, string> = {
  first: '', second: '', closed: '', panel: '', rename: '', long: '', short: '',
}

async function createThread(name: string, creator = owner): Promise<string> {
  const client = await userClient(creator)
  const { data, error } = await client.rpc('create_channel_thread', {
    p_channel_id: server.generalChannelId, p_name: name, p_auto_archive_duration: 10080,
  })
  if (error || !data) throw new Error(`thread ${name}: ${error?.message}`)
  return data as string
}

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

const fullView = (page: Page) => page.locator('.thread-full-view')
const rows = (scope: Locator) => scope.locator('[data-testid="message-list"]').getByRole('article')
const rowsWith = (scope: Locator, text: string) =>
  rows(scope).filter({ has: scope.page().locator('[id^="msg-body-"]', { hasText: text }) })
const sidebarThread = (page: Page, name: string) => page.locator('.channel-thread-item').filter({ hasText: name })

async function openFull(page: Page, key: keyof typeof names): Promise<void> {
  await sidebarThread(page, names[key]).click()
  await page.waitForURL(new RegExp(`/chat/${server.id}/thread/${ids[key]}$`), { timeout: 15000 })
  await expect(fullView(page).locator('.thread-title')).toHaveText(names[key], { timeout: 15000 })
}

/** The first read of a thread's replies answers with the rows of its snapshot; `meanwhile` runs before the page gets them. */
async function holdFirstRead(page: Page, threadId: string, meanwhile: () => Promise<void>): Promise<{ done: boolean }> {
  const state = { done: false }
  await page.route((url) => url.pathname.endsWith('/rest/v1/messages') && url.search.includes(`thread_id=eq.${threadId}`), async (route) => {
    const url = route.request().url()
    if (state.done || route.request().method() !== 'GET' || url.includes('created_at=gt') || url.includes('created_at=lt')) {
      await route.continue()
      return
    }
    const response = await route.fetch()
    await meanwhile()
    state.done = true
    await route.fulfill({ response })
  })
  return state
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'tvto')
  member = await createUser(admin, 'tvtm')
  server = await seedServer(admin, owner, `Targets ${RUN}`)
  await addMember(admin, member, server.id)
  // AutoMod judges members; the thread a member renames is the member's.
  for (const key of Object.keys(names) as Array<keyof typeof names>) {
    ids[key] = await createThread(names[key], key === 'rename' ? member : owner)
  }
  await reply(ids.first, `first holds ${RUN}`, 5)
  await reply(ids.second, `second holds ${RUN}`, 5)
  await reply(ids.closed, `closed holds ${RUN}`, 5)
  await reply(ids.panel, `panel holds ${RUN}`, 5)
  await reply(ids.rename, `rename holds ${RUN}`, 5)
  for (let i = 0; i < 55; i++) await reply(ids.long, `long ${String(i).padStart(2, '0')} ${RUN}`, 120 - i)
  await reply(ids.short, `short a ${RUN}`, 3)
  await reply(ids.short, `short b ${RUN}`, 2)
  const closed = await admin.from('threads').update({ archived: true }).eq('id', ids.closed)
  if (closed.error) throw new Error(`close: ${closed.error.message}`)

  const asOwner = await userClient(owner)
  const automod = await asOwner.rpc('update_server_automod_settings', {
    p_server_id: server.id, p_settings: { enabled: true, exempt_bots: false },
  })
  if (automod.error) throw new Error(`automod settings: ${automod.error.message}`)
  const rule = await asOwner.rpc('upsert_server_automod_rule', {
    p_server_id: server.id,
    p_rule: { name: 'Words', rule_type: 'keyword', config: { keywords: ['forbiddenword'] }, actions: { block: true, block_message: 'Keep it clean.' } },
  })
  if (rule.error) throw new Error(`automod rule: ${rule.error.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

test('a reply whose mention is looked up while the route moves to another thread stays in its thread', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  await dismissAnnouncements(page)
  await openFull(page, 'first')

  let holding = false
  let held = false
  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  await page.route((url) => url.pathname.endsWith('/rest/v1/profiles') && url.search.includes('username=in.'), async (route) => {
    if (holding) {
      held = true
      await released
    }
    await route.continue()
  })

  const marker = `typed in one ${RUN}`
  const input = fullView(page).locator('[data-testid="message-input"] [contenteditable="true"]').first()
  await input.click()
  await page.keyboard.type(`ping @nobody${RUN} and then some more words ${marker}`)
  holding = true
  await page.keyboard.press('Enter')
  await expect.poll(() => held, { timeout: 15000 }).toBe(true)

  await openFull(page, 'second')
  await expect(rowsWith(fullView(page), `second holds ${RUN}`)).toHaveCount(1, { timeout: 15000 })
  holding = false
  release()

  await expect.poll(async () => {
    const { data } = await admin.from('messages').select('thread_id, content')
      .eq('channel_id', server.generalChannelId).eq('user_id', owner.id).not('thread_id', 'is', null)
    return (data ?? []).filter((row) => JSON.stringify(row.content).includes(marker)).map((row) => row.thread_id)
  }, { timeout: 20000 }).toEqual([ids.first])
  await page.waitForTimeout(1000)
  await expect(rowsWith(fullView(page), marker)).toHaveCount(0)
  await expect(rows(fullView(page))).toHaveCount(1)

  await openFull(page, 'first')
  await expect(rowsWith(fullView(page), marker)).toHaveCount(1, { timeout: 15000 })
})

test('a reply committed between the first read and the first join shows on the full route of a thread not held', async ({ page }) => {
  test.setTimeout(120_000)
  const fake = await FakeRealtime.attach(page)
  await signIn(page, owner)
  const gap = `closed gap ${RUN}`
  const read = await holdFirstRead(page, ids.closed, () => reply(ids.closed, gap))
  await page.goto(`/chat/${server.id}/thread/${ids.closed}`)
  await expect(fullView(page).locator('.thread-title')).toHaveText(names.closed, { timeout: 30000 })
  await expect.poll(() => read.done, { timeout: 30000 }).toBe(true)
  await expect.poll(() => fake.joined.has(`realtime:thread-messages-${ids.closed}`), { timeout: 30000 }).toBe(true)
  await expect(rowsWith(fullView(page), gap)).toHaveCount(1, { timeout: 15000 })
  await expect(rows(fullView(page))).toHaveCount(2)
})

test('a reply committed between the first read and the first join shows in the thread panel', async ({ page }) => {
  test.setTimeout(120_000)
  const fake = await FakeRealtime.attach(page)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  await dismissAnnouncements(page)
  const gap = `panel gap ${RUN}`
  const read = await holdFirstRead(page, ids.panel, () => reply(ids.panel, gap))
  await page.locator('.chat-header .threads-btn').click()
  const modal = page.locator('.threads-modal')
  await expect(modal).toBeVisible({ timeout: 15000 })
  await modal.locator('.thread-item').filter({ has: page.locator('.thread-name', { hasText: names.panel }) }).click()
  const panel = page.locator('.thread-panel')
  await expect(panel.locator('.thread-info h3')).toHaveText(names.panel, { timeout: 15000 })
  await expect.poll(() => read.done, { timeout: 30000 }).toBe(true)
  await expect.poll(() => fake.joined.has(`realtime:thread-messages-${ids.panel}`), { timeout: 30000 }).toBe(true)
  await expect(rowsWith(panel, gap)).toHaveCount(1, { timeout: 15000 })
  await expect(rows(panel)).toHaveCount(2)
})

test('an older page asked for in one thread stays out of the thread opened before it answers', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  await dismissAnnouncements(page)
  await openFull(page, 'long')
  await expect(rowsWith(fullView(page), `long 54 ${RUN}`)).toHaveCount(1, { timeout: 15000 })
  await expect(fullView(page).locator('.load-more-btn')).toHaveCount(1)

  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  let held = false
  await page.route((url) => url.pathname.endsWith('/rest/v1/messages') && url.search.includes(`thread_id=eq.${ids.long}`) && url.search.includes('created_at=lt'), async (route) => {
    held = true
    await released
    await route.continue()
  })
  await fullView(page).locator('.load-more-btn').click()
  await expect.poll(() => held, { timeout: 15000 }).toBe(true)

  await openFull(page, 'short')
  await expect(rows(fullView(page))).toHaveCount(2, { timeout: 15000 })
  const answered = page.waitForResponse((r) => r.url().includes(`thread_id=eq.${ids.long}`) && r.url().includes('created_at=lt'))
  release()
  await answered
  await page.waitForTimeout(1000)
  await expect(rows(fullView(page))).toHaveCount(2)
  await expect(rowsWith(fullView(page), `long 00 ${RUN}`)).toHaveCount(0)
})

test('a blocked rename shows the block notice when the name held here is stale', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  await dismissAnnouncements(page)
  await openFull(page, 'rename')

  // Renamed elsewhere; no Realtime here, so this client keeps the old name.
  const elsewhere = `Renamed elsewhere ${RUN}`
  const renamed = await admin.from('threads').update({ name: elsewhere }).eq('id', ids.rename)
  if (renamed.error) throw new Error(`rename: ${renamed.error.message}`)
  await expect(fullView(page).locator('.thread-title')).toHaveText(names.rename)

  await fullView(page).locator('.options-btn').click()
  await page.locator('.options-dropdown .option-item', { hasText: 'Edit thread' }).click()
  const dialog = page.getByRole('alertdialog')
  await dialog.getByLabel('Thread name').fill('A forbiddenword name')
  const answered = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/rest/v1/threads'))
  await dialog.getByRole('button', { name: 'Save' }).click()
  expect((await answered).ok()).toBe(true)

  await expect(page.locator('.Vue-Toastification__toast--error').filter({ hasText: 'Keep it clean.' })).toHaveCount(1, { timeout: 15000 })
  const { data } = await admin.from('threads').select('name').eq('id', ids.rename).single()
  expect(data?.name).toBe(elsewhere)
  await expect(fullView(page).locator('.thread-title')).toHaveText(elsewhere, { timeout: 15000 })
})
