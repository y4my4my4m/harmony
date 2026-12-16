// Drive links: whose message carries a file, to whom, and the link it stands for
// (federation_drive_link_files, migration 20261213100001; activitypub/driveLinkFiles.ts,
// utils/inboundContent.ts).
//
//   - fx_bob posts in the peer's server, held here as a copy, a link to a public Drive file: the
//     Note the peer's Group receives carries the link alone while the Group does not say it takes
//     a Drive link's file as a link (harmony:driveLinks), as a host before 1.9.10 would refuse it
//     from an author without Attach Files there, and the file once the copy read that it does and
//     the peer's NodeInfo names Harmony 1.9.10 or later;
//   - fx_alice links one file shared with #general under four spellings: the Note the peer
//     receives carries it once, its driveUrl the https link on this instance;
//   - fx_alice links a file shared with the public server as its whole message: an unsigned
//     reader of the channel gets the link, a server share loading for no public reader;
//   - the peer's user sends a file part with driveUrl on its own host, another on a foreign host
//     and another over http: the first keeps it.
//
// The harness has no storage: Drive rows are written directly.

import crypto from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import { deliver } from './groupActor.ts'

const AS = 'https://www.w3.org/ns/activitystreams'
interface Captured {
  method: string
  url: string
  headers: Record<string, string>
  raw: Buffer
}

