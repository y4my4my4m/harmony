// A Drive link's file to a server hosted elsewhere follows its host's NodeInfo at most an hour
// old (activitypub/driveLinkFiles.ts hostTakesDriveFiles, instanceSoftware.ts harmonyHostsSince).
//
// fx_bob links a public Drive file in the peer's server, held here as a copy whose Group says it
// takes a Drive link's file as a link (harmony:driveLinks). The peer serves no NodeInfo.
//   - the peer's row names Harmony 1.9.10, read half an hour ago: the Note carries the file;
//   - read two hours ago: NodeInfo is read again, unanswered, and the peer counts as older (a
//     rollback): the Note carries the link alone.

import crypto from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'

interface Captured {
  method: string
  url: string
  headers: Record<string, string>
  raw: Buffer
}

export interface DriveLinkRollbackContext {
  db: SupabaseClient
  peer: { base: string; captured: Captured[]; extraGroupFields: Record<string, unknown> }
  instanceDomain: string
  backendRoot: string
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { alice: string; bob: string; remoteRef: string; remoteChannel: string }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const same = (actual: unknown, expected: unknown) => JSON.stringify(actual) === JSON.stringify(expected)

export async function caseDriveLinkRollback(ctx: DriveLinkRollbackContext): Promise<void> {
  console.log('\nDrive link rollback -> a copy\'s host that left 1.9.10 gets the link alone within the hour')
  const { db, peer, instanceDomain, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const { handleChannelMessageFederation } = await backend('listeners/ChannelMessageHandler.ts')
  const { ServerDiscoveryService } = await backend('services/ServerDiscoveryService.ts')
  const { forgetInstanceSoftware } = await backend('activitypub/instanceSoftware.ts')
  const groupFieldsWere = peer.extraGroupFields
  const peerHost = new URL(peer.base).host
  const { data: before } = await db.from('federated_instances').select('*').eq('domain', peerHost).maybeSingle()
  const token = `rtroll${crypto.randomBytes(10).toString('hex')}`
  const name = 'rt-rollback.png'
  const link = `https://${instanceDomain}/d/${token}`
  const made: { files: string[]; messages: string[] } = { files: [], messages: [] }

  const peerRead = async (hoursAgo: number) => {
    const at = new Date(Date.now() - hoursAgo * 3600_000).toISOString()
    const { error } = await db.from('federated_instances').upsert({
      domain: peerHost, software: 'harmony', version: '1.9.10',
      metadata: { software_source: 'nodeinfo', nodeinfo_read_at: at, software_checked_at: at },
    }, { onConflict: 'domain' })
    assert(!error, `the peer's NodeInfo named Harmony 1.9.10 ${hoursAgo} h ago`, error?.message)
    forgetInstanceSoftware(peerHost)
  }
  const bobSends = async () => {
    const { data, error } = await db.from('messages').insert({
      channel_id: ids.remoteChannel, user_id: ids.bob, content: [{ type: 'url', url: link }],
    }).select('id').single()
    assert(!error && data, 'fx_bob links the file in the copy', error?.message)
    if (!data) return null
    made.messages.push(data.id)
    const n = peer.captured.length
    await handleChannelMessageFederation({
      message_id: data.id, channel_id: ids.remoteChannel, server_id: ids.remoteRef, channel_name: 'peer-general', author_id: ids.bob,
    })
    for (let i = 0; i < 50; i++) {
      const found = peer.captured.slice(n).map((c) => JSON.parse(c.raw.toString('utf-8')))
        .find((body) => body.type === 'Create' && String(body.object?.id ?? '').endsWith(data.id))
      if (found) return found.object
      await sleep(100)
    }
    assert(false, 'the message reaches the peer\'s Group')
    return null
  }
  const parts = (object: any, type: string) => ((object?.['harmony:rawContent'] ?? []) as any[]).filter((p) => p?.type === type)

  try {
    const { data: file, error } = await db.from('drive_files').insert({
      owner_id: ids.bob, bucket: 'message_media', path: `u/${crypto.randomUUID()}/${name}`, name,
      mime_type: 'image/png', size_bytes: 70, link_token: token,
    }).select('id').single()
    assert(!error && file, 'fx_bob keeps a file in Drive', error?.message)
    if (file) made.files.push(file.id)
    const share = await db.from('drive_shares').insert({ file_id: file?.id, scope: 'link', token })
    assert(!share.error, 'with a public link', share.error?.message)
    peer.extraGroupFields = { ...groupFieldsWere, 'harmony:driveLinks': true }
    await ServerDiscoveryService.syncRemoteServer(ids.remoteRef, { asUserId: ids.bob })
    const { data: copy } = await db.from('servers').select('federation_metadata').eq('id', ids.remoteRef).maybeSingle()
    eq(copy?.federation_metadata?.drive_links, true, 'the copy reads harmony:driveLinks on the peer\'s Group')

    await peerRead(0.5)
    const current = await bobSends()
    eq(parts(current, 'file').length, 1, 'with the peer\'s NodeInfo read half an hour ago naming 1.9.10, the link leaves as its file')

    await peerRead(2)
    const rolledBack = await bobSends()
    const { data: row } = await db.from('federated_instances').select('metadata').eq('domain', peerHost).maybeSingle()
    assert(Date.parse(row?.metadata?.software_checked_at) > Date.now() - 60_000, 'read two hours ago, NodeInfo is read again', row?.metadata)
    eq(parts(rolledBack, 'file').length, 0, 'unanswered, the peer counts as older: no file')
    eq(same(parts(rolledBack, 'url').map((p) => p.url), [link]), true, 'the link leaves as a link')
  } finally {
    peer.extraGroupFields = groupFieldsWere
    await ServerDiscoveryService.syncRemoteServer(ids.remoteRef, { asUserId: ids.bob }).catch(() => undefined)
    if (before) await db.from('federated_instances').upsert(before, { onConflict: 'domain' })
    else await db.from('federated_instances').delete().eq('domain', peerHost)
    forgetInstanceSoftware(peerHost)
    if (made.messages.length) await db.from('messages').delete().in('id', made.messages)
    if (made.files.length) await db.from('drive_shares').delete().in('file_id', made.files)
    if (made.files.length) await db.from('drive_files').delete().in('id', made.files)
  }
}
