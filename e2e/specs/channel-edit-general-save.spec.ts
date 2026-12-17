// Journey: Save on Edit channel's General tab closes the dialog through the same check as Close.
//   - from the channel list, on a forum: an edited tag name on the Forum tab, then Save changes on
//     General with nothing changed there: one discard prompt; Cancel keeps the dialog and the tag
//     edit. A rename saved with Enter asks again; Discard closes, the rename is stored and the tag
//     is not;
//   - from the chat header's More options, on a text channel: Private switched on the Permissions
//     tab, then a rename saved on General: the rename is stored, one prompt, Cancel keeps the
//     dialog and the switch; Escape and Discard close it with no override stored;
//   - with nothing unsaved elsewhere, a General save closes at once, also after the Private switch of
//     a channel with several @everyone overrides went off and on again.

import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  addChannel,
  channelRow,
  createUser,
  deleteUser,
  openChannel,
  permissionMask,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
const RUN = Date.now().toString(36).slice(-6)
let owner: SpecUser
let server: SeededServer
let forumId = ''
let textId = ''

const dialog = (page: Page) => page.getByTestId('channel-edit-dialog')
const discardPrompt = (page: Page) => page.getByRole('alertdialog', { name: 'Discard changes?' })
const storedName = async (id: string) =>
  ((await admin.from('channels').select('name').eq('id', id).single()).data as { name: string }).name

test.beforeAll(async () => {
  owner = await createUser(admin, 'cegs')
  server = await seedServer(admin, owner, `General save ${RUN}`)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'help', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id
  const tag = await admin.from('forum_tags').insert({ channel_id: forumId, name: 'question', position: 0 })
  if (tag.error) throw new Error(`tag: ${tag.error.message}`)
  textId = await addChannel(admin, server, 'lounge')
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
})

test('a General save over an unsaved Forum tab asks first; Cancel keeps the edit', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  await channelRow(page, 'help').locator('.channel-item').first().click({ button: 'right' })
  await page.locator('.context-menu .context-menu-item').filter({ hasText: 'Edit channel' }).click()
  await expect(dialog(page)).toHaveCount(1, { timeout: 15000 })
  await dialog(page).getByRole('tab', { name: 'Forum' }).click()
  const tagName = dialog(page).getByTestId('forum-settings-tag-name')
  await expect(tagName).toHaveCount(1, { timeout: 30000 })
  await tagName.fill('answers')

  await test.step('Save changes with General unchanged asks once; Cancel keeps the dialog and the tag edit', async () => {
    await dialog(page).getByRole('tab', { name: 'General' }).click()
    await dialog(page).getByRole('button', { name: 'Save changes' }).click()
    await expect(discardPrompt(page)).toHaveCount(1, { timeout: 15000 })
    await discardPrompt(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(discardPrompt(page)).toHaveCount(0)
    await expect(dialog(page)).toHaveCount(1)
    await dialog(page).getByRole('tab', { name: 'Forum' }).click()
    await expect(tagName).toHaveValue('answers')
  })

  await test.step('a rename saved with Enter asks again; Discard closes with the rename stored and the tag not', async () => {
    await dialog(page).getByRole('tab', { name: 'General' }).click()
    const name = dialog(page).locator('#channel-name')
    await name.fill(`helpdesk-${RUN}`)
    const patched = page.waitForResponse((r) => r.url().includes('/rest/v1/channels') && r.request().method() === 'PATCH')
    await name.press('Enter')
    expect((await patched).ok()).toBe(true)
    await expect(discardPrompt(page)).toHaveCount(1, { timeout: 15000 })
    await expect.poll(() => storedName(forumId), { timeout: 15000 }).toBe(`helpdesk-${RUN}`)
    await discardPrompt(page).getByRole('button', { name: 'Discard' }).click()
    await expect(dialog(page)).toHaveCount(0, { timeout: 15000 })
    const { data } = await admin.from('forum_tags').select('name').eq('channel_id', forumId)
    expect(data?.map((tag) => tag.name)).toEqual(['question'])
  })
})

