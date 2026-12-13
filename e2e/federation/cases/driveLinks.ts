// Drive links over federation (20261213100001, activitypub/driveLinkFiles.ts).
//
// Hosted here (the private server, the peer's user an accepted member), alice links Drive files
// in #general:
//   - a file shared with #general: the Note the peer receives carries it in place of the link,
//     in harmony:rawContent and as an attachment, under a capability URL naming the peer; the
//     peer's instance is admitted to it until the share goes;
//   - a file shared with nobody: the Note carries the link alone, and nobody is admitted;
//   - a public file linked among text: the link keeps its text and the file follows; any
//     instance is admitted.
//
// The harness has no storage: Drive rows are written directly, and the capability URL is checked
// against federation_media_access, which the media route asks.

import crypto from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SystemEventsContext } from './systemEvents.ts'

async function poll<T>(find: () => Promise<T | null | undefined>, ms = 5000): Promise<T | null | undefined> {
  const until = Date.now() + ms
  for (;;) {
    const got = await find()
    if (got || Date.now() > until) return got
    await new Promise((r) => setTimeout(r, 100))
  }
}

export async function caseDriveLinks(ctx: SystemEventsContext): Promise<void> {
  console.log('\nDrive links -> the files a room reads leave with the message')
  const { db, peer, instanceDomain, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const { handleChannelMessageFederation } = await backend('listeners/ChannelMessageHandler.ts')

  const owner = crypto.randomUUID()
  const files = {
    shared: { token: `rtshared${crypto.randomBytes(9).toString('hex')}`, name: 'rt-shared.png' },
    secret: { token: `rtsecret${crypto.randomBytes(9).toString('hex')}`, name: 'rt-secret.png' },
    open: { token: `rtpublic${crypto.randomBytes(9).toString('hex')}`, name: 'rt-public.png' },
  }
  const made: { files: string[]; messages: string[] } = { files: [], messages: [] }
  const pathOf = (name: string) => `u/${owner}/${name}`

  try {
    for (const f of Object.values(files)) {
      const { data, error } = await db.from('drive_files').insert({
        owner_id: ids.alice, bucket: 'message_media', path: pathOf(f.name), name: f.name,
        mime_type: 'image/png', size_bytes: 70, link_token: f.token,
      }).select('id').single()
      assert(!error && data, `alice keeps ${f.name} in Drive`, error?.message)
      if (data) made.files.push(data.id)
    }
    const [sharedId, , openId] = made.files
    const shares = await db.from('drive_shares').insert([
      { file_id: sharedId, scope: 'channel', target_id: ids.hostedChannel },
      { file_id: openId, scope: 'link', token: files.open.token },
    ])
    assert(!shares.error, 'shares one with #general and gives one a public link', shares.error?.message)

    const { data: channel } = await db.from('channels').select('name').eq('id', ids.hostedChannel).single()
    const send = async (content: unknown[]) => {
      const { data, error } = await db.from('messages').insert({
        channel_id: ids.hostedChannel, user_id: ids.alice, content,
      }).select('id').single()
      assert(!error && data, 'alice posts in #general', error?.message)
      if (!data) return null
      made.messages.push(data.id)
      const n = peer.captured.length
      await handleChannelMessageFederation({
        message_id: data.id, channel_id: ids.hostedChannel, server_id: ids.hostedServer,
        channel_name: channel?.name ?? 'general', author_id: ids.alice,
      })
      const objectId = `https://${instanceDomain}/messages/${data.id}`
      const delivered = await poll(async () => peer.captured.slice(n).find((c) => {
        const body = JSON.parse(c.raw.toString('utf-8'))
        return body.type === 'Create' && body.object?.id === objectId
      }))
      assert(delivered, 'the message reaches the peer\'s instance')
      return delivered ? JSON.parse(delivered.raw.toString('utf-8')).object : null
    }
    const link = (token: string) => `https://${instanceDomain}/d/${token}`
    // Stored content comes back from jsonb with its keys reordered.
    const parts = (content: unknown) => (Array.isArray(content) ? content : []).map((p: any) => [p?.type, p?.url ?? p?.text])
    const access = async (p: string, domain: string) =>
      (await db.rpc('federation_media_access', { p_name: p, p_domain: domain })).data === true

    // A file shared with #general.
    const shared = await send([{ type: 'url', url: link(files.shared.token) }])
    const raw = shared?.['harmony:rawContent'] ?? []
    eq(raw.length, 1, 'the link that was the whole message gives way to one part')
    eq(raw[0]?.type, 'file', 'its file')
    eq(raw[0]?.fileName, files.shared.name, 'named as in Drive')
    eq(raw[0]?.path, undefined, 'naming no object of this instance')
    const url = new URL(String(raw[0]?.url ?? 'http://invalid/'))
    const audience = url.searchParams.get('to') ?? ''
    assert(url.pathname.endsWith(`/media/${pathOf(files.shared.name)}`) && audience !== '' && url.searchParams.get('sig'),
      'under a capability URL', raw[0]?.url)
    const document = (shared?.attachment ?? []).find((a: any) => a.type === 'Document')
    eq(document?.url, raw[0]?.url, 'and as an attachment for other software')
    assert(String(shared?.content ?? '').includes(link(files.shared.token)), 'whose HTML keeps the link', shared?.content)
    eq(await access(pathOf(files.shared.name), audience), true, 'the peer\'s instance is admitted to the file')
    eq(await access(pathOf(files.shared.name), 'stranger.example'), false, 'another instance is not')
    await db.from('drive_shares').delete().eq('file_id', sharedId)
    eq(await access(pathOf(files.shared.name), audience), false, 'unshared, the peer\'s instance is no longer admitted')

    // A file shared with nobody.
    const secret = await send([{ type: 'url', url: link(files.secret.token) }])
    eq(JSON.stringify(parts(secret?.['harmony:rawContent'])), JSON.stringify([['url', link(files.secret.token)]]),
      'an unshared file\'s link leaves as a link')
    eq((secret?.attachment ?? []).filter((a: any) => a.type === 'Document').length, 0, 'with nothing attached')
    eq(await access(pathOf(files.secret.name), audience), false, 'and no instance is admitted to it')

    // A public file linked among text.
    const open = await send([{ type: 'text', text: 'see ' }, { type: 'url', url: link(files.open.token) }])
    const openRaw = open?.['harmony:rawContent'] ?? []
    eq(JSON.stringify(parts(openRaw.slice(0, 2))), JSON.stringify([['text', 'see '], ['url', link(files.open.token)]]),
      'a link among text keeps its text')
    eq(openRaw[2]?.fileName, files.open.name, 'and its file follows')
    eq(await access(pathOf(files.open.name), 'stranger.example'), true, 'a public file admits any instance')
  } finally {
    if (made.messages.length) await db.from('messages').delete().in('id', made.messages)
    if (made.files.length) await db.from('drive_files').delete().in('id', made.files)
  }
}
