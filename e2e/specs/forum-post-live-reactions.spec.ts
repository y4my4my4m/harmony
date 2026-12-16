// Journey: a forum post open in the forum's side panel shows other members' reactions and poll
// votes as they happen. Both reach the forum's channel topic only (broadcast_message_reaction_event,
// broadcast_message_poll_event): the open forum holds that topic for those two events, reads no
// message page for it, and leaves it with the forum. A reaction on a reply of a post that is not open
// reads nothing.
//
// Realtime here is FakeRealtime: the e2e stack runs none. It sends each event as the server's
// trigger does, after the other member's write.

import { randomUUID } from 'node:crypto'
import { test, expect, type Page, type Request } from '@playwright/test'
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

const admin = adminClient()
let owner: SpecUser
let viewer: SpecUser
let voter: SpecUser
let server: SeededServer
let forum = ''
let post = ''
let reply = ''
const pollId = randomUUID()
const optionIds = [randomUUID(), randomUUID()]
const stamp = Date.now().toString(36)
const title = `Plans ${stamp}`
const question = `Lunch ${stamp}?`

const forumView = (page: Page) => page.getByTestId('forum-view')
const panel = (page: Page) => page.locator('.thread-panel')
const replyRow = (page: Page) =>
  panel(page).locator('[data-testid="message-list"] .message-item').filter({ hasText: `react here ${stamp}` })
const pollCard = (page: Page) => panel(page).getByTestId('poll-card')