test('from the chat header, a General save over an unsaved Permissions tab asks first', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openChannel(page, server.id, textId)
  await page.locator('.chat-header').getByRole('button', { name: 'More options' }).click()
  await page.getByRole('menuitem', { name: 'Edit channel' }).click()
  await expect(dialog(page)).toHaveCount(1, { timeout: 15000 })
  await dialog(page).getByRole('tab', { name: 'Permissions' }).click()
  const privateSwitch = dialog(page).getByRole('switch', { name: 'Private channel' })
  await expect(privateSwitch).toHaveCount(1, { timeout: 30000 })
  await privateSwitch.click()
  await expect(privateSwitch).toHaveAttribute('aria-checked', 'true')

  await test.step('a rename saved on General is stored and asks once; Cancel keeps the dialog and the switch', async () => {
    await dialog(page).getByRole('tab', { name: 'General' }).click()
    await dialog(page).locator('#channel-name').fill(`lobby-${RUN}`)
    const patched = page.waitForResponse((r) => r.url().includes('/rest/v1/channels') && r.request().method() === 'PATCH')
    await dialog(page).getByRole('button', { name: 'Save changes' }).click()
    expect((await patched).ok()).toBe(true)
    await expect(discardPrompt(page)).toHaveCount(1, { timeout: 15000 })
    await expect.poll(() => storedName(textId), { timeout: 15000 }).toBe(`lobby-${RUN}`)
    await discardPrompt(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(discardPrompt(page)).toHaveCount(0)
    await expect(dialog(page)).toHaveCount(1)
    await expect(dialog(page).locator('#channel-name')).toHaveValue(`lobby-${RUN}`)
    await dialog(page).getByRole('tab', { name: 'Permissions' }).click()
    await expect(privateSwitch).toHaveAttribute('aria-checked', 'true')
  })

  await test.step('Escape asks once for the Permissions edit alone; Discard closes with no override stored', async () => {
    await page.keyboard.press('Escape')
    await expect(discardPrompt(page)).toHaveCount(1, { timeout: 15000 })
    await discardPrompt(page).getByRole('button', { name: 'Discard' }).click()
    await expect(dialog(page)).toHaveCount(0, { timeout: 15000 })
    const { data } = await admin.from('channel_permission_overrides').select('id').eq('channel_id', textId)
    expect(data ?? []).toHaveLength(0)
  })

  await test.step('with nothing unsaved elsewhere, a General save closes at once', async () => {
    await page.locator('.chat-header').getByRole('button', { name: 'More options' }).click()
    await page.getByRole('menuitem', { name: 'Edit channel' }).click()
    await expect(dialog(page)).toHaveCount(1, { timeout: 15000 })
    await dialog(page).locator('#channel-name').fill(`den-${RUN}`)
    await dialog(page).getByRole('button', { name: 'Save changes' }).click()
    await expect(dialog(page)).toHaveCount(0, { timeout: 15000 })
    await expect(discardPrompt(page)).toHaveCount(0)
    await expect.poll(() => storedName(textId), { timeout: 15000 }).toBe(`den-${RUN}`)
  })

  await test.step('the Private switch back at its stored state asks nothing and stores nothing', async () => {
    const { data: everyone } = await admin.from('server_roles').select('id').eq('server_id', server.id).eq('is_default', true).single()
    const deny = permissionMask(['VIEW_CHANNEL', 'SEND_MESSAGES'])
    const override = await admin.from('channel_permission_overrides')
      .insert({ channel_id: textId, target_type: 'role', role_id: everyone!.id, allow_permissions: 0, deny_permissions: deny })
    if (override.error) throw new Error(`override: ${override.error.message}`)
    await page.locator('.chat-header').getByRole('button', { name: 'More options' }).click()
    await page.getByRole('menuitem', { name: 'Edit channel' }).click()
    await dialog(page).getByRole('tab', { name: 'Permissions' }).click()
    await expect(privateSwitch).toHaveAttribute('aria-checked', 'true', { timeout: 30000 })
    const savePermissions = dialog(page).getByRole('button', { name: 'Save permissions' })
    await privateSwitch.click()
    await expect(privateSwitch).toHaveAttribute('aria-checked', 'false')
    await expect(savePermissions).not.toHaveAttribute('aria-disabled', 'true')
    await privateSwitch.click()
    await expect(privateSwitch).toHaveAttribute('aria-checked', 'true')
    await expect(savePermissions).toHaveAttribute('aria-disabled', 'true')
    await dialog(page).getByRole('tab', { name: 'General' }).click()
    await dialog(page).locator('#channel-name').fill(`nook-${RUN}`)
    await dialog(page).getByRole('button', { name: 'Save changes' }).click()
    await expect(dialog(page)).toHaveCount(0, { timeout: 15000 })
    await expect(discardPrompt(page)).toHaveCount(0)
    await expect.poll(() => storedName(textId), { timeout: 15000 }).toBe(`nook-${RUN}`)
    const { data } = await admin.from('channel_permission_overrides').select('deny_permissions').eq('channel_id', textId)
    expect(data?.map((row) => Number(row.deny_permissions))).toEqual([deny])
  })
})
