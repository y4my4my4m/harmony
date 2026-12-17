// Journey: forms of a forum keep what was entered.
//   - New post, or Enter in the search box, with a new post form open keeps the form, its title
//     and its tags, and moves the focus to its title;
//   - a settings save whose tags were stored and whose settings write failed saves on the next
//     press: the new tag is stored once and the settings are written (save_forum_tags,
//     update_forum_settings).

import { test, expect, type Locator, type Page } from '@playwright/test'
import {
  adminClient,
  channelRow,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let owner: SpecUser
let server: SeededServer
let forumId = ''

const forumView = (page: Page) => page.getByTestId('forum-view')
const form = (page: Page) => page.getByTestId('forum-new-post')

const tagNames = async () => {
  const { data } = await admin.from('forum_tags').select('name').eq('channel_id', forumId).order('position')
  return (data ?? []).map((tag) => tag.name)
}

/** The Forum tab of the forum's Edit channel dialog. The row's own item: the wrapper also holds its threads. */
async function openForumSettings(page: Page): Promise<Locator> {
  await channelRow(page, 'help').locator('.channel-item').first().click({ button: 'right' })
  await page.locator('.context-menu .context-menu-item').filter({ hasText: 'Edit channel' }).click()
  const dialog = page.getByRole('dialog').filter({ hasText: 'Edit channel' })
  await dialog.getByRole('tab', { name: 'Forum' }).click()
  return dialog.getByTestId('forum-settings')
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'ffk')
  server = await seedServer(admin, owner, `Form keep ${owner.username}`)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'help', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id
  const tags = await admin.from('forum_tags').insert([
    { channel_id: forumId, name: 'question', position: 0 },
    { channel_id: forumId, name: 'idea', position: 1 },
  ])
  if (tags.error) throw new Error(`tags: ${tags.error.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
})

test('New post or Enter in the search keeps an open form as it is', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
  await dismissAnnouncements(page)
  await forumView(page).getByTestId('forum-new-post-btn').click()
  await expect(form(page)).toHaveCount(1, { timeout: 15000 })
  const title = form(page).getByTestId('forum-new-post-title')
  const picked = form(page).locator('.forum-tag-picker .forum-tag[aria-pressed="true"]')
  await title.fill('My draft title')
  await form(page).locator('.forum-tag-picker').getByTestId('forum-tag-idea').click()
  await expect(picked).toHaveCount(1)

  await test.step('Enter in the search box', async () => {
    const search = forumView(page).getByTestId('forum-search')
    await search.fill('How do I')
    await search.press('Enter')
    await expect(form(page)).toHaveCount(1)
    await expect(title).toHaveValue('My draft title')
    await expect(title).toBeFocused()
    await expect(picked).toHaveCount(1)
    await expect(picked).toHaveAttribute('data-testid', 'forum-tag-idea')
  })

  await test.step('New post again', async () => {
    await forumView(page).getByTestId('forum-new-post-btn').click()
    await expect(form(page)).toHaveCount(1)
    await expect(title).toHaveValue('My draft title')
    await expect(title).toBeFocused()
    await expect(picked).toHaveCount(1)
  })
})

test('a save after the settings write failed stores the new tag once and writes the settings', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  const settings = await openForumSettings(page)
  const names = settings.getByTestId('forum-settings-tag-name')
  await expect(names).toHaveCount(2, { timeout: 30000 })
  await settings.getByTestId('forum-settings-add-tag').click()
  await names.nth(2).fill('bug')
  await settings.getByTestId('forum-settings-require-tag').check()

  await test.step('the tags are stored, the settings write fails', async () => {
    await page.route('**/rest/v1/rpc/update_forum_settings', (route) => route.abort())
    const tagsSaved = page.waitForResponse((r) => r.url().includes('/rpc/save_forum_tags'))
    await settings.getByTestId('forum-settings-save').click()
    expect((await tagsSaved).ok()).toBe(true)
    await expect(settings.getByTestId('forum-settings-error')).toHaveText('Could not save the forum settings.', { timeout: 15000 })
    expect(await tagNames()).toEqual(['question', 'idea', 'bug'])
  })

  await test.step('Save again saves', async () => {
    await page.unroute('**/rest/v1/rpc/update_forum_settings')
    const tagsSaved = page.waitForResponse((r) => r.url().includes('/rpc/save_forum_tags'))
    const settingsSaved = page.waitForResponse((r) => r.url().includes('/rpc/update_forum_settings'))
    await settings.getByTestId('forum-settings-save').click()
    expect((await tagsSaved).ok()).toBe(true)
    expect((await settingsSaved).ok()).toBe(true)
    await expect(page.getByText('Forum settings saved')).toBeVisible({ timeout: 15000 })
    await expect(settings.getByTestId('forum-settings-error')).toHaveCount(0)
    expect(await tagNames()).toEqual(['question', 'idea', 'bug'])
    const { data } = await admin.from('forum_settings').select('require_tag').eq('channel_id', forumId).single()
    expect(data?.require_tag).toBe(true)
    await expect(names).toHaveCount(3)
  })
})