export interface DriveLinkAuthorsContext {
  db: SupabaseClient
  peer: {
    base: string; actorUrl: string; groupUrl: string; key: { privateKey: string }; captured: Captured[]
    extraGroupFields: Record<string, unknown>
  }
  localUrl: string
  instanceDomain: string
  backendRoot: string
  post: (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>
  get: (url: string, headers?: Record<string, string>) => Promise<{ status: number; body: string; json: any }>
  signedHeaders: (url: string, body: string, privateKey: string, keyId: string) => Record<string, string>
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: {
    alice: string; bob: string; remote: string; hostedServer: string; hostedChannel: string
    pubServer: string; pubGeneral: string; remoteRef: string; remoteChannel: string
  }
}

async function poll<T>(find: () => Promise<T | null | undefined>, ms = 5000): Promise<T | null | undefined> {
  const until = Date.now() + ms
  for (;;) {
    const got = await find()
    if (got || Date.now() > until) return got
    await new Promise((r) => setTimeout(r, 100))
  }
}

const same = (actual: unknown, expected: unknown) => JSON.stringify(actual) === JSON.stringify(expected)

export async function caseDriveLinkAuthors(ctx: DriveLinkAuthorsContext): Promise<void> {
  console.log('\nDrive link authors -> a file leaves to a host that takes it, once, with its link')
  const { db, peer, instanceDomain, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const { handleChannelMessageFederation } = await backend('listeners/ChannelMessageHandler.ts')
  const { ServerDiscoveryService } = await backend('services/ServerDiscoveryService.ts')
  const groupFieldsWere = peer.extraGroupFields
  const { forgetInstanceSoftware } = await backend('activitypub/instanceSoftware.ts')
  const peerInstance = new URL(peer.base).host
  const { data: peerRowWas } = await db.from('federated_instances').select('*').eq('domain', peerInstance).maybeSingle()

  const owner = crypto.randomUUID()
  const files = {
    open: { token: `rtauthor${crypto.randomBytes(9).toString('hex')}`, name: 'rt-author-open.png' },
    shared: { token: `rtspell${crypto.randomBytes(9).toString('hex')}`, name: 'rt-spellings.png' },
    server: { token: `rtserver${crypto.randomBytes(9).toString('hex')}`, name: 'rt-server.png' },
  }
  const made: { files: string[]; messages: string[] } = { files: [], messages: [] }
  const pathOf = (name: string) => `u/${owner}/${name}`
  const link = (token: string) => `https://${instanceDomain}/d/${token}`
  const fileParts = (object: any) => ((object?.['harmony:rawContent'] ?? []) as any[]).filter((p) => p?.type === 'file')
  const urlParts = (object: any) => ((object?.['harmony:rawContent'] ?? []) as any[]).filter((p) => p?.type === 'url')

  try {
    const ids_: Record<string, string> = {}
    for (const [key, f] of Object.entries(files)) {
      const { data, error } = await db.from('drive_files').insert({
        owner_id: ids.alice, bucket: 'message_media', path: pathOf(f.name), name: f.name,
        mime_type: 'image/png', size_bytes: 70, link_token: f.token,
      }).select('id').single()
      assert(!error && data, `fx_alice keeps ${f.name} in Drive`, error?.message)
      if (data) {
        made.files.push(data.id)
        ids_[key] = data.id
      }
    }
    const shares = await db.from('drive_shares').insert([
      { file_id: ids_.open, scope: 'link', token: files.open.token },
      { file_id: ids_.shared, scope: 'channel', target_id: ids.hostedChannel },
      { file_id: ids_.server, scope: 'server', target_id: ids.pubServer },
    ])
    assert(!shares.error, 'one public, one shared with #general, one with the public server', shares.error?.message)

    // fx_bob in the copy, before and after the copy reads harmony:driveLinks on the peer's Group.
    const syncGroup = async (fields: Record<string, unknown>) => {
      peer.extraGroupFields = { ...groupFieldsWere, ...fields }
      await ServerDiscoveryService.syncRemoteServer(ids.remoteRef, { asUserId: ids.bob })
      return (await db.from('servers').select('federation_metadata').eq('id', ids.remoteRef).maybeSingle()).data?.federation_metadata?.drive_links
    }
    const bobSends = async (content: unknown[]) => {
      const { data, error } = await db.from('messages').insert({
        channel_id: ids.remoteChannel, user_id: ids.bob, content,
      }).select('id').single()
      assert(!error && data, 'fx_bob posts in the copy', error?.message)
      if (!data) return null
      made.messages.push(data.id)
      const n = peer.captured.length
      await handleChannelMessageFederation({
        message_id: data.id, channel_id: ids.remoteChannel, server_id: ids.remoteRef, channel_name: 'peer-general', author_id: ids.bob,
      })
      const sent = await poll(async () => peer.captured.slice(n).map((c) => JSON.parse(c.raw.toString('utf-8')))
        .find((body) => body.type === 'Create' && String(body.object?.id ?? '').endsWith(data.id)))
      assert(sent, 'and it reaches the peer\'s Group')
      return sent?.object ?? null
    }
    eq(await syncGroup({}), false, 'the copy reads a Group that does not say it takes Drive links\' files')
    const plain = await bobSends([{ type: 'url', url: link(files.open.token) }])
    eq(fileParts(plain).length, 0, 'fx_bob\'s link to a public file carries nothing to that host')
    eq(same(urlParts(plain).map((p) => p.url), [link(files.open.token)]), true, 'and leaves as a link')
    eq(await syncGroup({ 'harmony:driveLinks': true }), true, 'the copy reads harmony:driveLinks on the Group')
    const at = new Date().toISOString()
    const runs = await db.from('federated_instances').upsert({
      domain: peerInstance, software: 'harmony', version: '1.9.10',
      metadata: { software_source: 'nodeinfo', nodeinfo_read_at: at, software_checked_at: at },
    }, { onConflict: 'domain' })
    assert(!runs.error, 'and the peer\'s NodeInfo names Harmony 1.9.10', runs.error?.message)
    forgetInstanceSoftware(peerInstance)
    const carried = await bobSends([{ type: 'url', url: link(files.open.token) }])
    eq(fileParts(carried).length, 1, 'then the link leaves as its file')
    eq(fileParts(carried)[0]?.driveUrl, link(files.open.token), 'naming its link')

    // One file under four spellings.
    const spellings = [
      link(files.shared.token), `${link(files.shared.token)}/`, `http://${instanceDomain}/d/${files.shared.token}`,
      `https://${instanceDomain}/drive/file/${ids_.shared}`,
    ]
    const { data: row, error: rowError } = await db.from('messages').insert({
      channel_id: ids.hostedChannel, user_id: ids.alice,
      content: [{ type: 'text', text: 'one file: ' }, ...spellings.map((url) => ({ type: 'url', url }))],
    }).select('id').single()
    assert(!rowError && row, 'fx_alice links one file four ways in #general', rowError?.message)
    let spelled: any = null
    if (row) {
      made.messages.push(row.id)
      const n = peer.captured.length
      await handleChannelMessageFederation({
        message_id: row.id, channel_id: ids.hostedChannel, server_id: ids.hostedServer, channel_name: 'general', author_id: ids.alice,
      })
      spelled = (await poll(async () => peer.captured.slice(n).map((c) => JSON.parse(c.raw.toString('utf-8')))
        .find((body) => body.type === 'Create' && body.object?.id === `https://${instanceDomain}/messages/${row.id}`)))?.object
    }
    eq(fileParts(spelled).length, 1, 'the peer receives the file once')
    eq((spelled?.attachment ?? []).filter((a: any) => a.type === 'Document').length, 1, 'attached once')
    eq(fileParts(spelled)[0]?.driveUrl, link(files.shared.token), 'its driveUrl the https link on this instance')

    // A server share and the public audience.
    const { data: pubRow, error: pubError } = await db.from('messages').insert({
      channel_id: ids.pubGeneral, user_id: ids.alice, content: [{ type: 'url', url: link(files.server.token) }],
    }).select('id').single()
    assert(!pubError && pubRow, 'fx_alice links a file shared with the public server', pubError?.message)
    if (pubRow) {
      made.messages.push(pubRow.id)
      const page = await ctx.get(`${ctx.localUrl}/servers/${ids.pubServer}/channels/${ids.pubGeneral}/messages?page=1`,
        { Accept: 'application/activity+json' })
      const item = (page.json?.orderedItems ?? []).find((o: any) => (o?.object?.id ?? o?.id) === `https://${instanceDomain}/messages/${pubRow.id}`)
      const object = item?.object ?? item
      assert(object, 'an unsigned reader reads the message', page.status)
      eq(fileParts(object).length, 0, 'with no file: a server share loads for no public reader')
      eq(same(urlParts(object).map((p) => p.url), [link(files.server.token)]), true, 'its link stays')
    }

    // driveUrl arriving.
    const peerHost = new URL(peer.base).hostname
    const token = `peer${crypto.randomBytes(10).toString('hex')}`
    const noteId = `${peer.base}/messages/${crypto.randomUUID()}`
    const part = (driveUrl: string, name: string) => ({ type: 'file', url: `${peer.base}/files/${name}`, fileType: 'image', fileName: name, driveUrl })
    const body = JSON.stringify({
      '@context': AS, id: `${peer.actorUrl}/activities/${crypto.randomUUID()}`, type: 'Create', actor: peer.actorUrl,
      object: {
        type: 'Note', id: noteId, attributedTo: peer.actorUrl, content: '<p>files</p>',
        context: `https://${instanceDomain}/servers/${ids.hostedServer}/channels/${ids.hostedChannel}`,
        'harmony:serverId': ids.hostedServer,
        'harmony:rawContent': [
          { type: 'text', text: 'files' },
          part(`https://${peerHost}/d/${token}`, 'own.png'),
          part(`https://elsewhere.example/d/${token}`, 'foreign.png'),
          part(`http://${peerHost}/d/${token}`, 'plain.png'),
        ],
      },
    })
    eq(await deliver(ctx.post, ctx.signedHeaders, `${ctx.localUrl}/servers/${ids.hostedServer}/inbox`, body,
      peer.key.privateKey, `${peer.actorUrl}#main-key`), 202, 'the peer\'s message with three Drive file parts is taken (202)')
    const stored = await poll(async () => (await db.from('messages').select('id, content').eq('metadata->>ap_id', noteId).maybeSingle()).data)
    if (stored) made.messages.push(stored.id)
    const kept = ((stored?.content ?? []) as any[]).filter((p) => p?.type === 'file').map((p) => [p.fileName, p.driveUrl ?? null])
    eq(same(kept, [['own.png', `https://${peerHost}/d/${token}`], ['foreign.png', null], ['plain.png', null]]), true,
      'only the https link on the sender\'s own host stays')
  } finally {
    peer.extraGroupFields = groupFieldsWere
    if (peerRowWas) await db.from('federated_instances').upsert(peerRowWas, { onConflict: 'domain' })
    else await db.from('federated_instances').delete().eq('domain', peerInstance)
    forgetInstanceSoftware(peerInstance)
    await ServerDiscoveryService.syncRemoteServer(ids.remoteRef, { asUserId: ids.bob }).catch(() => undefined)
    if (made.messages.length) await db.from('messages').delete().in('id', made.messages)
    if (made.files.length) await db.from('drive_files').delete().in('id', made.files)
  }
}
