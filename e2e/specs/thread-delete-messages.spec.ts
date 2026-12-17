// Journey: a deleted thread takes its messages (delete_thread_messages, 20261203100001).
//   - the owner deletes a forum post from its Thread options: the post leaves the list, and a
//     member reads no row of the forum, where its starter, replies and notice were;
//   - the owner deletes a thread of a text channel: the channel shows the two messages it showed
//     before and none of the thread's replies, also after a reload.

import { test, expect, type Page } from '@playwright/test'
import {
  addChannel,
  addMember,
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
const marker = Date.now().toString(36).slice(-6)
const POST = `Export fails ${marker}`
const THREAD = `Side talk ${marker}`
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let forumId = ''
let talkId = ''
let postId = ''
let threadId = ''

const forumView = (page: Page) => page.getByTestId('forum-view')
const postCard = (page: Page, title: string) =>
  forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title', { hasText: title }) })
const panel = (page: Page) => page.locator('.thread-panel')
const text = (value: string) => [{ type: 'text', text: value }]

/** Rows of `channelId` a member reads through PostgREST. */
async function rowsReadBy(user: SpecUser, channelId: string): Promise<number> {
  const client = await userClient(user)
  const { data, error } = await client.from('messages').select('id').eq('channel_id', channelId)
  if (error) throw new Error(error.message)
  return data.length
}

/** Thread options, Delete thread, and the confirmation; waits for the DELETE of the thread. */
async function deleteOpenThread(page: Page): Promise<void> {
  await panel(page).getByRole('button', { name: 'Thread options' }).click()
  await panel(page).getByRole('menuitem', { name: 'Delete thread' }).click()
  const deleted = page.waitForResponse((r) => r.url().includes('/rest/v1/threads') && r.request().method() === 'DELETE')
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click()
  expect((await deleted).ok()).toBe(true)
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'tdo')
  member = await createUser(admin, 'tdm')
  server = await seedServer(admin, owner, `Thread delete ${marker}`)
  await addMember(admin, member, server.id)
  talkId = await addChannel(admin, server, 'talk')
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'help', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id

  const client = await userClient(owner)
  const post = await client.rpc('create_forum_post', {
    p_channel_id: forumId, p_title: POST, p_tag_ids: [], p_message: { content: text(`starter ${marker}`) },
  })
  if (post.error) throw new Error(`post: ${post.error.message}`)
  postId = (post.data as { thread_id: string }).thread_id
  const replies = await client.from('messages').insert([
    { channel_id: forumId, thread_id: postId, user_id: owner.id, content: text(`first reply ${marker}`) },
    { channel_id: forumId, thread_id: postId, user_id: owner.id, content: text(`second reply ${marker}`) },
  ])
  if (replies.error) throw new Error(`replies: ${replies.error.message}`)

  const top = await client.from('messages').insert([
    { channel_id: talkId, user_id: owner.id, content: text(`channel message one ${marker}`) },
    { channel_id: talkId, user_id: owner.id, content: text(`channel message two ${marker}`) },
  ]).select('id, content')
  if (top.error || !top.data) throw new Error(`messages: ${top.error?.message}`)
  const starter = top.data.find((m) => JSON.stringify(m.content).includes('one'))!
  const thread = await client.rpc('create_thread', { p_message_id: starter.id, p_name: THREAD, p_auto_archive_duration: 1440 })
  if (thread.error) throw new Error(`thread: ${thread.error.message}`)
  threadId = thread.data as string
  const inThread = await client.from('messages').insert([
    { channel_id: talkId, thread_id: threadId, user_id: owner.id, content: text(`thread reply one ${marker}`) },
    { channel_id: talkId, thread_id: threadId, user_id: owner.id, content: text(`thread reply two ${marker}`) },
  ])
  if (inThread.error) throw new Error(`thread replies: ${inThread.error.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

test('a deleted forum post leaves no message in its forum', async ({ page }) => {
  test.setTimeout(150_000)
  // The notice, the starter and two replies.
  expect(await rowsReadBy(member, forumId)).toBe(4)

  await signIn(page, owner)
  await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
  await dismissAnnouncements(page)
  await expect(postCard(page, POST)).toHaveCount(1, { timeout: 30000 })
  await postCard(page, POST).locator('.forum-post-open').click()
  await expect(panel(page)).toBeVisible({ timeout: 15000 })

  await deleteOpenThread(page)
  await expect(panel(page)).toHaveCount(0, { timeout: 15000 })
  await expect(postCard(page, POST)).toHaveCount(0, { timeout: 15000 })

  expect(await rowsReadBy(member, forumId)).toBe(0)
  const { data: threads } = await admin.from('threads').select('id').eq('id', postId)
  expect(threads).toHaveLength(0)

  await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
  await expect(forumView(page).getByText('No posts yet')).toBeVisible({ timeout: 30000 })
  await expect(postCard(page, POST)).toHaveCount(0)
})

test('a deleted thread leaves its text channel as it was', async ({ page }) => {
  test.setTimeout(150_000)
  expect(await rowsReadBy(member, talkId)).toBe(4)

  await signIn(page, owner)
  await openChannel(page, server.id, talkId)
  const shown = messageList(page).locator('.message-item')
  await expect(shown).toHaveCount(2, { timeout: 30000 })

  await page.locator('.chat-header .threads-btn').click()
  const item = page.locator('.threads-modal .thread-item').filter({ has: page.locator('.thread-name', { hasText: THREAD }) })
  await expect(item).toHaveCount(1, { timeout: 15000 })
  await item.click()
  await expect(panel(page).locator('.thread-info h3')).toHaveText(THREAD, { timeout: 15000 })

  await deleteOpenThread(page)
  await expect(panel(page)).toHaveCount(0, { timeout: 15000 })
  await expect(shown).toHaveCount(2)

  expect(await rowsReadBy(member, talkId)).toBe(2)

  await openChannel(page, server.id, talkId)
  await expect(shown.filter({ hasText: `channel message two ${marker}` })).toHaveCount(1, { timeout: 30000 })
  await expect(shown).toHaveCount(2)
  await expect(shown.filter({ hasText: 'thread reply' })).toHaveCount(0)
})
