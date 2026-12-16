// Journey: a bot reads attachments from channel history (bot API message_parts, 1.9.10). Through
// bot-gateway's REST routes a bot finds the image a member posted before the bot asked, as an image
// bot looks for "the last image in the channel".
//
// Covered: the gateway lists message_parts; an image a member attaches in the composer comes back in
// content_raw with a signed url and render_url that both download as images; thread_id reads one
// thread and its own attachment; a soft-deleted message keeps no parts; a malformed thread_id names
// no thread and reads no message.

import { test, expect } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  openChannel,
  seedServer,
  sendMessage,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'
import { startBotGateway, type BotGateway } from './botGateway'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PHOTO = fs.readFileSync(path.join(ROOT, 'tests/fixtures/media-metadata/gps-upright.jpg'))
const GIF = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64')

type Part = { type: string; text?: string; fileType?: string; path?: string; url?: string; render_url?: string }
type Message = { id: string; thread_id: string | null; content: string; content_raw?: Part[] }

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
let owner: SpecUser
let alice: SpecUser
let server: SeededServer
let token = ''
let gateway: BotGateway

async function api(route: string): Promise<Response> {
  return fetch(`${gateway.url}/api/v1${route}`, { headers: { Authorization: `Bot ${token}` } })
}

async function history(query = ''): Promise<Message[]> {
  const res = await api(`/channels/${server.generalChannelId}/messages?limit=25${query}`)
  expect(res.status).toBe(200)
  return res.json() as Promise<Message[]>
}

/** Downloads a signed URL as an outside client would; returns its content type. */
async function download(url: string | undefined): Promise<string> {
  expect(url).toBeTruthy()
  const res = await fetch(url!)
  expect(res.status, url).toBe(200)
  expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0)
  return res.headers.get('content-type') ?? ''
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'mpo')
  alice = await createUser(admin, 'mpa')
  server = await seedServer(admin, owner, `Message parts ${owner.username}`)
  await addMember(admin, alice, server.id)

  const client = await userClient(owner)
  const { data, error } = await client.rpc('create_bot', {
    p_username: `img${owner.username.slice(-8)}`,
    p_display_name: 'Imagebot',
    p_bio: 'Edits the last image',
    p_bot_type: 'bot',
    p_is_public: false,
  })
  if (error || !data?.bot?.id || !data?.token) throw new Error(`create_bot: ${error?.message}`)
  token = data.token
  const { error: installError } = await admin.from('bot_server_permissions').insert({
    bot_id: data.bot.id, server_id: server.id, installed_by: owner.id, is_active: true,
    read_messages: true, send_messages: true, attach_files: true,
  })
  if (installError) throw new Error(`install: ${installError.message}`)

  gateway = await startBotGateway()
})

test.afterAll(async () => {
  await gateway?.stop()
  await deleteUser(admin, alice)
  await deleteUser(admin, owner)
})

test('a bot finds a member\'s earlier image in the channel history, signed and downloadable', async ({ page }) => {
  test.setTimeout(120_000)
  const me = await (await api('/users/@me')).json() as { capabilities: string[] }
  expect(me.capabilities).toContain('message_parts')

  await signIn(page, alice)
  await openChannel(page, server.id, server.generalChannelId)
  await page.getByTestId('composer-file-input').setInputFiles({ name: 'cat.jpg', mimeType: 'image/jpeg', buffer: PHOTO })
  await expect(page.getByTestId('file-preview-item').filter({ hasText: 'cat.jpg' })).toContainText('Uploaded', { timeout: 20_000 })
  const row = await sendMessage(page, 'my cat')
  await expect(row.locator('img.content-image')).toBeVisible({ timeout: 30_000 })
  await sendMessage(page, 'nice cat')

  const messages = await history()
  // Newest first: the text after the image, then the image.
  const texts = messages.map((m) => m.content)
  expect(texts.indexOf('nice cat')).toBeLessThan(texts.indexOf('my cat'))
  const posted = messages.find((m) => m.content === 'my cat')!
  expect(posted.content_raw?.find((p) => p.type === 'text')?.text).toBe('my cat')
  const file = posted.content_raw?.find((p) => p.type === 'file')
  expect(file).toMatchObject({ fileType: 'image' })
  expect(file!.path!.startsWith(`c/${server.generalChannelId}/`)).toBe(true)
  expect(await download(file!.url)).toMatch(/^image\//)
  expect(await download(file!.render_url)).toMatch(/^image\//)
  expect(messages.find((m) => m.content === 'nice cat')?.content_raw).toEqual([{ type: 'text', text: 'nice cat' }])
})

test('thread_id reads one thread; a soft-deleted image is not handed out', async () => {
  test.setTimeout(90_000)
  const gifPath = `c/${server.generalChannelId}/${crypto.randomUUID()}.gif`
  const stored = await admin.storage.from('message_media').upload(gifPath, GIF, { contentType: 'image/gif' })
  if (stored.error) throw new Error(`upload: ${stored.error.message}`)

  const parentId = crypto.randomUUID()
  const threadId = crypto.randomUUID()
  const parent = await admin.from('messages').insert({
    id: parentId, channel_id: server.generalChannelId, user_id: alice.id, content: [{ type: 'text', text: 'thread parent' }],
  })
  if (parent.error) throw new Error(`parent: ${parent.error.message}`)
  const thread = await admin.from('threads').insert({
    id: threadId, channel_id: server.generalChannelId, parent_message_id: parentId, name: 'Pictures', created_by: alice.id,
  })
  if (thread.error) throw new Error(`thread: ${thread.error.message}`)
  const reply = await admin.from('messages').insert({
    channel_id: server.generalChannelId, thread_id: threadId, user_id: alice.id,
    content: [{ type: 'file', fileType: 'image', fileName: 'dance.gif', url: 'https://stale.invalid/dance.gif', path: gifPath }],
  }).select('id').single()
  if (reply.error || !reply.data) throw new Error(`reply: ${reply.error?.message}`)

  const inThread = await history(`&thread_id=${threadId}`)
  expect(inThread.map((m) => m.id)).toEqual([reply.data.id])
  const gif = inThread[0].content_raw?.[0]
  expect(gif?.render_url).toBeUndefined()
  expect(await download(gif?.url)).toBe('image/gif')

  const all = await history()
  expect(all.find((m) => m.id === reply.data.id)?.thread_id).toBe(threadId)

  // A row soft-deleted without its content cleared, as cleanup jobs leave it.
  const cat = all.find((m) => m.content === 'my cat')!
  const deleted = await admin.from('messages').update({ is_deleted: true }).eq('id', cat.id)
  if (deleted.error) throw new Error(`delete: ${deleted.error.message}`)
  expect((await history()).find((m) => m.id === cat.id)?.content_raw).toEqual([])
  const one = await api(`/messages/${cat.id}`)
  expect(one.status).toBe(200)
  expect((await one.json()).content_raw).toEqual([])

  const malformed = await api(`/channels/${server.generalChannelId}/messages?thread_id=nope`)
  expect([malformed.status, await malformed.json()]).toEqual([200, []])
})
