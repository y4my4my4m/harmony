// Journey: Drive links across two instances (e2e/pair). Alice's server on a.test has #general;
// Bob on b.test is a member and b.test holds a copy of the server.
//   - Alice shares a picture in her Drive with #general and posts its link alone: Bob sees the
//     picture on b.test, loaded from a.test under the capability URL the message carried;
//   - a picture shared with nobody: Bob sees its link and no picture.
//
// Bob's browser reaches a.test's media route as a browser on the internet would: here a route
// stands in for DNS and sends https://a.test/api/federation/media/... to a.test's backend.
//
// Runs when e2e/pair/pair.sh is up with E2E_PAIR_JOBS=1, as forum-federated.spec.ts.

import { test, expect, type Page } from '@playwright/test'
import { deleteUser, dismissAnnouncements, type SpecUser } from './harness'
import { createUserOn, eventually, openOn, pairInstances, pairJobs, remoteProfileOn, type Instance } from './pair'

test.use({ serviceWorkers: 'block' })
test.describe.configure({ mode: 'serial' })
const required = process.env.E2E_PAIR_JOBS === '1'
test.skip(!required && !pairJobs(), 'the pair is down or runs no jobs: run E2E_PAIR_JOBS=1 e2e/pair/pair.sh up')

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

let a: Instance
let b: Instance
let alice: SpecUser
let bob: SpecUser
let bobOnA = ''
let aliceOnB = ''
const serverId = crypto.randomUUID()
const channelId = crypto.randomUUID()

async function must<T extends { error: { message: string } | null }>(what: string, result: PromiseLike<T>): Promise<T> {
  const r = await result
  if (r.error) throw new Error(`${what}: ${r.error.message}`)
  return r
}

/** A picture in Alice's Drive on a.test; its /d/ link. */
async function drivePicture(name: string): Promise<{ id: string; link: string }> {
  const path = `u/${alice.id}/${name}`
  await must(`upload ${name}`, a.admin.storage.from('message_media').upload(path, PNG, { contentType: 'image/png', metadata: { name } }))
  const { data } = await must(`drive row ${name}`, a.admin.from('drive_files').select('id, link_token').eq('path', path).single())
  return { id: data!.id, link: `https://a.test/d/${data!.link_token}` }
}

async function post(link: string): Promise<string> {
  const { data } = await must('message', a.admin.from('messages').insert({
    channel_id: channelId, user_id: alice.id, content: [{ type: 'url', url: link }],
  }).select('id').single())
  return data!.id
}

/** The message on b.test's copy of #general whose content names `link` or carries a file. */
async function onB(messageId: string) {
  return eventually(async () => (await b.admin.from('messages')
    .select('id, content').eq('channel_id', channelId).eq('metadata->>ap_id', `https://a.test/messages/${messageId}`)
    .maybeSingle()).data, 60_000)
}

/** a.test's backend address of a capability URL under https://a.test/api/federation. */
function mediaOnA(url: string): string {
  const target = new URL(url)
  return `${a.backendUrl}${target.pathname.replace(/^\/api\/federation/, '')}${target.search}`
}

async function openGeneral(page: Page) {
  await page.goto(`/chat/${serverId}/${channelId}`)
  await dismissAnnouncements(page)
  await expect(page.locator('[data-testid="message-list"]')).toBeVisible({ timeout: 30_000 })
}

test.beforeAll(async () => {
  if (!pairJobs()) throw new Error('E2E_PAIR_JOBS=1 asks for a pair that runs federation jobs: run E2E_PAIR_JOBS=1 e2e/pair/pair.sh up')
  ;({ a, b } = pairInstances())
  alice = await createUserOn(a, 'dfa')
  bob = await createUserOn(b, 'dfb')
  bobOnA = await remoteProfileOn(a, b, bob)
  aliceOnB = await remoteProfileOn(b, a, alice)

  await must('server', a.admin.from('servers').insert({ id: serverId, name: `Drive ${alice.username}`, owner: alice.id, is_local_server: true, federation_enabled: true }))
  await must('channel', a.admin.from('channels').insert({ id: channelId, server_id: serverId, name: 'general', type: 0 }))
  await must('members', a.admin.from('user_servers').insert([
    { server_id: serverId, user_id: alice.id, status: 'accepted' },
    { server_id: serverId, user_id: bobOnA, status: 'accepted', member_instance: 'b.test' },
  ]))

  const group = `https://a.test/servers/${serverId}`
  await must('copy', b.admin.from('servers').insert({
    id: serverId, name: `Drive ${alice.username}`, owner: aliceOnB, is_local_server: false, federation_enabled: true,
    ap_id: group, federation_inbox_url: `${group}/inbox`, federation_domain: 'a.test', host_domain: 'a.test',
  }))
  await must('copy channel', b.admin.from('channels').insert({
    id: channelId, server_id: serverId, name: 'general', type: 0, is_remote: true, ap_id: `${group}/channels/${channelId}`,
  }))
  await must('copy member', b.admin.from('user_servers').insert({ server_id: serverId, user_id: bob.id, status: 'accepted', member_instance: 'b.test' }))
})

