// Journey: custom emoji on a forum's tags and default reaction. save_forum_tags and
// update_forum_settings take unicode and the emoji of the forum's own server
// (FORUM_EMOJI_UNKNOWN for any other). The owner, whom USE_EXTERNAL_EMOJIS does not limit, is
// offered those only: no other server's emoji, no personal emoji, in the sections, in a search
// and among the frequent ones. The server's own emoji saves on a tag and as the default reaction,
// and the settings open again with it drawn on several. Once the emoji is removed from the server,
// the form still saves (20261221200001_forum_removed_emoji.sql).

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

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

const admin = adminClient()
const marker = Date.now().toString(36).slice(-6)
const OWN = `own${marker}`
const AWAY = `away${marker}`
const MINE = `mine${marker}`
let owner: SpecUser
let server: SeededServer
let away: SeededServer
let forumId = ''
const ids: Record<string, string> = {}

const urlOf = (name: string) => `https://emoji.e2e.test/${name}.png`

async function seedEmoji(name: string, serverId: string | null): Promise<void> {
  const { data, error } = await admin.from('emojis')
    .insert({ name, url: urlOf(name), server_id: serverId, scope: serverId ? 'server' : 'user', uploader: owner.id })
    .select('id').single()
  if (error || !data) throw new Error(`emoji ${name}: ${error?.message}`)
  ids[name] = data.id
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'fte')
  server = await seedServer(admin, owner, `Tag emoji ${marker}`)
  away = await seedServer(admin, owner, `Elsewhere ${marker}`)
  await seedEmoji(OWN, server.id)
  await seedEmoji(AWAY, away.id)
  await seedEmoji(MINE, null)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'help', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id
  const tags = await admin.from('forum_tags').insert([
    { channel_id: forumId, name: 'question', position: 0 },
    { channel_id: forumId, name: 'bug', emoji_id: ids[OWN], position: 1 },
  ])
  if (tags.error) throw new Error(`tags: ${tags.error.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().in('id', [server?.id, away?.id].filter(Boolean))
  if (Object.keys(ids).length) await admin.from('emojis').delete().in('id', Object.values(ids))
  await deleteUser(admin, owner)
})

async function openForumSettings(page: Page): Promise<Locator> {
  await channelRow(page, 'help').locator('.channel-item').first().click({ button: 'right' })
  await page.locator('.context-menu .context-menu-item').filter({ hasText: 'Edit channel' }).click()
  const dialog = page.getByRole('dialog').filter({ hasText: 'Edit channel' })
  await dialog.getByRole('tab', { name: 'Forum' }).click()
  return dialog.getByTestId('forum-settings')
}

test('a forum tag and the default reaction take the server\'s own emoji, and no other custom one is offered', async ({ page }) => {
  test.setTimeout(180_000)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (/Maximum recursive updates|Unhandled error/.test(message.text())) errors.push(message.text())
  })
  await page.route('https://emoji.e2e.test/**', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG }))
  await page.addInitScript((entry) => {
    if (!localStorage.getItem('frequent-emojis')) localStorage.setItem('frequent-emojis', JSON.stringify([entry]))
  }, { id: ids[AWAY], name: AWAY, url: urlOf(AWAY), count: 9, lastUsed: Date.now() })
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  const settings = await openForumSettings(page)
  await expect(settings.getByTestId('forum-settings-tag-name')).toHaveCount(2, { timeout: 30000 })

  const picker = page.getByRole('dialog', { name: 'Add reaction' })
  const offered = (name: string) => picker.getByRole('button', { name: `:${name}:` })

  await test.step('only the server\'s own custom emoji is offered', async () => {
    await settings.getByTestId('forum-settings-tag-0').locator('.forum-settings-emoji').click()
    await expect(offered(OWN)).toHaveCount(1, { timeout: 15000 })
    await expect(offered(AWAY)).toHaveCount(0)
    await expect(offered(MINE)).toHaveCount(0)
    await expect(picker.getByRole('note')).toContainText('this server\'s emoji')
    await picker.locator('input').first().fill(marker)
    await expect(offered(OWN)).toHaveCount(1)
    await expect(offered(AWAY)).toHaveCount(0)
    await expect(offered(MINE)).toHaveCount(0)
  })

  await test.step('it is picked for the tag and the default reaction, and both are saved', async () => {
    await offered(OWN).click()
    await expect(picker).toHaveCount(0)
    await expect(settings.getByTestId('forum-settings-tag-0').locator(`img[alt*="${OWN}"]`)).toBeVisible()
    await settings.getByTestId('forum-settings-reaction').click()
    await offered(OWN).first().click()

    const tagsSaved = page.waitForResponse((r) => r.url().includes('/rpc/save_forum_tags'))
    const settingsSaved = page.waitForResponse((r) => r.url().includes('/rpc/update_forum_settings'))
    await settings.getByTestId('forum-settings-save').click()
    expect((await tagsSaved).ok()).toBe(true)
    expect((await settingsSaved).ok()).toBe(true)
    await expect(page.getByText('Forum settings saved')).toBeVisible({ timeout: 15000 })
    await expect(settings.getByTestId('forum-settings-error')).toHaveCount(0)

    const { data: tag } = await admin.from('forum_tags').select('emoji, emoji_id').eq('channel_id', forumId).eq('name', 'question').single()
    expect(tag).toEqual({ emoji: null, emoji_id: ids[OWN] })
    const { data: stored } = await admin.from('forum_settings')
      .select('default_reaction_emoji, default_reaction_emoji_id').eq('channel_id', forumId).single()
    expect(stored).toEqual({ default_reaction_emoji: null, default_reaction_emoji_id: ids[OWN] })
  })

  await test.step('the settings open again with the emoji on both tags and the reaction', async () => {
    await page.keyboard.press('Escape')
    await expect(settings).toHaveCount(0)
    const again = await openForumSettings(page)
    await expect(again.getByTestId('forum-settings-tag-name')).toHaveCount(2, { timeout: 15000 })
    await expect(again.locator(`img[alt*="${OWN}"]`)).toHaveCount(3)
    await expect(again.getByTestId('forum-settings-save')).toBeVisible()
  })

  await test.step('a tag is renamed after the emoji is removed from the server', async () => {
    const removed = await (await userClient(owner)).rpc('remove_emoji', { p_emoji_id: ids[OWN] })
    if (removed.error) throw new Error(`remove_emoji: ${removed.error.message}`)
    await settings.getByTestId('forum-settings-tag-name').nth(1).fill('bugs')
    const tagsSaved = page.waitForResponse((r) => r.url().includes('/rpc/save_forum_tags'))
    const settingsSaved = page.waitForResponse((r) => r.url().includes('/rpc/update_forum_settings'))
    await settings.getByTestId('forum-settings-save').click()
    expect((await tagsSaved).ok()).toBe(true)
    expect((await settingsSaved).ok()).toBe(true)
    const { data } = await admin.from('forum_tags').select('name').eq('channel_id', forumId).order('position')
    expect(data?.map((tag) => tag.name)).toEqual(['question', 'bugs'])
  })
  expect(errors).toEqual([])
})
