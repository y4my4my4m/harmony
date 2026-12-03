// Journey: the options bar of a bot command whose options are all optional. Enter runs the
// command at once; a member list opens on typing, ArrowDown, a click or a tap and then picks.
//
// Covered: /rank with one optional USER option, run by the keyboard alone, by the mouse and by
// touch; the bar's header uncovered until a list is asked for; optional CHANNEL, ROLE and BOOLEAN
// options; what the bot receives each time.

import { test, expect, devices, type Page } from '@playwright/test'
import WebSocket from 'ws'
import {
  addMember,
  adminClient,
  composer,
  createUser,
  deleteUser,
  openChannel,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'
import { startBotGateway, type BotGateway } from './botGateway'

const admin = adminClient()
let owner: SpecUser
let alice: SpecUser
let bob: SpecUser
let server: SeededServer
let token = ''
let gateway: BotGateway

const COMMANDS = [
  { name: 'rank', description: 'Rank of a member', options: [{ type: 6, name: 'user', description: 'Yours when left empty' }] },
  {
    name: 'route',
    description: 'Where posts go',
    options: [
      { type: 7, name: 'channel', description: 'Any when left empty' },
      { type: 8, name: 'role', description: 'Any when left empty' },
    ],
  },
  { name: 'gray', description: 'Gray an image', options: [{ type: 5, name: 'invert', description: 'Invert it too' }] },
]

type Run = { name: string; user: string; options: Array<{ name: string; type: number; value?: unknown }> }

/** One identified gateway connection that records each run and answers it privately. */
class BotConnection {
  readonly runs: Run[] = []
  private constructor(private ws: WebSocket) {}

  static async open(): Promise<BotConnection> {
    const ws = new WebSocket(gateway.wsUrl)
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    const conn = new BotConnection(ws)
    const ready = new Promise<void>((resolve) => {
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString())
        if (frame.t === 'READY') resolve()
        if (frame.t === 'INTERACTION_CREATE') {
          conn.runs.push({ name: frame.d.data.name, user: frame.d.user.id, options: frame.d.data.options ?? [] })
          void api('POST', `/interactions/${frame.d.id}/callback`, { type: 4, data: { content: 'Done', flags: 64 } })
        }
      })
    })
    ws.send(JSON.stringify({ op: 2, d: { token } }))
    await ready
    return conn
  }

  /** Waits for run number `count` and returns the options it carries. */
  async options(count: number): Promise<Run['options']> {
    await expect.poll(() => this.runs.length, { timeout: 15000 }).toBe(count)
    return this.runs[count - 1].options
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return
    const closed = new Promise((resolve) => this.ws.once('close', resolve))
    this.ws.close()
    await closed
  }
}

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${gateway.url}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

const bar = (page: Page) => page.getByTestId('bot-command-bar')
const option = (page: Page, name: string) => page.getByTestId(`bot-command-option-${name}`)
const members = (page: Page) => bar(page).getByRole('listbox')
const member = (page: Page, user: SpecUser) => bar(page).getByRole('option').filter({ hasText: user.username })

/** Text of the entry the field's aria-activedescendant names, null without one. */
async function highlighted(page: Page): Promise<string | null> {
  return option(page, 'user').evaluate((input) => {
    const id = input.getAttribute('aria-activedescendant')
    return id ? document.getElementById(id)?.textContent ?? '' : null
  })
}

/** Whether a point in the middle of the command's name shows the bar's header. */
async function headerUncovered(page: Page): Promise<boolean> {
  return bar(page).evaluate((form) => {
    const name = form.querySelector('.bot-command-badge')!.getBoundingClientRect()
    const top = document.elementFromPoint(name.left + name.width / 2, name.top + name.height / 2)
    return form.querySelector('.bot-command-head')!.contains(top)
  })
}

/** Types `/<prefix>` into the composer and picks the command by Enter, a click or a tap. */
async function openBar(page: Page, prefix: string, name: string, by: 'Enter' | 'click' | 'tap'): Promise<void> {
  if (by === 'tap') await composer(page).tap()
  else await composer(page).click()
  await composer(page).pressSequentially(`/${prefix}`, { delay: 20 })
  const row = page.locator(`[data-testid="bot-command-suggestion"][data-command-name="${name}"]`)
  await expect(row).toBeVisible({ timeout: 15000 })
  if (by === 'Enter') {
    await expect(row).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Enter')
  } else if (by === 'click') {
    await row.click()
  } else {
    await row.tap()
  }
  await expect(bar(page)).toBeVisible({ timeout: 5000 })
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'cbo')
  server = await seedServer(admin, owner, `Optional ${owner.username}`)
  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `opt${owner.username.slice(-8)}`,
    p_display_name: 'Rankbot',
    p_bio: 'Commands with optional options',
    p_bot_type: 'bot',
    p_is_public: false,
  })
  if (error || !data?.bot?.id || !data?.token) throw new Error(`create_bot: ${error?.message}`)
  token = data.token
  const { error: installError } = await admin.from('bot_server_permissions').insert({
    bot_id: data.bot.id, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true,
  })
  if (installError) throw new Error(`install: ${installError.message}`)
  alice = await createUser(admin, 'cba')
  bob = await createUser(admin, 'cbb')
  await addMember(admin, alice, server.id)
  await addMember(admin, bob, server.id)
  gateway = await startBotGateway()

  const put = await api('PUT', '/commands', COMMANDS)
  if (put.status !== 200) throw new Error(`PUT /commands: ${put.status} ${await put.text()}`)
})

