// Journey: AutoMod judges the title of a post a webhook opens in a forum with its first message
// (execute_channel_webhook, 20261203100002). Bots are not exempt.
//   - a forbidden thread_name over a clean message answers 403 AUTOMOD_BLOCKED, opens no post,
//     and leaves the event and the moderators' alert of a blocked message;
//   - a clean thread_name opens the post, which a member then reads in the forum.
//
// Webhook posts go to the federation backend's /webhooks/channels route (e2e/specs/backend.ts).

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'
import { startBackend, type Backend } from './backend'

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let backend: Backend
let forumId = ''
let modLogId = ''
let hook = { id: '', token: '' }

const forumView = (page: Page) => page.getByTestId('forum-view')
const postCards = (page: Page) => forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title') })

const execute = (body: Record<string, unknown>) =>
  fetch(`${backend.url}/webhooks/channels/${hook.id}/${hook.token}?wait=true`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

test.beforeAll(async () => {
  test.setTimeout(120_000)
  owner = await createUser(admin, 'wpto')
  member = await createUser(admin, 'wptm')
  server = await seedServer(admin, owner, `Webhook titles ${owner.username}`)
  await addMember(admin, member, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const channels = await admin.from('channels').insert([
    { server_id: server.id, name: 'builds', type: 15, category: general?.category ?? null },
    { server_id: server.id, name: 'mod-log', type: 0, category: general?.category ?? null },
  ]).select('id, name')
  if (channels.error) throw new Error(`channels: ${channels.error.message}`)
  forumId = channels.data!.find((c) => c.name === 'builds')!.id
  modLogId = channels.data!.find((c) => c.name === 'mod-log')!.id

  const asOwner = await userClient(owner)
  const automod = await asOwner.rpc('update_server_automod_settings', {
    p_server_id: server.id,
    p_settings: { enabled: true, exempt_bots: false, alert_channel_id: modLogId },
  })
  if (automod.error) throw new Error(`automod settings: ${automod.error.message}`)
  const rule = await asOwner.rpc('upsert_server_automod_rule', {
    p_server_id: server.id,
    p_rule: { name: 'Words', rule_type: 'keyword', config: { keywords: ['forbiddenword'] }, actions: { block: true, alert: true } },
  })
  if (rule.error) throw new Error(`automod rule: ${rule.error.message}`)
  const created = await asOwner.rpc('create_channel_webhook', { p_channel_id: forumId, p_name: 'CI' })
  if (created.error || !created.data?.token) throw new Error(`webhook: ${created.error?.message ?? 'no token'}`)
  hook = created.data as { id: string; token: string }
  backend = await startBackend()
})

test.afterAll(async () => {
  await backend?.stop()
  if (server) await admin.from('servers').delete().eq('id', server.id)
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

test('a webhook post whose title AutoMod blocks opens nothing', async ({ page }) => {
  test.setTimeout(150_000)

  const refused = await execute({ content: 'Build 41 passed', thread_name: 'Build forbiddenword' })
  expect(refused.status).toBe(403)
  expect((await refused.json()).code).toBe('AUTOMOD_BLOCKED')

  const { data: threads } = await admin.from('threads').select('name').eq('channel_id', forumId)
  expect(threads).toEqual([])
  const { data: forumRows } = await admin.from('messages').select('id').eq('channel_id', forumId)
  expect(forumRows).toEqual([])
  const { data: events, error } = await admin.from('automod_events')
    .select('rule_name, event_type, hits, actions, channel_id, content_excerpt')
    .eq('server_id', server.id).is('user_id', null)
  if (error) throw new Error(`automod_events: ${error.message}`)
  expect(events).toEqual([{
    rule_name: 'Words', event_type: 'message', hits: 1, actions: ['alert', 'block'],
    channel_id: forumId, content_excerpt: 'Build forbiddenword\nBuild 41 passed',
  }])
  const { data: alerts } = await admin.from('messages').select('metadata').eq('channel_id', modLogId).eq('is_system', true)
  expect((alerts ?? []).filter((m) => m.metadata?.type === 'automod_alert')).toHaveLength(1)

  const posted = await execute({ content: 'Build 42 passed', thread_name: 'Build 42' })
  expect(posted.status).toBe(200)

  await signIn(page, member)
  await page.goto(`/chat/${server.id}/${forumId}`)
  await expect(forumView(page)).toBeVisible({ timeout: 30000 })
  await expect(postCards(page).filter({ has: page.locator('.forum-post-title', { hasText: 'Build 42' }) })).toHaveCount(1, { timeout: 30000 })
  await expect(postCards(page)).toHaveCount(1)
})
