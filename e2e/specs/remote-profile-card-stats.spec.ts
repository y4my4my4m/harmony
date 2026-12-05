// Journey: a remote account's profile card shows Posts, Following and Followers once, in the stats
// row, with the totals its origin reported. It has no Activity block: messages and voice time are
// this instance's figures, and a remote account's posts and follows already sit in the stats row.
//
// The remote profile and its membership are seeded through the service role, as federation stores
// them; the federation backend is absent from this stack.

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
const DOMAIN = `cards-${stamp}.e2e.test`
const remote = { id: randomUUID(), username: `joel${stamp}`, displayName: `Joel ${stamp}` }
let owner: SpecUser
let server: SeededServer

test.beforeAll(async () => {
  owner = await createUser(admin, 'rpc')
  server = await seedServer(admin, owner, `Remote card ${owner.username}`)
  const { error } = await admin.from('profiles').insert({
    id: remote.id,
    username: remote.username,
    display_name: remote.displayName,
    domain: DOMAIN,
    is_local: false,
    federated_id: `https://${DOMAIN}/users/${remote.username}`,
    inbox_url: `https://${DOMAIN}/users/${remote.username}/inbox`,
    remote_posts_count: 120,
    remote_following_count: 10,
    remote_followers_count: 50,
    remote_counts_fetched_at: new Date().toISOString(),
  })
  if (error) throw new Error(`remote profile: ${error.message}`)
  await addMember(admin, { id: remote.id } as SpecUser, server.id)
})

test.afterAll(async () => {
  await admin.from('user_servers').delete().eq('user_id', remote.id)
  await admin.from('profiles').delete().eq('id', remote.id)
  if (owner) await deleteUser(admin, owner)
})

test('a remote account\'s card shows its posts and follows once, and no Activity block', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, owner)
  await openChannel(page, server.id, server.generalChannelId)

  await page.locator('.user-sidebar .user-item').filter({ hasText: remote.displayName }).first().click({ timeout: 30000 })
  const modal = page.locator('.profile-modal-content')
  await expect(modal).toBeVisible({ timeout: 15000 })
  await expect(modal.getByTestId('profile-stat-posts')).toHaveText('120', { timeout: 15000 })
  await expect(modal.getByTestId('profile-stat-following')).toHaveText('10')
  await expect(modal.getByTestId('profile-stat-followers')).toHaveText('50')
  await expect(modal.locator('.federation-section')).toContainText(DOMAIN)

  await expect(modal.locator('.stat-label')).toHaveText(['Member since', 'Status', 'Posts', 'Following', 'Followers'])
  await expect(modal.locator('.activities-section')).toHaveCount(0)
  await expect(modal.getByText('Interactions')).toHaveCount(0)
  await expect(modal.getByText('Posts', { exact: true })).toHaveCount(1)
})
