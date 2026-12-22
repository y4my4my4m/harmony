// Journey: the reaction on a forum post's card in the list. The card shows the most used reaction
// of the post's first message, a server emoji included, and the forum's default while there is
// none. Its button gives and takes that reaction. Reactions given elsewhere move the card as they
// happen: on a post that is not open from the event alone, with no reaction read; on the open post
// from its messages.
//
// Realtime here is FakeRealtime: the e2e stack runs none. It sends each event as
// broadcast_message_reaction_event does, after the other member's write.

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'
import { FakeRealtime } from './fakeRealtime'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

const admin = adminClient()
const stamp = Date.now().toString(36).slice(-6)
const PARTY = `party${stamp}`
const partyUrl = `https://emoji.e2e.test/${PARTY}.png`
let owner: SpecUser
let viewer: SpecUser
let voter: SpecUser
let server: SeededServer
let forum = ''
let partyId = ''
const starters: Record<string, string> = {}
const posts: Record<string, string> = {}

const VOTED = `Dark mode ${stamp}`
const QUIET = `Light mode ${stamp}`

const forumView = (page: Page) => page.getByTestId('forum-view')
const panel = (page: Page) => page.locator('.thread-panel')
const cardReaction = (page: Page, title: string) =>
  forumView(page).getByTestId(`forum-post-${posts[title]}`).getByTestId('forum-post-reaction')
const count = (page: Page, title: string) => cardReaction(page, title).locator('.forum-post-reaction-count')

async function openPost(title: string): Promise<void> {
  const { data, error } = await (await userClient(owner)).rpc('create_forum_post', {
    p_channel_id: forum, p_title: title, p_tag_ids: [],
    p_message: { content: [{ type: 'text', text: `Body of ${title}` }] },
  })
  if (error || !data?.thread_id) throw new Error(`post ${title}: ${error?.message}`)
  posts[title] = data.thread_id
  starters[title] = data.message.id
}

