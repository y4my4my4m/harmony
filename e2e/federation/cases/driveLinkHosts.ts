// Drive links on the host and by file id (activitypub/channelWriteAuthz.ts federatedUploadUrls,
// driveLinkFiles.ts; federation_drive_link_files, migration 20261213100001).
//
// Hosted here (the private server, the peer's user a member denied Attach Files in #general):
//   - the peer's user's Note carrying the file of a Drive link of the peer (a /media/u/ capability
//     URL, driveUrl on the peer's host) is stored: a Drive link is a link, as on the sender's
//     instance; the same file without driveUrl, and a room upload calling itself a Drive link,
//     are uploads and refused;
//   - fx_alice links a file open to anyone with its link: by /drive/file/<id> the Note the peer
//     receives carries no file, the id alone opening it to no one here; by /d/<token> it does.
//
// The harness has no storage: Drive rows are written directly.

import crypto from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import { deliver } from './groupActor.ts'

const AS = 'https://www.w3.org/ns/activitystreams'
// ATTACH_FILES is bit 17 of permission_bit_names().
const ATTACH_FILES = 2 ** 17

interface Captured {
  method: string
  url: string
  headers: Record<string, string>
  raw: Buffer
}

export interface DriveLinkHostsContext {
  db: SupabaseClient
  peer: { base: string; actorUrl: string; key: { privateKey: string }; captured: Captured[] }
  localUrl: string
  instanceDomain: string
  backendRoot: string
  post: (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>
  signedHeaders: (url: string, body: string, privateKey: string, keyId: string) => Record<string, string>
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { alice: string; remote: string; hostedServer: string; hostedChannel: string }
}

async function poll<T>(find: () => Promise<T | null | undefined>, ms = 5000): Promise<T | null | undefined> {
  const until = Date.now() + ms
  for (;;) {
    const got = await find()
    if (got || Date.now() > until) return got
    await new Promise((r) => setTimeout(r, 100))
  }
}

export async function caseDriveLinkHosts(ctx: DriveLinkHostsContext): Promise<void> {
  console.log('\nDrive link hosts -> a Drive link\'s file is a link on the host; a file id opens no public file')
  const { db, peer, instanceDomain, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const { handleChannelMessageFederation } = await backend('listeners/ChannelMessageHandler.ts')
  const peerHostname = new URL(peer.base).hostname
  const made: { messages: string[]; files: string[]; override: string | null } = { messages: [], files: [], override: null }

  try {
    // The peer's user, denied Attach Files in #general.
    const { data: override, error: overrideError } = await db.from('channel_permission_overrides').insert({
      channel_id: ids.hostedChannel, target_type: 'user', user_id: ids.remote, allow_permissions: 0, deny_permissions: ATTACH_FILES,
    }).select('id').single()
    assert(!overrideError && override, 'the peer\'s user is denied Attach Files in #general', overrideError?.message)
    made.override = override?.id ?? null

    // The server inbox answers once the Note is processed; a stored one is read back at once.
    const send = async (part: Record<string, unknown>) => {
      const noteId = `${peer.base}/messages/${crypto.randomUUID()}`
      const body = JSON.stringify({
        '@context': AS, id: `${peer.actorUrl}/activities/${crypto.randomUUID()}`, type: 'Create', actor: peer.actorUrl,
        object: {
          type: 'Note', id: noteId, attributedTo: peer.actorUrl, content: '<p>a file</p>',
          context: `https://${instanceDomain}/servers/${ids.hostedServer}/channels/${ids.hostedChannel}`,
          'harmony:serverId': ids.hostedServer,
          'harmony:rawContent': [{ type: 'text', text: 'a file' }, { type: 'file', fileType: 'image', fileName: 'notes.png', ...part }],
        },
      })
      const status = await deliver(ctx.post, ctx.signedHeaders, `${ctx.localUrl}/servers/${ids.hostedServer}/inbox`, body,
        peer.key.privateKey, `${peer.actorUrl}#main-key`)
      const stored = status === 202
        ? (await db.from('messages').select('id').eq('metadata->>ap_id', noteId).maybeSingle()).data
        : null
      if (stored) made.messages.push(stored.id)
      return { status, stored: !!stored }
    }
    const media = (prefix: string) =>
      `${peer.base}/api/federation/media/${prefix}/${crypto.randomUUID()}/notes.png?to=${instanceDomain}&sig=rt`
    const driveUrl = `https://${peerHostname}/d/${crypto.randomBytes(12).toString('base64url')}`
    const owner = crypto.randomUUID()

    const linked = await send({ url: media(`u/${owner}`), driveUrl })
    eq(linked.status, 202, 'the peer\'s Note with its Drive link\'s file is taken (202)')
    eq(linked.stored, true, 'and stored without Attach Files: a Drive link is a link')
    const upload = await send({ url: media(`u/${owner}`) })
    eq([upload.status, upload.stored].join(' '), '202 false', 'the same file without its link is an upload, refused without Attach Files')
    const roomUpload = await send({ url: media(`c/${ids.hostedChannel}`), driveUrl })
    eq([roomUpload.status, roomUpload.stored].join(' '), '202 false', 'and so is a room upload that names a Drive link')

    // fx_alice links a file open to anyone with its link, by id and by token.
    const token = `rtid${crypto.randomBytes(9).toString('hex')}`
    const name = 'rt-by-id.png'
    const { data: file, error: fileError } = await db.from('drive_files').insert({
      owner_id: ids.alice, bucket: 'message_media', path: `u/${crypto.randomUUID()}/${name}`, name,
      mime_type: 'image/png', size_bytes: 70, link_token: token,
    }).select('id').single()
    assert(!fileError && file, 'fx_alice keeps a file in Drive', fileError?.message)
    if (!file) return
    made.files.push(file.id)
    const share = await db.from('drive_shares').insert({ file_id: file.id, scope: 'link', token })
    assert(!share.error, 'open to anyone with its link', share.error?.message)

    const aliceLinks = async (url: string) => {
      const { data: row, error } = await db.from('messages').insert({
        channel_id: ids.hostedChannel, user_id: ids.alice, content: [{ type: 'url', url }],
      }).select('id').single()
      assert(!error && row, 'fx_alice posts the link in #general', error?.message)
      if (!row) return null
      made.messages.push(row.id)
      const n = peer.captured.length
      await handleChannelMessageFederation({
        message_id: row.id, channel_id: ids.hostedChannel, server_id: ids.hostedServer, channel_name: 'general', author_id: ids.alice,
      })
      return (await poll(async () => peer.captured.slice(n).map((c) => JSON.parse(c.raw.toString('utf-8')))
        .find((b) => b.type === 'Create' && b.object?.id === `https://${instanceDomain}/messages/${row.id}`)))?.object ?? null
    }
    const files = (object: any) => ((object?.['harmony:rawContent'] ?? []) as any[]).filter((p) => p?.type === 'file').length

    const byId = await aliceLinks(`https://${instanceDomain}/drive/file/${file.id}`)
    assert(byId, 'the peer receives the message linking the file by id')
    eq(files(byId), 0, 'which carries no file: its id opens it to no one here')
    const byToken = await aliceLinks(`https://${instanceDomain}/d/${token}`)
    assert(byToken, 'the peer receives the message linking it by token')
    eq(files(byToken), 1, 'which carries the file')
  } finally {
    if (made.override) await db.from('channel_permission_overrides').delete().eq('id', made.override)
    if (made.messages.length) await db.from('messages').delete().in('id', made.messages)
    if (made.files.length) await db.from('drive_files').delete().in('id', made.files)
  }
}
