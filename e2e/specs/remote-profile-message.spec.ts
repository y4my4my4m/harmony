// Journey: a member from another instance has Send Message on their profile card and Message in
// the member menu, as a local member has. Both open one conversation, which takes a message.
// The menu offers no Call for them.
//
// The remote profile and its membership are seeded through the service role, as federation stores
// them; the federation backend is absent from this stack, so delivery to the remote instance is
// not exercised here (the round trip covers outgoing direct messages).

import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
const stamp = Date.now().toString(36)
const DOMAIN = `dm-${stamp}.e2e.test`
const remote = { id: randomUUID(), username: `hack${stamp}`, displayName: `Hack ${stamp}` }
const text = `hello from the card ${stamp}`
let owner: SpecUser
let server: SeededServer

test.beforeAll(async () => {
  owner = await createUser(admin, 'rdm')
  server = await seedServer(admin, owner, `Remote DM ${owner.username}`)
  const { error } = await admin.from('profiles').insert({
    id: remote.id,
    username: remote.username,
    display_name: remote.displayName,
    domain: DOMAIN,
    is_local: false,
    federated_id: `https://${DOMAIN}/users/${remote.username}`,
    inbox_url: `https://${DOMAIN}/users/${remote.username}/inbox`,
    remote_counts_fetched_at: new Date().toISOString(),
  })
  if (error) throw new Error(`remote profile: ${error.message}`)
  await addMember(admin, { id: remote.id } as SpecUser, server.id)
})

test.afterAll(async () => {
  const { data } = await admin.from('conversation_participants').select('conversation_id').eq('user_id', remote.id)
  const ids = (data ?? []).map((r: { conversation_id: string }) => r.conversation_id)
  if (ids.length) await admin.from('conversations').delete().in('id', ids)
  await admin.from('user_servers').delete().eq('user_id', remote.id)
  await admin.from('profiles').delete().eq('id', remote.id)
  if (owner) await deleteUser(admin, owner)
})

test('a remote member\'s card and menu open a direct message', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)
  const member = page.locator('.user-sidebar .user-item').filter({ hasText: remote.displayName }).first()
  let conversationPath = ''

  await test.step('the profile card offers Send Message and opens the conversation', async () => {
    await member.click({ timeout: 30000 })
    const modal = page.locator('.profile-modal-content')
    await expect(modal).toBeVisible({ timeout: 15000 })
    await expect(modal.locator('.federation-section')).toContainText(DOMAIN)
    const send = modal.getByTestId('profile-send-message')
    await expect(send).toBeVisible()
    await send.click()
    await page.waitForURL(/\/dm\/[0-9a-f-]{36}$/, { timeout: 30000 })
    conversationPath = new URL(page.url()).pathname
  })

  await test.step('the conversation holds both accounts', async () => {
    const id = conversationPath.split('/').pop()!
    const { data, error } = await admin.from('conversation_participants').select('user_id').eq('conversation_id', id)
    if (error) throw new Error(error.message)
    expect((data ?? []).map((r: { user_id: string }) => r.user_id).sort()).toEqual([owner.id, remote.id].sort())
  })

  await test.step('a message is posted in it', async () => {
    await expect(page.locator('[data-testid="message-list"]')).toBeVisible({ timeout: 30000 })
    const input = page.locator('[data-testid="message-input"] .rich-text-editor')
    await input.click()
    await input.pressSequentially(text, { delay: 10 })
    await page.keyboard.press('Enter')
    const posted = page.locator('[data-testid="message-list"] .message-item').filter({ hasText: text })
    await expect(posted).toBeVisible({ timeout: 30000 })
    await expect(posted).not.toHaveClass(/is-sending/, { timeout: 30000 })
    await expect(posted).not.toHaveAttribute('data-message-id', /^temp-/, { timeout: 30000 })
  })

  await test.step('the member menu offers Message, not Call, and opens the same conversation', async () => {
    await openChannel(page, server.id, server.generalChannelId)
    await member.click({ button: 'right', timeout: 30000 })
    await expect(page.getByTestId('user-menu-message')).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('user-menu-call')).toHaveCount(0)
    await page.getByTestId('user-menu-message').click()
    await page.waitForURL((url) => url.pathname === conversationPath, { timeout: 30000 })
  })
})
