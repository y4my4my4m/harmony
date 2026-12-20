// Journey: idle forum posts (20261212100003, list_forum_posts of 20261203100002).
//   - a post idle past its 24 hours is archived by the sweep the sidebar runs, and stays in the
//     forum's list in activity order, drawn as an open post; the pinned post is never swept and
//     stays first; Closed posts holds nothing;
//   - a reply reopens the idle post and moves it up;
//   - a post a person closed is under Closed posts; reopened from its panel it moves to the open
//     list at once, and the next sweep leaves it open though its last message is days old;
//   - closed from its panel, a post moves under Closed posts at once.
//
// No realtime: the lists follow what this session wrote, and a reload reads the rest.

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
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
let forumId: string
const posts: Record<string, string> = {}

const DAY = 24 * 3_600_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

function sql(query: string): string {
  const project = process.env.E2E_PROJECT || 'hme2e'
  const cid = execFileSync('docker', ['ps', '-q',
    '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=db']).toString().trim()
  if (!cid) throw new Error(`no db container for project ${project}`)
  return execFileSync('docker', ['exec', '-i', cid, 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-tAc', query]).toString().trim()
}

const forumView = (page: Page) => page.getByTestId('forum-view')
const openTitles = (page: Page) => forumView(page).getByTestId('forum-posts').locator('.forum-post-title')
const closedTitles = (page: Page) => forumView(page).getByTestId('forum-closed-posts').locator('.forum-post-title')
const card = (page: Page, key: string) => forumView(page).getByTestId(`forum-post-${posts[key]}`)
const panel = (page: Page) => page.locator('.thread-panel')

/** A post with its notice and first message, written `age` ms ago by the owner. */
async function seedPost(key: string, title: string, age: number, extra: Record<string, unknown> = {}): Promise<void> {
  const threadId = randomUUID()
  const at = ago(age)
  const notice = await admin.from('messages').insert({
    channel_id: forumId, is_system: true, created_at: at,
    content: [{ type: 'text', text: 'started a thread' }],
    metadata: { type: 'thread_created', actor_id: owner.id, thread_id: threadId, thread_name: title, standalone: true },
  }).select('id').single()
  if (notice.error || !notice.data) throw new Error(`notice of ${title}: ${notice.error?.message}`)
  const thread = await admin.from('threads').insert({
    id: threadId, channel_id: forumId, parent_message_id: notice.data.id, name: title, created_by: owner.id,
    created_at: at, ...extra,
  })
  if (thread.error) throw new Error(`thread ${title}: ${thread.error.message}`)
  const starter = await admin.from('messages').insert({
    channel_id: forumId, thread_id: threadId, user_id: owner.id, created_at: at,
    content: [{ type: 'text', text: `Body of ${title}` }],
  })
  if (starter.error) throw new Error(`starter of ${title}: ${starter.error.message}`)
  posts[key] = threadId
}

/** Loads the forum; the sidebar's load of the server runs the idle sweep. */
async function openForum(page: Page, sweep = false): Promise<void> {
  const swept = sweep
    ? page.waitForResponse((r) => r.url().includes('/rpc/auto_archive_threads'), { timeout: 30000 })
    : null
  await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
  await dismissAnnouncements(page)
  if (swept) expect((await swept).ok()).toBe(true)
  await expect(forumView(page)).toBeVisible({ timeout: 30000 })
}

async function state(key: string) {
  const { data } = await admin.from('threads').select('archived, auto_archived, locked').eq('id', posts[key]).single()
  return data
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'fio')
  member = await createUser(admin, 'fim')
  server = await seedServer(admin, owner, `Idle ${owner.username}`)
  await addMember(admin, member, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'help', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id

  await seedPost('pinned', 'Pinned guide', 3 * DAY, { pinned: true })
  await seedPost('idle', 'Idle question', 3 * DAY)
  await seedPost('fresh', 'Fresh question', 60_000)
  await seedPost('closed', 'Closed by a person', 4 * DAY)
  // A person's close: the owner's own session writes it, as the thread menu does.
  const client = await userClient(owner)
  const closed = await client.from('threads')
    .update({ archived: true, archived_at: new Date().toISOString() }).eq('id', posts.closed).select('id')
  if (closed.error || closed.data?.length !== 1) throw new Error(`close: ${closed.error?.message}`)
  // The close stamped the thread's state change; it happened days ago.
  sql(`SET session_replication_role = replica;
       UPDATE public.threads SET state_changed_at = now() - interval '4 days', archived_at = now() - interval '4 days'
        WHERE id = '${posts.closed}'`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

test('an idle post stays in the list and the pinned post stays open', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, member)
  // auto_archive_threads sweeps the instance at most once a minute (thread_idle_sweep); another
  // spec's sweep may predate this one's posts.
  sql('DELETE FROM public.thread_idle_sweep')
  await openForum(page, true)

  await test.step('the sweep archived the idle post and left the pinned one', async () => {
    await expect.poll(() => state('idle'), { timeout: 15000 }).toEqual({ archived: true, auto_archived: true, locked: false })
    expect(await state('pinned')).toEqual({ archived: false, auto_archived: false, locked: false })
    expect(await state('fresh')).toEqual({ archived: false, auto_archived: false, locked: false })
    expect(await state('closed')).toEqual({ archived: true, auto_archived: false, locked: false })
  })

  await test.step('the list holds the three posts no person closed, pinned first, then by activity', async () => {
    await openForum(page)
    await expect(openTitles(page)).toHaveText(['Pinned guide', 'Fresh question', 'Idle question'], { timeout: 30000 })
    await expect(forumView(page).getByTestId('forum-posts').locator('.forum-post-closed')).toHaveCount(0)
    await expect(card(page, 'idle')).not.toHaveClass(/closed/)
  })

  await test.step('Closed posts holds the one a person closed', async () => {
    await forumView(page).getByTestId('forum-closed-toggle').click()
    await expect(closedTitles(page)).toHaveText(['Closed by a person'], { timeout: 30000 })
  })

  await test.step('a reply reopens the idle post and moves it up', async () => {
    await card(page, 'idle').locator('.forum-post-open').click()
    await expect(panel(page)).toBeVisible({ timeout: 15000 })
    const editor = panel(page).locator('[data-testid="message-input"] .rich-text-editor')
    await editor.click()
    await editor.pressSequentially('still looking for an answer', { delay: 10 })
    await page.keyboard.press('Enter')
    const sent = panel(page).locator('[data-testid="message-list"] .message-item').filter({ hasText: 'still looking for an answer' })
    await expect(sent).not.toHaveAttribute('data-message-id', /^temp-/, { timeout: 30000 })
    await expect.poll(() => state('idle'), { timeout: 15000 }).toEqual({ archived: false, auto_archived: false, locked: false })
    await page.keyboard.press('Escape')
    await expect(panel(page)).toBeHidden({ timeout: 15000 })
    await expect(openTitles(page)).toHaveText(['Pinned guide', 'Idle question', 'Fresh question'], { timeout: 15000 })
    await openForum(page)
    await expect(openTitles(page)).toHaveText(['Pinned guide', 'Idle question', 'Fresh question'], { timeout: 30000 })
  })
})

test('a reopened post joins the open list at once and the next sweep leaves it open', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openForum(page)
  await forumView(page).getByTestId('forum-closed-toggle').click()
  await expect(closedTitles(page)).toHaveText(['Closed by a person'], { timeout: 30000 })
  await expect(openTitles(page)).toHaveCount(3)

  await test.step('Reopen in its panel moves it to the open list', async () => {
    await card(page, 'closed').locator('.forum-post-open').click()
    await expect(panel(page)).toBeVisible({ timeout: 15000 })
    await panel(page).getByRole('button', { name: 'Thread options' }).click()
    const reopened = page.waitForResponse((r) => r.url().includes('/rest/v1/threads') && r.request().method() === 'PATCH')
    await panel(page).getByRole('menuitem', { name: 'Reopen thread' }).click()
    expect((await reopened).ok()).toBe(true)
    await expect(openTitles(page)).toHaveText(
      ['Pinned guide', 'Idle question', 'Fresh question', 'Closed by a person'], { timeout: 15000 })
    await expect(forumView(page).getByTestId('forum-closed-posts')).toHaveCount(0)
    await expect(forumView(page).locator('.forum-closed-empty')).toBeVisible()
  })

  await test.step('the sweep of the next load leaves it open', async () => {
    await openForum(page, true)
    expect(await state('closed')).toEqual({ archived: false, auto_archived: false, locked: false })
    await openForum(page)
    await expect(openTitles(page)).toHaveText(
      ['Pinned guide', 'Idle question', 'Fresh question', 'Closed by a person'], { timeout: 30000 })
  })

  await test.step('Close in its panel moves a post under Closed posts', async () => {
    await forumView(page).getByTestId('forum-closed-toggle').click()
    await expect(forumView(page).locator('.forum-closed-empty')).toBeVisible({ timeout: 30000 })
    await card(page, 'fresh').locator('.forum-post-open').click()
    await expect(panel(page)).toBeVisible({ timeout: 15000 })
    await panel(page).getByRole('button', { name: 'Thread options' }).click()
    const closed = page.waitForResponse((r) => r.url().includes('/rest/v1/threads') && r.request().method() === 'PATCH')
    await panel(page).getByRole('menuitem', { name: 'Close thread' }).click()
    expect((await closed).ok()).toBe(true)
    await expect(closedTitles(page)).toHaveText(['Fresh question'], { timeout: 15000 })
    await expect(openTitles(page)).toHaveText(['Pinned guide', 'Idle question', 'Closed by a person'])
    expect(await state('fresh')).toEqual({ archived: true, auto_archived: false, locked: false })
  })
})