async function react(user: SpecUser, title: string, emoji: { emoji_id: string } | { custom_emoji_content: string }): Promise<string> {
  const { data, error } = await (await userClient(user)).from('reactions')
    .insert({ message_id: starters[title], user_id: user.id, ...emoji }).select('id').single()
  if (error || !data) throw new Error(`reaction: ${error?.message}`)
  return data.id
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'fcro')
  viewer = await createUser(admin, 'fcrv')
  voter = await createUser(admin, 'fcrw')
  server = await seedServer(admin, owner, `Card reactions ${stamp}`)
  await addMember(admin, viewer, server.id)
  await addMember(admin, voter, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const created = await admin.from('channels')
    .insert({ server_id: server.id, name: 'suggestions', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (created.error || !created.data) throw new Error(`forum: ${created.error?.message}`)
  forum = created.data.id
  const emoji = await admin.from('emojis')
    .insert({ name: PARTY, url: partyUrl, server_id: server.id, scope: 'server', uploader: owner.id })
    .select('id').single()
  if (emoji.error || !emoji.data) throw new Error(`emoji: ${emoji.error?.message}`)
  partyId = emoji.data.id
  const settings = await (await userClient(owner)).rpc('update_forum_settings', {
    p_channel_id: forum, p_default_sort: 'activity', p_default_layout: 'list', p_require_tag: false,
    p_default_reaction_emoji: '👍',
  })
  if (settings.error) throw new Error(`settings: ${settings.error.message}`)
  await openPost(VOTED)
  await openPost(QUIET)
  await react(voter, VOTED, { custom_emoji_content: '👍' })
  await react(voter, VOTED, { emoji_id: partyId })
  await react(owner, VOTED, { emoji_id: partyId })
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  if (partyId) await admin.from('emojis').delete().eq('id', partyId)
  await deleteUser(admin, voter)
  await deleteUser(admin, viewer)
  await deleteUser(admin, owner)
})

test('a post\'s card shows its most used reaction, takes the viewer\'s, and follows the others', async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  await page.route('https://emoji.e2e.test/**', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG }))
  const reactionReads: string[] = []
  page.on('request', (request) => {
    if (/\/rpc\/get_(batch_)?message_reactions/.test(request.url())) reactionReads.push(request.postData() ?? '')
  })
  const topic = `realtime:channel-messages-${forum}`
  const send = (op: 'INSERT' | 'DELETE', title: string, user: SpecUser, id: string, emoji: Record<string, unknown>) =>
    fake.broadcast(topic, 'reaction_event', {
      type: `reaction:${op.toLowerCase()}`, op, reaction_id: id, message_id: starters[title], user_id: user.id,
      emoji_id: null, custom_emoji_content: null, metadata: {}, username: user.username, display_name: user.displayName, ...emoji,
    })

  await signIn(page, viewer)
  await loadApp(page, `/chat/${server.id}/${forum}`, forumView(page))
  await dismissAnnouncements(page)

  await test.step('the most used reaction, a server emoji, stands over the default', async () => {
    await expect(cardReaction(page, VOTED)).toHaveAttribute('data-emoji-key', partyId, { timeout: 30_000 })
    await expect(cardReaction(page, VOTED).locator('img.reaction-emoji')).toHaveAttribute('alt', `:${PARTY}:`)
    await expect(count(page, VOTED)).toHaveText('2')
    await expect(cardReaction(page, VOTED)).toHaveAttribute('aria-pressed', 'false')
  })

  await test.step('a post without reactions shows the default, without a count', async () => {
    await expect(cardReaction(page, QUIET)).toHaveAttribute('data-emoji-key', '👍')
    await expect(count(page, QUIET)).toHaveCount(0)
  })

  await expect.poll(() => fake.joined.has(topic), { timeout: 30_000 }).toBe(true)

  await test.step('another member\'s reactions move the card of a post that is not open, with no read', async () => {
    send('INSERT', QUIET, voter, await react(voter, QUIET, { custom_emoji_content: '🔥' }), { custom_emoji_content: '🔥' })
    await expect(cardReaction(page, QUIET)).toHaveAttribute('data-emoji-key', '🔥', { timeout: 15_000 })
    await expect(count(page, QUIET)).toHaveText('1')
    expect(reactionReads).toEqual([])
  })

  await test.step('the button gives the reaction it shows, and takes it back', async () => {
    await cardReaction(page, VOTED).click()
    await expect(count(page, VOTED)).toHaveText('3')
    await expect(cardReaction(page, VOTED)).toHaveAttribute('aria-pressed', 'true')
    const mine = async () => (await admin.from('reactions').select('emoji_id, custom_emoji_content')
      .eq('message_id', starters[VOTED]).eq('user_id', viewer.id)).data
    await expect.poll(mine, { timeout: 15_000 }).toEqual([{ emoji_id: partyId, custom_emoji_content: null }])
    // Past the engine's reconcile read (1.5 s).
    await page.waitForTimeout(2_500)
    await expect(count(page, VOTED)).toHaveText('3')
    await cardReaction(page, VOTED).click()
    await expect(count(page, VOTED)).toHaveText('2')
    await expect.poll(mine, { timeout: 15_000 }).toEqual([])
  })

  await test.step('a reaction given inside the open post shows on its card', async () => {
    await forumView(page).locator('.forum-post-title', { hasText: QUIET }).click()
    await expect(panel(page)).toBeVisible({ timeout: 15_000 })
    const chip = panel(page).getByTestId('message-reactions').locator('.reaction').first()
    await expect(chip.getByTestId('reaction-count')).toHaveText('1', { timeout: 30_000 })
    await chip.click()
    await expect(count(page, QUIET)).toHaveText('2', { timeout: 15_000 })
    await expect(cardReaction(page, QUIET)).toHaveAttribute('aria-pressed', 'true')
    await panel(page).getByRole('button', { name: 'Close thread panel' }).click()
    await expect(panel(page)).toBeHidden({ timeout: 15_000 })
  })

  await test.step('the list read again shows the same', async () => {
    await page.reload()
    await expect(count(page, QUIET)).toHaveText('2', { timeout: 60_000 })
    await expect(cardReaction(page, QUIET)).toHaveAttribute('data-emoji-key', '🔥')
    await expect(cardReaction(page, QUIET)).toHaveAttribute('aria-pressed', 'true')
    await expect(count(page, VOTED)).toHaveText('2')
  })
})