test.afterAll(async () => {
  test.setTimeout(120_000)
  if (!a || !b) return
  await a.admin.from('servers').delete().eq('id', serverId)
  await b.admin.from('servers').delete().eq('id', serverId)
  if (alice) {
    const { data: objects } = await a.admin.storage.from('message_media').list(`u/${alice.id}`)
    if (objects?.length) await a.admin.storage.from('message_media').remove(objects.map((o) => `u/${alice.id}/${o.name}`))
  }
  if (bobOnA) await a.admin.from('profiles').delete().eq('id', bobOnA)
  if (aliceOnB) await b.admin.from('profiles').delete().eq('id', aliceOnB)
  await deleteUser(a.admin, alice)
  await deleteUser(b.admin, bob)
})

test('a picture shared with #general reaches Bob on b.test as a picture', async ({ browser }) => {
  test.setTimeout(240_000)
  const picture = await drivePicture('harbor.png')
  await must('share', a.admin.from('drive_shares').insert({ file_id: picture.id, scope: 'channel', target_id: channelId }))
  const sent = await post(picture.link)

  const copy = await onB(sent)
  const part = (copy.content as any[]).find((p) => p?.type === 'file')
  expect((copy.content as any[]).filter((p) => p?.type === 'url')).toHaveLength(0)
  expect(part?.fileName).toBe('harbor.png')
  expect(String(part?.url)).toMatch(/^https:\/\/a\.test\/api\/federation\/media\/u\/.+\/harbor\.png\?to=b\.test&sig=/)

  const { context, page } = await openOn(browser, b, bob)
  try {
    await page.route('https://a.test/api/federation/media/**', async (route) => {
      const answer = await route.fetch({ url: mediaOnA(route.request().url()), maxRedirects: 0 })
      const location = answer.headers()['location']
      if (answer.status() !== 302 || !location) {
        await route.fulfill({ response: answer })
        return
      }
      // The pair's backends name storage by the stack's internal host; the browser reaches it at supabaseUrl.
      const stored = new URL(location)
      await route.fulfill({ response: await route.fetch({ url: `${a.supabaseUrl}${stored.pathname}${stored.search}` }) })
    })
    await openGeneral(page)
    const image = page.locator('[data-testid="message-list"] img[src*="a.test/api/federation/media/u/"]')
    await expect(image).toHaveCount(1, { timeout: 30_000 })
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), { timeout: 30_000 }).toBe(1)
  } finally {
    await context.close()
  }

  // Unshared, the URL the message carried stops answering.
  expect((await fetch(mediaOnA(part.url), { redirect: 'manual' })).status).toBe(302)
  await must('unshare', a.admin.from('drive_shares').delete().eq('file_id', picture.id))
  expect((await fetch(mediaOnA(part.url), { redirect: 'manual' })).status).toBe(403)
})

test('a picture shared with nobody reaches Bob as its link alone', async ({ browser }) => {
  test.setTimeout(240_000)
  const picture = await drivePicture('secret.png')
  const sent = await post(picture.link)

  const copy = await onB(sent)
  expect(copy.content).toEqual([{ type: 'url', url: picture.link }])

  const { context, page } = await openOn(browser, b, bob)
  try {
    await openGeneral(page)
    await expect(page.locator(`[data-testid="message-list"] a[href="${picture.link}"]`)).toHaveCount(1, { timeout: 30_000 })
    await expect(page.locator('[data-testid="message-list"] img[src*="secret.png"]')).toHaveCount(0)
  } finally {
    await context.close()
  }
})
