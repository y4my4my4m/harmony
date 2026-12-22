// Journey: a channel picked from the '#' suggestions replaces the typed '#query' and nothing
// else, wherever the '#' sits: at the start, after a word, after a mention, on a new line, in
// the middle of a line, and a second time in one message; by Tab, Enter and a click. A '#'
// after a space or line break was replaced from that space with an empty range: "see #zet"
// became "see#zeta  #zet". The sent message links each channel. A forum is offered and linked as
// a text channel is, and its link opens the forum. in: of the message search offers it, and finds
// the word in the forum's post and not in another channel. A voice channel is offered in neither.

import { test, expect, type Page } from '@playwright/test'
import {
  adminClient,
  addChannel,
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
let server: SeededServer
const channelIds: Record<string, string> = {}

test.beforeAll(async () => {
  owner = await createUser(admin, 'chac')
  server = await seedServer(admin, owner, `Hash ${owner.username.slice(-6)}`)
  for (const name of ['zeta', 'dev-ops', 'dev_tools', 'café']) channelIds[name] = await addChannel(admin, server, name)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  for (const [name, type] of [['workshop', 15], ['workshop call', 1]] as const) {
    const { data, error } = await admin.from('channels')
      .insert({ server_id: server.id, name, type, category: general?.category ?? null })
      .select('id').single()
    if (error || !data) throw new Error(`channel ${name}: ${error?.message}`)
    channelIds[name] = data.id
  }
  const asOwner = await userClient(owner)
  const post = await asOwner.rpc('create_forum_post', {
    p_channel_id: channelIds.workshop, p_title: 'Kiln times', p_tag_ids: [],
    p_message: { content: [{ type: 'text', text: 'The celadon needs a slower cooldown' }] },
  })
  if (post.error) throw new Error(`create_forum_post: ${post.error.message}`)
  const elsewhere = await admin.from('messages').insert({
    channel_id: server.generalChannelId, user_id: owner.id, content: [{ type: 'text', text: 'Bought more celadon' }],
  })
  if (elsewhere.error) throw new Error(`message: ${elsewhere.error.message}`)
})

test.afterAll(async () => {
  await deleteUser(admin, owner)
})

const list = (page: Page) => page.locator('#auto-suggest-listbox')

async function editorText(page: Page): Promise<string> {
  return (await composer(page).evaluate((el) => (el as HTMLElement).innerText)).replace(/\u00a0/g, ' ')
}

async function clear(page: Page): Promise<void> {
  await composer(page).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await expect.poll(() => editorText(page)).toMatch(/^\s*$/)
}

/** Types `text` (a '\n' is Shift+Enter), then picks the first channel suggestion by `how`. */
async function pick(page: Page, text: string, how: 'Tab' | 'Enter' | 'click', option = '#zeta'): Promise<void> {
  for (const [i, line] of text.split('\n').entries()) {
    if (i > 0) await page.keyboard.press('Shift+Enter')
    await page.keyboard.type(line, { delay: 30 })
  }
  await expect(list(page).getByRole('option').first()).toHaveAccessibleName(new RegExp(option))
  if (how === 'click') await list(page).getByRole('option').first().click()
  else await page.keyboard.press(how)
  await expect(list(page)).toHaveCount(0)
}

test('a picked channel replaces only its #query', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)

  const cases: Array<{ typed: string; how: 'Tab' | 'Enter' | 'click'; option?: string; expected: string }> = [
    { typed: '#zet', how: 'Tab', expected: '#zeta ' },
    { typed: 'see #zet', how: 'Tab', expected: 'see #zeta ' },
    { typed: 'see #zet', how: 'Enter', expected: 'see #zeta ' },
    { typed: 'see #zet', how: 'click', expected: 'see #zeta ' },
    { typed: `@${owner.username} #zet`, how: 'Tab', expected: `@${owner.username} #zeta ` },
    { typed: 'line\n#zet', how: 'Tab', expected: 'line\n#zeta ' },
    { typed: 'ask in #dev-o', how: 'Tab', option: '#dev-ops', expected: 'ask in #dev-ops ' },
    { typed: 'ask in #dev_t', how: 'Tab', option: '#dev_tools', expected: 'ask in #dev_tools ' },
    { typed: 'ask in #caf', how: 'Tab', option: '#café', expected: 'ask in #café ' },
  ]
  for (const c of cases) {
    await test.step(`${JSON.stringify(c.typed)} then ${c.how}`, async () => {
      await clear(page)
      await pick(page, c.typed, c.how, c.option)
      await expect.poll(() => editorText(page)).toBe(c.expected)
    })
  }

  await test.step('typed in the middle of a line: the space already after it stays one space', async () => {
    await clear(page)
    await page.keyboard.type('ask  then', { delay: 30 })
    for (let i = 0; i < ' then'.length; i++) await page.keyboard.press('ArrowLeft')
    await pick(page, '#zet', 'Tab')
    await expect.poll(() => editorText(page)).toBe('ask #zeta then')
    await page.keyboard.type('x')
    await expect.poll(() => editorText(page)).toBe('ask #zeta xthen')
  })

  await test.step('two channels in one message, sent: both are channel links', async () => {
    await clear(page)
    await pick(page, 'see #zet', 'Tab')
    await pick(page, 'and #dev-o', 'Tab', '#dev-ops')
    await expect.poll(() => editorText(page)).toBe('see #zeta and #dev-ops ')
    await page.keyboard.press('Enter')
    await expect
      .poll(async () => {
        const { data } = await admin
          .from('messages')
          .select('content')
          .eq('channel_id', server.generalChannelId)
          .eq('user_id', owner.id)
          .order('created_at', { ascending: false })
          .limit(1)
        return (data?.[0]?.content as Array<Record<string, unknown>> | undefined)
          ?.filter((p) => p.type === 'channel_mention')
          .map((p) => p.channelId)
      }, { timeout: 15000 })
      .toEqual([channelIds.zeta, channelIds['dev-ops']])
  })
})

