// Journey: a forum's list and a post's tag editor keep up with what changed around them.
//   - posts opened and closed while the server's server-structure topic was down show in the
//     open and the closed list once the topic is joined again;
//   - a post deleted and a tag added while that topic was down are gone and shown once it is
//     joined again;
//   - a search typed while a list read runs is read once that read answers, with the text typed
//     by then, and the texts typed in between are never read;
//   - the tag editor of one post, left open when the full thread route moves to another post,
//     closes; the other post's editor opens on its own tags, and its Save changes it alone.
//
// Realtime is FakeRealtime: the e2e stack runs none. It closes the server-structure topic as a
// real Realtime does on an expired token, and delivers no broadcast.

import { test, expect, type Page } from '@playwright/test'
import type { SupabaseClient } from '@supabase/supabase-js'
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
const RUN = Date.now().toString(36).slice(-6)
let owner: SpecUser
let reader: SpecUser
let server: SeededServer
let ownerClient: SupabaseClient
const forums: Record<'gaps' | 'search' | 'tagged' | 'resume', string> = { gaps: '', search: '', tagged: '', resume: '' }
const tags: Record<'question' | 'idea', string> = { question: '', idea: '' }

const forumView = (page: Page) => page.getByTestId('forum-view')
const openCards = (page: Page) => forumView(page).getByTestId('forum-posts').locator('li.forum-post')
const closedCards = (page: Page) => forumView(page).getByTestId('forum-closed-posts').locator('li.forum-post')

async function openPost(channelId: string, title: string, tagIds: string[] = []): Promise<string> {
  const { data, error } = await ownerClient.rpc('create_forum_post', {
    p_channel_id: channelId, p_title: title, p_tag_ids: tagIds,
    p_message: { content: [{ type: 'text', text: `Body of ${title}` }] },
  })
  if (error) throw new Error(`post ${title}: ${error.message}`)
  return (data as { thread_id: string }).thread_id
}

async function appliedTags(threadId: string): Promise<string[]> {
  const { data, error } = await admin.from('threads').select('applied_tags').eq('id', threadId).single()
  if (error) throw new Error(`thread ${threadId}: ${error.message}`)
  return [...(data.applied_tags ?? [])].sort()
}

async function openForum(page: Page, channelId: string): Promise<void> {
  await loadApp(page, `/chat/${server.id}/${channelId}`, forumView(page))
  await dismissAnnouncements(page)
}

/** In-app navigation, as a link to the route does. */
async function go(page: Page, to: string): Promise<void> {
  await page.evaluate((path) => {
    const app = (document.querySelector('#app') as unknown as {
      __vue_app__: { config: { globalProperties: { $router: { push: (to: string) => Promise<unknown> } } } }
    }).__vue_app__
    return app.config.globalProperties.$router.push(path)
  }, to)
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'fvgo')
  reader = await createUser(admin, 'fvgr')
  server = await seedServer(admin, owner, `Forum gaps ${RUN}`)
  await addMember(admin, reader, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const created = await admin.from('channels').insert((Object.keys(forums) as Array<keyof typeof forums>).map((name) => ({
    server_id: server.id, name, type: 15, category: general?.category ?? null,
  }))).select('id, name')
  if (created.error || created.data?.length !== 4) throw new Error(`forums: ${created.error?.message}`)
  for (const row of created.data) forums[row.name as keyof typeof forums] = row.id
  const made = await admin.from('forum_tags').insert([
    { channel_id: forums.tagged, name: 'question', position: 0 },
    { channel_id: forums.tagged, name: 'idea', position: 1 },
  ]).select('id, name')
  if (made.error || !made.data) throw new Error(`tags: ${made.error?.message}`)
  for (const row of made.data) tags[row.name as keyof typeof tags] = row.id
  ownerClient = await userClient(owner)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, reader)
})

