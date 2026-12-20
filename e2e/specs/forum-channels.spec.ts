// Journey: forum channels (20261203100001).
//   - the owner creates a forum and gives it tags, one moderated, in channel settings;
//   - a member opens a post with a title, a tag and a first message; the moderated tag is not
//     offered; a second post without tags; the tag filter and the search narrow the list;
//   - a reply in a post turns @role into a role mention, as in the channel;
//   - the owner (MANAGE_THREADS) applies the moderated tag and locks the post, which closes it; the member finds
//     it under Closed posts with the tag and a locked composer, and the database refuses the
//     member's reply;
//   - permissions: without SEND_MESSAGES_IN_THREADS a member opens posts but does not reply;
//     without SEND_MESSAGES there is no New post.

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  channelRow,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
  openChannel,
  openCreateChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

// Later journeys read the posts and tags of earlier ones.
test.describe.configure({ mode: 'serial' })

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let forumId: string
let everyoneRoleId: string
const tagIds: Record<string, string> = {}

// SEND_MESSAGES (12) and SEND_MESSAGES_IN_THREADS (13).
const ROLE_NAME = `helpers${Date.now().toString(36)}`
const SEND_MESSAGES = 2 ** 12
const SEND_IN_THREADS = 2 ** 13

const forumView = (page: Page) => page.getByTestId('forum-view')
const postCard = (page: Page, title: string) =>
  forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title', { hasText: title }) })
const panel = (page: Page) => page.locator('.thread-panel')

async function openForum(page: Page, channelId = forumId) {
  await loadApp(page, `/chat/${server.id}/${channelId}`, forumView(page))
  await dismissAnnouncements(page)
  await expect(forumView(page)).toBeVisible({ timeout: 30000 })
}

