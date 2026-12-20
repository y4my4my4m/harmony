// Journey: rules of the 1.9.10 schema a member meets in forums and thread names.
//   - @everyone lacks Read Message History. A member who joined after a post opened reads none of
//     its starter: a word of the starter that the member's own reply repeats finds no post, a word
//     of the title finds it (forum_post_matches, 20261203100002).
//   - A member whose only extra permissions are Manage Messages and Read Message History deletes
//     the post's hidden 'started a thread' notice through the REST API: refused, and the post stays
//     listed
//     (a_messages_forum_notice_delete, 20261203100001).
//   - AutoMod blocks a word. A member names a new thread with it in the threads list: the list
//     shows the refusal and no thread or notice is created; create_thread off a message refuses it
//     too (trg_moderate_thread_name).
//   - A manager holding Manage Roles and Manage Channels, not Manage Threads, grants Manage
//     Channels to a lower role the way a 1.9.9 app saves it (no harmony-permission-bits
//     preference): the save succeeds and the role holds no Manage Threads.

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  grantRole,
  loadApp,
  openChannel,
  permissionMask,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
const MANAGE_THREADS = 2n ** 32n
const READ_MESSAGE_HISTORY = 2n ** 22n
const BLOCKED = 'quarantined'
let owner: SpecUser
let member: SpecUser
let janitor: SpecUser
let manager: SpecUser
let server: SeededServer
let forumId = ''
let postId = ''
let noticeId = ''
let lowerRoleId = ''

const text = (value: string) => [{ type: 'text', text: value }]
const forumView = (page: Page) => page.getByTestId('forum-view')
const cards = (page: Page) =>
  forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title') })
const card = (page: Page, title: string) =>
  forumView(page).locator('[data-testid^="forum-post-"]').filter({ has: page.locator('.forum-post-title', { hasText: title }) })

async function search(page: Page, query: string) {
  const read = page.waitForResponse((r) => r.url().includes('/rpc/list_forum_posts') && r.request().postDataJSON()?.p_query === query)
  await forumView(page).getByTestId('forum-search').fill(query)
  await read
}

test.beforeAll(async () => {
  test.setTimeout(180_000)
  owner = await createUser(admin, 'fcno')
  member = await createUser(admin, 'fcnm')
  janitor = await createUser(admin, 'fcnj')
  manager = await createUser(admin, 'fcnk')
  server = await seedServer(admin, owner, `Forum rules ${owner.username}`)
  await addMember(admin, janitor, server.id)
  await addMember(admin, manager, server.id)
  await grantRole(admin, server.id, janitor, {
    name: 'Janitors', position: 2, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES', 'MANAGE_MESSAGES', 'READ_MESSAGE_HISTORY'],
  })
  await grantRole(admin, server.id, manager, {
    name: 'Managers', position: 4, permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES', 'MANAGE_ROLES', 'MANAGE_CHANNELS'],
  })
  const lower = await admin.from('server_roles')
    .insert({ server_id: server.id, name: 'Helpers', position: 1, permissions: permissionMask(['SEND_MESSAGES']) })
    .select('id').single()
  if (lower.error || !lower.data) throw new Error(`role: ${lower.error?.message}`)
  lowerRoleId = lower.data.id

  const { data: everyone } = await admin.from('server_roles')
    .select('id, permissions').eq('server_id', server.id).eq('is_default', true).single()
  const cut = await admin.from('server_roles')
    .update({ permissions: (BigInt(everyone!.permissions) & ~READ_MESSAGE_HISTORY).toString() })
    .eq('id', everyone!.id)
  if (cut.error) throw new Error(`history: ${cut.error.message}`)

  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'ops', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id

  const asOwner = await userClient(owner)
  const opened = await asOwner.rpc('create_forum_post', {
    p_channel_id: forumId, p_title: 'Deploy notes', p_tag_ids: [], p_message: { content: text('staging password is hunter2') },
  })
  if (opened.error || !opened.data?.thread_id) throw new Error(`post: ${opened.error?.message}`)
  postId = opened.data.thread_id
  const { data: thread } = await admin.from('threads').select('parent_message_id').eq('id', postId).single()
  noticeId = thread!.parent_message_id
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString()
  const back = await admin.from('messages').update({ created_at: dayAgo }).eq('thread_id', postId)
  if (back.error) throw new Error(`backdate: ${back.error.message}`)

  await addMember(admin, member, server.id)
  const reply = await (await userClient(member)).from('messages').insert({
    channel_id: forumId, thread_id: postId, user_id: member.id, content: text('hunter2 hunter3 zzzz'),
  })
  if (reply.error) throw new Error(`reply: ${reply.error.message}`)

  const settings = await asOwner.rpc('update_server_automod_settings', {
    p_server_id: server.id, p_settings: { enabled: true, exempt_bots: false },
  })
  if (settings.error) throw new Error(`automod: ${settings.error.message}`)
  const rule = await asOwner.rpc('upsert_server_automod_rule', {
    p_server_id: server.id,
    p_rule: { name: 'Words', rule_type: 'keyword', config: { keywords: [BLOCKED] }, actions: { block: true } },
  })
  if (rule.error) throw new Error(`rule: ${rule.error.message}`)
})

