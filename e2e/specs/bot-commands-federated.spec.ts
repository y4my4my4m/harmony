// Journey: slash commands of a bot hosted on another instance (e2e/pair). Alice's server on a.test
// has a bot driven over a.test's gateway; Bob on b.test is a member through his copy.
//   - Bob types "/" in the copy's channel and sees the bot's commands, read from a.test;
//   - he runs /catch: the bot is told Bob's instance, answers publicly, and the answer reaches
//     b.test headed "<Bob> used /catch";
//   - he runs /bag: the bot answers only to him, and b.test shows the private reply.
//
// Runs when e2e/pair/pair.sh is up with E2E_PAIR_JOBS=1, as drive-federated.spec.ts.

import { test, expect, type Page } from '@playwright/test'
import WebSocket from 'ws'
import { composer, deleteUser, dismissAnnouncements, userClient, type SpecUser } from './harness'
import { createUserOn, openOn, pairInstances, pairJobs, remoteProfileOn, type Instance } from './pair'
import { startBotGateway, type BotGateway } from './botGateway'

test.use({ serviceWorkers: 'block' })
test.describe.configure({ mode: 'serial' })
const required = process.env.E2E_PAIR_JOBS === '1'
test.skip(!required && !pairJobs(), 'the pair is down or runs no jobs: run E2E_PAIR_JOBS=1 e2e/pair/pair.sh up')

let a: Instance
let b: Instance
let alice: SpecUser
let bob: SpecUser
let bobOnA = ''
let aliceOnB = ''
let gateway: BotGateway
let token = ''
let botId = ''
const serverId = crypto.randomUUID()
const channelId = crypto.randomUUID()

type Interaction = { id: string; user: { id: string; username: string; domain?: string; is_local?: boolean }; data: { name: string } }

async function must<T extends { error: { message: string } | null }>(what: string, result: PromiseLike<T>): Promise<T> {
  const r = await result
  if (r.error) throw new Error(`${what}: ${r.error.message}`)
  return r
}

const api = (method: string, path: string, body?: unknown) => fetch(`${gateway.url}/api/v1${path}`, {
  method,
  headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
})

/** A gateway connection that records INTERACTION_CREATE and answers /catch publicly, /bag privately. */
async function connectBot(seen: Interaction[]): Promise<WebSocket> {
  const ws = new WebSocket(gateway.wsUrl)
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  await new Promise<void>((resolve) => {
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString())
      if (frame.t === 'READY') resolve()
      if (frame.t !== 'INTERACTION_CREATE') return
      const i = frame.d as Interaction
      seen.push(i)
      const answer = i.data.name === 'catch'
        ? { type: 4, data: { content: `${i.user.username} caught a Pidgey` } }
        : { type: 4, data: { content: 'Three Poké Balls left', flags: 64 } }
      void api('POST', `/interactions/${i.id}/callback`, answer)
    })
    ws.send(JSON.stringify({ op: 2, d: { token } }))
  })
  return ws
}

async function pickCommand(page: Page, prefix: string, name: string): Promise<void> {
  await composer(page).click()
  await composer(page).pressSequentially(`/${prefix}`, { delay: 20 })
  const row = page.locator(`[data-testid="bot-command-suggestion"][data-command-name="${name}"]`)
  await expect(row).toBeVisible({ timeout: 20_000 })
  await row.click()
  await expect(page.getByTestId('bot-command-bar')).toBeVisible({ timeout: 5000 })
}