async function newPost(page: Page, title: string, body: string, tags: string[] = []) {
  await forumView(page).getByTestId('forum-new-post-btn').click()
  const form = page.getByTestId('forum-new-post')
  await expect(form).toBeVisible({ timeout: 15000 })
  await form.getByTestId('forum-new-post-title').fill(title)
  for (const tag of tags) await form.getByTestId(`forum-tag-${tag}`).click()
  const editor = form.locator('[data-testid="message-input"] .rich-text-editor')
  await editor.click()
  await editor.pressSequentially(body, { delay: 10 })
  const created = page.waitForResponse((r) => r.url().includes('/rpc/create_forum_post'))
  await form.getByTestId('forum-new-post-submit').click()
  expect((await created).ok()).toBe(true)
  await expect(form).toBeHidden({ timeout: 15000 })
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'fco')
  member = await createUser(admin, 'fcm')
  server = await seedServer(admin, owner, `Forums ${owner.username}`)
  await addMember(admin, member, server.id)

  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'help', type: 15, category: general?.category ?? null, description: 'Search first, then ask.' })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id
  const tags = await admin.from('forum_tags').insert([
    { channel_id: forumId, name: 'question', emoji: '❓', moderated: false, position: 0 },
    { channel_id: forumId, name: 'solved', emoji: '✅', moderated: true, position: 1 },
    { channel_id: forumId, name: 'bug', emoji: null, moderated: false, position: 2 },
  ]).select('id, name')
  if (tags.error) throw new Error(`tags: ${tags.error.message}`)
  for (const tag of tags.data ?? []) tagIds[tag.name] = tag.id

  const { data: everyone } = await admin.from('server_roles').select('id').eq('server_id', server.id).eq('is_default', true).single()
  everyoneRoleId = everyone!.id
  const role = await admin.from('server_roles')
    .insert({ server_id: server.id, name: ROLE_NAME, position: 1, permissions: 0, mentionable: true })
  if (role.error) throw new Error(`role: ${role.error.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

test('the owner creates a forum and gives it tags', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)

  await test.step('Create Channel offers Forum', async () => {
    const modal = await openCreateChannel(page)
    await modal.locator('input.modern-input').fill('ideas')
    // Each type's icon sits on a filled tile of its own colour.
    const fill = (type: string) => modal
      .locator(`label.channel-type-option:has([data-testid="channel-type-${type}"]) .option-icon`)
      .evaluate((el) => getComputedStyle(el).backgroundColor)
    expect(await fill('forum')).toBe('rgb(139, 92, 246)')
    expect(new Set([await fill('text'), await fill('voice'), await fill('forum')]).size).toBe(3)
    await modal.locator('label.channel-type-option:has([data-testid="channel-type-forum"])').click()
    const created = page.waitForResponse((r) => r.url().includes('/rpc/create_channel'))
    await modal.locator('button').filter({ hasText: 'Create Channel' }).click()
    expect((await created).ok()).toBe(true)
    await expect(modal).toBeHidden({ timeout: 30000 })
    await expect(channelRow(page, 'ideas')).toBeVisible({ timeout: 30000 })
  })

  const { data: ideas } = await admin.from('channels').select('id, type').eq('server_id', server.id).eq('name', 'ideas').single()
  expect(ideas?.type).toBe(15)

  await test.step('the forum opens on its post list', async () => {
    await channelRow(page, 'ideas').click()
    await expect(forumView(page)).toBeVisible({ timeout: 30000 })
    await expect(forumView(page).getByText('No posts yet')).toBeVisible({ timeout: 30000 })
  })

  await test.step('channel settings add two tags, one moderated', async () => {
    await channelRow(page, 'ideas').click({ button: 'right' })
    await page.locator('.context-menu .context-menu-item').filter({ hasText: 'Edit channel' }).click()
    const dialog = page.getByRole('dialog').filter({ hasText: 'Edit channel' })
    await dialog.getByRole('tab', { name: 'Forum' }).click()
    const settings = dialog.getByTestId('forum-settings')
    await settings.getByTestId('forum-settings-add-tag').click()
    await settings.getByTestId('forum-settings-tag-name').nth(0).fill('feature')
    await settings.getByTestId('forum-settings-add-tag').click()
    await settings.getByTestId('forum-settings-tag-name').nth(1).fill('planned')
    await settings.getByTestId('forum-settings-tag-moderated').nth(1).check()
    await settings.getByTestId('forum-settings-require-tag').check()
    const saved = page.waitForResponse((r) => r.url().includes('/rpc/update_forum_settings'))
    await settings.getByTestId('forum-settings-save').click()
    expect((await saved).ok()).toBe(true)
  })

  const { data: tags } = await admin.from('forum_tags').select('name, moderated, position').eq('channel_id', ideas!.id).order('position')
  expect(tags).toEqual([
    { name: 'feature', moderated: false, position: 0 },
    { name: 'planned', moderated: true, position: 1 },
  ])
  const { data: settings } = await admin.from('forum_settings').select('require_tag').eq('channel_id', ideas!.id).single()
  expect(settings?.require_tag).toBe(true)
})

test('a member opens posts with tags, then filters and searches them', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page, member)
  await openForum(page)

  await test.step('the guidelines and the tags are shown', async () => {
    await expect(forumView(page).locator('.forum-guidelines summary')).toHaveText('Post guidelines')
    await expect(forumView(page).getByTestId('forum-tag-solved')).toBeVisible()
  })

  await test.step('a post with a title, a tag and a first message', async () => {
    await forumView(page).getByTestId('forum-new-post-btn').click()
    const form = page.getByTestId('forum-new-post')
    await expect(form.getByTestId('forum-tag-question')).toBeVisible({ timeout: 15000 })
    await expect(form.getByTestId('forum-tag-solved')).toHaveCount(0)
    await form.getByRole('button', { name: 'Cancel' }).click()
    await newPost(page, 'How do I export my data?', 'Looking for the export button', ['question'])
    await expect(panel(page)).toBeVisible({ timeout: 15000 })
    await expect(panel(page).locator('.thread-info h3')).toHaveText('How do I export my data?')
    await expect(panel(page).getByTestId('forum-post-tags').getByTestId('forum-tag-question')).toBeVisible()
    await expect(panel(page).locator('[data-testid="message-list"]').getByText('Looking for the export button')).toBeVisible({ timeout: 30000 })
    await page.keyboard.press('Escape')
    await expect(panel(page)).toBeHidden({ timeout: 15000 })
  })

  await test.step('a second post without tags', async () => {
    await newPost(page, 'Second idea for the roadmap', 'Dark mode for printouts')
    await page.keyboard.press('Escape')
    await expect(postCard(page, 'Second idea for the roadmap')).toBeVisible({ timeout: 30000 })
    await expect(postCard(page, 'How do I export my data?')).toBeVisible()
    await expect(postCard(page, 'How do I export my data?').getByTestId('forum-tag-question')).toBeVisible()
  })

  const { data: rows } = await admin.from('threads').select('name, applied_tags, created_by').eq('channel_id', forumId).order('created_at')
  expect(rows).toEqual([
    { name: 'How do I export my data?', applied_tags: [tagIds.question], created_by: member.id },
    { name: 'Second idea for the roadmap', applied_tags: [], created_by: member.id },
  ])

  await test.step('the tag filter keeps posts with the tag', async () => {
    await forumView(page).locator('.forum-filter').getByTestId('forum-tag-question').click()
    await expect(postCard(page, 'How do I export my data?')).toBeVisible({ timeout: 15000 })
    await expect(postCard(page, 'Second idea for the roadmap')).toHaveCount(0, { timeout: 15000 })
    await forumView(page).getByTestId('forum-filter-clear').click()
    await expect(postCard(page, 'Second idea for the roadmap')).toBeVisible({ timeout: 15000 })
  })

  await test.step('search matches titles and first messages', async () => {
    await forumView(page).getByTestId('forum-search').fill('printouts')
    await expect(postCard(page, 'Second idea for the roadmap')).toBeVisible({ timeout: 15000 })
    await expect(postCard(page, 'How do I export my data?')).toHaveCount(0, { timeout: 15000 })
    await forumView(page).getByTestId('forum-search').fill('')
    await expect(postCard(page, 'How do I export my data?')).toBeVisible({ timeout: 15000 })
  })

  await test.step('the gallery layout is kept for this forum', async () => {
    await forumView(page).getByTestId('forum-layout-gallery').click()
    await expect(forumView(page).locator('.forum-posts.gallery')).toBeVisible()
    await openForum(page)
    await expect(forumView(page).locator('.forum-posts.gallery')).toBeVisible({ timeout: 30000 })
    await forumView(page).getByTestId('forum-layout-list').click()
  })
})

test('a reply in a post mentions a role as the channel does', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, member)
  await openForum(page)
  await postCard(page, 'Second idea for the roadmap').locator('.forum-post-open').click()
  await expect(panel(page)).toBeVisible({ timeout: 15000 })
  const editor = panel(page).locator('[data-testid="message-input"] .rich-text-editor')
  await editor.click()
  await editor.pressSequentially(`@${ROLE_NAME}`, { delay: 10 })
  // The composer's suggestions; the sort menu's options are a native select's.
  const suggestions = page.locator('[role="listbox"] [role="option"]')
  await expect(suggestions.first()).toBeVisible({ timeout: 15000 })
  await page.keyboard.press('Enter')
  await expect(suggestions).toHaveCount(0, { timeout: 15000 })
  await editor.pressSequentially(' please have a look', { delay: 10 })
  await page.keyboard.press('Enter')
  const posted = panel(page).locator('[data-testid="message-list"] .message-item').filter({ hasText: 'please have a look' })
  await expect(posted).not.toHaveAttribute('data-message-id', /^temp-/, { timeout: 30000 })
  const id = await posted.getAttribute('data-message-id')
  const { data } = await admin.from('messages').select('content, thread_id').eq('id', id!).single()
  expect((data!.content as Array<{ type: string }>).some((part) => part.type === 'role_mention')).toBe(true)
  expect(data!.thread_id).not.toBeNull()
})

test('the owner tags and locks a post; the member cannot reply', async ({ page, browser }) => {
  test.setTimeout(180_000)
  const { data: post } = await admin.from('threads').select('id').eq('channel_id', forumId).eq('name', 'How do I export my data?').single()

  await signIn(page, owner)
  await openForum(page)

  await test.step('the owner applies the moderated tag', async () => {
    await postCard(page, 'How do I export my data?').locator('.forum-post-open').click()
    await expect(panel(page)).toBeVisible({ timeout: 15000 })
    await panel(page).getByRole('button', { name: 'Thread options' }).click()
    await panel(page).getByTestId('forum-post-edit-tags').click()
    await panel(page).getByTestId('forum-post-tags').getByTestId('forum-tag-solved').click()
    const saved = page.waitForResponse((r) => r.url().includes('/rpc/set_forum_post_tags'))
    await panel(page).getByTestId('forum-post-save-tags').click()
    expect((await saved).ok()).toBe(true)
  })

  await test.step('and locks the post', async () => {
    await panel(page).getByRole('button', { name: 'Thread options' }).click()
    const locked = page.waitForResponse((r) => r.url().includes('/rest/v1/threads') && r.request().method() === 'PATCH')
    await panel(page).getByTestId('thread-lock').click()
    expect((await locked).ok()).toBe(true)
  })

  const { data: row } = await admin.from('threads').select('applied_tags, locked, archived').eq('id', post!.id).single()
  expect(row).toEqual({ applied_tags: [tagIds.question, tagIds.solved], locked: true, archived: true })

  const memberContext = await browser.newContext()
  const memberPage = await memberContext.newPage()
  try {
    await signIn(memberPage, member)
    await openForum(memberPage)
    // Locking closes the post: it is listed under Closed posts.
    await expect(postCard(memberPage, 'Second idea for the roadmap')).toBeVisible({ timeout: 30000 })
    await expect(postCard(memberPage, 'How do I export my data?')).toHaveCount(0)
    await forumView(memberPage).getByTestId('forum-closed-toggle').click()
    const closed = forumView(memberPage).getByTestId('forum-closed-posts')
    await expect(closed.locator('.forum-post-title', { hasText: 'How do I export my data?' })).toBeVisible({ timeout: 30000 })
    await expect(postCard(memberPage, 'How do I export my data?').getByTestId('forum-tag-solved')).toBeVisible({ timeout: 30000 })
    await postCard(memberPage, 'How do I export my data?').locator('.forum-post-open').click()
    await expect(panel(memberPage).locator('.message-readonly-banner')).toContainText('This thread is locked', { timeout: 30000 })

    const client = await userClient(member)
    const reply = await client.from('messages').insert({
      channel_id: forumId, thread_id: post!.id, user_id: member.id,
      content: [{ type: 'text', text: 'still here' }],
    })
    expect(reply.error?.code).toBe('42501')
    const untag = await client.rpc('set_forum_post_tags', { p_thread_id: post!.id, p_tag_ids: [tagIds.question] })
    expect(untag.error).not.toBeNull()
  } finally {
    await memberContext.close()
  }
})

test('permissions: posts need SEND_MESSAGES, replies SEND_MESSAGES_IN_THREADS', async ({ page }) => {
  test.setTimeout(180_000)
  // The override's unique index is partial (user_id IS NULL): replaced, not upserted.
  const deny = async (bits: number) => {
    await admin.from('channel_permission_overrides').delete().eq('channel_id', forumId).eq('role_id', everyoneRoleId)
    const { error } = await admin.from('channel_permission_overrides').insert({
      channel_id: forumId, target_type: 'role', role_id: everyoneRoleId, user_id: null,
      allow_permissions: 0, deny_permissions: bits,
    })
    if (error) throw new Error(`override: ${error.message}`)
  }

  await test.step('without SEND_MESSAGES_IN_THREADS a member opens a post but does not reply', async () => {
    await deny(SEND_IN_THREADS)
    await signIn(page, member)
    await openForum(page)
    await newPost(page, 'Posting without replies', 'The first message is allowed', ['bug'])
    await expect(panel(page)).toBeVisible({ timeout: 15000 })
    await expect(panel(page).locator('[data-testid="message-list"]').getByText('The first message is allowed')).toBeVisible({ timeout: 30000 })
    await expect(panel(page).locator('.message-readonly-banner')).toContainText('do not have permission', { timeout: 30000 })
  })

  await test.step('without SEND_MESSAGES there is no New post', async () => {
    await deny(SEND_MESSAGES)
    await openForum(page)
    await expect(postCard(page, 'Posting without replies')).toBeVisible({ timeout: 30000 })
    await expect(forumView(page).getByTestId('forum-new-post-btn')).toHaveCount(0)
    const client = await userClient(member)
    const refused = await client.rpc('create_forum_post', {
      p_channel_id: forumId, p_title: 'sneaky', p_tag_ids: [],
      p_message: { content: [{ type: 'text', text: 'x' }] },
    })
    expect(refused.error?.code).toBe('42501')
  })

  await admin.from('channel_permission_overrides').delete().eq('channel_id', forumId).eq('role_id', everyoneRoleId)
})

test('at phone width the forum fits the screen and opens a post full width', async ({ page }) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 390, height: 844 })
  await signIn(page, member)
  await openForum(page)

  await expect(postCard(page, 'Second idea for the roadmap')).toBeVisible({ timeout: 30000 })
  const overflow = await page.evaluate(() => {
    const view = document.querySelector('[data-testid="forum-view"]') as HTMLElement
    return view.scrollWidth - view.clientWidth
  })
  expect(overflow).toBeLessThanOrEqual(0)
  await expect(forumView(page).getByTestId('forum-new-post-btn')).toBeVisible()

  await postCard(page, 'Second idea for the roadmap').locator('.forum-post-open').click()
  await expect(panel(page)).toBeVisible({ timeout: 15000 })
  const width = await panel(page).evaluate((el) => el.getBoundingClientRect().width)
  expect(width).toBeGreaterThanOrEqual(380)
  await expect(panel(page).locator('[data-testid="message-list"]').getByText('Dark mode for printouts')).toBeVisible({ timeout: 30000 })
})