test.afterAll(async () => {
  if (server) await admin.from('servers').delete().eq('id', server.id)
  for (const user of [owner, member, janitor, manager]) await deleteUser(admin, user)
})

test('a member who joined after the cutoff searches the forum', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, member)
  await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
  await dismissAnnouncements(page)
  await expect(cards(page)).toHaveCount(1, { timeout: 30_000 })

  await test.step('a word of the hidden starter that the reply repeats', async () => {
    await search(page, 'hunter2')
    await expect(cards(page)).toHaveCount(0, { timeout: 15_000 })
  })

  await test.step('a word of the title', async () => {
    await search(page, 'deploy')
    await expect(cards(page)).toHaveCount(1, { timeout: 15_000 })
    await expect(card(page, 'Deploy notes')).toHaveCount(1)
  })
})

test('Manage Messages does not delete a forum post through its notice', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, janitor)
  await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
  await dismissAnnouncements(page)
  await expect(cards(page)).toHaveCount(1, { timeout: 30_000 })

  const refused = await page.evaluate(async (id) => {
    const { supabase } = await import('/src/supabase.ts')
    const { error } = await supabase.from('messages').delete().eq('id', id)
    return error?.code ?? null
  }, noticeId)
  expect(refused).toBe('42501')

  const { count } = await admin.from('threads').select('id', { count: 'exact', head: true }).eq('id', postId)
  expect(count).toBe(1)
  await page.reload()
  await expect(card(page, 'Deploy notes')).toHaveCount(1, { timeout: 30_000 })
})

test('AutoMod refuses a blocked word in a new thread\'s name', async ({ page }) => {
  test.setTimeout(150_000)
  const name = `Plans ${BLOCKED} later`
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)

  await page.locator('.chat-header .threads-btn').click()
  const modal = page.locator('.threads-modal')
  await expect(modal).toBeVisible({ timeout: 15_000 })
  await modal.locator('.new-thread-btn').click()
  await modal.locator('#new-thread-name').fill(name)
  const created = page.waitForResponse((r) => r.url().includes('/rpc/create_channel_thread'))
  await modal.locator('.new-thread-submit').click()
  expect((await created).ok()).toBe(false)
  await expect(modal.locator('.new-thread-error')).toHaveCount(1)
  await expect(modal.locator('.new-thread-error')).toContainText('blocked')

  const offMessage = await page.evaluate(async ({ channelId, userId, threadName }) => {
    const { supabase } = await import('/src/supabase.ts')
    const sent = await supabase.from('messages')
      .insert({ channel_id: channelId, user_id: userId, content: [{ type: 'text', text: 'a plan' }] })
      .select('id').single()
    if (sent.error) return `send: ${sent.error.message}`
    const { error } = await supabase.rpc('create_thread', {
      p_message_id: sent.data.id, p_name: threadName, p_auto_archive_duration: 1440,
    })
    return error?.message ?? null
  }, { channelId: server.generalChannelId, userId: member.id, threadName: name })
  expect(offMessage).toBe('AUTOMOD_BLOCKED:keyword')

  const threads = await admin.from('threads').select('id', { count: 'exact', head: true }).eq('channel_id', server.generalChannelId)
  expect(threads.count).toBe(0)
  const notices = await admin.from('messages').select('id', { count: 'exact', head: true })
    .eq('channel_id', server.generalChannelId).eq('is_system', true).eq('metadata->>type', 'thread_created')
  expect(notices.count).toBe(0)
})

test('a 1.9.9 app of a manager without Manage Threads grants Manage Channels', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page, manager)
  await openChannel(page, server.id, server.generalChannelId)
  const sent = BigInt(permissionMask(['SEND_MESSAGES', 'MANAGE_CHANNELS']))
  const error = await page.evaluate(async ({ roleId, permissions }) => {
    const { supabase } = await import('/src/supabase.ts')
    const { error } = await supabase.from('server_roles').update({ permissions }).eq('id', roleId)
    return error?.message ?? null
  }, { roleId: lowerRoleId, permissions: sent.toString() })
  expect(error).toBeNull()
  const { data } = await admin.from('server_roles').select('permissions').eq('id', lowerRoleId).single()
  expect(BigInt(data!.permissions)).toBe(sent)
  expect(BigInt(data!.permissions) & MANAGE_THREADS).toBe(0n)
})
