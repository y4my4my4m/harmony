// Journey: a bot's slash commands in a forum post (bot_command_caller_state, 20261216100002).
//   - in a post's reply box `/` lists the bot's two commands; one run there reaches the bot with
//     the forum as channel_id and the post as thread_id, and the bot's answer lands in the post;
//   - the New Post body, where no post exists yet, lists none.
//
// The bot is driven over the bot gateway's WebSocket (startBotGateway) and answers through
// POST /interactions/{id}/callback.

import { test, expect, type Page } from '@playwright/test'
import WebSocket from 'ws'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'
import { startBotGateway, type BotGateway } from './botGateway'

const admin = adminClient()
const RUN = Date.now().toString(36).slice(-6)
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let forumId = ''
let postId = ''
let botId = ''
let token = ''
let gateway: BotGateway

type Interaction = { id: string; channel_id: string; thread_id: string | null; data: { name: string } }

const forumView = (page: Page) => page.getByTestId('forum-view')
const panel = (page: Page) => page.locator('.thread-panel')
const suggestions = (page: Page) => page.getByTestId('bot-command-suggestion')

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${gateway.url}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

/** An identified gateway connection that answers every interaction in public. */
async function connectBot(seen: Interaction[]): Promise<WebSocket> {
  const ws = new WebSocket(gateway.wsUrl)
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  const ready = new Promise<void>((resolve) => {
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString())
      if (frame.t === 'READY') resolve()
      if (frame.t === 'INTERACTION_CREATE') {
        seen.push(frame.d)
        void api('POST', `/interactions/${frame.d.id}/callback`, { type: 4, data: { content: `Pong from the post ${RUN}` } })
      }
    })
  })
  ws.send(JSON.stringify({ op: 2, d: { token } }))
  await ready
  return ws
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'fpbo')
  member = await createUser(admin, 'fpbm')
  server = await seedServer(admin, owner, `Post commands ${RUN}`)
  await addMember(admin, member, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'help', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id

  const ownerClient = await userClient(owner)
  const post = await ownerClient.rpc('create_forum_post', {
    p_channel_id: forumId, p_title: `Ask the bot ${RUN}`, p_tag_ids: [],
    p_message: { content: [{ type: 'text', text: 'Try a command here' }] },
  })
  if (post.error) throw new Error(`post: ${post.error.message}`)
  postId = (post.data as { thread_id: string }).thread_id

  const created = await ownerClient.rpc('create_bot', {
    p_username: `pb${RUN}`, p_display_name: 'Postbot', p_bio: 'Answers in posts', p_bot_type: 'bot', p_is_public: false,
  })
  if (created.error || !created.data?.bot?.id || !created.data?.token) throw new Error(`create_bot: ${created.error?.message}`)
  botId = created.data.bot.id
  token = created.data.token
  const install = await admin.from('bot_server_permissions').insert({
    bot_id: botId, server_id: server.id, installed_by: owner.id, is_active: true, read_messages: true, send_messages: true,
  })
  if (install.error) throw new Error(`install: ${install.error.message}`)
  gateway = await startBotGateway()
  const put = await api('PUT', '/commands', [
    { name: 'pingpost', description: 'Answers in the post' },
    { name: 'statuspost', description: 'Says how things are' },
  ])
  if (put.status !== 200) throw new Error(`PUT /commands: ${put.status} ${await put.text()}`)
})

test.afterAll(async () => {
  await gateway?.stop()
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a forum post lists the bot\'s commands and its answer lands in the post; New Post lists none', async ({ page }) => {
  test.setTimeout(150_000)
  const seen: Interaction[] = []
  const bot = await connectBot(seen)
  try {
    await signIn(page, member)
    await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
    await dismissAnnouncements(page)
    await forumView(page).getByTestId(`forum-post-${postId}`).locator('.forum-post-open').click()
    const box = panel(page).locator('[data-testid="message-input"] .rich-text-editor')
    await expect(box).toBeVisible({ timeout: 15000 })

    await test.step('`/post` in the reply box lists the bot\'s two commands', async () => {
      await box.click()
      await box.pressSequentially('/post', { delay: 20 })
      await expect(suggestions(page)).toHaveCount(2, { timeout: 15000 })
    })

    await test.step('a command run in the post reaches the bot with the post and is answered there', async () => {
      await page.locator('[data-testid="bot-command-suggestion"][data-command-name="pingpost"]').click()
      await expect(page.getByTestId('bot-command-bar')).toBeVisible({ timeout: 5000 })
      await page.keyboard.press('Enter')
      await expect.poll(() => seen.length, { timeout: 15000 }).toBe(1)
      expect(seen[0]).toMatchObject({ channel_id: forumId, thread_id: postId, data: { name: 'pingpost' } })
      await expect.poll(async () => {
        const { data } = await admin.from('messages').select('thread_id, channel_id').eq('bot_id', botId)
        return data
      }, { timeout: 15000 }).toEqual([{ thread_id: postId, channel_id: forumId }])
      // The stack runs no Realtime: the post, opened again, reads the answer.
      await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
      await forumView(page).getByTestId(`forum-post-${postId}`).locator('.forum-post-open').click()
      await expect(panel(page).getByText(`Pong from the post ${RUN}`)).toHaveCount(1, { timeout: 15000 })
    })

    await test.step('the New Post body lists no bot command', async () => {
      await panel(page).getByRole('button', { name: 'Close thread panel' }).click()
      await expect(panel(page)).toBeHidden({ timeout: 15000 })
      await forumView(page).getByTestId('forum-new-post-btn').click()
      const body = forumView(page).getByTestId('forum-new-post').locator('[data-testid="message-input"] .rich-text-editor')
      await body.click()
      const listed = page.waitForResponse((r) => r.url().includes('/rest/v1/rpc/get_channel_bot_commands'), { timeout: 15000 })
      await body.pressSequentially('/post', { delay: 20 })
      await listed
      await page.waitForTimeout(500)
      await expect(suggestions(page)).toHaveCount(0)
    })
  } finally {
    bot.close()
  }
})