test('posts opened and closed while the server topic was down show once it is joined again', async ({ page }) => {
  test.setTimeout(180_000)
  const first = await openPost(forums.gaps, 'Before the gap')
  const second = await openPost(forums.gaps, 'Closed in the gap')
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:server-structure:${server.id}`

  await signIn(page, reader)
  await openForum(page, forums.gaps)
  await expect(openCards(page)).toHaveCount(2, { timeout: 30000 })
  await forumView(page).getByTestId('forum-closed-toggle').click()
  await expect(closedCards(page)).toHaveCount(0)
  await expect(forumView(page).locator('.forum-closed-empty')).toHaveCount(1, { timeout: 15000 })
  await expect.poll(() => fake.joined.has(topic), { timeout: 30000 }).toBe(true)

  const joinsBefore = fake.joinsOf(topic).length
  fake.closeChannel(topic)
  const fresh = await openPost(forums.gaps, 'Opened in the gap')
  const closed = await admin.from('threads').update({ archived: true }).eq('id', second)
  if (closed.error) throw new Error(`close: ${closed.error.message}`)
  await expect.poll(() => fake.joinsOf(topic).length, { timeout: 30000 }).toBeGreaterThan(joinsBefore)

  await expect(openCards(page)).toHaveCount(2, { timeout: 15000 })
  await expect(forumView(page).getByTestId('forum-posts').getByTestId(`forum-post-${fresh}`)).toHaveCount(1)
  await expect(forumView(page).getByTestId('forum-posts').getByTestId(`forum-post-${first}`)).toHaveCount(1)
  await expect(closedCards(page)).toHaveCount(1)
  await expect(closedCards(page)).toHaveAttribute('data-testid', `forum-post-${second}`)
})

test('a post deleted and a tag added while the server topic was down are gone and shown once it is joined again', async ({ page }) => {
  test.setTimeout(180_000)
  const stays = await openPost(forums.resume, 'Stays')
  const deleted = await openPost(forums.resume, 'Deleted in the gap')
  const fake = await FakeRealtime.attach(page)
  const topic = `realtime:server-structure:${server.id}`

  await signIn(page, reader)
  await openForum(page, forums.resume)
  await expect(openCards(page)).toHaveCount(2, { timeout: 30000 })
  await expect(forumView(page).locator('.forum-filter')).toHaveCount(0)
  await expect.poll(() => fake.joined.has(topic), { timeout: 30000 }).toBe(true)

  const joinsBefore = fake.joinsOf(topic).length
  fake.closeChannel(topic)
  const gone = await admin.from('threads').delete().eq('id', deleted)
  if (gone.error) throw new Error(`delete: ${gone.error.message}`)
  const tagged = await admin.from('forum_tags').insert({ channel_id: forums.resume, name: 'later', position: 0 })
  if (tagged.error) throw new Error(`tag: ${tagged.error.message}`)
  await expect.poll(() => fake.joinsOf(topic).length, { timeout: 30000 }).toBeGreaterThan(joinsBefore)

  await expect(openCards(page)).toHaveCount(1, { timeout: 15000 })
  await expect(forumView(page).getByTestId('forum-posts').getByTestId(`forum-post-${stays}`)).toHaveCount(1)
  await expect(forumView(page).getByTestId('forum-posts').getByTestId(`forum-post-${deleted}`)).toHaveCount(0)
  await expect(forumView(page).locator('.forum-filter').getByTestId('forum-tag-later')).toHaveCount(1, { timeout: 15000 })
})

test('a search typed while a list read runs is read once, with the text typed by then', async ({ page }) => {
  test.setTimeout(150_000)
  await openPost(forums.search, 'apple pie')
  await openPost(forums.search, 'apricot jam')
  await openPost(forums.search, 'banana bread')

  const queries: string[] = []
  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/rest/v1/rpc/list_forum_posts', async (route) => {
    const body = route.request().postDataJSON() as { p_channel_id?: string; p_query?: string | null }
    if (body.p_channel_id === forums.search && body.p_query) {
      queries.push(body.p_query)
      if (body.p_query === 'a') await released
    }
    await route.continue()
  })

  await signIn(page, reader)
  await openForum(page, forums.search)
  await expect(openCards(page)).toHaveCount(3, { timeout: 30000 })
  const search = forumView(page).getByTestId('forum-search')
  await search.click()
  await page.keyboard.type('a')
  await expect.poll(() => queries, { timeout: 15000 }).toEqual(['a'])
  await page.keyboard.type('p')
  await page.waitForTimeout(600)
  await page.keyboard.type('r')
  await page.waitForTimeout(600)
  expect(queries).toEqual(['a'])

  release()
  await expect.poll(() => queries, { timeout: 15000 }).toEqual(['a', 'apr'])
  await expect(openCards(page)).toHaveCount(1, { timeout: 15000 })
  await expect(openCards(page).locator('.forum-post-title')).toHaveText(['apricot jam'])
  await page.waitForTimeout(600)
  expect(queries).toEqual(['a', 'apr'])
})

test('the tag editor of one post closes when the route moves to another post, whose Save changes it alone', async ({ page }) => {
  test.setTimeout(150_000)
  const tagged = await openPost(forums.tagged, 'Tagged first', [tags.question])
  const plain = await openPost(forums.tagged, 'Untagged second')

  await signIn(page, owner)
  await loadApp(page, `/chat/${server.id}/thread/${tagged}`, page.locator('.thread-full-view .thread-title'))
  await dismissAnnouncements(page)
  const view = page.locator('.thread-full-view')
  await expect(view.locator('.thread-title')).toHaveText('Tagged first', { timeout: 30000 })
  const editor = view.locator('.forum-post-tag-edit')

  await test.step('the first post\'s tags are edited and not saved', async () => {
    await view.locator('.options-btn').click()
    await view.getByTestId('forum-post-edit-tags').click()
    await expect(editor).toHaveCount(1)
    await editor.getByTestId('forum-tag-idea').click()
    await expect(editor.locator('.forum-tag[aria-pressed="true"]')).toHaveCount(2)
  })

  await test.step('the route moves to the second post: the editor is closed', async () => {
    await go(page, `/chat/${server.id}/thread/${plain}`)
    await expect(view.locator('.thread-title')).toHaveText('Untagged second', { timeout: 15000 })
    await expect(editor).toHaveCount(0)
    await expect(view.getByTestId('forum-post-tags')).toHaveCount(0)
  })

  await test.step('the second post\'s editor opens on its tags; its Save changes it alone', async () => {
    await view.locator('.options-btn').click()
    await view.getByTestId('forum-post-edit-tags').click()
    await expect(editor.locator('.forum-tag[aria-pressed="true"]')).toHaveCount(0)
    await editor.getByTestId('forum-tag-question').click()
    const saved = page.waitForResponse((r) => r.url().includes('/rpc/set_forum_post_tags'))
    await editor.getByTestId('forum-post-save-tags').click()
    expect((await saved).ok()).toBe(true)
    await expect(editor).toHaveCount(0, { timeout: 15000 })
    await expect(view.getByTestId('forum-post-tags').locator('.forum-tag')).toHaveCount(1)
    expect(await appliedTags(plain)).toEqual([tags.question])
    expect(await appliedTags(tagged)).toEqual([tags.question])
  })
})