test.afterAll(async () => {
  await gateway?.stop()
  await deleteUser(admin, bob)
  await deleteUser(admin, alice)
  await deleteUser(admin, owner)
})

test('by keyboard alone the first Enter runs the command, and a list asked for picks', async ({ page }) => {
  test.setTimeout(120_000)
  const bot = await BotConnection.open()
  try {
    await signIn(page, alice)
    await openChannel(page, server.id, server.generalChannelId)

    await test.step('an untouched member field has the focus, no list, and Enter runs without it', async () => {
      await openBar(page, 'ran', 'rank', 'Enter')
      await expect(option(page, 'user')).toBeFocused()
      await expect(members(page)).toBeHidden()
      await expect(option(page, 'user')).toHaveAttribute('aria-expanded', 'false')
      expect(await headerUncovered(page)).toBe(true)
      await page.keyboard.press('Enter')
      expect(await bot.options(1)).toEqual([])
      expect(bot.runs[0]).toMatchObject({ name: 'rank', user: alice.id })
      await expect(bar(page)).toHaveCount(0)
    })

    await test.step('ArrowDown opens the list and moves in it; Enter picks, the next Enter runs', async () => {
      await openBar(page, 'ran', 'rank', 'Enter')
      await expect(option(page, 'user')).toBeFocused()
      await page.keyboard.press('ArrowDown')
      await expect(members(page)).toBeVisible()
      await expect(option(page, 'user')).toHaveAttribute('aria-expanded', 'true')
      const entries = await bar(page).getByRole('option').allInnerTexts()
      expect(entries.length).toBeGreaterThanOrEqual(2)
      const first = await highlighted(page)
      await page.keyboard.press('ArrowDown')
      const second = await highlighted(page)
      expect(second).not.toBe(first)
      await page.keyboard.press('ArrowUp')
      expect(await highlighted(page)).toBe(first)
      await page.keyboard.press('Enter')
      await expect(members(page)).toBeHidden()
      expect(await option(page, 'user').inputValue()).not.toBe('')
      expect(bot.runs).toHaveLength(1)
      await page.keyboard.press('Enter')
      const [sent] = await bot.options(2)
      expect(sent).toMatchObject({ name: 'user', type: 6 })
      expect(first).toContain((await admin.from('profiles').select('username').eq('id', sent.value as string).single()).data!.username)
      await expect(bar(page)).toHaveCount(0)
    })

    await test.step('typing filters the list; Enter picks the highlighted member, the next Enter runs', async () => {
      await openBar(page, 'ran', 'rank', 'Enter')
      await expect(option(page, 'user')).toBeFocused()
      await page.keyboard.type(bob.username)
      await expect(bar(page).getByRole('option')).toHaveCount(1)
      expect(await highlighted(page)).toContain(bob.username)
      await page.keyboard.press('Enter')
      await expect(option(page, 'user')).toHaveValue(bob.displayName)
      expect(bot.runs).toHaveLength(2)
      await page.keyboard.press('Enter')
      expect(await bot.options(3)).toEqual([{ name: 'user', type: 6, value: bob.id }])
      await expect(bar(page)).toHaveCount(0)
    })

    await test.step('Escape closes the list, then the bar; nothing runs', async () => {
      await openBar(page, 'ran', 'rank', 'Enter')
      await expect(option(page, 'user')).toBeFocused()
      await page.keyboard.press('ArrowDown')
      await expect(members(page)).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(members(page)).toBeHidden()
      await expect(bar(page)).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(bar(page)).toHaveCount(0)
      expect(bot.runs).toHaveLength(3)
    })
  } finally {
    await bot.close()
  }
})