test.beforeAll(async () => {
  test.setTimeout(120_000)
  if (!pairJobs()) throw new Error('E2E_PAIR_JOBS=1 asks for a pair that runs federation jobs: run E2E_PAIR_JOBS=1 e2e/pair/pair.sh up')
  ;({ a, b } = pairInstances())
  alice = await createUserOn(a, 'bca')
  bob = await createUserOn(b, 'bcb')
  bobOnA = await remoteProfileOn(a, b, bob)
  aliceOnB = await remoteProfileOn(b, a, alice)

  await must('server', a.admin.from('servers').insert({ id: serverId, name: `Kanto ${alice.username}`, owner: alice.id, is_local_server: true, federation_enabled: true }))
  await must('channel', a.admin.from('channels').insert({ id: channelId, server_id: serverId, name: 'pallet-town', type: 0 }))
  await must('members', a.admin.from('user_servers').insert([
    { server_id: serverId, user_id: alice.id, status: 'accepted' },
    { server_id: serverId, user_id: bobOnA, status: 'accepted', member_instance: 'b.test' },
  ]))

  const group = `https://a.test/servers/${serverId}`
  await must('copy', b.admin.from('servers').insert({
    id: serverId, name: `Kanto ${alice.username}`, owner: aliceOnB, is_local_server: false, federation_enabled: true,
    ap_id: group, federation_inbox_url: `${group}/inbox`, federation_domain: 'a.test', host_domain: 'a.test',
  }))
  await must('copy channel', b.admin.from('channels').insert({
    id: channelId, server_id: serverId, name: 'pallet-town', type: 0, is_remote: true, ap_id: `${group}/channels/${channelId}`,
  }))
  await must('copy member', b.admin.from('user_servers').insert({ server_id: serverId, user_id: bob.id, status: 'accepted', member_instance: 'b.test' }))

  // a.test's bot, installed in the server and registered over a.test's gateway.
  const { data, error } = await (await userClient(alice)).rpc('create_bot', {
    p_username: `kanto${alice.username.slice(-8)}`, p_display_name: 'PokéBot', p_bio: 'Catches', p_bot_type: 'bot', p_is_public: false,
  })
  if (error || !data?.bot?.id || !data?.token) throw new Error(`create_bot: ${error?.message}`)
  botId = data.bot.id
  token = data.token
  await must('install', a.admin.from('bot_server_permissions').insert({
    bot_id: botId, server_id: serverId, installed_by: alice.id, is_active: true, read_messages: true, send_messages: true,
  }))
  gateway = await startBotGateway()
  const put = await api('PUT', '/commands', [
    { name: 'catch', description: 'Throw a Poké Ball' },
    { name: 'bag', description: 'What is in your bag' },
  ])
  if (put.status !== 200) throw new Error(`PUT /commands: ${put.status} ${await put.text()}`)
})

test.afterAll(async () => {
  test.setTimeout(120_000)
  await gateway?.stop()
  if (!a || !b) return
  await a.admin.from('servers').delete().eq('id', serverId)
  await b.admin.from('servers').delete().eq('id', serverId)
  if (bobOnA) await a.admin.from('profiles').delete().eq('id', bobOnA)
  if (aliceOnB) await b.admin.from('profiles').delete().eq('id', aliceOnB)
  await deleteUser(a.admin, alice)
  await deleteUser(b.admin, bob)
})

test('Bob on b.test runs the slash commands of a bot hosted on a.test', async ({ browser }) => {
  test.setTimeout(240_000)
  const seen: Interaction[] = []
  const bot = await connectBot(seen)
  // The stacks run no Realtime: the app fetches an answer after the newest message it holds, so
  // the channel starts with one.
  await must('first message', b.admin.from('messages').insert({
    channel_id: channelId, user_id: bob.id, content: [{ type: 'text', text: 'Ready to catch' }],
  }))
  const atB = await openOn(browser, b, bob)
  try {
    const page = atB.page
    await page.goto(`/chat/${serverId}/${channelId}`)
    await dismissAnnouncements(page)
    await expect(page.locator('[data-testid="message-list"] .message-item').filter({ hasText: 'Ready to catch' })).toHaveCount(1, { timeout: 30_000 })

    await test.step('the copy lists the host\'s commands, and /catch reaches the bot as Bob of b.test', async () => {
      await pickCommand(page, 'cat', 'catch')
      await page.keyboard.press('Enter')
      await expect.poll(() => seen.length, { timeout: 20_000 }).toBe(1)
      expect(seen[0].data.name).toBe('catch')
      expect(seen[0].user).toMatchObject({ id: bobOnA, username: bob.username, domain: 'b.test', is_local: false })
    })

    await test.step('the public answer reaches b.test headed "<Bob> used /catch"', async () => {
      const answer = page.locator('[data-testid="message-list"] .message-item').filter({ hasText: `${bob.username} caught a Pidgey` })
      await expect(answer).toHaveCount(1, { timeout: 60_000 })
      await expect(answer.getByTestId('interaction-header')).toContainText('used /catch')
      await expect(answer.getByTestId('interaction-header')).toContainText(bob.displayName)
      await expect(page.getByTestId('bot-interaction-notice')).toHaveCount(0, { timeout: 20_000 })
    })

    await test.step('a private answer reaches only Bob, on b.test', async () => {
      await pickCommand(page, 'ba', 'bag')
      await page.keyboard.press('Enter')
      const reply = page.getByTestId('bot-interaction-reply')
      await expect(reply).toContainText('Three Poké Balls left', { timeout: 30_000 })
      await expect(page.getByTestId('bot-interaction-notice')).toContainText('Only you can see this')
      await expect(page.getByTestId('bot-interaction-notice')).toContainText('PokéBot')
      const { data: kept } = await b.admin.from('remote_bot_interactions').select('command_name, status').eq('user_id', bob.id)
      expect((kept ?? []).map((r) => `${r.command_name} ${r.status}`).sort()).toEqual(['bag responded', 'catch responded'])
    })
  } finally {
    bot.close()
    await atB.context.close()
  }
})