test.beforeAll(async () => {
  owner = await createUser(admin, 'fplo')
  viewer = await createUser(admin, 'fplv')
  voter = await createUser(admin, 'fplw')
  server = await seedServer(admin, owner, `Forum live ${owner.username}`)
  await addMember(admin, viewer, server.id)
  await addMember(admin, voter, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const created = await admin.from('channels')
    .insert({ server_id: server.id, name: 'plans', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (created.error || !created.data) throw new Error(`forum: ${created.error?.message}`)
  forum = created.data.id
  const { data, error } = await (await userClient(owner)).rpc('create_forum_post', {
    p_channel_id: forum, p_title: title, p_tag_ids: [],
    p_message: { content: [{ type: 'text', text: `Body ${stamp}` }] },
  })
  if (error || !data?.thread_id) throw new Error(`post: ${error?.message}`)
  post = data.thread_id

  const { data: replyRow, error: replyError } = await admin.from('messages')
    .insert({ channel_id: forum, thread_id: post, user_id: owner.id, content: [{ type: 'text', text: `react here ${stamp}` }] })
    .select('id').single()
  if (replyError || !replyRow) throw new Error(`reply: ${replyError?.message}`)
  reply = replyRow.id

  // A poll in the post, as create_message_poll writes one.
  const expiresAt = new Date(Date.now() + 24 * 3600_000).toISOString()
  const { data: pollMessage, error: pollMessageError } = await admin.from('messages').insert({
    channel_id: forum, thread_id: post, user_id: owner.id,
    content: [
      { type: 'poll', pollId, question, options: ['Soup', 'Salad'], allowMultiple: false, expiresAt },
      { type: 'text', text: `📊 ${question}\n1. Soup\n2. Salad` },
    ],
  }).select('id').single()
  if (pollMessageError || !pollMessage) throw new Error(`poll message: ${pollMessageError?.message}`)
  const { error: pollError } = await admin.from('message_polls')
    .insert({ id: pollId, message_id: pollMessage.id, question, allow_multiple: false, expires_at: expiresAt, created_by: owner.id })
  if (pollError) throw new Error(`poll: ${pollError.message}`)
  const { error: optionError } = await admin.from('message_poll_options').insert([
    { id: optionIds[0], poll_id: pollId, position: 0, text: 'Soup' },
    { id: optionIds[1], poll_id: pollId, position: 1, text: 'Salad' },
  ])
  if (optionError) throw new Error(`options: ${optionError.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, voter)
  await deleteUser(admin, viewer)
  await deleteUser(admin, owner)
})

test('a post open in the panel shows another member\'s reaction and vote without reopening', async ({ page }) => {
  test.setTimeout(150_000)
  const fake = await FakeRealtime.attach(page)
  const pageReads: Request[] = []
  page.on('request', (request) => {
    if (request.url().includes('/rest/v1/rpc/get_message_page') && (request.postData() ?? '').includes(forum)) pageReads.push(request)
  })
  const reactionReads: string[] = []
  page.on('request', (request) => {
    if (/\/rpc\/get_(batch_)?message_reactions/.test(request.url())) reactionReads.push(request.postData() ?? '')
  })
  const forumTopic = `realtime:channel-messages-${forum}`
  await signIn(page, viewer)
  await loadApp(page, `/chat/${server.id}/${forum}`, forumView(page))
  await dismissAnnouncements(page)
  await forumView(page).locator('.forum-post-title', { hasText: title }).click()
  await expect(panel(page)).toBeVisible({ timeout: 15_000 })
  await expect(replyRow(page)).toHaveCount(1, { timeout: 30_000 })
  await expect(pollCard(page).getByTestId('poll-voters')).toHaveText('0 votes', { timeout: 30_000 })
  await expect(replyRow(page).getByTestId('message-reactions').locator('.reaction')).toHaveCount(0)
  await expect.poll(() => fake.joined.has(forumTopic), { timeout: 30_000 }).toBe(true)

  await test.step('another member reacts: the chip shows with a count of one', async () => {
    const { data: reaction, error } = await (await userClient(voter)).from('reactions')
      .insert({ message_id: reply, user_id: voter.id, custom_emoji_content: '👍' })
      .select('id').single()
    if (error || !reaction) throw new Error(`reaction: ${error?.message}`)
    fake.broadcast(forumTopic, 'reaction_event', {
      type: 'reaction:insert', op: 'INSERT', reaction_id: reaction.id, message_id: reply, emoji_id: null,
      custom_emoji_content: '👍', user_id: voter.id, metadata: {}, username: voter.username, display_name: voter.displayName,
    })
    const chips = replyRow(page).getByTestId('message-reactions').locator('.reaction')
    await expect(chips).toHaveCount(1, { timeout: 15_000 })
    await expect(chips.getByTestId('reaction-count')).toHaveText('1')

    const { error: removeError } = await admin.from('reactions').delete().eq('id', reaction.id)
    if (removeError) throw new Error(`unreact: ${removeError.message}`)
    fake.broadcast(forumTopic, 'reaction_event', {
      type: 'reaction:delete', op: 'DELETE', reaction_id: reaction.id, message_id: reply, emoji_id: null,
      custom_emoji_content: '👍', user_id: voter.id, metadata: {},
    })
    await expect(chips).toHaveCount(0, { timeout: 15_000 })
  })

  await test.step('another member votes: the vote count moves to one', async () => {
    const { error } = await (await userClient(voter)).rpc('vote_message_poll', { p_poll_id: pollId, p_option_ids: [optionIds[1]] })
    if (error) throw new Error(`vote: ${error.message}`)
    fake.broadcast(forumTopic, 'poll_event', {
      type: 'poll:vote', poll_id: pollId, message_id: null, expires_at: null, total_voters: 1,
      options: [{ id: optionIds[0], votes: 0 }, { id: optionIds[1], votes: 1 }],
    })
    await expect(pollCard(page).getByTestId('poll-voters')).toHaveText('1 vote', { timeout: 15_000 })
  })

  await test.step('a reaction on a reply of another post reads no reactions', async () => {
    const unopened = Array.from({ length: 5 }, () => randomUUID())
    for (const id of unopened) {
      fake.broadcast(forumTopic, 'reaction_event', {
        type: 'reaction:insert', op: 'INSERT', reaction_id: randomUUID(), message_id: id, emoji_id: null,
        custom_emoji_content: '👍', user_id: voter.id, metadata: {}, username: voter.username, display_name: voter.displayName,
      })
    }
    await page.waitForTimeout(1_500)
    expect(reactionReads.filter((body) => unopened.some((id) => body.includes(id)))).toEqual([])
  })

  await test.step('the forum reads no message page, and leaving it leaves its topic', async () => {
    expect(pageReads).toHaveLength(0)
    expect(fake.joinsOf(forumTopic)).toHaveLength(1)
    await page.keyboard.press('Escape')
    await expect(panel(page)).toBeHidden({ timeout: 15_000 })
    expect(fake.joined.has(forumTopic)).toBe(true)
    await page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${server.generalChannelId}"] .channel-item`).click()
    await expect.poll(() => fake.joined.has(forumTopic), { timeout: 15_000 }).toBe(false)
  })
})
