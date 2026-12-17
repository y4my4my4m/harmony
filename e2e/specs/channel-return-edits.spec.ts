// Journey: a channel or a conversation reopened from its cache, a minute after it was left. Edits,
// deletes and reactions made while it was not open reached no transport; the join of the reopened
// list re-reads the messages on screen. The edit shows, the deleted message is gone, and the new
// reaction has its chip, without a reload. So it is in a channel of a server on another instance.
//
// Around the same open:
// - a message the join of a conversation read stays in it when it is opened a third time;
// - the pin badge counts a pin made while away once;
// - the first open of a channel the pointer prefetched re-reads nothing, the next open does;
// - a link to an older message, loaded or not, keeps it on screen while the join reads more than 50
//   missed ones, which follow it without a gap;
// - a message sent during a drop, while a reply's older target is on screen, shows at the next open;
// - a message that failed to send before that is still there at that open, and Retry stores it once.
//
// Realtime here is FakeRealtime: the e2e stack runs none.

import { test, expect, type Page, type Route } from '@playwright/test'
import {
  addChannel,
  addMember,
  adminClient,
  composer,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
  messageList,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'
import { FakeRealtime } from './fakeRealtime'

const BASE_URL = process.env.BASE_URL || 'http://localhost:5173'
const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let alpha = ''
let beta = ''
let withOwner = ''
let elsewhere = ''
const stamp = Date.now().toString(36)
const posted: Record<string, string> = {}
const host = 'return.example'
const hostOwner = { id: crypto.randomUUID(), username: `reto${crypto.randomUUID().slice(0, 8)}` }
const copy = { id: crypto.randomUUID(), channel: crypto.randomUUID(), other: crypto.randomUUID() }
const groupUrl = `https://${host}/servers/${copy.id}`

const row = (page: Page, channelId: string) =>
  page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${channelId}"] .channel-item`)
const conversationRow = (page: Page, conversationId: string) =>
  page.locator(`[data-testid="dm-conversation-item"][data-conversation-id="${conversationId}"]`)
const messageRow = (page: Page, text: string) => messageList(page).locator('.message-item').filter({ hasText: text })

async function post(target: { channel_id?: string; conversation_id?: string }, text: string): Promise<void> {
  const { data, error } = await admin.from('messages')
    .insert({ ...target, user_id: owner.id, content: [{ type: 'text', text }] })
    .select('id').single()
  if (error || !data) throw new Error(`message: ${error?.message}`)
  posted[text] = data.id
}

async function conversation(): Promise<string> {
  const { data, error } = await admin.from('conversations').insert({ type: 'direct', created_by: member.id }).select('id').single()
  if (error || !data) throw new Error(`conversation: ${error?.message}`)
  const { error: partError } = await admin.from('conversation_participants').insert([
    { conversation_id: data.id, user_id: member.id },
    { conversation_id: data.id, user_id: owner.id },
  ])
  if (partError) throw new Error(`participants: ${partError.message}`)
  return data.id
}

/** A server hosted on another instance, with its rows stored here as federation leaves them. */
async function seedCopy(): Promise<void> {
  const results = [
    await admin.from('profiles').insert({
      id: hostOwner.id, username: hostOwner.username, display_name: 'Host Owner', domain: host, is_local: false,
      federated_id: `https://${host}/users/${hostOwner.username}`, inbox_url: `https://${host}/users/${hostOwner.username}/inbox`,
    }),
    await admin.from('servers').insert({
      id: copy.id, name: `Copy ${stamp}`, owner: hostOwner.id, public: true, is_local_server: false, federation_enabled: true,
      ap_id: groupUrl, federation_inbox_url: `${groupUrl}/inbox`, federation_domain: host, host_domain: host,
    }),
    await admin.from('channels').insert([
      { id: copy.channel, server_id: copy.id, name: 'harbour', type: 0, is_remote: true, ap_id: `${groupUrl}/channels/${copy.channel}` },
      { id: copy.other, server_id: copy.id, name: 'other', type: 0, is_remote: true, ap_id: `${groupUrl}/channels/${copy.other}` },
    ]),
    await admin.from('user_servers').upsert(
      { server_id: copy.id, user_id: member.id, status: 'accepted', member_instance: 'localhost' },
      { onConflict: 'user_id,server_id' },
    ),
  ]
  for (const { error } of results) if (error) throw new Error(`copy: ${error.message}`)
}

/** Re-reads of rows on screen: the change columns by id, and their reactions. */
function countRereads(page: Page, ids: string[]) {
  const reads = { changes: 0, reactions: 0 }
  page.on('request', (request) => {
    const url = decodeURIComponent(request.url())
    if (url.includes('/rest/v1/messages?select=id,') && ids.some((id) => url.includes(id))) reads.changes++
    if (url.includes('/rpc/get_batch_message_reactions') && ids.some((id) => (request.postData() ?? '').includes(id))) reads.reactions++
  })
  return reads
}

/** While the list is away: an edit, a delete and a reaction, each a write its topic would carry. */
async function changeWhileAway(prefix: string): Promise<void> {
  const { error: editError } = await admin.from('messages')
    .update({ content: [{ type: 'text', text: `${prefix} edited ${stamp}` }], updated_at: new Date().toISOString() })
    .eq('id', posted[`${prefix} edit me ${stamp}`])
  if (editError) throw new Error(`edit: ${editError.message}`)
  const { error: deleteError } = await admin.from('messages').update({ is_deleted: true }).eq('id', posted[`${prefix} delete me ${stamp}`])
  if (deleteError) throw new Error(`delete: ${deleteError.message}`)
  const { error: reactionError } = await admin.from('reactions')
    .insert({ message_id: posted[`${prefix} keep ${stamp}`], user_id: owner.id, custom_emoji_content: '🎉' })
  if (reactionError) throw new Error(`reaction: ${reactionError.message}`)
}

async function expectChangesShown(page: Page, prefix: string): Promise<void> {
  await expect(messageRow(page, `${prefix} edited ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect(messageRow(page, `${prefix} edit me ${stamp}`)).toHaveCount(0)
  await expect(messageRow(page, `${prefix} delete me ${stamp}`)).toHaveCount(0)
  await expect(messageRow(page, `${prefix} keep ${stamp}`).getByTestId('message-reactions').locator('.reaction')).toHaveCount(1, { timeout: 15_000 })
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'creo')
  member = await createUser(admin, 'crem')
  server = await seedServer(admin, owner, `Return edits ${owner.username}`)
  await addMember(admin, member, server.id)
  alpha = await addChannel(admin, server, 'alpha')
  beta = await addChannel(admin, server, 'beta')
  for (const text of ['keep', 'edit me', 'delete me']) await post({ channel_id: alpha }, `channel ${text} ${stamp}`)
  await post({ channel_id: beta }, `beta ${stamp}`)
  withOwner = await conversation()
  for (const text of ['keep', 'edit me', 'delete me']) await post({ conversation_id: withOwner }, `dm ${text} ${stamp}`)
  await seedCopy()
  for (const text of ['keep', 'edit me', 'delete me']) await post({ channel_id: copy.channel }, `copy ${text} ${stamp}`)
  await post({ channel_id: copy.other }, `copy other ${stamp}`)
  elsewhere = await conversation()
  await post({ conversation_id: elsewhere }, `elsewhere ${stamp}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().in('id', [copy.id, server?.id].filter(Boolean))
  await admin.from('profiles').delete().eq('id', hostOwner.id)
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a channel reopened from its cache shows the edit, the delete and the reaction made while away', async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:channel-messages-${alpha}`
  await signIn(page, member)
  await openChannel(page, server.id, alpha)
  await expect(messageRow(page, `channel edit me ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)

  await row(page, beta).click()
  await expect(messageRow(page, `beta ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(false)
  await changeWhileAway('channel')

  const pageReads: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/rest/v1/rpc/get_message_page') && (request.postData() ?? '').includes(alpha)) pageReads.push(request.url())
  })
  await row(page, alpha).click()
  await expectChangesShown(page, 'channel')
  await expect(messageRow(page, `channel keep ${stamp}`)).toHaveCount(1)
  expect(pageReads).toHaveLength(0)
})

test('a conversation reopened from its cache shows the edit, the delete and the reaction made while away', async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:dm-conversation-${withOwner}`
  await signIn(page, member)
  await loadApp(page, `/dm/${withOwner}`, messageList(page))
  await dismissAnnouncements(page)
  await expect(messageRow(page, `dm edit me ${stamp}`)).toHaveCount(1, { timeout: 30_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)

  await conversationRow(page, elsewhere).click()
  await expect(messageRow(page, `elsewhere ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(false)
  await changeWhileAway('dm')

  await conversationRow(page, withOwner).click()
  await expectChangesShown(page, 'dm')
  await expect(messageRow(page, `dm keep ${stamp}`)).toHaveCount(1)
})

test('a channel of a server on another instance shows the edit, the delete and the reaction made while away', async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:channel-messages-${copy.channel}`
  await signIn(page, member)
  await openChannel(page, copy.id, copy.channel)
  await expect(messageRow(page, `copy edit me ${stamp}`)).toHaveCount(1, { timeout: 30_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)

  await row(page, copy.other).click()
  await expect(messageRow(page, `copy other ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(false)
  await changeWhileAway('copy')

  await row(page, copy.channel).click()
  await expectChangesShown(page, 'copy')
  await expect(messageRow(page, `copy keep ${stamp}`)).toHaveCount(1)
})

