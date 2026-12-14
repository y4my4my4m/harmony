// Journey: saving a forum's settings deletes the tags removed in the form and no other
// (save_forum_tags p_removed, 20261203100001).
//   - the owner has the forum's settings open when a fourth tag is added, as another manager or
//     the Discord bridge adds one, and a post takes it. The owner renames a tag and saves: the
//     fourth tag is still there, on its post, and the form now lists it;
//   - the owner deletes one tag in the form and saves: that tag goes, alone;
//   - the forum's tags cannot be read: the form shows an error with Retry and no Save, and no
//     tag is deleted. Retry brings the form with the three tags.

import { test, expect, type Locator, type Page } from '@playwright/test'
import {
  adminClient,
  channelRow,
  createUser,
  deleteUser,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
const marker = Date.now().toString(36).slice(-6)
let owner: SpecUser
let server: SeededServer
let forumId = ''
let postId = ''

const tagNames = async () => {
  const { data } = await admin.from('forum_tags').select('name').eq('channel_id', forumId).order('position')
  return (data ?? []).map((tag) => tag.name)
}

/** The Forum tab of the forum's Edit channel dialog. */
async function openForumSettings(page: Page): Promise<Locator> {
  // The forum's own row: the wrapper also holds the joined posts listed under it.
  await channelRow(page, 'help').locator('.channel-item').first().click({ button: 'right' })
  await page.locator('.context-menu .context-menu-item').filter({ hasText: 'Edit channel' }).click()
  const dialog = page.getByRole('dialog').filter({ hasText: 'Edit channel' })
  await dialog.getByRole('tab', { name: 'Forum' }).click()
  return dialog.getByTestId('forum-settings')
}

/** Save forum settings, waiting for the tags RPC. */
async function save(page: Page, settings: Locator): Promise<void> {
  const saved = page.waitForResponse((r) => r.url().includes('/rpc/save_forum_tags'))
  await settings.getByTestId('forum-settings-save').click()
  expect((await saved).ok()).toBe(true)
  await expect(page.getByText('Forum settings saved')).toBeVisible({ timeout: 15000 })
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'fts')
  server = await seedServer(admin, owner, `Tag save ${marker}`)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'help', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id
  const tags = await admin.from('forum_tags').insert([
    { channel_id: forumId, name: 'question', moderated: false, position: 0 },
    { channel_id: forumId, name: 'solved', moderated: true, position: 1 },
    { channel_id: forumId, name: 'bug', moderated: false, position: 2 },
  ])
  if (tags.error) throw new Error(`tags: ${tags.error.message}`)
  const client = await userClient(owner)
  const post = await client.rpc('create_forum_post', {
    p_channel_id: forumId, p_title: `Tagged ${marker}`, p_tag_ids: [],
    p_message: { content: [{ type: 'text', text: `starter ${marker}` }] },
  })
  if (post.error) throw new Error(`post: ${post.error.message}`)
  postId = (post.data as { thread_id: string }).thread_id
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
})

test('a save keeps a tag added while the form was open, and deletes the one removed in it', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  const settings = await openForumSettings(page)
  const names = settings.getByTestId('forum-settings-tag-name')
  await expect(names).toHaveCount(3, { timeout: 30000 })

  // Added behind the open form, and applied to a post.
  const late = await admin.from('forum_tags')
    .insert({ channel_id: forumId, name: 'from-discord', position: 3 }).select('id').single()
  if (late.error || !late.data) throw new Error(`late tag: ${late.error?.message}`)
  const tagged = await admin.from('threads').update({ applied_tags: [late.data.id] }).eq('id', postId)
  if (tagged.error) throw new Error(`tag the post: ${tagged.error.message}`)

  await test.step('a rename saves and the unseen tag stays', async () => {
    await names.nth(0).fill('questions')
    await save(page, settings)
    expect(await tagNames()).toEqual(['questions', 'solved', 'bug', 'from-discord'])
    const { data: post } = await admin.from('threads').select('applied_tags').eq('id', postId).single()
    expect(post?.applied_tags).toEqual([late.data.id])
    await expect(names).toHaveCount(4)
    await expect(names.nth(3)).toHaveValue('from-discord')
  })

  await test.step('a tag deleted in the form goes, alone', async () => {
    await settings.getByTestId('forum-settings-tag-remove').nth(1).click()
    await expect(names).toHaveCount(3)
    await save(page, settings)
    expect(await tagNames()).toEqual(['questions', 'bug', 'from-discord'])
    await expect(names).toHaveCount(3)
  })
})

test('tags that cannot be read: an error with Retry, no Save, no tag deleted', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)

  await page.route('**/rest/v1/forum_tags*', (route) => route.abort())
  const settings = await openForumSettings(page)
  await expect(settings.getByTestId('forum-settings-load-error')).toHaveCount(1, { timeout: 30000 })
  await expect(settings.getByTestId('forum-settings-load-error')).toHaveText('Could not load the forum settings.')
  await expect(settings.getByTestId('forum-settings-save')).toHaveCount(0)
  await expect(settings.getByTestId('forum-settings-tag-name')).toHaveCount(0)
  expect(await tagNames()).toEqual(['questions', 'bug', 'from-discord'])

  await page.unroute('**/rest/v1/forum_tags*')
  await settings.getByTestId('forum-settings-retry').click()
  await expect(settings.getByTestId('forum-settings-tag-name')).toHaveCount(3, { timeout: 30000 })
  await expect(settings.getByTestId('forum-settings-load-error')).toHaveCount(0)
  await expect(settings.getByTestId('forum-settings-save')).toHaveCount(1)
  expect(await tagNames()).toEqual(['questions', 'bug', 'from-discord'])
})
