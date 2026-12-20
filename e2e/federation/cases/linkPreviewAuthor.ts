// The author on a fediverse post card (federation-backend LinkPreviewService.ts
// buildFediverseEmbed): an object names an author for its own host's accounts only.
//
// fx_alice links two Notes the peer serves in a channel message, previewed as the message job
// previews it. The peer answers its NodeInfo 404: that read does not stop the AP reads of its host
// name (LinkPreviewService apFailedDomains), so the second card is read as the first.
//   - one whose attributedTo is the peer's user: the card names that user;
//   - then one whose attributedTo is an account of a second instance (another port, so another
//     origin): the card names no author, and that instance is not asked for the account.

import crypto from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'

const AS = 'https://www.w3.org/ns/activitystreams'

export interface LinkPreviewAuthorContext {
  db: SupabaseClient
  peer: { base: string; actorUrl: string; extraGet?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean }
  backendRoot: string
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { alice: string; channel: string }
}

export async function caseLinkPreviewAuthor(ctx: LinkPreviewAuthorContext): Promise<void> {
  console.log('\nLink preview author -> a post card names an author on the post\'s own host only')
  const { db, peer, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const { enrichMessageLinkPreviews } = await backend('listeners/DatabaseListener.ts')
  const previousGet = peer.extraGet
  const messageIds: string[] = []

  // A second instance on another port: another origin.
  const victimGets: string[] = []
  const victim = http.createServer((req, res) => {
    victimGets.push(req.url ?? '')
    res.writeHead(200, { 'Content-Type': 'application/activity+json' }).end(JSON.stringify({
      '@context': AS, id: `${victimBase}/users/vic`, type: 'Person', preferredUsername: 'vic', name: 'Victim',
      icon: { type: 'Image', url: `${victimBase}/avatars/vic.png` },
    }))
  })
  await new Promise<void>((resolve) => victim.listen(0, '0.0.0.0', resolve))
  const victimBase = `http://${new URL(peer.base).hostname}:${(victim.address() as { port: number }).port}`

  const forged = `${peer.base}/notes/${crypto.randomUUID()}`
  const own = `${peer.base}/notes/${crypto.randomUUID()}`
  const notes: Record<string, Record<string, unknown>> = {
    [new URL(forged).pathname]: { '@context': AS, id: forged, type: 'Note', attributedTo: `${victimBase}/users/vic`, content: '<p>said by whom</p>' },
    [new URL(own).pathname]: { '@context': AS, id: own, type: 'Note', attributedTo: peer.actorUrl, content: '<p>said by the peer</p>' },
  }
  peer.extraGet = (req, res) => {
    const doc = notes[req.url ?? '']
    if (doc) {
      res.writeHead(200, { 'Content-Type': 'application/activity+json' }).end(JSON.stringify(doc))
      return true
    }
    return previousGet?.(req, res) ?? false
  }

  const embedOf = async (url: string) => {
    const { data: message, error } = await db.from('messages').insert({
      channel_id: ids.channel, user_id: ids.alice, content: [{ type: 'text', text: 'read ' }, { type: 'url', url }],
    }).select('id, content, metadata').single()
    assert(!error && message, 'fx_alice links a post in a channel', error?.message)
    if (!message) return null
    messageIds.push(message.id)
    await enrichMessageLinkPreviews(message)
    const { data: row } = await db.from('messages').select('metadata').eq('id', message.id).single()
    return row?.metadata?.embeds?.[url] ?? null
  }

  try {
    const ownCard = await embedOf(own)
    eq(ownCard?.provider, 'fediverse-post', 'a Note naming the peer\'s user links as a post card')
    eq(ownCard?.fediverse?.authorHandle, `@fx_remote@${new URL(peer.base).hostname}`, 'naming that user, of its own host')

    const forgedCard = await embedOf(forged)
    eq(forgedCard?.provider, 'fediverse-post', 'a Note naming an account of another host links as a post card')
    eq(forgedCard?.fediverse?.authorName, 'Unknown', 'that names no author')
    eq(forgedCard?.fediverse?.authorHandle, '', 'and no handle')
    eq(forgedCard?.icon ?? null, null, 'with no avatar')
    eq(victimGets.length, 0, 'and the other instance is not asked for the account')
  } finally {
    peer.extraGet = previousGet
    await new Promise<void>((resolve) => victim.close(() => resolve()))
    if (messageIds.length) await db.from('messages').delete().in('id', messageIds)
  }
}
