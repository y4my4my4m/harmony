// A Drive link in a DM to another instance (listeners/DatabaseListener.ts handleNewDM): the file
// is attached only for a Harmony recipient, which loads it from this instance each time. Other
// software stores a copy of an attachment, which outlives the share: it gets the link alone.
//
// fx_alice DMs the peer's user a public Drive link three times, the peer's instance named in
// federated_instances as Mastodon, as Harmony, and as nothing (the peer serves no NodeInfo).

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

export interface DmDriveLinksContext {
  db: SupabaseClient
  peer: { base: string; captured: Captured[] }
  instanceDomain: string
  backendRoot: string
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { alice: string; conversation: string }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function caseDmDriveLinks(ctx: DmDriveLinksContext): Promise<void> {
  console.log('\nDM Drive links -> a Harmony recipient gets the file, other software the link')
  const { db, peer, instanceDomain, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const { handleNewDM } = await backend('listeners/DatabaseListener.ts')
  const { forgetInstanceSoftware } = await backend('activitypub/instanceSoftware.ts')
  const peerHost = new URL(peer.base).host
  const { data: before } = await db.from('federated_instances').select('*').eq('domain', peerHost).maybeSingle()
  const token = `rtdm${crypto.randomBytes(10).toString('hex')}`
  const name = 'rt-dm.png'
  const filePath = `u/${ids.alice}/${name}`
  const link = `https://${instanceDomain}/d/${token}`
  const made: { files: string[]; messages: string[] } = { files: [], messages: [] }

  const peerRuns = async (software: string | null) => {
    if (software) {
      const at = new Date().toISOString()
      const { error } = await db.from('federated_instances').upsert({
        domain: peerHost, software, version: software === 'harmony' ? '1.9.10' : '4.5.0',
        metadata: { software_source: 'nodeinfo', nodeinfo_read_at: at, software_checked_at: at },
      }, { onConflict: 'domain' })
      assert(!error, `the peer's NodeInfo names ${software}`, error?.message)
    } else {
      await db.from('federated_instances').delete().eq('domain', peerHost)
    }
    forgetInstanceSoftware(peerHost)
  }
  const send = async () => {
    const { data, error } = await db.from('messages').insert({
      conversation_id: ids.conversation, user_id: ids.alice, content: [{ type: 'text', text: 'look ' }, { type: 'url', url: link }],
    }).select('*').single()
    assert(!error && data, 'fx_alice DMs the peer\'s user a Drive link', error?.message)
    if (!data) return null
    made.messages.push(data.id)
    const n = peer.captured.length
    await handleNewDM(data)
    const objectId = `https://${instanceDomain}/messages/${data.id}`
    for (let i = 0; i < 50; i++) {
      const found = peer.captured.slice(n).map((c) => JSON.parse(c.raw.toString('utf-8')))
        .find((body) => body.type === 'Create' && body.object?.id === objectId)
      if (found) return found.object
      await sleep(100)
    }
    assert(false, 'the DM reaches the peer')
    return null
  }
  const driveDocuments = (note: any) => (note?.attachment ?? [])
    .filter((a: any) => a?.type === 'Document' && String(a.url ?? '').includes(`/media/${filePath}`))

  try {
    const { data: file, error } = await db.from('drive_files').insert({
      owner_id: ids.alice, bucket: 'message_media', path: filePath, name, mime_type: 'image/png', size_bytes: 70, link_token: token,
    }).select('id').single()
    assert(!error && file, 'fx_alice keeps a file in Drive', error?.message)
    if (file) made.files.push(file.id)
    const share = await db.from('drive_shares').insert({ file_id: file?.id, scope: 'link', token })
    assert(!share.error, 'with a public link', share.error?.message)

    await peerRuns('mastodon')
    const toMastodon = await send()
    eq(driveDocuments(toMastodon).length, 0, 'to Mastodon the file is not attached')
    assert(String(toMastodon?.content ?? '').includes(link), 'and the link leaves in the text', toMastodon?.content)

    await peerRuns('harmony')
    const toHarmony = await send()
    const documents = driveDocuments(toHarmony)
    eq(documents.length, 1, 'to Harmony the file is attached')
    eq(new URL(String(documents[0]?.url ?? 'http://invalid/')).searchParams.get('to'), peerHost.toLowerCase(),
      'under a capability URL naming the peer')
    assert(String(toHarmony?.content ?? '').includes(link), 'beside the link in the text', toHarmony?.content)

    await peerRuns(null)
    const toUnknown = await send()
    eq(driveDocuments(toUnknown).length, 0, 'to software not known the file is not attached')
    assert(String(toUnknown?.content ?? '').includes(link), 'and the link leaves in the text', toUnknown?.content)
  } finally {
    if (before) await db.from('federated_instances').upsert(before, { onConflict: 'domain' })
    else await db.from('federated_instances').delete().eq('domain', peerHost)
    forgetInstanceSoftware(peerHost)
    if (made.messages.length) await db.from('messages').delete().in('id', made.messages)
    if (made.files.length) await db.from('drive_shares').delete().in('file_id', made.files)
    if (made.files.length) await db.from('drive_files').delete().in('id', made.files)
  }
}
