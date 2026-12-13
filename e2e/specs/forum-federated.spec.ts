// Journey: a forum across two instances (e2e/pair). Alice's server on a.test has a forum with
// tags; Bob on b.test is a member and b.test holds a copy of the server.
//   - Alice opens a post with a tag on a.test; b.test receives it with its title and tag, Bob
//     opens it there and replies, and the reply reaches a.test, where Alice reads it;
//   - Bob opens a post with a tag from b.test's copy; a.test receives it with its title, tag and
//     first message, and lists it.
//
// Runs when e2e/pair/pair.sh is up with E2E_PAIR_JOBS=1: posts, tags and replies travel through
// the instances' federation jobs. Skipped otherwise, unless the runner's own environment has
// E2E_PAIR_JOBS=1 (CI's e2e-pair job): there a pair that is down or runs no jobs fails the spec.

import { test, expect, type Page } from '@playwright/test'
import { deleteUser, dismissAnnouncements, type SpecUser } from './harness'
import { createUserOn, eventually, openOn, pairInstances, pairJobs, remoteProfileOn, type Instance } from './pair'

test.use({ serviceWorkers: 'block' })
test.describe.configure({ mode: 'serial' })
const required = process.env.E2E_PAIR_JOBS === '1'
test.skip(!required && !pairJobs(), 'the pair is down or runs no jobs: run E2E_PAIR_JOBS=1 e2e/pair/pair.sh up')

let a: Instance
let b: Instance
let alice: SpecUser
let bob: SpecUser
let bobOnA = ''
let aliceOnB = ''
const serverId = crypto.randomUUID()
const forumId = crypto.randomUUID()
const questionTag = crypto.randomUUID()
const bugTag = crypto.randomUUID()

async function must<T extends { error: { message: string } | null }>(what: string, result: PromiseLike<T>): Promise<T> {
  const r = await result
  if (r.error) throw new Error(`${what}: ${r.error.message}`)
  return r
}

const forumView = (page: Page) => page.getByTestId('forum-view')
const postCard = (page: Page, title: string) =>
  forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title', { hasText: title }) })
const panel = (page: Page) => page.locator('.thread-panel')

async function openForum(page: Page) {
  await page.goto(`/chat/${serverId}/${forumId}`)
  await dismissAnnouncements(page)
  await expect(forumView(page)).toBeVisible({ timeout: 30_000 })
}

async function newPost(page: Page, title: string, body: string, tag: string) {
  await forumView(page).getByTestId('forum-new-post-btn').click()
  const form = page.getByTestId('forum-new-post')
  await form.getByTestId('forum-new-post-title').fill(title)
  await form.getByTestId(`forum-tag-${tag}`).click()
  const editor = form.locator('[data-testid="message-input"] .rich-text-editor')
  await editor.click()
  await editor.pressSequentially(body, { delay: 10 })
  const created = page.waitForResponse((r) => r.url().includes('/rpc/create_forum_post'))
  await form.getByTestId('forum-new-post-submit').click()
  expect((await created).ok()).toBe(true)
  await expect(form).toBeHidden({ timeout: 15_000 })
}

test.beforeAll(async () => {
  if (!pairJobs()) throw new Error('E2E_PAIR_JOBS=1 asks for a pair that runs federation jobs: run E2E_PAIR_JOBS=1 e2e/pair/pair.sh up')
  ;({ a, b } = pairInstances())
  alice = await createUserOn(a, 'ffa')
  bob = await createUserOn(b, 'ffb')
  bobOnA = await remoteProfileOn(a, b, bob)
  aliceOnB = await remoteProfileOn(b, a, alice)

  // Alice's server on a.test with a forum; Bob a member from b.test.
  await must('server', a.admin.from('servers').insert({ id: serverId, name: `Forums ${alice.username}`, owner: alice.id, is_local_server: true, federation_enabled: true }))
  await must('forum', a.admin.from('channels').insert({ id: forumId, server_id: serverId, name: 'help', type: 15 }))
  const tags = [
    { id: questionTag, channel_id: forumId, name: 'question', emoji: '❓', moderated: false, position: 0 },
    { id: bugTag, channel_id: forumId, name: 'bug', emoji: null, moderated: false, position: 1 },
  ]
  await must('tags', a.admin.from('forum_tags').insert(tags))
  await must('members', a.admin.from('user_servers').insert([
    { server_id: serverId, user_id: alice.id, status: 'accepted' },
    { server_id: serverId, user_id: bobOnA, status: 'accepted', member_instance: 'b.test' },
  ]))

  // b.test's copy: the server, the forum with the host's tag ids, Bob's membership.
  const group = `https://a.test/servers/${serverId}`
  await must('copy', b.admin.from('servers').insert({
    id: serverId, name: `Forums ${alice.username}`, owner: aliceOnB, is_local_server: false, federation_enabled: true,
    ap_id: group, federation_inbox_url: `${group}/inbox`, federation_domain: 'a.test', host_domain: 'a.test',
  }))
  await must('copy forum', b.admin.from('channels').insert({
    id: forumId, server_id: serverId, name: 'help', type: 15, is_remote: true, ap_id: `${group}/channels/${forumId}`,
  }))
  await must('copy tags', b.admin.from('forum_tags').insert(tags))
  await must('copy member', b.admin.from('user_servers').insert({ server_id: serverId, user_id: bob.id, status: 'accepted', member_instance: 'b.test' }))
})