test('a message the reopened conversation caught up with stays when it is opened again', async ({ page }) => {
  test.setTimeout(150_000)
  const chat = await conversation()
  await post({ conversation_id: chat }, `first ${stamp}`)
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:dm-conversation-${chat}`
  await signIn(page, member)
  await loadApp(page, `/dm/${chat}`, messageList(page))
  await dismissAnnouncements(page)
  await expect(messageRow(page, `first ${stamp}`)).toHaveCount(1, { timeout: 30_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)
  const leave = async () => {
    await conversationRow(page, elsewhere).click()
    await expect(messageRow(page, `elsewhere ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
    await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(false)
  }

  await leave()
  await post({ conversation_id: chat }, `while away ${stamp}`)
  await conversationRow(page, chat).click()
  await expect(messageRow(page, `while away ${stamp}`)).toHaveCount(1, { timeout: 15_000 })

  await post({ conversation_id: chat }, `live ${stamp}`)
  const { data: live } = await admin.from('messages').select('*').eq('id', posted[`live ${stamp}`]).single()
  fake.broadcast(topic, 'message_event', { op: 'INSERT', new: live, old: null })
  await expect(messageRow(page, `live ${stamp}`)).toHaveCount(1, { timeout: 15_000 })

  await leave()
  await conversationRow(page, chat).click()
  await expect(messageRow(page, `live ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(true)
  await page.waitForTimeout(1_500)
  for (const text of ['first', 'while away', 'live']) await expect(messageRow(page, `${text} ${stamp}`)).toHaveCount(1)
})

test('the pin badge counts a message pinned while away once', async ({ page }) => {
  test.setTimeout(150_000)
  const pins = await addChannel(admin, server, 'pins')
  for (const text of ['pinned before', 'pinned away']) await post({ channel_id: pins }, `${text} ${stamp}`)
  const pin = async (text: string) => {
    const { error } = await admin.from('messages').update({ is_pinned: true }).eq('id', posted[`${text} ${stamp}`])
    if (error) throw new Error(`pin: ${error.message}`)
  }
  await pin('pinned before')
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:channel-messages-${pins}`
  await signIn(page, member)
  await openChannel(page, server.id, pins)
  const badge = page.locator('.chat-header .pinned-count')
  await expect(badge).toHaveText('1', { timeout: 30_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)

  await row(page, beta).click()
  await expect(messageRow(page, `beta ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(false)
  await pin('pinned away')

  const reread = page.waitForResponse((response) => {
    const url = decodeURIComponent(response.url())
    return url.includes('/rest/v1/messages?select=*&id=in.') && url.includes(posted[`pinned away ${stamp}`])
  }, { timeout: 30_000 })
  await row(page, pins).click()
  await reread
  await expect(badge).toHaveText('2', { timeout: 15_000 })
  await page.waitForTimeout(1_000)
  await expect(badge).toHaveText('2')
})

test('the first open of a channel the pointer prefetched re-reads nothing; the next open does', async ({ page }) => {
  test.setTimeout(150_000)
  const hovered = await addChannel(admin, server, 'hovered')
  const text = `hovered ${stamp}`
  await post({ channel_id: hovered }, text)
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:channel-messages-${hovered}`
  await signIn(page, member)
  await openChannel(page, server.id, beta)
  await expect(messageRow(page, `beta ${stamp}`)).toHaveCount(1, { timeout: 30_000 })
  const reads = countRereads(page, [posted[text]])

  const prefetch = page.waitForResponse((response) =>
    response.url().includes('/rpc/get_message_page') && (response.request().postData() ?? '').includes(hovered), { timeout: 30_000 })
  await row(page, hovered).hover()
  await prefetch
  await row(page, hovered).click()
  await expect(messageRow(page, text)).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(true)
  await page.waitForTimeout(2_000)
  expect(reads.changes).toBe(0)

  await row(page, beta).click()
  await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(false)
  await row(page, hovered).click()
  await expect.poll(() => reads.changes, { timeout: 15_000 }).toBe(1)
})

for (const [where, index] of [['not loaded', 5], ['already loaded', 62]] as const) test(`a link to an older message, ${where}, keeps it on screen while the join reads more than 50 missed ones`, async ({ page }) => {
  test.setTimeout(180_000)
  const long = await addChannel(admin, server, `long-${index}`)
  const bulk = async (prefix: string, count: number, minutesAgo: number) => {
    const start = Date.now() - minutesAgo * 60_000
    const { data, error } = await admin.from('messages').insert(Array.from({ length: count }, (_, i) => ({
      channel_id: long, user_id: owner.id, content: [{ type: 'text', text: `${prefix} ${i} ${stamp}` }],
      created_at: new Date(start + i * 1000).toISOString(),
    }))).select('id, created_at').order('created_at')
    if (error || !data) throw new Error(`${prefix}: ${error?.message}`)
    return data.map((m) => m.id as string)
  }
  const old = await bulk('old', 70, 600)
  const { error: linkError } = await admin.from('messages').insert({
    channel_id: beta, user_id: owner.id,
    content: [{ type: 'text', text: 'look at ' }, { type: 'url', url: `${BASE_URL}/chat/${server.id}/${long}?messageId=${old[index]}` }],
  })
  if (linkError) throw new Error(`link: ${linkError.message}`)

  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:channel-messages-${long}`
  await signIn(page, member)
  await openChannel(page, server.id, long)
  await expect(messageRow(page, `old 69 ${stamp}`)).toHaveCount(1, { timeout: 30_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)
  await row(page, beta).click()
  const link = messageRow(page, 'look at').filter({ hasText: `long-${index}` })
  await expect(link).toHaveCount(1, { timeout: 15_000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(false)
  await bulk('missed', 55, 2)

  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  let asked = false
  await page.route('**/rest/v1/messages?*', async (route: Route) => {
    const url = decodeURIComponent(route.request().url())
    if (asked || !url.includes(`channel_id=eq.${long}`) || !url.includes('created_at=gt.')) return route.fallback()
    asked = true
    const response = await route.fetch()
    await held
    await route.fulfill({ response })
  })
  await link.locator('a, button').filter({ hasText: 'long' }).first().click()
  const target = messageRow(page, `old ${index} ${stamp}`)
  await expect(target).toBeVisible({ timeout: 30_000 })
  await expect.poll(() => asked, { timeout: 15_000 }).toBe(true)
  release()
  await page.waitForTimeout(2_000)
  await expect(target).toBeVisible()
  await expect(messageRow(page, `missed 54 ${stamp}`)).toHaveCount(0)

  // Scrolling on, the first missed message follows the last one loaded before.
  await messageList(page).hover()
  await expect(async () => {
    await page.mouse.wheel(0, 150)
    await expect(messageRow(page, `missed 0 ${stamp}`)).toBeVisible({ timeout: 400 })
  }).toPass({ timeout: 40_000, intervals: [0] })
  await expect(messageRow(page, `old 69 ${stamp}`)).toBeVisible()
})

for (const kind of ['channel', 'conversation'] as const) {
  test(`a ${kind} left from an older message shows what was sent during a drop, and an unsent message, when it is opened again`, async ({ page }) => {
    test.setTimeout(180_000)
    const id = kind === 'channel' ? await addChannel(admin, server, 'drop') : await conversation()
    const target = kind === 'channel' ? { channel_id: id } : { conversation_id: id }
    const start = Date.now() - 600 * 60_000
    const { data: old, error } = await admin.from('messages').insert(Array.from({ length: 200 }, (_, i) => ({
      ...target, user_id: owner.id, content: [{ type: 'text', text: `${kind} old ${i} ${stamp}` }],
      created_at: new Date(start + i * 1000).toISOString(),
    }))).select('id, created_at').order('created_at')
    if (error || !old) throw new Error(`old: ${error?.message}`)
    const { error: replyError } = await admin.from('messages')
      .insert({ ...target, user_id: owner.id, reply_to: old[4].id, content: [{ type: 'text', text: `${kind} answer ${stamp}` }] })
    if (replyError) throw new Error(`answer: ${replyError.message}`)

    const fake = await FakeRealtime.attach(page)
    const topic = `realtime:${kind === 'channel' ? 'channel-messages' : 'dm-conversation'}-${id}`
    await signIn(page, member)
    if (kind === 'channel') await openChannel(page, server.id, id)
    else {
      await loadApp(page, `/dm/${id}`, messageList(page))
      await dismissAnnouncements(page)
    }
    const answer = messageRow(page, `${kind} answer ${stamp}`)
    await expect(answer).toHaveCount(1, { timeout: 30_000 })
    await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)

    const unsent = `${kind} unsent ${stamp}`
    const refuse = async (route: Route) => {
      if (route.request().method() !== 'POST' || !(route.request().postData() ?? '').includes(unsent)) return route.fallback()
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: 'unavailable' }) })
    }
    await page.route('**/rest/v1/messages*', refuse)
    await composer(page).click()
    await composer(page).pressSequentially(unsent, { delay: 10 })
    await page.keyboard.press('Enter')
    await expect(messageRow(page, unsent).locator('.failed-message-bar')).toBeVisible({ timeout: 30_000 })
    await page.unroute('**/rest/v1/messages*', refuse)

    await answer.locator('.reply-preview').click()
    await expect(messageList(page).locator(`[data-message-id="${old[4].id}"]`)).toBeVisible({ timeout: 15_000 })
    await expect(answer).toHaveCount(0)

    const joinsBefore = fake.joinsOf(topic).length
    fake.closeChannel(topic)
    await post(target, `${kind} during ${stamp}`)
    await expect.poll(() => fake.joinsOf(topic).length, { timeout: 30_000 }).toBeGreaterThan(joinsBefore)
    await page.waitForTimeout(1_000)
    await post(target, `${kind} after ${stamp}`)
    const { data: live } = await admin.from('messages').select('*').eq('id', posted[`${kind} after ${stamp}`]).single()
    fake.broadcast(topic, 'message_event', { op: 'INSERT', new: live, old: null })
    await page.waitForTimeout(500)

    await (kind === 'channel' ? row(page, beta) : conversationRow(page, elsewhere)).click()
    await expect.poll(() => fake.joined.has(topic), { timeout: 15_000 }).toBe(false)
    await (kind === 'channel' ? row(page, id) : conversationRow(page, id)).click()
    await expect(messageRow(page, `${kind} after ${stamp}`)).toHaveCount(1, { timeout: 15_000 })
    await expect(messageRow(page, `${kind} during ${stamp}`)).toHaveCount(1, { timeout: 15_000 })

    await expect(messageRow(page, unsent)).toHaveCount(1)
    await messageRow(page, unsent).locator('.failed-message-bar .retry-btn').click()
    await expect(messageRow(page, unsent)).not.toHaveAttribute('data-message-id', /^temp-/, { timeout: 30_000 })
    await expect(messageRow(page, unsent)).toHaveCount(1)
    const { count } = await admin.from('messages').select('id', { count: 'exact', head: true })
      .eq('user_id', member.id).eq('content->0->>text', unsent)
    expect(count).toBe(1)
  })
}