test('a forum is offered, linked and opened as a channel', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)

  await test.step('the suggestions hold the forum and no voice channel', async () => {
    await clear(page)
    await page.keyboard.type('post in #worksh', { delay: 30 })
    await expect(list(page).getByRole('option')).toHaveCount(1)
    await expect(list(page).getByRole('option')).toHaveAccessibleName(/#workshop$/)
    await page.keyboard.press('Tab')
    await expect.poll(() => editorText(page)).toBe('post in #workshop ')
  })

  await test.step('the sent message links the forum, and the link opens it', async () => {
    await page.keyboard.press('Enter')
    const link = messageList(page).locator('a.channel-mention').filter({ hasText: '#workshop' })
    await expect(link).toHaveAttribute('href', `/chat/${server.id}/${channelIds.workshop}`, { timeout: 15_000 })
    await link.click()
    await expect(page).toHaveURL(new RegExp(`/chat/${server.id}/${channelIds.workshop}`))
    await expect(page.getByTestId('forum-view')).toBeVisible({ timeout: 15_000 })
  })
})

test('in: of the message search offers a forum and searches its posts', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  await page.locator('.search-btn').click()
  const input = page.locator('.search-query-input')
  const results = page.locator('.search-results .search-result')
  await expect(input).toBeVisible({ timeout: 10_000 })

  await test.step('without a filter the word is found in both channels', async () => {
    await input.fill('celadon')
    await page.keyboard.press('Enter')
    await expect(results).toHaveCount(2, { timeout: 15_000 })
  })

  await test.step('the forum is the one channel offered', async () => {
    await input.fill('in:worksh')
    const options = page.locator('.search-popover').getByRole('option')
    await expect(options).toHaveCount(1)
    await expect(options).toHaveText('workshop')
    await options.click()
  })

  await test.step('the search holds its post alone', async () => {
    await input.pressSequentially('celadon')
    await page.keyboard.press('Enter')
    await expect(results).toHaveCount(1, { timeout: 15_000 })
    await expect(results).toContainText('slower cooldown')
  })
})
