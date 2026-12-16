// Journey: a remote account's display name never draws this instance's custom emoji. alice@remote
// is named "Alice :<name>:" with no emoji of her own, and this instance has a custom emoji of that
// name. In the member list and on her message her name shows the shortcode as text; a member of
// this instance whose own name holds that emoji still draws it, in both places. So does the name of
// bea@remote, who reacted to alice's post, in the reaction's tooltip, and alice's on the public page
// of a Drive file she owns (drive_owner_json).

import { test, expect, type Page } from '@playwright/test'
import crypto from 'node:crypto'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  messageList,
  openChannel,
  signIn,
  type SeededServer,
  seedServer,
  type SpecUser,
  userClient,
} from './harness'

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let emojiId = ''

const emoji = `stf${Date.now().toString(36)}`
const host = 'remote-names.example'
const remote = { id: crypto.randomUUID(), username: `alice${Date.now().toString(36)}` }
const postId = crypto.randomUUID()
const fileId = crypto.randomUUID()
let token = ''

async function must<T extends { error: { message: string } | null }>(what: string, result: PromiseLike<T>): Promise<T> {
  const r = await result
  if (r.error) throw new Error(`${what}: ${r.error.message}`)
  return r
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'rneo')
  member = await createUser(admin, 'rnem')
  server = await seedServer(admin, owner, 'remote names')
  await addMember(admin, member, server.id)
  const { data: row } = await must('emoji', admin.from('emojis')
    .insert({ name: emoji, url: `/e2e-emoji/${emoji}.png`, scope: 'instance' }).select('id').single())
  emojiId = (row as { id: string }).id
  const client = await userClient(member)
  await must('member name', client.from('profiles').update({ display_name: `Member :${emoji}:` }).eq('id', member.id))

  await must('remote profile', admin.from('profiles').insert({
    id: remote.id, username: remote.username, display_name: `Alice :${emoji}:`, domain: host, is_local: false,
    federated_id: `https://${host}/users/${remote.username}`, inbox_url: `https://${host}/users/${remote.username}/inbox`,
  }))
  await must('remote membership', admin.from('user_servers').upsert(
    { server_id: server.id, user_id: remote.id, status: 'accepted' },
    { onConflict: 'user_id,server_id' },
  ))
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString()
  await must('messages', admin.from('messages').insert([
    { channel_id: server.generalChannelId, user_id: remote.id, content: [{ type: 'text', text: 'hello from afar' }],
      created_at: at(3), updated_at: at(3), federation_status: 'skipped' },
    { channel_id: server.generalChannelId, user_id: member.id, content: [{ type: 'text', text: 'hello from here' }],
      created_at: at(2), updated_at: at(2), federation_status: 'skipped' },
  ]))

  // Reactions of a remote post as the federation backend stores them (activityPubService
  // fetchRemoteReactions), fetched a moment ago.
  await must('remote post', admin.from('posts').insert({
    id: postId, author_id: remote.id, visibility: 'public', is_local: false,
    ap_id: `https://${host}/users/${remote.username}/statuses/1`, created_at: at(5),
    content: [{ type: 'text', text: 'a post from afar' }],
    metadata: {
      remote_reactions_fetched_at: new Date().toISOString(),
      remote_reactions: {
        '🎉': { count: 1, reactors: [{ username: 'bea', domain: host, display_name: `Bea :${emoji}:`, avatar_url: null }] },
      },
    },
  }))

  await must('drive file', admin.from('drive_files').insert({
    id: fileId, owner_id: remote.id, bucket: 'message_media', path: `u/${remote.id}/${fileId}.png`,
    name: 'harbor.png', mime_type: 'image/png', size_bytes: 68,
  }))
  const { data: file } = await must('link token', admin.from('drive_files').select('link_token').eq('id', fileId).single())
  token = (file as { link_token: string }).link_token
  await must('link share', admin.from('drive_shares').insert({ file_id: fileId, scope: 'link', token, show_owner: true }))
})

test.afterAll(async () => {
  await admin.from('drive_files').delete().eq('id', fileId)
  await admin.from('posts').delete().eq('id', postId)
  if (server) await admin.from('servers').delete().eq('id', server.id)
  await admin.from('profiles').delete().eq('id', remote.id)
  if (emojiId) await admin.from('emojis').delete().eq('id', emojiId)
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

test('a remote name shows its shortcode as text in the member list and on its message', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  const header = (text: string) => messageList(page).locator('.message-item').filter({ hasText: text }).locator('.username-text')
  const memberRow = (name: string) => page.locator('.user-sidebar .user-item').filter({ hasText: name })

  await expect(header('hello from here').locator('img.display-name-emoji')).toHaveCount(1, { timeout: 30_000 })
  await expect(memberRow('Member').locator('img.display-name-emoji')).toHaveCount(1, { timeout: 30_000 })
  // Lookups a name could start have had their turn once the local name is drawn.
  await page.waitForTimeout(2_000)

  await expect(header('hello from afar')).toHaveText(`Alice :${emoji}:`)
  await expect(header('hello from afar').locator('img.display-name-emoji')).toHaveCount(0)
  await expect(memberRow('Alice')).toHaveCount(1)
  await expect(memberRow('Alice').locator('img.display-name-emoji')).toHaveCount(0)
  await expect(memberRow('Alice')).toContainText(`Alice :${emoji}:`)
  await expect(page.locator('.user-sidebar img.display-name-emoji')).toHaveCount(1)
  await expect(messageList(page).locator('.username-text img.display-name-emoji')).toHaveCount(1)
})

test('a remote reactor\'s name in the reaction tooltip and a remote owner\'s on a Drive page', async ({ browser, page }) => {
  test.setTimeout(120_000)
  await signIn(page, owner)

  await test.step('the reaction tooltip of a remote post', async () => {
    await page.goto(`/posts/${postId}`)
    const post = page.locator(`[data-testid="post-item"][data-post-id="${postId}"]`).first()
    await expect(post).toBeVisible({ timeout: 60_000 })
    const chip = post.locator('[data-testid="post-reactions"] .reaction')
    await expect(chip).toHaveCount(1, { timeout: 30_000 })
    await chip.hover()
    const tooltip = page.locator('.reaction-tooltip')
    await expect(tooltip.locator('.tooltip-username')).toHaveText(`Bea :${emoji}:`, { timeout: 15_000 })
    await expect(tooltip.locator('img.display-name-emoji')).toHaveCount(0)
  })

  await test.step('the public page of a Drive file a remote account owns', async () => {
    const anonymous: Page = await (await browser.newContext()).newPage()
    await anonymous.goto(`/d/${token}`)
    const shown = anonymous.getByTestId('drive-link-owner')
    await expect(shown).toContainText(`Shared by Alice :${emoji}:`, { timeout: 30_000 })
    await expect(shown.locator('img.display-name-emoji')).toHaveCount(0)
    await anonymous.context().close()
  })
})
