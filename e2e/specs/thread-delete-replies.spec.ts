// Journey: a thread's messages when the thread is deleted (delete_thread_messages,
// 20261203100001).
//   - a member hard-deletes the message a thread started from (a raw PostgREST DELETE; the bot
//     gateway's message DELETE, which the Discord bridge relays Discord deletes through, is a
//     hard delete too): the thread goes and another member's reply in it shows in the channel;
//   - the owner deletes a user bot whose message started a thread: the bot's messages and the
//     thread go, a member's reply stays in the channel;
//   - the owner deletes a forum post of 400 replies: the member's forum lists the other post
//     alone, and none of the deleted post's messages is left;
//   - a member's direct thread insert (a raw PostgREST INSERT into threads) opens the thread
//     (apply_forum_thread_rules runs as the writer).

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  messageList,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let forumId = ''

const text = (value: string) => [{ type: 'text', text: value }]
const shown = (page: Page, value: string) =>
  messageList(page).locator('.message-item').filter({ hasText: value })
const forumView = (page: Page) => page.getByTestId('forum-view')
const postCards = (page: Page) => forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title') })
const postCard = (page: Page, title: string) =>
  forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title', { hasText: title }) })

test.beforeAll(async () => {
  owner = await createUser(admin, 'tdro')
  member = await createUser(admin, 'tdrm')
  server = await seedServer(admin, owner, `Thread deletes ${owner.username}`)
  await addMember(admin, member, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'support', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id
})

test.afterAll(async () => {
  if (server) await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

test('a starter deleted by its author leaves another member\'s reply in the channel', async ({ page }) => {
  test.setTimeout(120_000)
  const asMember = await userClient(member)
  const asOwner = await userClient(owner)
  const starter = await asMember.from('messages')
    .insert({ channel_id: server.generalChannelId, user_id: member.id, content: text('a question worth a thread') })
    .select('id').single()
  if (starter.error || !starter.data) throw new Error(`starter: ${starter.error?.message}`)
  const thread = await asMember.rpc('create_thread', {
    p_message_id: starter.data.id, p_name: 'Question thread', p_auto_archive_duration: 1440,
  })
  if (thread.error || !thread.data) throw new Error(`create_thread: ${thread.error?.message}`)
  const reply = await asOwner.from('messages')
    .insert({ channel_id: server.generalChannelId, thread_id: thread.data, user_id: owner.id, content: text('the owner answers in the thread') })
    .select('id').single()
  if (reply.error || !reply.data) throw new Error(`reply: ${reply.error?.message}`)

  const removed = await asMember.from('messages').delete().eq('id', starter.data.id)
  expect(removed.error).toBeNull()

  const { data: threads } = await admin.from('threads').select('id').eq('id', thread.data)
  expect(threads).toHaveLength(0)
  const { data: kept } = await admin.from('messages').select('channel_id, thread_id, is_deleted').eq('id', reply.data.id).single()
  expect(kept).toEqual({ channel_id: server.generalChannelId, thread_id: null, is_deleted: false })

  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(shown(page, 'the owner answers in the thread')).toHaveCount(1, { timeout: 30000 })
  await expect(shown(page, 'a question worth a thread')).toHaveCount(0)
})

test('a user bot deleted takes its thread, not a member\'s reply in it', async ({ page }) => {
  test.setTimeout(120_000)
  const asOwner = await userClient(owner)
  const asMember = await userClient(member)
  const created = await asOwner.rpc('create_bot', {
    p_username: `tdrbot${owner.username.slice(-8)}`,
    p_display_name: 'Thread starter',
    p_bio: 'Starts threads',
    p_bot_type: 'bot',
    p_is_public: false,
  })
  if (created.error || !created.data?.bot?.id) throw new Error(`create_bot: ${created.error?.message}`)
  const botId = created.data.bot.id as string
  const said = await admin.from('messages')
    .insert({ channel_id: server.generalChannelId, bot_id: botId, content: text('the bot reports a build'), metadata: { bot: true } })
    .select('id').single()
  if (said.error || !said.data) throw new Error(`bot message: ${said.error?.message}`)
  const thread = await admin.from('threads')
    .insert({ channel_id: server.generalChannelId, parent_message_id: said.data.id, name: 'Build report', created_by: null })
    .select('id').single()
  if (thread.error || !thread.data) throw new Error(`bot thread: ${thread.error?.message}`)
  const reply = await asMember.from('messages')
    .insert({ channel_id: server.generalChannelId, thread_id: thread.data.id, user_id: member.id, content: text('the member reads the build report') })
    .select('id').single()
  if (reply.error || !reply.data) throw new Error(`reply: ${reply.error?.message}`)

  const deleted = await asOwner.from('bots').delete().eq('id', botId)
  expect(deleted.error).toBeNull()

  const { data: gone } = await admin.from('messages').select('id').eq('id', said.data.id)
  expect(gone).toHaveLength(0)
  const { data: threads } = await admin.from('threads').select('id').eq('id', thread.data.id)
  expect(threads).toHaveLength(0)

  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(shown(page, 'the member reads the build report')).toHaveCount(1, { timeout: 30000 })
  await expect(shown(page, 'the bot reports a build')).toHaveCount(0)
})

test('a forum post of 400 replies is deleted', async ({ page }) => {
  test.setTimeout(180_000)
  const asMember = await userClient(member)
  const asOwner = await userClient(owner)
  const open = async (title: string) => {
    const { data, error } = await asMember.rpc('create_forum_post', {
      p_channel_id: forumId, p_title: title, p_tag_ids: [], p_message: { content: text(`${title}, first message`) },
    })
    if (error || !data?.thread_id) throw new Error(`create_forum_post: ${error?.message}`)
    return data.thread_id as string
  }
  const busy = await open('A busy post')
  await open('A quiet post')
  const rows = Array.from({ length: 400 }, (_, i) => ({
    channel_id: forumId, thread_id: busy, user_id: owner.id, content: text(`reply ${i}`),
  }))
  const seeded = await admin.from('messages').insert(rows)
  if (seeded.error) throw new Error(`replies: ${seeded.error.message}`)

  await signIn(page, member)
  await page.goto(`/chat/${server.id}/${forumId}`)
  await expect(forumView(page)).toBeVisible({ timeout: 30000 })
  await expect(postCards(page)).toHaveCount(2, { timeout: 30000 })

  const deleted = await asOwner.from('threads').delete().eq('id', busy)
  expect(deleted.error).toBeNull()

  // The stack runs no Realtime (e2e/stack.sh): the list is read again.
  await page.goto(`/chat/${server.id}/${forumId}`)
  await expect(forumView(page)).toBeVisible({ timeout: 30000 })
  await expect(postCard(page, 'A quiet post')).toHaveCount(1, { timeout: 30000 })
  await expect(postCard(page, 'A busy post')).toHaveCount(0)
  await expect(postCards(page)).toHaveCount(1)
  const { count } = await admin.from('messages').select('id', { count: 'exact', head: true }).eq('thread_id', busy)
  expect(count).toBe(0)
  const { count: notices } = await admin.from('messages').select('id', { count: 'exact', head: true })
    .eq('channel_id', forumId).eq('metadata->>thread_id', busy)
  expect(notices).toBe(0)
})

test('a member\'s direct thread insert opens the thread', async () => {
  const asMember = await userClient(member)
  const starter = await asMember.from('messages')
    .insert({ channel_id: server.generalChannelId, user_id: member.id, content: text('a thread by hand') })
    .select('id').single()
  if (starter.error || !starter.data) throw new Error(`starter: ${starter.error?.message}`)
  const inserted = await asMember.from('threads')
    .insert({ channel_id: server.generalChannelId, parent_message_id: starter.data.id, name: 'By hand', created_by: member.id })
    .select('id, name').single()
  expect(inserted.error).toBeNull()
  expect(inserted.data?.name).toBe('By hand')
})
