// Journey: a slash command line older than every loaded message waits for its page. A member's
// command to an offline bot leaves an "is offline" line in the channel; the member opens another
// channel while 60 messages arrive, and back in the first one the list holds only the newest
// page. The line is not drawn at the top of that page; scrolling up to the page that holds its
// time draws it there, once.

import { test, expect, type Page } from '@playwright/test'
import {
  addChannel,
  addMember,
  adminClient,
  channelRow,
  composer,
  createUser,
  deleteUser,
  messageList,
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
let otherChannel = ''
let botId = ''

const notices = (page: Page) => page.getByTestId('bot-interaction-notice')
const message = (page: Page, text: string) => messageList(page).locator('.message-item').filter({ hasText: text })
const ids = new Map<string, string>()

/** Messages by the owner, one second apart from `startMs`; texts are unique, none a prefix of another. */
async function seedMessages(texts: string[], startMs: number): Promise<void> {
  const rows = texts.map((text, i) => ({
    channel_id: server.generalChannelId,
    user_id: owner.id,
    content: [{ type: 'text', text }],
    created_at: new Date(startMs + i * 1000).toISOString(),
  }))
  const { data, error } = await admin.from('messages').insert(rows).select('id, content')
  if (error || !data) throw new Error(`messages: ${error?.message}`)
  for (const row of data as Array<{ id: string; content: Array<{ text: string }> }>) ids.set(row.content[0].text, row.id)
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'blo')
  member = await createUser(admin, 'blm')
  server = await seedServer(admin, owner, `Lines ${owner.username}`)
  await addMember(admin, member, server.id)
  otherChannel = await addChannel(admin, server, 'elsewhere')

  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `blb${owner.username.slice(-8)}`,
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

  await seedMessages(['before #1', 'before #2', 'before #3'], Date.now() - 10 * 60_000)
})

test.afterAll(async () => {
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a line older than the loaded page appears once its page is loaded', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(message(page, 'before #3')).toHaveCount(1, { timeout: 20000 })

  await test.step('a command to the offline bot leaves its line', async () => {
    await composer(page).click()
    await composer(page).pressSequentially('/pin', { delay: 20 })
    const row = page.locator('[data-testid="bot-command-suggestion"][data-command-name="ping"]')
    await expect(row).toBeVisible({ timeout: 15000 })
    await row.click()
    await expect(page.getByTestId('bot-command-bar')).toBeVisible({ timeout: 5000 })
    await page.keyboard.press('Enter')
    await expect(notices(page)).toHaveCount(1)
    await expect(notices(page)).toHaveAttribute('data-status', 'offline', { timeout: 10000 })
  })

  await test.step('60 messages arrive while the member reads another channel', async () => {
    await channelRow(page, 'elsewhere').click()
    await expect(page).toHaveURL(new RegExp(otherChannel), { timeout: 15000 })
    await expect(notices(page)).toHaveCount(0)
    await seedMessages(Array.from({ length: 60 }, (_, i) => `after #${String(i + 1).padStart(3, '0')}`), Date.now() + 2000)
  })

  await test.step('back in the channel the list holds the newest page only', async () => {
    await channelRow(page, 'general').click()
    await expect(message(page, 'after #060')).toHaveCount(1, { timeout: 20000 })
    await expect(message(page, 'before #3')).toHaveCount(0)
  })

  await test.step('scrolling up, the line is drawn only between the messages of its time', async () => {
    // The list is virtual: rows out of view are not in the document. At each step up, the line's
    // neighbours are read wherever it is drawn; drawn at the top of a later page, it would stand
    // before a message newer than "after #001".
    const neighbours: Array<{ before: string; after: string }> = []
    await expect.poll(async () => {
      await messageList(page).evaluate((list) => { list.scrollTop = 0 })
      const seen = await page.evaluate(() => {
        const keys = [...document.querySelectorAll('[data-row-key]')].map((el) => el.getAttribute('data-row-key') ?? '')
        const at = keys.findIndex((key) => key.startsWith('interaction-'))
        return at === -1 ? null : { before: keys[at - 1] ?? '', after: keys[at + 1] ?? '' }
      })
      if (seen) neighbours.push(seen)
      return message(page, 'before #3').count()
    }, { timeout: 60000, intervals: [700] }).toBe(1)
    await expect(notices(page)).toHaveCount(1)
    const first = `msg-${ids.get('after #001')}`
    const older = `msg-${ids.get('before #3')}`
    await expect.poll(() => page.evaluate(({ first, older }) => {
      const keys = [...document.querySelectorAll('[data-row-key]')].map((el) => el.getAttribute('data-row-key') ?? '')
      const at = keys.findIndex((key) => key.startsWith('interaction-'))
      return at !== -1 && keys[at + 1] === first && keys.indexOf(older) !== -1 && keys.indexOf(older) < at
    }, { first, older })).toBe(true)
    expect(neighbours.filter((n) => n.after !== first)).toEqual([])
  })
})
