// Journey: a member starts a thread whose name a blocking AutoMod rule matches
// (automod_thread_name_guard refuses the insert with AUTOMOD_BLOCKED:<type>, the rule's notice in
// DETAIL). The member is shown the rule's own block message, once, and no thread is created:
//   - from the channel's threads list (New thread, create_channel_thread);
//   - from a message whose text names the thread (create_thread), on the first reply.

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
const RUN = Date.now().toString(36).slice(-6)
const BLOCK_MESSAGE = `Thread titles stay clean here ${RUN}.`
const STARTER = `forbiddenword plans ${RUN}`
let owner: SpecUser
let member: SpecUser
let server: SeededServer

const ruleNotices = (page: Page) => page.getByText(BLOCK_MESSAGE, { exact: true })
const threadCount = async () =>
  (await admin.from('threads').select('id', { count: 'exact', head: true }).eq('channel_id', server.generalChannelId)).count

test.beforeAll(async () => {
  owner = await createUser(admin, 'tcbo')
  member = await createUser(admin, 'tcbm')
  server = await seedServer(admin, owner, `Thread names ${RUN}`)
  await addMember(admin, member, server.id)
  // Posted before the rule exists: its text is the name of a thread started from it.
  const starter = await admin.from('messages').insert({
    channel_id: server.generalChannelId, user_id: owner.id, content: [{ type: 'text', text: STARTER }],
  })
  if (starter.error) throw new Error(`starter: ${starter.error.message}`)
  const asOwner = await userClient(owner)
  const automod = await asOwner.rpc('update_server_automod_settings', {
    p_server_id: server.id, p_settings: { enabled: true, exempt_bots: false },
  })
  if (automod.error) throw new Error(`automod settings: ${automod.error.message}`)
  const rule = await asOwner.rpc('upsert_server_automod_rule', {
    p_server_id: server.id,
    p_rule: { name: 'Words', rule_type: 'keyword', config: { keywords: ['forbiddenword'] }, actions: { block: true, block_message: BLOCK_MESSAGE } },
  })
  if (rule.error) throw new Error(`automod rule: ${rule.error.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

test('a blocked name in New thread shows the rule\'s own block message', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  await page.locator('.chat-header .threads-btn').click()
  const modal = page.locator('.threads-modal')
  await expect(modal).toBeVisible({ timeout: 15000 })
  await modal.locator('.new-thread-btn').click()
  await modal.locator('#new-thread-name').fill(`Plans forbiddenword ${RUN}`)
  const created = page.waitForResponse((r) => r.url().includes('/rpc/create_channel_thread'))
  await modal.locator('.new-thread-submit').click()
  expect((await created).ok()).toBe(false)
  await expect(modal.locator('.new-thread-error')).toHaveCount(1)
  await expect(modal.locator('.new-thread-error')).toHaveText(BLOCK_MESSAGE)
  expect(await threadCount()).toBe(0)
})

test('a thread started from a message whose text is blocked shows the rule\'s own block message', async ({ page }) => {
  test.setTimeout(120_000)
  const panel = page.locator('.thread-panel')
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  const row = page.locator('[data-testid="message-list"]').getByRole('article').filter({ hasText: STARTER }).first()
  await expect(row).toBeVisible({ timeout: 30000 })
  await row.hover()
  await row.getByRole('button', { name: 'Create thread', exact: true }).click()
  await expect(panel).toBeVisible({ timeout: 15000 })
  const editor = panel.locator('[data-testid="message-input"] .rich-text-editor')
  await editor.click()
  await editor.pressSequentially(`a reply ${RUN}`, { delay: 10 })
  const created = page.waitForResponse((r) => r.url().includes('/rpc/create_thread'))
  await page.keyboard.press('Enter')
  expect((await created).ok()).toBe(false)
  await expect(ruleNotices(page)).toHaveCount(1, { timeout: 15000 })
  await page.waitForTimeout(1000)
  await expect(ruleNotices(page)).toHaveCount(1)
  expect(await threadCount()).toBe(0)
})
