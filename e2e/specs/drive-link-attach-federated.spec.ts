// Journey: a Drive link from a member who may not attach files (e2e/pair). Alice's server on a.test
// has #general; Bob on b.test is a member, denied Attach Files there on both instances.
//   - Bob posts a link to a picture in his own Drive, open to anyone with the link, from b.test:
//     a.test takes the picture, as a Drive link needs no Attach Files on either instance. a.test
//     advertises harmony:driveLinks, so b.test sends the file part with its driveUrl, and a.test
//     counts a /media/u/ part carrying the sender's Drive link as a link, not an upload.
//
// Runs when e2e/pair/pair.sh is up with E2E_PAIR_JOBS=1, as drive-federated.spec.ts.

import { test, expect } from '@playwright/test'
import { composer, deleteUser, dismissAnnouncements, type SpecUser } from './harness'
import { createUserOn, eventually, openOn, pairInstances, pairJobs, remoteProfileOn, routeMediaOf, type Instance } from './pair'

test.use({ serviceWorkers: 'block' })
test.describe.configure({ mode: 'serial' })
const required = process.env.E2E_PAIR_JOBS === '1'
test.skip(!required && !pairJobs(), 'the pair is down or runs no jobs: run E2E_PAIR_JOBS=1 e2e/pair/pair.sh up')

// Bit 17 of permission_bit_names().
const ATTACH_FILES = 2 ** 17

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

test.beforeAll(async () => {
  if (!pairJobs()) throw new Error('E2E_PAIR_JOBS=1 asks for a pair that runs federation jobs: run E2E_PAIR_JOBS=1 e2e/pair/pair.sh up')
  ;({ a, b } = pairInstances())
  alice = await createUserOn(a, 'daa')
  bob = await createUserOn(b, 'dab')
  bobOnA = await remoteProfileOn(a, b, bob)
  aliceOnB = await remoteProfileOn(b, a, alice)

  await must('server', a.admin.from('servers').insert({ id: serverId, name: `Attach ${alice.username}`, owner: alice.id, is_local_server: true, federation_enabled: true }))
  await must('channel', a.admin.from('channels').insert({ id: channelId, server_id: serverId, name: 'general', type: 0 }))
  await must('members', a.admin.from('user_servers').insert([
    { server_id: serverId, user_id: alice.id, status: 'accepted' },
    { server_id: serverId, user_id: bobOnA, status: 'accepted', member_instance: 'b.test' },
  ]))
  await must('no attach on a.test', a.admin.from('channel_permission_overrides').insert({
    channel_id: channelId, target_type: 'user', user_id: bobOnA, allow_permissions: 0, deny_permissions: ATTACH_FILES,
  }))

  const group = `https://a.test/servers/${serverId}`
  await must('copy', b.admin.from('servers').insert({
    id: serverId, name: `Attach ${alice.username}`, owner: aliceOnB, is_local_server: false, federation_enabled: true,
    ap_id: group, federation_inbox_url: `${group}/inbox`, federation_domain: 'a.test', host_domain: 'a.test',
  }))
  await must('copy channel', b.admin.from('channels').insert({
    id: channelId, server_id: serverId, name: 'general', type: 0, is_remote: true, ap_id: `${group}/channels/${channelId}`,
  }))
  await must('copy member', b.admin.from('user_servers').insert({ server_id: serverId, user_id: bob.id, status: 'accepted', member_instance: 'b.test' }))
  await must('no attach on the copy', b.admin.from('channel_permission_overrides').insert({
    channel_id: channelId, target_type: 'user', user_id: bob.id, allow_permissions: 0, deny_permissions: ATTACH_FILES,
  }))
})

test.afterAll(async () => {
  test.setTimeout(120_000)
  if (!a || !b) return
  await a.admin.from('servers').delete().eq('id', serverId)
  await b.admin.from('servers').delete().eq('id', serverId)
  if (bob) {
    const { data: objects } = await b.admin.storage.from('message_media').list(`u/${bob.id}`)
    if (objects?.length) await b.admin.storage.from('message_media').remove(objects.map((o) => `u/${bob.id}/${o.name}`))
  }
  if (bobOnA) await a.admin.from('profiles').delete().eq('id', bobOnA)
  if (aliceOnB) await b.admin.from('profiles').delete().eq('id', aliceOnB)
  await deleteUser(a.admin, alice)
  await deleteUser(b.admin, bob)
})

test('Bob\'s link to a public picture reaches a.test as the picture when he may not attach files', async ({ browser }) => {
  test.setTimeout(240_000)
  const path = `u/${bob.id}/lighthouse.png`
  await must('upload', b.admin.storage.from('message_media').upload(path, PNG, { contentType: 'image/png', metadata: { name: 'lighthouse.png' } }))
  const { data: file } = await must('drive row', b.admin.from('drive_files').select('id, link_token').eq('path', path).single())
  await must('public link', b.admin.from('drive_shares').insert({ file_id: file!.id, scope: 'link', token: file!.link_token }))
  const link = `https://b.test/d/${file!.link_token}`

  const fromB = await openOn(browser, b, bob)
  try {
    await fromB.page.goto(`/chat/${serverId}/${channelId}`)
    await dismissAnnouncements(fromB.page)
    await expect(fromB.page.locator('[data-testid="message-list"]')).toBeVisible({ timeout: 30_000 })
    // The copy reads harmony:driveLinks from its Group as it is opened; before, b.test sends the link alone.
    await eventually(async () => {
      const { data } = await b.admin.from('servers').select('federation_metadata').eq('id', serverId).single()
      return (data?.federation_metadata as { drive_links?: boolean } | null)?.drive_links === true
    }, 30_000)
    await composer(fromB.page).click()
    await composer(fromB.page).pressSequentially(link, { delay: 5 })
    await fromB.page.keyboard.press('Enter')
  } finally {
    await fromB.context.close()
  }
  const sent = await eventually(async () => (await b.admin.from('messages').select('id')
    .eq('channel_id', channelId).eq('user_id', bob.id).maybeSingle()).data, 30_000)

  const onA = await eventually(async () => (await a.admin.from('messages').select('id, content')
    .eq('channel_id', channelId).eq('metadata->>ap_id', `https://b.test/messages/${sent.id}`).maybeSingle()).data, 60_000)
  const parts = onA.content as Array<{ type?: string; url?: string; driveUrl?: string }>
  const files = parts.filter((p) => p?.type === 'file')
  expect(files.map((p) => p.driveUrl)).toEqual([link])
  expect(files[0].url).toContain('https://b.test/api/federation/media/u/')

  const atA = await openOn(browser, a, alice)
  try {
    await routeMediaOf(atA.page, b)
    await atA.page.goto(`/chat/${serverId}/${channelId}`)
    await dismissAnnouncements(atA.page)
    const image = atA.page.locator('[data-testid="message-list"] img[src*="b.test/api/federation/media/u/"]')
    await expect(image).toHaveCount(1, { timeout: 30_000 })
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), { timeout: 30_000 }).toBe(1)
  } finally {
    await atA.context.close()
  }
})
