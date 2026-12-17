// Journey: a channel's realtime reconnect reads the messages sent while it was down, after the
// newest row on screen. A person who opens another channel before that read returns sees only
// that channel's messages; the missed ones show in the channel they were sent to.
//
// The stack runs no Realtime server: the step runs the channel subscription's onReconnected,
// as RealtimeConnectionManager does when a dropped subscription is back up.

import { test, expect, type Page, type Route } from '@playwright/test'
import {
  addChannel,
  addMember,
  adminClient,
  createUser,
  deleteUser,
  messageList,
  openChannel,
  seedServer,
  signIn,
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let elsewhere: string
const stamp = Date.now().toString(36)

async function post(channelId: string, text: string): Promise<void> {
  const { error } = await admin.from('messages').insert({
    channel_id: channelId, user_id: owner.id, content: [{ type: 'text', text }],
  })
  if (error) throw new Error(`message ${text}: ${error.message}`)
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'crs')
  member = await createUser(admin, 'crm')
  server = await seedServer(admin, owner, `Reconnect ${owner.username}`)
  await addMember(admin, member, server.id)
  elsewhere = await addChannel(admin, server, 'elsewhere')
  await post(server.generalChannelId, `general before ${stamp}`)
  await post(elsewhere, `elsewhere before ${stamp}`)
})

test.afterAll(async () => {
  await deleteUser(admin, member)
  await deleteUser(admin, owner)
})

const channelItem = (page: Page, id: string) =>
  page.locator(`.channel-sidebar .channel-wrapper[data-channel-id="${id}"] .channel-item`)

/** Runs the reconnect callback of the page's subscription on `topic`. */
const reconnect = (page: Page, topic: string) => page.evaluate(async (name) => {
  const served = performance.getEntriesByType('resource').map((e) => e.name)
    .find((n) => n.includes('/src/services/RealtimeConnectionManager.ts'))
  const mod = await import(/* @vite-ignore */ served ?? '/src/services/RealtimeConnectionManager.ts')
  const sub = (mod.realtimeConnectionManager as any).subscriptions.get(name)
  if (!sub) throw new Error(`no subscription ${name}`)
  await sub.config.onReconnected()
}, topic)

test('messages missed in one channel stay out of the channel opened during the catch-up', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, member)
  await openChannel(page, server.id, server.generalChannelId)
  const list = messageList(page)
  await expect(list.getByText(`general before ${stamp}`)).toBeVisible({ timeout: 15_000 })

  // The catch-up read of #general is held until the other channel is open.
  const hold: { armed: boolean; route?: Route } = { armed: false }
  let seen: () => void = () => {}
  const readSeen = new Promise<void>((resolve) => { seen = resolve })
  await page.route('**/rest/v1/messages?**', (route) => {
    const url = decodeURIComponent(route.request().url())
    if (hold.armed && url.includes(`channel_id=eq.${server.generalChannelId}`) && url.includes('created_at=gt.')) {
      hold.armed = false
      hold.route = route
      seen()
      return
    }
    return route.fallback()
  })

  const missed = `missed in general ${stamp}`
  await post(server.generalChannelId, missed)

  hold.armed = true
  const catchUp = reconnect(page, `channel-messages-${server.generalChannelId}`)
  await readSeen

  await test.step('open another channel while the catch-up read is out', async () => {
    await channelItem(page, elsewhere).click()
    await expect(page).toHaveURL(new RegExp(elsewhere))
    await expect(list.getByText(`elsewhere before ${stamp}`)).toBeVisible({ timeout: 15_000 })
  })

  await test.step('the read returns: the open channel shows only its own messages', async () => {
    await hold.route!.fallback()
    await catchUp
    await expect(list.getByText(`elsewhere before ${stamp}`)).toBeVisible()
    await expect(list.getByText(missed)).toHaveCount(0)
  })

  await test.step('the missed message shows in its own channel', async () => {
    await channelItem(page, server.generalChannelId).click()
    await expect(list.getByText(missed)).toBeVisible({ timeout: 15_000 })
    await expect(list.getByText(`elsewhere before ${stamp}`)).toHaveCount(0)
  })
})