test.afterAll(async () => {
  test.setTimeout(120_000)
  if (!a || !b) return
  await a.admin.from('servers').delete().eq('id', serverId)
  await b.admin.from('servers').delete().eq('id', serverId)
  if (bobOnA) await a.admin.from('profiles').delete().eq('id', bobOnA)
  if (aliceOnB) await b.admin.from('profiles').delete().eq('id', aliceOnB)
  await deleteUser(a.admin, alice)
  await deleteUser(b.admin, bob)
})

test('a post from a.test reaches b.test with its tag, and Bob\'s reply reaches a.test', async ({ browser }) => {
  test.setTimeout(240_000)
  const pa = await openOn(browser, a, alice)
  const pb = await openOn(browser, b, bob)
  const title = `Where are the logs ${alice.username.slice(-4)}?`

  await openForum(pa.page)
  await newPost(pa.page, title, 'The server log moved after the update', 'question')
  const onA = await eventually(async () => (await a.admin.from('threads').select('id').eq('channel_id', forumId).eq('name', title).maybeSingle()).data)

  // b.test holds the post with its title and tag, and its first message.
  const onB = await eventually(async () => (await b.admin.from('threads')
    .select('id, name, applied_tags').eq('channel_id', forumId).eq('name', title).maybeSingle()).data)
  expect(onB.applied_tags).toEqual([questionTag])
  await eventually(async () => (await b.admin.from('messages').select('id')
    .eq('thread_id', onB.id).eq('is_system', false).limit(1).maybeSingle()).data)

  await openForum(pb.page)
  await expect(postCard(pb.page, title).getByTestId('forum-tag-question')).toBeVisible({ timeout: 30_000 })
  await postCard(pb.page, title).locator('.forum-post-open').click()
  await expect(panel(pb.page).locator('[data-testid="message-list"]').getByText('The server log moved after the update')).toBeVisible({ timeout: 30_000 })
  const editor = panel(pb.page).locator('[data-testid="message-input"] .rich-text-editor')
  await editor.click()
  await editor.pressSequentially('They are under /var/log/harmony now', { delay: 10 })
  await pb.page.keyboard.press('Enter')
  const sent = panel(pb.page).locator('[data-testid="message-list"] .message-item').filter({ hasText: 'They are under /var/log/harmony now' })
  await expect(sent).not.toHaveAttribute('data-message-id', /^temp-/, { timeout: 30_000 })

  // The reply reaches a.test, in Alice's post, by Bob's profile there.
  const reply = await eventually(async () => (await a.admin.from('messages').select('id, user_id')
    .eq('thread_id', onA.id).eq('user_id', bobOnA).limit(1).maybeSingle()).data, 60_000)
  expect(reply.user_id).toBe(bobOnA)

  await openForum(pa.page)
  await postCard(pa.page, title).locator('.forum-post-open').click()
  await expect(panel(pa.page).locator('[data-testid="message-list"]').getByText('They are under /var/log/harmony now')).toBeVisible({ timeout: 30_000 })

  await pa.context.close()
  await pb.context.close()
})

test('a post opened from b.test\'s copy reaches a.test with its title and tag', async ({ browser }) => {
  test.setTimeout(240_000)
  const pa = await openOn(browser, a, alice)
  const pb = await openOn(browser, b, bob)
  const title = `Crash on start ${bob.username.slice(-4)}`

  await openForum(pb.page)
  await newPost(pb.page, title, 'Started after the last update', 'bug')

  const onA = await eventually(async () => (await a.admin.from('threads')
    .select('id, name, applied_tags, created_by').eq('channel_id', forumId).eq('name', title).maybeSingle()).data, 60_000)
  expect(onA.applied_tags).toEqual([bugTag])
  expect(onA.created_by).toBe(bobOnA)
  await eventually(async () => (await a.admin.from('messages').select('id')
    .eq('thread_id', onA.id).eq('user_id', bobOnA).limit(1).maybeSingle()).data, 60_000)

  await openForum(pa.page)
  await expect(postCard(pa.page, title).getByTestId('forum-tag-bug')).toBeVisible({ timeout: 30_000 })
  await postCard(pa.page, title).locator('.forum-post-open').click()
  await expect(panel(pa.page).locator('[data-testid="message-list"]').getByText('Started after the last update')).toBeVisible({ timeout: 30_000 })

  await pa.context.close()
  await pb.context.close()
})