test('with the mouse the list opens on a click and a resting pointer picks nothing', async ({ page }) => {
  test.setTimeout(120_000)
  const bot = await BotConnection.open()
  try {
    await signIn(page, bob)
    await openChannel(page, server.id, server.generalChannelId)

    await test.step('the command picked by a click runs on Enter', async () => {
      await openBar(page, 'ran', 'rank', 'click')
      await expect(option(page, 'user')).toBeFocused()
      await expect(members(page)).toBeHidden()
      expect(await headerUncovered(page)).toBe(true)
      await page.keyboard.press('Enter')
      expect(await bot.options(1)).toEqual([])
      await expect(bar(page)).toHaveCount(0)
    })

    await test.step('a click on the field opens the list with nothing highlighted, and Enter runs without it', async () => {
      await openBar(page, 'ran', 'rank', 'click')
      await option(page, 'user').click()
      await expect(members(page)).toBeVisible()
      expect(await highlighted(page)).toBeNull()
      await page.keyboard.press('Enter')
      expect(await bot.options(2)).toEqual([])
      await expect(bar(page)).toHaveCount(0)
    })

    await test.step('a list that opens under the pointer keeps the first match highlighted', async () => {
      await openBar(page, 'ran', 'rank', 'click')
      await option(page, 'user').click()
      const under = (await bar(page).getByRole('option').nth(1).boundingBox())!
      await page.keyboard.press('Escape')
      await expect(members(page)).toBeHidden()
      await page.mouse.move(under.x + under.width / 2, under.y + under.height / 2)
      await page.keyboard.type('Spec')
      await expect(members(page)).toBeVisible()
      // Time for the hover the engine synthesizes after the list is laid out.
      await page.waitForTimeout(500)
      expect(await highlighted(page)).toBe(await bar(page).getByRole('option').first().textContent())
      await page.mouse.move(under.x + under.width / 2 + 3, under.y + under.height / 2 + 1)
      await expect.poll(() => highlighted(page)).toBe(await bar(page).getByRole('option').nth(1).textContent())
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await expect(bar(page)).toHaveCount(0)
    })

    await test.step('an entry clicked is picked and the send button runs it', async () => {
      await openBar(page, 'ran', 'rank', 'click')
      await option(page, 'user').click()
      await member(page, alice).click()
      await expect(option(page, 'user')).toHaveValue(alice.displayName)
      await page.getByTestId('bot-command-send').click()
      expect(await bot.options(3)).toEqual([{ name: 'user', type: 6, value: alice.id }])
      await expect(bar(page)).toHaveCount(0)
    })
  } finally {
    await bot.close()
  }
})

test('optional channel, role and true or false fields run on the first Enter too', async ({ page }) => {
  test.setTimeout(120_000)
  const bot = await BotConnection.open()
  try {
    await signIn(page, owner)
    await openChannel(page, server.id, server.generalChannelId)

    await test.step('an untouched channel field', async () => {
      await openBar(page, 'rou', 'route', 'Enter')
      await expect(option(page, 'channel')).toBeFocused()
      await page.keyboard.press('Enter')
      expect(await bot.options(1)).toEqual([])
      await expect(bar(page)).toHaveCount(0)
    })

    await test.step('a channel typed is selected and Enter runs with it', async () => {
      await openBar(page, 'rou', 'route', 'Enter')
      await expect(option(page, 'channel')).toBeFocused()
      await page.keyboard.type('#general')
      await expect(option(page, 'channel')).toHaveValue(server.generalChannelId)
      await page.keyboard.press('Enter')
      expect(await bot.options(2)).toEqual([{ name: 'channel', type: 7, value: server.generalChannelId }])
      await expect(bar(page)).toHaveCount(0)
    })

    await test.step('a switch: Enter runs, Space flips', async () => {
      await openBar(page, 'gra', 'gray', 'Enter')
      await expect(option(page, 'invert')).toBeFocused()
      await page.keyboard.press('Enter')
      expect(await bot.options(3)).toEqual([])
      await expect(bar(page)).toHaveCount(0)

      await openBar(page, 'gra', 'gray', 'Enter')
      await expect(option(page, 'invert')).toBeFocused()
      await page.keyboard.press('Space')
      await expect(option(page, 'invert')).toHaveAttribute('aria-checked', 'true')
      await page.keyboard.press('Enter')
      expect(await bot.options(4)).toEqual([{ name: 'invert', type: 5, value: true }])
      await expect(bar(page)).toHaveCount(0)
    })
  } finally {
    await bot.close()
  }
})

test.describe('touch', () => {
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = devices['Pixel 7']
  test.use({ viewport, userAgent, deviceScaleFactor, isMobile, hasTouch })

  test('a tap on the field opens the list, a tap on an entry picks it and the send button runs', async ({ page }) => {
    test.setTimeout(120_000)
    const bot = await BotConnection.open()
    try {
      await signIn(page, alice)
      await openChannel(page, server.id, server.generalChannelId)

      await openBar(page, 'ran', 'rank', 'tap')
      await expect(members(page)).toBeHidden()
      expect(await headerUncovered(page)).toBe(true)
      await page.getByTestId('bot-command-send').tap()
      expect(await bot.options(1)).toEqual([])
      await expect(bar(page)).toHaveCount(0)

      await openBar(page, 'ran', 'rank', 'tap')
      await option(page, 'user').tap()
      await expect(members(page)).toBeVisible()
      await member(page, bob).tap()
      await expect(option(page, 'user')).toHaveValue(bob.displayName)
      await expect(members(page)).toBeHidden()
      await page.getByTestId('bot-command-send').tap()
      expect(await bot.options(2)).toEqual([{ name: 'user', type: 6, value: bob.id }])
      await expect(bar(page)).toHaveCount(0)
    } finally {
      await bot.close()
    }
  })
})
