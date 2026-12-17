// Journey: the forum search reads its candidates from forum_post_search (20261203100002) and lists
// what a member reads, as before. In a forum of 300 posts a member searches:
//   - a word of one post's starter, and of no title: that post alone;
//   - a word of one title, typed in capitals with spaces around: that post alone;
//   - '50%': the post titled with it, not the one titled '500';
//   - one letter that only one post's text holds: that post;
//   - a starter's word after its author edits the starter: the edit is searched;
//   - words no post holds: none.
// A stub (a post a federated message opened before its ChatThread) is not listed.

import crypto from 'node:crypto'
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

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let forumId = ''
let editedStarter = ''

const text = (value: string) => [{ type: 'text', text: value }]
const forumView = (page: Page) => page.getByTestId('forum-view')
const cards = (page: Page) =>
  forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title') })
const card = (page: Page, title: string) =>
  forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title', { hasText: title }) })

async function search(page: Page, query: string) {
  const read = page.waitForResponse((r) => r.url().includes('/rpc/list_forum_posts') && r.request().postDataJSON()?.p_query === query.trim())
  await forumView(page).getByTestId('forum-search').fill(query)
  await read
}

test.beforeAll(async () => {
  test.setTimeout(180_000)
  owner = await createUser(admin, 'fsio')
  member = await createUser(admin, 'fsim')
  server = await seedServer(admin, owner, `Forum search ${owner.username}`)
  await addMember(admin, member, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'questions', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id

  const asOwner = await userClient(owner)
  const open = async (title: string, starter: string) => {
    const { data, error } = await asOwner.rpc('create_forum_post', {
      p_channel_id: forumId, p_title: title, p_tag_ids: [], p_message: { content: text(starter) },
    })
    if (error || !data?.thread_id) throw new Error(`create_forum_post ${title}: ${error?.message}`)
    return data as { thread_id: string; message: { id: string } }
  }
  // Routine posts in bulk, as the service writes posts: a notice, the thread, its starter.
  const routine = Array.from({ length: 296 }, (_, i) => ({ i, thread: crypto.randomUUID(), notice: crypto.randomUUID() }))
  const must = async (what: string, write: PromiseLike<{ error: { message: string } | null }>) => {
    const { error } = await write
    if (error) throw new Error(`${what}: ${error.message}`)
  }
  await must('notices', admin.from('messages').insert(routine.map((r) => ({
    id: r.notice, channel_id: forumId, content: text('started a thread'), is_system: true,
    metadata: { type: 'thread_created', standalone: true, thread_id: r.thread },
  }))))
  await must('threads', admin.from('threads').insert(routine.map((r) => ({
    id: r.thread, channel_id: forumId, parent_message_id: r.notice, name: `Routine question ${r.i}`, created_by: owner.id,
  }))))
  await must('starters', admin.from('messages').insert(routine.map((r) => ({
    channel_id: forumId, thread_id: r.thread, user_id: owner.id, content: text(`routine words ${r.i}`),
  }))))
  await open('Sync stalls overnight', 'The upload queue grows quietly')
  await open('Rate 50% off', 'Half price')
  await open('Rate 500 off', 'Five hundred')
  editedStarter = (await open('Printer setup', 'The tray jams on page two')).message.id

  const notice = await admin.from('messages').insert({
    channel_id: forumId, content: text('started a thread'), is_system: true,
    metadata: { type: 'thread_created', standalone: true },
  }).select('id').single()
  if (notice.error || !notice.data) throw new Error(`stub notice: ${notice.error?.message}`)
  const stub = await admin.from('threads').insert({
    channel_id: forumId, parent_message_id: notice.data.id, name: 'Unsettled upload question',
    created_by: null, ap_id: `https://remote.test/threads/${notice.data.id}`, federation_status: 'stub',
  }).select('id').single()
  if (stub.error || !stub.data) throw new Error(`stub: ${stub.error?.message}`)
})

test.afterAll(async () => {
  if (server) await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

test('a member searches a forum of 300 posts', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page, member)
  await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
  await dismissAnnouncements(page)
  await expect(cards(page).first()).toBeVisible({ timeout: 30_000 })

  await test.step('a word of one starter', async () => {
    await search(page, 'quietly')
    await expect(cards(page)).toHaveCount(1, { timeout: 15_000 })
    await expect(card(page, 'Sync stalls overnight')).toHaveCount(1)
  })

  await test.step('a word of one title, in capitals with spaces around', async () => {
    await search(page, '  OVERNIGHT ')
    await expect(cards(page)).toHaveCount(1, { timeout: 15_000 })
    await expect(card(page, 'Sync stalls overnight')).toHaveCount(1)
  })

  await test.step('a % is a character', async () => {
    await search(page, '50%')
    await expect(cards(page)).toHaveCount(1, { timeout: 15_000 })
    await expect(card(page, 'Rate 50% off')).toHaveCount(1)
  })

  await test.step('one letter only one post holds', async () => {
    await search(page, 'j')
    await expect(cards(page)).toHaveCount(1, { timeout: 15_000 })
    await expect(card(page, 'Printer setup')).toHaveCount(1)
  })

  await test.step('an edited starter is searched as it reads now', async () => {
    const edit = await (await userClient(owner)).from('messages')
      .update({ content: text('The feeder skips a sheet') }).eq('id', editedStarter)
    if (edit.error) throw new Error(`edit: ${edit.error.message}`)
    await search(page, 'jams')
    await expect(cards(page)).toHaveCount(0, { timeout: 15_000 })
    await search(page, 'feeder')
    await expect(cards(page)).toHaveCount(1, { timeout: 15_000 })
    await expect(card(page, 'Printer setup')).toHaveCount(1)
  })

  await test.step('words no post holds', async () => {
    await search(page, 'nothing holds this')
    await expect(cards(page)).toHaveCount(0, { timeout: 15_000 })
  })

  await test.step('a stub is not listed', async () => {
    await search(page, 'unsettled')
    await expect(cards(page)).toHaveCount(0, { timeout: 15_000 })
  })
})
