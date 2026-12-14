// Journey: a name from another instance never draws this instance's custom emoji. In a copy of a
// server on another instance, the host's bot and a Discord person bridged there carry ":<name>:"
// in their names, and this instance has a custom emoji of that name. Their names show the
// shortcode as text; a member of this instance whose own name holds that emoji still draws it.
// The rows are written as the federation backend stores them (remote-bot-messages.spec.ts).

import { test, expect } from '@playwright/test'
import crypto from 'node:crypto'
import { adminClient, createUser, deleteUser, messageList, openChannel, signIn, userClient, type SpecUser } from './harness'

const admin = adminClient()
let member: SpecUser
let emojiId = ''

const emoji = `fx${Date.now().toString(36)}`
const host = 'names.example'
const hostOwner = { id: crypto.randomUUID(), username: `dnh${Date.now().toString(36)}` }
const remote = { id: crypto.randomUUID(), channel: crypto.randomUUID() }
const groupUrl = `https://${host}/servers/${remote.id}`

async function must<T extends { error: { message: string } | null }>(what: string, result: PromiseLike<T>): Promise<T> {
  const r = await result
  if (r.error) throw new Error(`${what}: ${r.error.message}`)
  return r
}

function cached(text: string, minutesAgo: number, metadata: Record<string, unknown>, author: Record<string, unknown> = {}) {
  const id = crypto.randomUUID()
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString()
  return {
    id, channel_id: remote.channel, content: [{ type: 'text', text }], created_at: at, updated_at: at,
    federation_status: 'skipped', ...author,
    metadata: { ap_id: `https://${host}/messages/${id}`, is_remote: true, federated: true, ...metadata },
  }
}

test.beforeAll(async () => {
  member = await createUser(admin, 'dnm')
  const { data: row } = await must('emoji', admin.from('emojis')
    .insert({ name: emoji, url: `/e2e-emoji/${emoji}.png`, scope: 'instance' }).select('id').single())
  emojiId = (row as { id: string }).id
  // display_name_emojis is derived on a write by the account itself.
  const client = await userClient(member)
  await must('member name', client.from('profiles').update({ display_name: `Member :${emoji}:` }).eq('id', member.id))

  await must('host owner', admin.from('profiles').insert({
    id: hostOwner.id, username: hostOwner.username, display_name: 'Host owner', domain: host, is_local: false,
    federated_id: `https://${host}/users/${hostOwner.username}`, inbox_url: `https://${host}/users/${hostOwner.username}/inbox`,
  }))
  await must('remote server', admin.from('servers').insert({
    id: remote.id, name: 'Names Copy', owner: hostOwner.id, public: true, is_local_server: false, federation_enabled: true,
    ap_id: groupUrl, federation_inbox_url: `${groupUrl}/inbox`, federation_domain: host,
  }))
  await admin.from('channels').delete().eq('server_id', remote.id)
  await must('remote channel', admin.from('channels').insert({
    id: remote.channel, server_id: remote.id, name: 'general', type: 0, is_remote: true, ap_id: `${groupUrl}/channels/${remote.channel}`,
  }))
  await must('membership', admin.from('user_servers').upsert(
    { server_id: remote.id, user_id: member.id, status: 'accepted', member_instance: 'localhost' },
    { onConflict: 'user_id,server_id' },
  ))
  await must('rows', admin.from('messages').insert([
    cached('nightly report ready', 4, { remote_author: { kind: 'bot', id: crypto.randomUUID(), name: `Host Bot :${emoji}:`, avatar_url: null } }),
    cached('hi from Discord', 3, {
      remote_author: { kind: 'bridge', id: 'discord:4343', name: `Dana :${emoji}:`, avatar_url: null, source: 'discord' },
      discord_user: { id: '4343', username: 'dana', display_name: `Dana :${emoji}:`, avatar_url: null },
      bridge_source: 'discord',
    }),
    cached('hello from here', 2, {}, { user_id: member.id }),
  ]))
})

test.afterAll(async () => {
  await admin.from('messages').delete().eq('channel_id', remote.channel)
  await admin.from('servers').delete().eq('id', remote.id)
  await admin.from('profiles').delete().eq('id', hostOwner.id)
  if (emojiId) await admin.from('emojis').delete().eq('id', emojiId)
  await deleteUser(admin, member)
})

test('names from another instance show their shortcodes as text', async ({ page }) => {
  test.setTimeout(90_000)
  await signIn(page, member)
  await openChannel(page, remote.id, remote.channel)
  const header = (text: string) => messageList(page).locator('.message-item').filter({ hasText: text }).locator('.username-text')

  // The member's own name resolves this instance's emoji; once drawn, the lookups a remote name
  // would start have had their turn.
  await expect(header('hello from here').locator('img.display-name-emoji')).toHaveCount(1, { timeout: 20000 })
  await page.waitForTimeout(2000)
  await expect(messageList(page).locator('.username-text img.display-name-emoji')).toHaveCount(1)
  await expect(header('nightly report ready')).toHaveText(`Host Bot :${emoji}:`)
  await expect(header('hi from Discord')).toHaveText(`Dana :${emoji}:`)
})
