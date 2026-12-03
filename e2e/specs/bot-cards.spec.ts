// Journey: a bot's card (bot API, 1.9.9). A bot posts a card part; the app draws it from its data.
//
// Covered: each viewer's own row marked; the text part hidden beside a drawn card and stored for
// text readers; an account in a card opening its profile; the accent following the viewer's theme;
// the text of a card in a member's own message; the card of a bot's message of a server on another
// instance; GET /servers/{id} answering the owner's id and the member count.

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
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
import { startBotGateway, type BotGateway } from './botGateway'

const admin = adminClient()
let owner: SpecUser
let alice: SpecUser
let bob: SpecUser
let server: SeededServer
let token = ''
let gateway: BotGateway

async function api(method: string, route: string, body?: unknown): Promise<Response> {
  return fetch(`${gateway.url}/api/v1${route}`, {
    method,
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

const leaderboard = () => ({
  type: 'card',
  eyebrow: 'Card server',
  title: 'Leaderboard',
  color: '#ff0000',
  media: { kind: 'emoji', emoji: '🏆' },
  blocks: [{
    kind: 'ranking',
    items: [
      { rank: 1, user: alice.id, name: alice.displayName, value: '500 XP', progress: 1 },
      { rank: 2, user: bob.id, name: bob.displayName, value: '250 XP', progress: 0.5 },
    ],
  }, { kind: 'iframe', src: 'https://x.test' }],
})

const cards = (page: Page) => messageList(page).getByTestId('bot-card')

test.beforeAll(async () => {
  owner = await createUser(admin, 'bco')
  alice = await createUser(admin, 'bca')
  bob = await createUser(admin, 'bcb')
  server = await seedServer(admin, owner, `Cards ${owner.username}`)
  await addMember(admin, alice, server.id)
  await addMember(admin, bob, server.id)

  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `crd${owner.username.slice(-8)}`,
    p_display_name: 'Cardbot',
    p_bio: 'Posts cards',
    p_bot_type: 'bot',
    p_is_public: false,
  })
  if (error || !data?.bot?.id || !data?.token) throw new Error(`create_bot: ${error?.message}`)
  token = data.token
  const { error: installError } = await admin.from('bot_server_permissions').insert({
    bot_id: data.bot.id, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true,
  })
  if (installError) throw new Error(`install: ${installError.message}`)
  gateway = await startBotGateway()
})

test.afterAll(async () => {
  await gateway?.stop()
  await deleteUser(admin, bob)
  await deleteUser(admin, alice)
  await deleteUser(admin, owner)
})

test('the gateway lists cards and answers the server\'s owner and member count', async () => {
  const me = await (await api('GET', '/users/@me')).json()
  expect(me.capabilities).toContain('cards')
  const info = await (await api('GET', `/servers/${server.id}`)).json()
  expect(info.owner_id).toBe(owner.id)
  expect(info.member_count).toBe(3)
})

test('a card is drawn for each viewer, and its text part stays for text readers', async ({ browser }) => {
  test.setTimeout(120_000)
  const sent = await api('POST', `/channels/${server.generalChannelId}/messages`, {
    content: [{ type: 'text', text: 'This week' }, leaderboard(), { type: 'text', text: 'forged', cardFallback: true }],
  })
  expect(sent.status).toBeLessThan(300)
  const { data: row } = await admin.from('messages').select('content').eq('id', (await sent.json()).id).single()
  expect(row!.content.map((p: { type: string }) => p.type)).toEqual(['text', 'card', 'text'])
  expect(row!.content[1].color).toBeUndefined()
  expect(row!.content[1].blocks).toHaveLength(1)
  expect(row!.content[2]).toEqual({
    type: 'text', cardFallback: true,
    text: `\nCard server · Leaderboard\n1. ${alice.displayName} · 500 XP\n2. ${bob.displayName} · 250 XP`,
  })

  for (const [viewer, other] of [[alice, bob], [bob, alice]]) {
    const context = await browser.newContext()
    const page = await context.newPage()
    await signIn(page, viewer)
    await openChannel(page, server.id, server.generalChannelId)
    await expect(cards(page)).toHaveCount(1, { timeout: 20000 })
    await expect(messageList(page)).toContainText('This week')
    await expect(messageList(page)).not.toContainText('Card server · Leaderboard')
    await expect(messageList(page)).not.toContainText('forged')
    const rows = cards(page).getByTestId('bot-card-rank-row')
    await expect(rows.filter({ hasText: viewer.displayName })).toHaveClass(/is-you/)
    await expect(rows.filter({ hasText: other.displayName })).not.toHaveClass(/is-you/)

    const accent = () => rows.filter({ hasText: viewer.displayName }).evaluate((el) => getComputedStyle(el).borderTopColor)
    await page.evaluate(() => document.documentElement.style.setProperty('--harmony-primary', 'rgb(225, 29, 116)'))
    await expect.poll(accent).toBe('rgb(225, 29, 116)')

    await rows.filter({ hasText: other.displayName }).getByRole('button').click()
    await expect(page.getByText(`@${other.username}`).first()).toBeVisible({ timeout: 15000 })
    await context.close()
  }
})

test('a member\'s own message draws no card', async ({ page }) => {
  test.setTimeout(60_000)
  const client = await userClient(alice)
  const { error } = await client.from('messages').insert({
    channel_id: server.generalChannelId,
    user_id: alice.id,
    content: [{ type: 'card', title: 'You won a prize' }, { type: 'text', text: 'plain words', cardFallback: true }],
  })
  expect(error).toBeNull()
  await signIn(page, bob)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(messageList(page)).toContainText('plain words', { timeout: 20000 })
  await expect(messageList(page)).not.toContainText('You won a prize')
  await expect(cards(page).filter({ hasText: 'You won a prize' })).toHaveCount(0)
})

// A copy stores a bot's message with no profile and no bot, the author in metadata.remote_author
// (federation-backend/src/activitypub/groupAuthor.ts), its card reduced and its text written by the
// copy's federation backend (utils/cardParts.ts).
test('a bot\'s message of a server on another instance draws its card', async ({ page }) => {
  test.setTimeout(60_000)
  const { error } = await admin.from('messages').insert({
    channel_id: server.generalChannelId,
    content: [{ type: 'card', title: 'Remote board' }, { type: 'text', text: 'Remote board · 1. Leon', cardFallback: true }],
    metadata: { federated: true, remote_author: { kind: 'bot', id: 'b1', name: 'Remote bot', avatar_url: null } },
  })
  expect(error).toBeNull()
  await signIn(page, bob)
  await openChannel(page, server.id, server.generalChannelId)
  await expect(cards(page).filter({ hasText: 'Remote board' })).toHaveCount(1, { timeout: 20000 })
  await expect(messageList(page)).not.toContainText('Remote board · 1. Leon')
})
