// Journey: returning to a channel opened a moment ago, after others posted in it.
// - The missed messages show once each, read once: the channel's topic is joining, and its join
//   read is the catch-up. No newest-page read runs for it. The join also re-reads the change
//   columns of the messages on screen (channel-return-edits.spec.ts).
// - An edit made while the topic was down shows once, on the rejoin; the rejoin reads the
//   change columns of the messages on screen, then the full row of the edited one only.
// - With no Realtime socket the catch-up reads at once. A join read that lands the same messages
//   while the catch-up waits on their author's profile leaves each shown once.
//
// Realtime here is FakeRealtime, or none: the e2e stack runs no Realtime server. Without one, a
// step runs the subscription's join callback, as RealtimeConnectionManager does on SUBSCRIBED.

import { test, expect, type Page, type Request, type Route } from '@playwright/test'
import {
  addChannel,
  addMember,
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
import { FakeRealtime } from './fakeRealtime'

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let poster: SpecUser
let server: SeededServer
let alpha = ''
let beta = ''
const stamp = Date.now().toString(36)

const row = (page: Page, channelId: string) =>
  page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${channelId}"] .channel-item`)

async function post(author: SpecUser, channelId: string, text: string): Promise<Record<string, any>> {
  const { data, error } = await admin.from('messages')
    .insert({ channel_id: channelId, user_id: author.id, content: [{ type: 'text', text }] })
    .select('*').single()
  if (error || !data) throw new Error(`message: ${error?.message}`)
  return data
}

/** Runs a join callback of the subscription RealtimeConnectionManager holds for `name`. */
const runJoin = (page: Page, name: string) => page.evaluate(async (name) => {
  const served = performance.getEntriesByType('resource').map((e) => e.name)
    .find((n) => n.includes('/src/services/RealtimeConnectionManager.ts'))
  const mod = await import(/* @vite-ignore */ served ?? '/src/services/RealtimeConnectionManager.ts')
  const sub = (mod.realtimeConnectionManager as any).subscriptions.get(name)
  if (!sub) throw new Error(`no subscription ${name}`)
  await sub.config.onReconnected()
}, name)

/** Message reads of `channelId`: newest pages, catch-ups after a cursor, and held-row re-reads. */
function countReads(page: Page, channelId: string) {
  const reads = { pages: 0, after: 0, changeColumns: 0, fullRows: [] as string[] }
  page.on('request', (request: Request) => {
    const url = decodeURIComponent(request.url())
    if (url.includes('/rest/v1/rpc/get_message_page')) {
      if ((request.postData() ?? '').includes(channelId)) reads.pages++
      return
    }
    if (!url.includes('/rest/v1/messages?')) return
    if (url.includes(`channel_id=eq.${channelId}`) && url.includes('created_at=gt.')) reads.after++
    if (url.includes('select=id,created_at,updated_at,is_pinned,is_deleted,thread_id')) reads.changeColumns++
    else if (url.includes('select=*') && url.includes('id=in.(')) reads.fullRows.push(url.split('id=in.(')[1].split(')')[0])
  })
  return reads
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'crro')
  member = await createUser(admin, 'crrm')
  poster = await createUser(admin, 'crrp')
  server = await seedServer(admin, owner, `Return reads ${owner.username}`)
  await addMember(admin, member, server.id)
  alpha = await addChannel(admin, server, 'alpha')
  beta = await addChannel(admin, server, 'beta')
  await post(owner, alpha, `alpha before ${stamp}`)
  await post(owner, beta, `beta before ${stamp}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, poster)
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('messages posted while another channel was open show once, from one read on the join', async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:channel-messages-${alpha}`
  await signIn(page, member)
  await openChannel(page, server.id, alpha)
  const list = messageList(page)
  await expect(list.getByText(`alpha before ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)

  await row(page, beta).click()
  await expect(list.getByText(`beta before ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(false)

  const missed = [] as Record<string, any>[]
  for (let i = 1; i <= 3; i++) missed.push(await post(owner, alpha, `missed ${i} ${stamp}`))

  const reads = countReads(page, alpha)
  const joinsBefore = fake.joinsOf(topic).length
  await row(page, alpha).click()
  await expect(list.getByText(/^missed \d /)).toHaveCount(3, { timeout: 15_000 })
  for (let i = 1; i <= 3; i++) await expect(list.getByText(`missed ${i} ${stamp}`)).toHaveCount(1)
  expect(fake.joinsOf(topic).length).toBe(joinsBefore + 1)
  await page.waitForTimeout(2_000)
  expect(reads.after).toBe(1)
  expect(reads.pages).toBe(0)
  await expect(list.getByText(/^missed \d /)).toHaveCount(3)

  // An edit while the topic is down: the rejoin re-reads the rows on screen.
  const rejoinsBefore = fake.joinsOf(topic).length
  fake.closeChannel(topic)
  const editedText = `missed 2 edited ${stamp}`
  const { error } = await admin.from('messages').update({ content: [{ type: 'text', text: editedText }] }).eq('id', missed[1].id)
  if (error) throw new Error(`edit: ${error.message}`)
  await expect.poll(() => fake.joinsOf(topic).length, { timeout: 30_000 }).toBeGreaterThan(rejoinsBefore)

  await expect(list.getByText(editedText)).toHaveCount(1, { timeout: 15_000 })
  await expect(list.getByText(`missed 2 ${stamp}`, { exact: true })).toHaveCount(0)
  await expect(list.getByText(/^missed \d /)).toHaveCount(3)
  // One on the return's join, one on the rejoin.
  expect(reads.changeColumns).toBe(2)
  expect(reads.fullRows).toEqual([missed[1].id])
})

test('a catch-up and a join read landing the same messages show each once', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, member)
  await openChannel(page, server.id, alpha)
  const list = messageList(page)
  await expect(list.getByText(`alpha before ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await row(page, beta).click()
  await expect(list.getByText(`beta before ${stamp}`)).toHaveCount(1, { timeout: 15_000 })

  // An author this page has not loaded: the catch-up waits on their profile.
  await addMember(admin, poster, server.id)
  for (let i = 1; i <= 3; i++) await post(poster, alpha, `raced ${i} ${stamp}`)
  let releaseProfile!: () => void
  const profileHeld = new Promise<void>((resolve) => { releaseProfile = resolve })
  let profileAsked = false
  await page.route((url) => url.pathname.endsWith('/rest/v1/profiles'), async (route: Route) => {
    if (!route.request().url().includes(poster.id)) return route.fallback()
    profileAsked = true
    await profileHeld
    await route.fallback()
  })

  const reads = countReads(page, alpha)
  await row(page, alpha).click()
  await expect.poll(() => profileAsked, { timeout: 15_000 }).toBe(true)
  expect(reads.after).toBe(1)

  // The topic joins while the catch-up waits: the join read lands the same messages.
  await runJoin(page, `channel-messages-${alpha}`)
  await expect(list.getByText(/^raced \d /)).toHaveCount(3, { timeout: 15_000 })
  expect(reads.after).toBe(2)

  releaseProfile()
  await page.waitForTimeout(2_000)
  await expect(list.getByText(/^raced \d /)).toHaveCount(3)
  for (let i = 1; i <= 3; i++) await expect(list.getByText(`raced ${i} ${stamp}`)).toHaveCount(1)
})
