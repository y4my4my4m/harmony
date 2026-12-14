// Journey: in a thread, a slash command line older than every loaded reply waits for its page.
// A member's command to an offline bot leaves an "is offline" line in an empty thread; the member
// closes the thread while 60 replies arrive, and on reopening it the panel holds the newest 50
// only. The line is not drawn at the top of them; Load older brings the first ten replies, and
// the line leads the list, before the first reply, once.

import { test, expect, type Locator, type Page } from '@playwright/test'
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
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let threadId = ''
let botId = ''
const marker = Date.now().toString(36).slice(-6)
const parentText = `Thread starter ${marker}`
const ids = new Map<string, string>()

const panel = (page: Page) => page.locator('.thread-panel')
const notices = (scope: Locator) => scope.getByTestId('bot-interaction-notice')
const reply = (scope: Locator, text: string) =>
  scope.locator('[data-testid="message-list"] .message-item').filter({ hasText: text })
/** Row keys of the panel's list in order, from the list start down. */
const rowKeys = (page: Page) => panel(page).evaluate((el) =>
  [...el.querySelectorAll('[data-testid="message-list"] [data-row-key]')].map((row) => row.getAttribute('data-row-key') ?? ''))

async function openThread(page: Page): Promise<Locator> {
  const row = page.locator('[data-testid="message-list"]').getByRole('article').filter({ hasText: parentText }).first()
  await expect(row).toBeVisible({ timeout: 30000 })
  await row.locator('.thread-indicator').click()
  await expect(panel(page)).toBeVisible({ timeout: 15000 })
  return panel(page)
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'tlo')
  member = await createUser(admin, 'tlm')
  server = await seedServer(admin, owner, `Thread lines ${owner.username}`)
  await addMember(admin, member, server.id)

  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `tlb${owner.username.slice(-8)}`,
    p_display_name: 'Sleepy',
    p_bio: 'Never connected',
    p_bot_type: 'bot',
    p_is_public: false,
  })
  if (error || !data?.bot?.id) throw new Error(`create_bot: ${error?.message}`)
  botId = data.bot.id
  const install = await admin.from('bot_server_permissions').insert({
    bot_id: botId, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true,
  })
  if (install.error) throw new Error(`install: ${install.error.message}`)
  const command = await admin.from('bot_commands').insert({
    bot_id: botId, name: 'ping', description: 'Answers pong', options: [], required_permissions: 0, command_type: 'slash',
  })
  if (command.error) throw new Error(`command: ${command.error.message}`)

  const parent = await admin.from('messages').insert({
    channel_id: server.generalChannelId, user_id: owner.id, content: [{ type: 'text', text: parentText }],
    created_at: new Date(Date.now() - 10 * 60_000).toISOString(),
  }).select('id').single()
  if (parent.error) throw new Error(`parent: ${parent.error.message}`)
  const thread = await client.rpc('create_thread', {
    p_message_id: parent.data.id, p_name: `Lines ${marker}`, p_auto_archive_duration: 1440,
  })
  if (thread.error || !thread.data) throw new Error(`thread: ${thread.error?.message}`)
  threadId = thread.data as string
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a line older than the loaded replies appears once their page is loaded', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)

  await test.step('a command to the offline bot leaves its line in the thread', async () => {
    const scope = await openThread(page)
    const input = scope.locator('[data-testid="message-input"] .rich-text-editor')
    await input.click()
    await input.pressSequentially('/pin', { delay: 20 })
    const suggestion = page.locator('[data-testid="bot-command-suggestion"][data-command-name="ping"]')
    await expect(suggestion).toBeVisible({ timeout: 15000 })
    await suggestion.click()
    await expect(scope.getByTestId('bot-command-bar')).toBeVisible({ timeout: 5000 })
    await page.keyboard.press('Enter')
    await expect(notices(scope)).toHaveCount(1)
    await expect(notices(scope)).toHaveAttribute('data-status', 'offline', { timeout: 10000 })
    await scope.getByRole('button', { name: 'Close thread panel' }).click()
    await expect(panel(page)).toHaveCount(0)
  })

  await test.step('60 replies arrive while the thread is closed', async () => {
    const start = Date.now() + 2000
    const rows = Array.from({ length: 60 }, (_, i) => ({
      channel_id: server.generalChannelId,
      thread_id: threadId,
      user_id: owner.id,
      content: [{ type: 'text', text: `after #${String(i + 1).padStart(3, '0')}` }],
      created_at: new Date(start + i * 1000).toISOString(),
    }))
    const { data, error } = await admin.from('messages').insert(rows).select('id, content')
    if (error || !data) throw new Error(`replies: ${error?.message}`)
    for (const row of data as Array<{ id: string; content: Array<{ text: string }> }>) ids.set(row.content[0].text, row.id)
  })

  await test.step('reopened, the panel holds the newest replies, and no line at their top', async () => {
    const scope = await openThread(page)
    await expect(reply(scope, 'after #060')).toHaveCount(1, { timeout: 20000 })
    await expect(scope.locator('.load-more-btn')).toHaveCount(1)
    // The list is virtual: its top rows are in the document once scrolled there.
    await expect.poll(async () => {
      await scope.locator('[data-testid="message-list"]').evaluate((list) => { list.scrollTop = 0 })
      return reply(scope, 'after #011').count()
    }, { timeout: 30000, intervals: [500] }).toBe(1)
    expect((await rowKeys(page))[0]).toBe(`msg-${ids.get('after #011')}`)
    await expect(reply(scope, 'after #010')).toHaveCount(0)
    await expect(notices(scope)).toHaveCount(0)
  })

  await test.step('Load older brings the first replies, and the line before them', async () => {
    const scope = panel(page)
    await scope.locator('.load-more-btn').click()
    await expect(scope.locator('.load-more-btn')).toHaveCount(0, { timeout: 20000 })
    await expect.poll(async () => {
      await scope.locator('[data-testid="message-list"]').evaluate((list) => { list.scrollTop = 0 })
      return reply(scope, 'after #001').count()
    }, { timeout: 30000, intervals: [500] }).toBe(1)
    await expect(notices(scope)).toHaveCount(1)
    const keys = await rowKeys(page)
    const at = keys.findIndex((key) => key.startsWith('interaction-'))
    expect(at).toBe(0)
    expect(keys[1]).toBe(`msg-${ids.get('after #001')}`)
  })
})
